import { join } from 'node:path';
import type { AccountsService } from '../../server/accounts/service';
import type { Office } from '../../server/model/office';
import { AntigravityAdapter } from '../antigravity/adapter';
import { HermesAdapter } from '../hermes/adapter';
import { OpenCodeAdapter } from '../opencode/adapter';
import { IntegrationOfficeBridge } from './office-bridge';
import { AuditLogger, type AuditEntry } from './security';
import type {
  ControlActionResult,
  IntegrationSession,
  IntegrationTool,
  SpawnSessionRequest,
  SpawnSessionResult,
  ToolAdapter,
  ToolStatusSnapshot,
} from './types';

export interface IntegrationManagerOptions {
  office: Office;
  accounts: AccountsService;
  dataDir: string;
  allowedRoots?: readonly string[];
  pollMs?: number;
}

export class IntegrationManager {
  readonly antigravity: AntigravityAdapter;
  readonly hermes: HermesAdapter;
  readonly opencode: OpenCodeAdapter;
  readonly audit: AuditLogger;

  private readonly adapters: Map<IntegrationTool, ToolAdapter>;
  private readonly bridge: IntegrationOfficeBridge;
  private readonly pollMs: number;
  private readonly controllableOfficeIds = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;

  constructor(opts: IntegrationManagerOptions) {
    const onUpdate = () => void this.syncAll();
    this.antigravity = new AntigravityAdapter({ allowedRoots: opts.allowedRoots, onUpdate });
    this.hermes = new HermesAdapter({ allowedRoots: opts.allowedRoots, onUpdate });
    this.opencode = new OpenCodeAdapter({ allowedRoots: opts.allowedRoots, onUpdate });
    this.adapters = new Map<IntegrationTool, ToolAdapter>([
      ['antigravity', this.antigravity],
      ['hermes', this.hermes],
      ['opencode', this.opencode],
    ]);
    this.bridge = new IntegrationOfficeBridge(opts.office, opts.accounts);
    this.audit = new AuditLogger(join(opts.dataDir, 'vectra-audit.jsonl'));
    this.pollMs = opts.pollMs ?? 5_000;
  }

  getAdapter(tool: IntegrationTool): ToolAdapter | undefined {
    return this.adapters.get(tool);
  }

  async start(): Promise<void> {
    await Promise.all([
      this.antigravity.connect(),
      this.hermes.connect(),
      this.opencode.connect(),
    ]);
    await this.syncAll();
    this.timer = setInterval(() => void this.syncAll(), this.pollMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await Promise.all([
      this.antigravity.disconnect(),
      this.hermes.disconnect(),
      this.opencode.disconnect(),
    ]);
  }

  async syncAll(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const [agySessions, hermesSessions, ocSessions] = await Promise.all([
        this.antigravity.readActivity(),
        this.hermes.readActivity(),
        this.opencode.readActivity(),
      ]);
      this.bridge.syncSessions('antigravity', this.antigravity.getDataDir(), agySessions);
      this.bridge.syncSessions('hermes', this.hermes.getDataDir(), hermesSessions);
      this.bridge.syncSessions('opencode', this.opencode.getDataDir(), ocSessions);
      this.controllableOfficeIds.clear();
      for (const s of [...agySessions, ...hermesSessions, ...ocSessions]) {
        if (s.controllable) this.controllableOfficeIds.add(s.id);
      }
    } finally {
      this.syncing = false;
    }
  }

  getControllableOfficeIds(): ReadonlySet<string> {
    return this.controllableOfficeIds;
  }

  async getStatusSnapshot(): Promise<ToolStatusSnapshot[]> {
    const out: ToolStatusSnapshot[] = [];
    for (const adapter of this.adapters.values()) {
      const [installation, availability, sessions] = await Promise.all([
        adapter.detectInstallation(),
        adapter.checkAvailability(),
        adapter.identifySessions(),
      ]);
      out.push({
        tool: adapter.tool,
        displayName: adapter.displayName,
        installation,
        availability,
        capabilities: adapter.getCapabilities(),
        activeSessions: sessions.filter((s) => s.status === 'working' || s.status === 'waiting').length,
        controllableSessions: sessions.filter((s) => s.controllable).length,
        recentEvents: adapter.getEvents(15),
      });
    }
    return out;
  }

  async getAllSessions(): Promise<IntegrationSession[]> {
    const lists = await Promise.all([
      this.antigravity.identifySessions(),
      this.hermes.identifySessions(),
      this.opencode.identifySessions(),
    ]);
    return lists.flat().sort((a, b) => b.lastEventAt - a.lastEventAt);
  }

  async spawn(
    tool: IntegrationTool,
    req: SpawnSessionRequest,
    actor: string,
  ): Promise<SpawnSessionResult> {
    const adapter = this.adapters.get(tool);
    if (!adapter) {
      return { ok: false, error: `Unknown tool: ${tool}` };
    }
    const res = await adapter.spawnSession(req);
    this.audit.record({
      actor,
      action: 'spawn',
      tool,
      cwd: req.cwd,
      sessionId: res.ok ? res.sessionId : undefined,
      ok: res.ok,
      detail: res.ok ? `pid=${res.pid ?? '?'}` : res.error,
    });
    if (res.ok) await this.syncAll();
    return res;
  }

  async sendInstruction(
    tool: IntegrationTool,
    sessionId: string,
    prompt: string,
    actor: string,
  ): Promise<ControlActionResult> {
    const adapter = this.adapters.get(tool);
    if (!adapter) {
      return { ok: false, error: `Unknown tool: ${tool}` };
    }
    const res = await adapter.sendInstruction(sessionId, prompt);
    this.audit.record({
      actor,
      action: 'instruction',
      tool,
      sessionId,
      ok: res.ok,
      detail: res.ok ? 'Instruction delivered' : res.error,
    });
    if (res.ok) await this.syncAll();
    return res;
  }

  async stopExecution(
    tool: IntegrationTool,
    sessionId: string,
    actor: string,
  ): Promise<ControlActionResult> {
    const adapter = this.adapters.get(tool);
    if (!adapter) {
      return { ok: false, error: `Unknown tool: ${tool}` };
    }
    const res = await adapter.stopExecution(sessionId);
    this.audit.record({
      actor,
      action: 'stop',
      tool,
      sessionId,
      ok: res.ok,
      detail: res.ok ? 'Execution stopped' : res.error,
    });
    if (res.ok) await this.syncAll();
    return res;
  }

  getAuditLog(limit = 50): AuditEntry[] {
    return this.audit.list(limit);
  }
}
