import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findBinary, probeBinaryVersion, userHomeDir, windowsLocalAppData } from '../shared/binary';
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

export interface HermesAdapterOptions {
  homeDir?: string;
  binaryPath?: string;
  allowedRoots?: readonly string[];
  recentWindowMs?: number;
  onUpdate?: () => void;
}

interface SpawnedHermesProcess {
  sessionId: string;
  child: ChildProcessWithoutNullStreams;
  cwd: string;
  model?: string;
  startedAt: number;
  lastEventAt: number;
  status: IntegrationSessionStatus;
  activities: IntegrationActivity[];
  resultSummary?: string;
  lastError?: string;
}

export interface HermesConfigSummary {
  provider?: string;
  model?: string;
  usesOpenCodeProvider: boolean;
}

/**
 * Reads non-secret routing info from Hermes config.yaml (never reads .env or auth.json).
 */
export function parseHermesConfigSummary(configPath: string): HermesConfigSummary {
  if (!existsSync(configPath)) return { usesOpenCodeProvider: false };
  try {
    const text = readFileSync(configPath, 'utf8');
    const providerMatch = /^\s*provider:\s*["']?([^"'\r\n#]+)["']?/m.exec(text);
    const modelMatch = /^\s*default:\s*["']?([^"'\r\n#]+)["']?/m.exec(text);
    const provider = providerMatch?.[1]?.trim();
    const model = modelMatch?.[1]?.trim();
    const usesOpenCodeProvider = Boolean(
      provider && /opencode/i.test(provider) || /opencode\.ai/i.test(text),
    );
    return { provider, model, usesOpenCodeProvider };
  } catch {
    return { usesOpenCodeProvider: false };
  }
}

export class HermesAdapter implements ToolAdapter {
  readonly tool = 'hermes' as const;
  readonly displayName = 'Hermes Agent';

  private readonly hermesHome: string;
  private readonly log = new AdapterEventLog('hermes');
  private readonly spawned = new Map<string, SpawnedHermesProcess>();
  private readonly recentWindowMs: number;
  private binaryPath?: string;
  private version?: string;
  private connected = false;

  constructor(private readonly opts: HermesAdapterOptions = {}) {
    this.hermesHome =
      opts.homeDir ||
      process.env.HERMES_HOME ||
      (process.platform === 'win32'
        ? join(windowsLocalAppData(), 'hermes')
        : join(userHomeDir(), '.hermes'));
    this.binaryPath = opts.binaryPath;
    this.recentWindowMs = opts.recentWindowMs ?? 2 * 60 * 60_000;
  }

  getDataDir(): string {
    return this.hermesHome;
  }

  getConfigSummary(): HermesConfigSummary {
    return parseHermesConfigSummary(join(this.hermesHome, 'config.yaml'));
  }

  getCapabilities(): ToolCapabilities {
    const cfg = this.getConfigSummary();
    return {
      canObserveSessions: true,
      canObserveSubagents: true,
      canSpawnSession: true,
      canSendInstruction: true,
      canApprovePermissions: false,
      canStopExecution: true,
      limitations: [
        'Follow-up instructions to Hermes sessions use `hermes --resume <id> -z` (for DB sessions) or launch a new `hermes -z` turn in the session directory.',
        'Interactive approval prompts in external Hermes REPL/Desktop sessions are read-only.',
        cfg.usesOpenCodeProvider
          ? `Hermes is currently configured with OpenCode inference (${cfg.provider ?? 'opencode'}) and delegates coding tasks to OpenCode CLI.`
          : 'Hermes orchestrates OpenCode via its terminal/process tools when coding.',
      ],
    };
  }

  async detectInstallation(): Promise<InstallationStatus> {
    if (!this.binaryPath || !existsSync(this.binaryPath)) {
      const candidates =
        process.platform === 'win32'
          ? [
              join(this.hermesHome, 'bin', 'hermes.cmd'),
              join(this.hermesHome, 'bin', 'hermes.exe'),
            ]
          : [join(userHomeDir(), '.local', 'bin', 'hermes'), '/usr/local/bin/hermes'];
      this.binaryPath = await findBinary(['hermes', 'hermes.cmd', 'hermes.exe'], candidates);
    }
    if (this.binaryPath && !this.version) {
      this.version = await probeBinaryVersion(this.binaryPath, ['--version']);
    }
    const configPath = join(this.hermesHome, 'config.yaml');
    const dbPath = join(this.hermesHome, 'state.db');
    const hasState = existsSync(dbPath);
    const installed = Boolean(this.binaryPath || hasState);
    const cfg = this.getConfigSummary();
    return {
      installed,
      version: this.version,
      binaryPath: this.binaryPath,
      configPath,
      dataPath: this.hermesHome,
      details: installed
        ? `Hermes ${this.version ?? 'unknown'}${cfg.provider ? ` · provider: ${cfg.provider}` : ''}`
        : 'Hermes Agent not found',
    };
  }

  async checkAvailability(): Promise<AvailabilityStatus> {
    const inst = await this.detectInstallation();
    const checkedAt = Date.now();
    if (!inst.installed) {
      return { available: false, mode: 'offline', reason: 'Hermes not installed', checkedAt };
    }
    const hasSpawned = [...this.spawned.values()].some((p) => p.status === 'working');
    if (hasSpawned) {
      return { available: true, mode: 'live', checkedAt };
    }
    const dbPath = join(this.hermesHome, 'state.db');
    if (existsSync(dbPath) || this.binaryPath) {
      return { available: true, mode: 'passive', reason: 'Ready (state.db + hermes CLI)', checkedAt };
    }
    return { available: false, mode: 'offline', reason: 'No Hermes state or binary', checkedAt };
  }

  async connect(): Promise<void> {
    const inst = await this.detectInstallation();
    this.connected = inst.installed;
    this.log.add(
      inst.installed ? 'info' : 'warn',
      'connect',
      inst.installed ? `Connected to Hermes (${inst.version ?? 'unknown'})` : 'Hermes not detected',
    );
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    for (const proc of this.spawned.values()) {
      if (!proc.child.killed) proc.child.kill('SIGTERM');
    }
    this.log.add('info', 'disconnect', 'Disconnected Hermes adapter');
  }

  async reconnect(): Promise<void> {
    await this.disconnect();
    await this.connect();
  }

  async readActivity(): Promise<IntegrationSession[]> {
    const byId = new Map<string, IntegrationSession>();

    const dbPath = join(this.hermesHome, 'state.db');
    if (existsSync(dbPath)) {
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          // Check active turn leases (sessions actively executing right now)
          const activeLeases = new Set<string>();
          try {
            const nowSec = Date.now() / 1000;
            const leases = db
              .prepare('SELECT conversation_id FROM session_turn_leases WHERE expires_at > ?')
              .all(nowSec) as Array<{ conversation_id: string }>;
            for (const l of leases) activeLeases.add(l.conversation_id);
          } catch {
            // Table may not exist in older versions
          }

          const rows = db
            .prepare(
              `SELECT id, source, display_name, model, parent_session_id, started_at, ended_at,
                      cwd, title, last_activity_at, last_activity_description, billing_provider
               FROM sessions
               WHERE COALESCE(hidden, 0) = 0
               ORDER BY COALESCE(last_activity_at, started_at) DESC
               LIMIT 35`,
            )
            .all() as Array<Record<string, unknown>>;

          const cutoff = Date.now() - this.recentWindowMs;
          for (const row of rows) {
            const id = String(row.id ?? '');
            if (!id) continue;
            const startedMs = Number(row.started_at ?? 0) * 1000 || Date.now();
            const lastSec = Number(row.last_activity_at ?? row.started_at ?? 0);
            const lastMs = lastSec * 1000 || startedMs;
            const ended = row.ended_at !== null && row.ended_at !== undefined;
            const isWorking = !ended && activeLeases.has(id);
            if (!isWorking && lastMs < cutoff) continue;

            const cwd =
              typeof row.cwd === 'string' && row.cwd
                ? row.cwd
                : userHomeDir();

            const status: IntegrationSessionStatus = ended
              ? 'idle'
              : isWorking
                ? 'working'
                : 'idle';

            const desc =
              typeof row.last_activity_description === 'string' && row.last_activity_description
                ? row.last_activity_description
                : typeof row.title === 'string' && row.title
                  ? row.title
                  : `Hermes (${String(row.source ?? 'cli')})`;

            byId.set(id, {
              id: `hermes:${id}`,
              tool: 'hermes',
              externalId: id,
              title: typeof row.title === 'string' && row.title ? row.title : typeof row.display_name === 'string' ? row.display_name : undefined,
              cwd,
              model: typeof row.model === 'string' ? row.model : undefined,
              status,
              parentSessionId:
                typeof row.parent_session_id === 'string' && row.parent_session_id
                  ? row.parent_session_id
                  : undefined,
              controllable: Boolean(this.binaryPath),
              controlReason: this.binaryPath ? undefined : 'Hermes binary required to resume/send instruction',
              startedAt: startedMs,
              lastEventAt: lastMs,
              resultSummary: desc.slice(0, 240),
              activities: [
                {
                  id: `hermes-db:${id}:${lastMs}`,
                  at: lastMs,
                  kind: isWorking ? 'think' : 'done',
                  text: desc.slice(0, 46),
                  detail: desc.slice(0, 300),
                },
              ],
            });
          }
        } finally {
          db.close();
        }
      } catch (err) {
        this.log.add('warn', 'sqlite', `Could not read Hermes state.db: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const p of this.spawned.values()) {
      byId.set(p.sessionId, {
        id: `hermes:${p.sessionId}`,
        tool: 'hermes',
        externalId: p.sessionId,
        title: `Vectra · Hermes`,
        cwd: p.cwd,
        model: p.model,
        status: p.status,
        controllable: Boolean(this.binaryPath),
        controlReason: this.binaryPath ? undefined : 'Hermes binary not found',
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

  async spawnSession(opts: SpawnSessionRequest & { resumeSessionId?: string }): Promise<SpawnSessionResult> {
    const cwdCheck = validateProjectDir(opts.cwd, this.opts.allowedRoots);
    if (!cwdCheck.ok) return { ok: false, error: cwdCheck.error };

    const promptCheck = validatePrompt(opts.prompt);
    if (!promptCheck.ok) return { ok: false, error: promptCheck.error };

    const inst = await this.detectInstallation();
    if (!inst.binaryPath) {
      return { ok: false, error: 'Hermes binary not found' };
    }

    const sessionId = `hermes-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const hermesArgs = ['-z', promptCheck.value, '--in', cwdCheck.value];
    if (opts.resumeSessionId && /^[A-Za-z0-9._:-]+$/.test(opts.resumeSessionId)) {
      hermesArgs.push('--resume', opts.resumeSessionId);
    }
    if (opts.model && /^[A-Za-z0-9._:/-]+$/.test(opts.model)) {
      hermesArgs.unshift('-m', opts.model);
    }

    const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(inst.binaryPath);
    const file = isCmd ? 'cmd.exe' : inst.binaryPath;
    const args = isCmd ? ['/c', inst.binaryPath, ...hermesArgs] : hermesArgs;

    const child = spawn(file, args, {
      cwd: cwdCheck.value,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end();

    const now = Date.now();
    const proc: SpawnedHermesProcess = {
      sessionId,
      child,
      cwd: cwdCheck.value,
      model: opts.model,
      startedAt: now,
      lastEventAt: now,
      status: 'working',
      activities: [
        {
          id: `${sessionId}:prompt:0`,
          at: now,
          kind: 'prompt',
          text: promptCheck.value.slice(0, 46),
          detail: promptCheck.value.slice(0, 300),
        },
      ],
    };
    this.spawned.set(sessionId, proc);

    let outAcc = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      outAcc += chunk;
      proc.lastEventAt = Date.now();
      proc.resultSummary = outAcc.trim().slice(-300);
      this.opts.onUpdate?.();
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
        text: ok ? 'Hermes task completed' : `Exited with code ${code}`,
        detail: proc.resultSummary,
        error: !ok,
      });
      this.log.add(ok ? 'info' : 'error', 'exit', `Hermes exited with code ${code}`, sessionId);
      this.opts.onUpdate?.();
    });

    this.log.add('info', 'spawn', `Spawned Hermes task in ${cwdCheck.value}`, sessionId);
    this.opts.onUpdate?.();
    return { ok: true, sessionId, pid: child.pid };
  }

  async sendInstruction(sessionId: string, prompt: string): Promise<ControlActionResult> {
    const cleanId = sessionId.replace(/^hermes:/, '');
    const promptCheck = validatePrompt(prompt);
    if (!promptCheck.ok) return { ok: false, error: promptCheck.error };

    const sessions = await this.readActivity();
    const target = sessions.find((s) => s.externalId === cleanId || s.id === sessionId);
    const cwd = target?.cwd || userHomeDir();
    // Vectra-spawned local IDs (hermes-*) start a new -z turn in the same cwd; DB session IDs use --resume
    const isLocalSpawnId = cleanId.startsWith('hermes-');
    const res = await this.spawnSession({
      cwd,
      prompt: promptCheck.value,
      model: target?.model,
      ...(isLocalSpawnId ? {} : { resumeSessionId: cleanId }),
    });
    if (!res.ok) return { ok: false, error: res.error };
    this.log.add('info', 'instruction', `Sent instruction to Hermes (${cleanId} -> ${res.sessionId})`, res.sessionId);
    return { ok: true };
  }

  async stopExecution(sessionId: string): Promise<ControlActionResult> {
    const cleanId = sessionId.replace(/^hermes:/, '');
    const proc = this.spawned.get(cleanId);
    if (!proc) {
      return {
        ok: false,
        unsupported: true,
        error: 'Cannot externally stop an external Hermes REPL/Desktop session.',
      };
    }
    if (!proc.child.killed) {
      proc.child.kill('SIGTERM');
    }
    proc.status = 'offline';
    proc.lastEventAt = Date.now();
    this.log.add('info', 'stop', `Stopped Hermes task ${cleanId}`, cleanId);
    this.opts.onUpdate?.();
    return { ok: true };
  }

  getEvents(limit = 50): IntegrationLogEvent[] {
    return this.log.list(limit);
  }
}
