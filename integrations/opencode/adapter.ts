import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findBinary, probeBinaryVersion, userHomeDir } from '../shared/binary';
import { AdapterEventLog, validateProjectDir, validatePrompt } from '../shared/security';
import type {
  AvailabilityStatus,
  ControlActionResult,
  InstallationStatus,
  IntegrationActivity,
  IntegrationLogEvent,
  IntegrationSession,
  IntegrationSessionStatus,
  SpawnSessionRequest,
  SpawnSessionResult,
  ToolAdapter,
  ToolCapabilities,
} from '../shared/types';

export interface OpenCodeAdapterOptions {
  dataDir?: string;
  binaryPath?: string;
  serveUrl?: string;
  allowedRoots?: readonly string[];
  recentWindowMs?: number;
  onUpdate?: () => void;
}

interface SpawnedOpenCodeProcess {
  sessionId: string;
  externalSessionId?: string;
  child: ChildProcessWithoutNullStreams;
  cwd: string;
  model?: string;
  startedAt: number;
  lastEventAt: number;
  status: IntegrationSessionStatus;
  activities: IntegrationActivity[];
  resultSummary?: string;
  lastError?: string;
  stdoutBuf: string;
}

export class OpenCodeAdapter implements ToolAdapter {
  readonly tool = 'opencode' as const;
  readonly displayName = 'OpenCode';

  private readonly dataDir: string;
  private readonly configDir: string;
  private readonly serveUrl: string;
  private readonly log = new AdapterEventLog('opencode');
  private readonly spawned = new Map<string, SpawnedOpenCodeProcess>();
  private readonly recentWindowMs: number;
  private binaryPath?: string;
  private version?: string;
  private connected = false;

  constructor(private readonly opts: OpenCodeAdapterOptions = {}) {
    const home = userHomeDir();
    this.dataDir = opts.dataDir || join(home, '.local', 'share', 'opencode');
    this.configDir = join(home, '.config', 'opencode');
    this.serveUrl = opts.serveUrl || process.env.HABBLAUD_OPENCODE_URL || 'http://127.0.0.1:4096';
    this.binaryPath = opts.binaryPath;
    this.recentWindowMs = opts.recentWindowMs ?? 2 * 60 * 60_000;
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getCapabilities(): ToolCapabilities {
    return {
      canObserveSessions: true,
      canObserveSubagents: true,
      canSpawnSession: true,
      canSendInstruction: true,
      canApprovePermissions: false,
      canStopExecution: true,
      limitations: [
        'Can spawn coding tasks via `opencode run --format json` and continue existing sessions via `opencode run -s <id>`.',
        'Interactive permission prompts in OpenCode TUI are not remotely controllable unless using `opencode serve` with auto-approve or `--dangerously-skip-permissions`.',
      ],
    };
  }

  async detectInstallation(): Promise<InstallationStatus> {
    if (!this.binaryPath || !existsSync(this.binaryPath)) {
      const home = userHomeDir();
      const candidates =
        process.platform === 'win32'
          ? [join(home, '.opencode', 'bin', 'opencode.exe')]
          : [join(home, '.opencode', 'bin', 'opencode'), join(home, '.local', 'bin', 'opencode'), '/usr/local/bin/opencode'];
      this.binaryPath = await findBinary(['opencode', 'opencode.exe'], candidates);
    }
    if (this.binaryPath && !this.version) {
      this.version = await probeBinaryVersion(this.binaryPath, ['--version']);
    }
    const dbPath = join(this.dataDir, 'opencode.db');
    const configPath = join(this.configDir, 'opencode.json');
    const installed = Boolean(this.binaryPath || existsSync(dbPath));
    return {
      installed,
      version: this.version,
      binaryPath: this.binaryPath,
      configPath,
      dataPath: this.dataDir,
      details: installed ? `OpenCode ${this.version ?? 'unknown'}` : 'OpenCode binary not found',
    };
  }

  async checkAvailability(): Promise<AvailabilityStatus> {
    const inst = await this.detectInstallation();
    const checkedAt = Date.now();
    if (!inst.installed) {
      return { available: false, mode: 'offline', reason: 'OpenCode not installed', checkedAt };
    }
    // Check if `opencode serve` HTTP endpoint is reachable
    try {
      const res = await fetch(new URL('/api/info', this.serveUrl), { signal: AbortSignal.timeout(1_200) });
      if (res.ok) {
        return { available: true, mode: 'live', reason: `opencode serve online (${this.serveUrl})`, checkedAt };
      }
    } catch {
      // opencode serve is optional (on-demand)
    }
    if ([...this.spawned.values()].some((p) => p.status === 'working')) {
      return { available: true, mode: 'live', checkedAt };
    }
    const dbPath = join(this.dataDir, 'opencode.db');
    if (existsSync(dbPath) || this.binaryPath) {
      return { available: true, mode: 'passive', reason: 'Ready (opencode.db + CLI)', checkedAt };
    }
    return { available: false, mode: 'offline', reason: 'No OpenCode DB or binary', checkedAt };
  }

  async connect(): Promise<void> {
    const inst = await this.detectInstallation();
    this.connected = inst.installed;
    this.log.add(
      inst.installed ? 'info' : 'warn',
      'connect',
      inst.installed ? `Connected to OpenCode (${inst.version ?? 'unknown'})` : 'OpenCode not detected',
    );
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    for (const proc of this.spawned.values()) {
      if (!proc.child.killed) proc.child.kill('SIGTERM');
    }
    this.log.add('info', 'disconnect', 'Disconnected OpenCode adapter');
  }

  async reconnect(): Promise<void> {
    await this.disconnect();
    await this.connect();
  }

  async readActivity(): Promise<IntegrationSession[]> {
    const byId = new Map<string, IntegrationSession>();

    const dbPath = join(this.dataDir, 'opencode.db');
    if (existsSync(dbPath)) {
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = db
            .prepare(
              `SELECT id, parent_id, directory, title, time_created, time_updated, time_archived, agent, model
               FROM session
               WHERE time_archived IS NULL
               ORDER BY time_updated DESC
               LIMIT 40`,
            )
            .all() as Array<Record<string, unknown>>;

          const cutoff = Date.now() - this.recentWindowMs;
          for (const row of rows) {
            const id = String(row.id ?? '');
            if (!id) continue;
            const createdMs = Number(row.time_created ?? 0);
            const updatedMs = Number(row.time_updated ?? createdMs);
            if (updatedMs < cutoff) continue;

            const cwd = typeof row.directory === 'string' && row.directory ? row.directory : userHomeDir();
            const isRecentActive = Date.now() - updatedMs < 30_000;
            const status: IntegrationSessionStatus = isRecentActive ? 'working' : 'idle';

            byId.set(id, {
              id: `opencode:${id}`,
              tool: 'opencode',
              externalId: id,
              title: typeof row.title === 'string' && row.title ? row.title : undefined,
              cwd,
              model: typeof row.model === 'string' ? row.model : undefined,
              status,
              parentSessionId:
                typeof row.parent_id === 'string' && row.parent_id ? row.parent_id : undefined,
              controllable: Boolean(this.binaryPath),
              controlReason: this.binaryPath ? undefined : 'OpenCode binary required to send follow-up prompt',
              startedAt: createdMs || updatedMs,
              lastEventAt: updatedMs,
              activities: [
                {
                  id: `oc-db:${id}:${updatedMs}`,
                  at: updatedMs,
                  kind: isRecentActive ? 'edit' : 'done',
                  text: (typeof row.title === 'string' && row.title.slice(0, 46)) || 'OpenCode session',
                },
              ],
            });
          }
        } finally {
          db.close();
        }
      } catch (err) {
        this.log.add('warn', 'sqlite', `Could not read opencode.db: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const p of this.spawned.values()) {
      byId.set(p.sessionId, {
        id: `opencode:${p.sessionId}`,
        tool: 'opencode',
        externalId: p.externalSessionId ?? p.sessionId,
        title: `Vectra · OpenCode`,
        cwd: p.cwd,
        model: p.model,
        status: p.status,
        controllable: p.status === 'working' ? !p.child.killed : Boolean(p.externalSessionId),
        startedAt: p.startedAt,
        lastEventAt: p.lastEventAt,
        lastError: p.lastError,
        resultSummary: p.resultSummary,
        activities: [...p.activities],
      });
    }

    return [...byId.values()];
  }

  async identifySessions(): Promise<IntegrationSession[]> {
    return this.readActivity();
  }

  async spawnSession(opts: SpawnSessionRequest, resumeSessionId?: string): Promise<SpawnSessionResult> {
    const cwdCheck = validateProjectDir(opts.cwd, this.opts.allowedRoots);
    if (!cwdCheck.ok) return { ok: false, error: cwdCheck.error };

    const promptCheck = validatePrompt(opts.prompt);
    if (!promptCheck.ok) return { ok: false, error: promptCheck.error };

    const inst = await this.detectInstallation();
    if (!inst.binaryPath) {
      return { ok: false, error: 'OpenCode binary not found' };
    }

    const sessionId = resumeSessionId || `oc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const args = ['run', '--format', 'json'];
    if (resumeSessionId) {
      args.push('--session', resumeSessionId);
    }
    if (opts.model && /^[A-Za-z0-9._:/-]+$/.test(opts.model)) {
      args.push('--model', opts.model);
    }
    args.push(promptCheck.value);

    const child = spawn(inst.binaryPath, args, {
      cwd: cwdCheck.value,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end();

    const now = Date.now();
    const proc: SpawnedOpenCodeProcess = {
      sessionId,
      externalSessionId: resumeSessionId,
      child,
      cwd: cwdCheck.value,
      model: opts.model,
      startedAt: now,
      lastEventAt: now,
      status: 'working',
      activities: [
        {
          id: `${sessionId}:prompt:${now}`,
          at: now,
          kind: 'prompt',
          text: promptCheck.value.slice(0, 46),
          detail: promptCheck.value.slice(0, 300),
        },
      ],
      stdoutBuf: '',
    };
    this.spawned.set(sessionId, proc);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      proc.stdoutBuf += chunk;
      const lines = proc.stdoutBuf.split(/\r?\n/);
      proc.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.consumeJsonLine(proc, trimmed);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const msg = chunk.trim();
      if (msg) {
        proc.lastError = msg.slice(0, 300);
        proc.lastEventAt = Date.now();
        this.log.add('warn', 'stderr', msg, sessionId);
      }
    });

    child.on('exit', (code) => {
      const ok = code === 0 || code === null;
      proc.status = ok ? 'done' : 'error';
      proc.lastEventAt = Date.now();
      proc.activities.push({
        id: `${sessionId}:exit:${proc.lastEventAt}`,
        at: proc.lastEventAt,
        kind: ok ? 'done' : 'error',
        text: ok ? 'OpenCode task completed' : `Exited with code ${code}`,
        detail: proc.resultSummary,
        error: !ok,
      });
      this.log.add(ok ? 'info' : 'error', 'exit', `OpenCode exited with code ${code}`, sessionId);
      this.opts.onUpdate?.();
    });

    this.log.add('info', 'spawn', `Spawned OpenCode task in ${cwdCheck.value}`, sessionId);
    this.opts.onUpdate?.();
    return { ok: true, sessionId, pid: child.pid };
  }

  private consumeJsonLine(proc: SpawnedOpenCodeProcess, line: string): void {
    const now = Date.now();
    proc.lastEventAt = now;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (typeof ev.sessionID === 'string' && !proc.externalSessionId) {
        proc.externalSessionId = ev.sessionID;
      }
      const part = ev.part && typeof ev.part === 'object' ? (ev.part as Record<string, unknown>) : undefined;
      const text =
        (part && typeof part.text === 'string' && part.text) ||
        (typeof ev.text === 'string' && ev.text) ||
        undefined;
      if (text) {
        proc.resultSummary = text.slice(0, 300);
        proc.activities.push({
          id: `${proc.sessionId}:${now}:${proc.activities.length}`,
          at: now,
          kind: 'respond',
          text: text.slice(0, 46),
          detail: text.slice(0, 300),
        });
      }
      this.opts.onUpdate?.();
    } catch {
      proc.resultSummary = line.slice(0, 300);
    }
  }

  async sendInstruction(sessionId: string, prompt: string): Promise<ControlActionResult> {
    const cleanId = sessionId.replace(/^opencode:/, '');
    const proc = this.spawned.get(cleanId);
    const sessions = await this.readActivity();
    const target = sessions.find((s) => s.id === sessionId || s.externalId === cleanId);
    const cwd = proc?.cwd || target?.cwd || userHomeDir();
    const realSessionId = proc?.externalSessionId || (cleanId.startsWith('oc-') ? undefined : cleanId);
    const res = await this.spawnSession({ cwd, prompt, model: proc?.model || target?.model }, realSessionId);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true };
  }

  async stopExecution(sessionId: string): Promise<ControlActionResult> {
    const cleanId = sessionId.replace(/^opencode:/, '');
    const proc = this.spawned.get(cleanId);
    if (!proc) {
      return {
        ok: false,
        unsupported: true,
        error: 'Cannot stop an external OpenCode session not spawned by Vectra.',
      };
    }
    if (!proc.child.killed) {
      proc.child.kill('SIGTERM');
    }
    proc.status = 'offline';
    proc.lastEventAt = Date.now();
    this.log.add('info', 'stop', `Stopped OpenCode session ${cleanId}`, cleanId);
    this.opts.onUpdate?.();
    return { ok: true };
  }

  getEvents(limit = 50): IntegrationLogEvent[] {
    return this.log.list(limit);
  }
}
