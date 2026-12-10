import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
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

export interface AntigravityAdapterOptions {
  dataDir?: string;
  binaryPath?: string;
  allowedRoots?: readonly string[];
  recentWindowMs?: number;
  onUpdate?: () => void;
}

interface SpawnedAgyProcess {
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
  stdoutBuf: string;
}

interface HookSessionState {
  sessionId: string;
  cwd: string;
  model?: string;
  status: IntegrationSessionStatus;
  startedAt: number;
  lastEventAt: number;
  lastError?: string;
  activities: IntegrationActivity[];
}

function parseWorkspaceUri(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as unknown;
    const first = Array.isArray(parsed) ? parsed[0] : undefined;
    if (typeof first === 'string' && first.startsWith('file://')) {
      return fileURLToPath(first);
    }
    if (typeof first === 'string') return first;
  } catch {
    if (raw.startsWith('file://')) {
      try {
        return fileURLToPath(raw);
      } catch {
        return raw;
      }
    }
  }
  return '';
}

export class AntigravityAdapter implements ToolAdapter {
  readonly tool = 'antigravity' as const;
  readonly displayName = 'Google Antigravity';

  private readonly dataDir: string;
  private readonly log = new AdapterEventLog('antigravity');
  private readonly spawned = new Map<string, SpawnedAgyProcess>();
  private readonly hookSessions = new Map<string, HookSessionState>();
  private readonly recentWindowMs: number;
  private binaryPath?: string;
  private version?: string;
  private connected = false;
  private lastHookAt = 0;

  constructor(private readonly opts: AntigravityAdapterOptions = {}) {
    const home = userHomeDir();
    this.dataDir =
      opts.dataDir ||
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      join(home, '.gemini', 'antigravity-cli');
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
      canApprovePermissions: true,
      canStopExecution: true,
      limitations: [
        'Follow-up instructions and remote stop apply to sessions spawned by Vectra Command Center (agy -p stream-json).',
        'External interactive TUI sessions are observed via SQLite and official hooks; PreToolUse hooks can gate tool approvals.',
      ],
    };
  }

  async detectInstallation(): Promise<InstallationStatus> {
    if (!this.binaryPath || !existsSync(this.binaryPath)) {
      const localBin =
        process.platform === 'win32'
          ? join(windowsLocalAppData(), 'agy', 'bin', 'agy.exe')
          : join(userHomeDir(), '.local', 'bin', 'agy');
      this.binaryPath = await findBinary(['agy', 'agy.exe'], [localBin, '/usr/local/bin/agy']);
    }
    if (this.binaryPath && !this.version) {
      this.version = await probeBinaryVersion(this.binaryPath, ['--version']);
    }
    const dbPath = join(this.dataDir, 'conversation_summaries.db');
    const hasData = existsSync(dbPath);
    const installed = Boolean(this.binaryPath || hasData);
    return {
      installed,
      version: this.version,
      binaryPath: this.binaryPath,
      configPath: join(userHomeDir(), '.gemini', 'config', 'hooks.json'),
      dataPath: this.dataDir,
      details: installed
        ? `CLI ${this.version ?? 'unknown'}${hasData ? ', SQLite state present' : ''}`
        : 'Antigravity CLI (agy) not found',
    };
  }

  async checkAvailability(): Promise<AvailabilityStatus> {
    const inst = await this.detectInstallation();
    const checkedAt = Date.now();
    if (!inst.installed) {
      return { available: false, mode: 'offline', reason: 'Antigravity not installed', checkedAt };
    }
    const hasLiveHooks = checkedAt - this.lastHookAt < 5 * 60_000;
    const hasSpawned = [...this.spawned.values()].some((p) => p.status === 'working' || p.status === 'waiting');
    if (hasLiveHooks || hasSpawned) {
      return { available: true, mode: 'live', checkedAt };
    }
    const dbPath = join(this.dataDir, 'conversation_summaries.db');
    if (existsSync(dbPath) || this.binaryPath) {
      return { available: true, mode: 'passive', reason: 'Ready (SQLite + spawn supported)', checkedAt };
    }
    return { available: false, mode: 'offline', reason: 'No data directory or binary', checkedAt };
  }

  async connect(): Promise<void> {
    const inst = await this.detectInstallation();
    this.connected = inst.installed;
    this.log.add(
      inst.installed ? 'info' : 'warn',
      'connect',
      inst.installed ? `Connected to Antigravity (${inst.version ?? 'unknown'})` : 'Antigravity binary/data not detected',
    );
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    for (const proc of this.spawned.values()) {
      if (!proc.child.killed) {
        proc.child.kill('SIGTERM');
      }
    }
    this.log.add('info', 'disconnect', 'Disconnected Antigravity adapter');
  }

  async reconnect(): Promise<void> {
    await this.disconnect();
    await this.connect();
  }

  /**
   * Handles incoming JSON payloads from Antigravity's official hooks.json
   * (SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop).
   */
  handleHookEvent(payload: Record<string, unknown>): { ok: boolean; sessionId?: string } {
    const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
    const hookEventName = typeof payload.hookEventName === 'string' ? payload.hookEventName : '';
    if (!conversationId || !hookEventName) {
      return { ok: false };
    }

    const now = Date.now();
    this.lastHookAt = now;
    const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const cwd =
      (typeof payload.cwd === 'string' && payload.cwd) ||
      (typeof workspacePaths[0] === 'string' ? workspacePaths[0] : '') ||
      userHomeDir();

    let state = this.hookSessions.get(conversationId);
    if (!state) {
      state = {
        sessionId: conversationId,
        cwd,
        model: typeof payload.modelName === 'string' ? payload.modelName : undefined,
        status: 'idle',
        startedAt: now,
        lastEventAt: now,
        activities: [],
      };
      this.hookSessions.set(conversationId, state);
    }
    state.lastEventAt = now;
    if (typeof payload.modelName === 'string') state.model = payload.modelName;

    const toolCall =
      payload.toolCall && typeof payload.toolCall === 'object'
        ? (payload.toolCall as { id?: string; name?: string })
        : undefined;
    const actId = `agy-hook:${conversationId}:${now}:${state.activities.length}`;

    switch (hookEventName) {
      case 'SessionStart':
        state.status = 'idle';
        state.activities.push({ id: actId, at: now, kind: 'prompt', text: 'Antigravity session started' });
        break;
      case 'PreInvocation':
        state.status = 'working';
        state.activities.push({ id: actId, at: now, kind: 'think', text: 'Thinking (model invocation)' });
        break;
      case 'PreToolUse':
        state.status = 'working';
        state.activities.push({
          id: actId,
          at: now,
          kind: 'other',
          text: `Tool: ${toolCall?.name ?? 'unknown'}`,
        });
        break;
      case 'PostToolUse': {
        const hasErr = typeof payload.error === 'string' && payload.error.length > 0;
        if (hasErr) state.lastError = String(payload.error).slice(0, 300);
        state.activities.push({
          id: actId,
          at: now,
          kind: hasErr ? 'error' : 'other',
          text: hasErr ? `Tool error: ${toolCall?.name ?? 'unknown'}` : `Done: ${toolCall?.name ?? 'tool'}`,
          error: hasErr,
        });
        break;
      }
      case 'PostInvocation':
        state.status = 'working';
        break;
      case 'Stop':
        state.status = payload.error ? 'error' : 'idle';
        if (payload.error) state.lastError = String(payload.error).slice(0, 300);
        state.activities.push({
          id: actId,
          at: now,
          kind: payload.error ? 'error' : 'done',
          text: payload.error ? 'Stopped with error' : 'Turn completed',
          error: Boolean(payload.error),
        });
        break;
    }

    if (state.activities.length > 50) {
      state.activities.splice(0, state.activities.length - 50);
    }
    this.log.add('info', `hook:${hookEventName}`, `Hook ${hookEventName} for ${conversationId}`, conversationId);
    this.opts.onUpdate?.();
    return { ok: true, sessionId: conversationId };
  }

  async readActivity(): Promise<IntegrationSession[]> {
    const byId = new Map<string, IntegrationSession>();

    // 1. Read passive/live sessions from conversation_summaries.db
    const dbPath = join(this.dataDir, 'conversation_summaries.db');
    if (existsSync(dbPath)) {
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = db
            .prepare(
              `SELECT conversation_id, title, preview, step_count, last_modified_time,
                      workspace_uris, status, agent_name, parent_conversation_id,
                      not_fully_idle, killed
               FROM conversation_summaries
               ORDER BY last_modified_time DESC
               LIMIT 40`,
            )
            .all() as Array<Record<string, unknown>>;

          const cutoff = Date.now() - this.recentWindowMs;
          for (const row of rows) {
            const id = String(row.conversation_id ?? '');
            if (!id) continue;
            const modMs = Number(row.last_modified_time ?? 0) * 1000 || Date.now();
            const isActive = Number(row.not_fully_idle ?? 0) === 1 && Number(row.killed ?? 0) === 0;
            if (!isActive && modMs < cutoff) continue;

            const cwd = parseWorkspaceUri(typeof row.workspace_uris === 'string' ? row.workspace_uris : '');
            if (!cwd) continue;

            const killed = Number(row.killed ?? 0) === 1;
            const status: IntegrationSessionStatus = killed
              ? 'offline'
              : isActive
                ? 'working'
                : 'idle';

            byId.set(id, {
              id: `antigravity:${id}`,
              tool: 'antigravity',
              externalId: id,
              title: typeof row.title === 'string' && row.title ? row.title : undefined,
              cwd,
              status,
              parentSessionId:
                typeof row.parent_conversation_id === 'string' && row.parent_conversation_id
                  ? row.parent_conversation_id
                  : undefined,
              controllable: false,
              controlReason:
                'Observed via Antigravity SQLite/hooks. Only sessions spawned from Vectra support follow-up prompts.',
              startedAt: modMs,
              lastEventAt: modMs,
              resultSummary: typeof row.preview === 'string' ? row.preview.slice(0, 240) : undefined,
              activities: [
                {
                  id: `agy-db:${id}:${modMs}`,
                  at: modMs,
                  kind: isActive ? 'think' : 'done',
                  text:
                    (typeof row.preview === 'string' && row.preview.slice(0, 46)) ||
                    (isActive ? 'Working in Antigravity' : 'Idle in Antigravity'),
                },
              ],
            });
          }
        } finally {
          db.close();
        }
      } catch (err) {
        this.log.add('warn', 'sqlite', `Could not read conversation_summaries.db: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Overlay hook sessions
    for (const h of this.hookSessions.values()) {
      const existing = byId.get(h.sessionId);
      byId.set(h.sessionId, {
        ...(existing ?? {
          id: `antigravity:${h.sessionId}`,
          tool: 'antigravity',
          externalId: h.sessionId,
          cwd: h.cwd,
          controllable: false,
          controlReason: 'External Antigravity session observed via hooks.',
          startedAt: h.startedAt,
        }),
        model: h.model ?? existing?.model,
        status: h.status,
        lastEventAt: Math.max(h.lastEventAt, existing?.lastEventAt ?? 0),
        lastError: h.lastError ?? existing?.lastError,
        activities: h.activities.length > 0 ? [...h.activities] : existing?.activities ?? [],
      });
    }

    // 3. Overlay Vectra-spawned controllable sessions
    for (const p of this.spawned.values()) {
      byId.set(p.sessionId, {
        id: `antigravity:${p.sessionId}`,
        tool: 'antigravity',
        externalId: p.sessionId,
        title: `Vectra · ${p.sessionId.slice(0, 8)}`,
        cwd: p.cwd,
        model: p.model,
        status: p.status,
        controllable: p.status !== 'offline' && !p.child.killed,
        controlReason: p.status === 'offline' ? 'Process exited' : undefined,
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

  async spawnSession(opts: SpawnSessionRequest): Promise<SpawnSessionResult> {
    const cwdCheck = validateProjectDir(opts.cwd, this.opts.allowedRoots);
    if (!cwdCheck.ok) return { ok: false, error: cwdCheck.error };

    const promptCheck = validatePrompt(opts.prompt);
    if (!promptCheck.ok) return { ok: false, error: promptCheck.error };

    const inst = await this.detectInstallation();
    if (!inst.binaryPath) {
      return { ok: false, error: 'Google Antigravity binary (agy) is not installed' };
    }

    const sessionId = `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '-p='];
    if (opts.model && /^[A-Za-z0-9._:/-]+$/.test(opts.model)) {
      args.push('--model', opts.model);
    }

    const child = spawn(inst.binaryPath, args, {
      cwd: cwdCheck.value,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const now = Date.now();
    const proc: SpawnedAgyProcess = {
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
        this.consumeStreamLine(proc, trimmed);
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
      proc.status = code === 0 || code === null ? 'idle' : 'error';
      proc.lastEventAt = Date.now();
      this.log.add('info', 'exit', `Process exited with code ${code}`, sessionId);
      this.opts.onUpdate?.();
    });

    // Send initial user message in agy stream-json NDJSON format
    const initMsg = JSON.stringify({
      event: 'user',
      message: { role: 'user', content: [{ type: 'text', text: promptCheck.value }] },
    });
    child.stdin.write(`${initMsg}\n`);
    this.log.add('info', 'spawn', `Spawned Antigravity session in ${cwdCheck.value}`, sessionId);
    this.opts.onUpdate?.();

    return { ok: true, sessionId, pid: child.pid };
  }

  private consumeStreamLine(proc: SpawnedAgyProcess, line: string): void {
    const now = Date.now();
    proc.lastEventAt = now;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      const eventName = typeof ev.event === 'string' ? ev.event : typeof ev.type === 'string' ? ev.type : '';

      if (eventName === 'init') {
        proc.status = 'working';
      } else if (eventName === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
        const su = ev.step_update as Record<string, unknown>;
        const stepType = typeof su.step_type === 'string' ? su.step_type : '';
        const textDelta = typeof su.text_delta === 'string' ? su.text_delta : '';
        const state = typeof su.state === 'string' ? su.state : '';
        if (stepType === 'agent_response' && textDelta.trim()) {
          const clean = textDelta.trim();
          proc.resultSummary = clean.slice(0, 600);
          proc.activities.push({
            id: `${proc.sessionId}:${now}:${proc.activities.length}`,
            at: now,
            kind: 'respond',
            text: clean.slice(0, 46),
            detail: clean.slice(0, 1000),
          });
        } else if (stepType && stepType !== 'user_input' && state === 'RUNNING') {
          proc.activities.push({
            id: `${proc.sessionId}:${now}:${proc.activities.length}`,
            at: now,
            kind: 'other',
            text: `Paso: ${stepType}`,
          });
        }
      } else if (eventName === 'result') {
        const resObj = ev.result && typeof ev.result === 'object' ? (ev.result as Record<string, unknown>) : ev;
        const status = typeof resObj.status === 'string' ? resObj.status : '';
        const errText = typeof resObj.error === 'string' ? resObj.error : '';
        const respText =
          typeof resObj.response === 'string'
            ? resObj.response.trim()
            : typeof resObj.result === 'string'
              ? resObj.result.trim()
              : '';
        if (status === 'ERROR' || errText) {
          proc.status = 'error';
          proc.lastError = (errText || 'Antigravity error').slice(0, 400);
          proc.activities.push({
            id: `${proc.sessionId}:${now}:${proc.activities.length}`,
            at: now,
            kind: 'error',
            text: proc.lastError.slice(0, 46),
            detail: proc.lastError,
            error: true,
          });
        } else {
          proc.status = 'idle';
          if (respText) {
            proc.resultSummary = respText.slice(0, 1000);
            const last = proc.activities[proc.activities.length - 1];
            if (!last || last.detail !== respText.slice(0, 1000)) {
              proc.activities.push({
                id: `${proc.sessionId}:${now}:${proc.activities.length}`,
                at: now,
                kind: 'done',
                text: respText.slice(0, 46),
                detail: respText.slice(0, 1000),
              });
            }
          }
        }
      } else if (eventName === 'error') {
        proc.status = 'error';
        proc.lastError = typeof ev.error === 'string' ? ev.error.slice(0, 300) : line.slice(0, 300);
        proc.activities.push({
          id: `${proc.sessionId}:${now}:${proc.activities.length}`,
          at: now,
          kind: 'error',
          text: proc.lastError.slice(0, 46),
          error: true,
        });
      }
      this.opts.onUpdate?.();
    } catch {
      proc.resultSummary = line.slice(0, 300);
    }
  }

  async sendInstruction(sessionId: string, prompt: string): Promise<ControlActionResult> {
    const cleanId = sessionId.replace(/^antigravity:/, '');
    const proc = this.spawned.get(cleanId);
    if (!proc) {
      return {
        ok: false,
        unsupported: true,
        error:
          'Interactive TUI Antigravity sessions cannot receive external instructions; only Vectra-spawned sessions support follow-up prompts.',
      };
    }
    if (proc.child.killed || proc.child.stdin.destroyed) {
      return { ok: false, error: 'Antigravity session process is no longer running' };
    }
    const promptCheck = validatePrompt(prompt);
    if (!promptCheck.ok) return { ok: false, error: promptCheck.error };

    const msg = JSON.stringify({
      event: 'user',
      message: { role: 'user', content: [{ type: 'text', text: promptCheck.value }] },
    });
    proc.child.stdin.write(`${msg}\n`);
    proc.status = 'working';
    proc.lastEventAt = Date.now();
    proc.activities.push({
      id: `${cleanId}:prompt:${proc.lastEventAt}`,
      at: proc.lastEventAt,
      kind: 'prompt',
      text: promptCheck.value.slice(0, 46),
      detail: promptCheck.value.slice(0, 300),
    });
    this.log.add('info', 'instruction', `Sent follow-up instruction to ${cleanId}`, cleanId);
    this.opts.onUpdate?.();
    return { ok: true };
  }

  async stopExecution(sessionId: string): Promise<ControlActionResult> {
    const cleanId = sessionId.replace(/^antigravity:/, '');
    const proc = this.spawned.get(cleanId);
    if (!proc) {
      return {
        ok: false,
        unsupported: true,
        error: 'Cannot externally stop an interactive Antigravity TUI session.',
      };
    }
    if (!proc.child.killed) {
      proc.child.kill('SIGTERM');
    }
    proc.status = 'offline';
    proc.lastEventAt = Date.now();
    this.log.add('info', 'stop', `Stopped Antigravity session ${cleanId}`, cleanId);
    this.opts.onUpdate?.();
    return { ok: true };
  }

  getEvents(limit = 50): IntegrationLogEvent[] {
    return this.log.list(limit);
  }
}
