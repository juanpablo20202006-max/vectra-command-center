import type { Activity, ActivityKind, AgentStatus, Provider } from '../../shared/types';
import type { AccountsService } from '../../server/accounts/service';
import type { Office } from '../../server/model/office';
import type { IntegrationSession, IntegrationSessionStatus, IntegrationTool } from './types';

const TOOL_ACCOUNT_META: Record<IntegrationTool, { provider: Exclude<Provider, 'claude'>; short: string; name: string; color: string }> = {
  antigravity: { provider: 'antigravity', short: 'A', name: 'Antigravity', color: '#4da6ff' },
  hermes: { provider: 'hermes', short: 'H', name: 'Hermes', color: '#d97757' },
  opencode: { provider: 'opencode', short: 'O', name: 'OpenCode', color: '#5ab0a0' },
};

function mapStatus(status: IntegrationSessionStatus, isSub: boolean): AgentStatus {
  switch (status) {
    case 'working':
      return 'working';
    case 'waiting':
      return 'waiting';
    case 'done':
      return isSub ? 'done' : 'idle';
    case 'error':
      return 'idle';
    case 'offline':
      return 'offline';
    case 'idle':
    default:
      return 'idle';
  }
}

function mapActivityKind(kind: string): ActivityKind {
  const valid: ReadonlySet<string> = new Set([
    'prompt', 'think', 'respond', 'read', 'search', 'edit', 'write',
    'run', 'test', 'git', 'web', 'browser', 'plan', 'delegate',
    'communicate', 'ask', 'mcp', 'skill', 'wait', 'error', 'compact', 'done', 'other',
  ]);
  return (valid.has(kind) ? kind : 'other') as ActivityKind;
}

const KIND_ICON: Record<string, string> = {
  prompt: '📨',
  think: '💭',
  respond: '💬',
  read: '📖',
  search: '🔎',
  edit: '✏️',
  write: '📝',
  run: '💻',
  test: '🧪',
  git: '🌿',
  web: '🌐',
  delegate: '👥',
  ask: '❓',
  error: '⚠️',
  done: '✅',
  other: '🛠️',
};

/**
 * Bridges IntegrationSession objects into Habblaud's Office virtual world and AccountsService
 * so that Antigravity, Hermes, and OpenCode agents appear as characters in project rooms.
 */
export class IntegrationOfficeBridge {
  private readonly knownAgents = new Map<string, { lastActivityId?: string; status: AgentStatus; isSub: boolean }>();
  private readonly registeredAccounts = new Map<IntegrationTool, string>();

  constructor(
    private readonly office: Office,
    private readonly accounts: AccountsService,
  ) {}

  ensureAccount(tool: IntegrationTool, configDir: string): string {
    const existing = this.registeredAccounts.get(tool);
    if (existing) return existing;
    const meta = TOOL_ACCOUNT_META[tool];
    const [entry] = this.accounts.setProviderAccounts(meta.provider, [
      {
        dir: configDir,
        detected: {
          id: tool,
          configDir,
          short: meta.short,
          name: meta.name,
          color: meta.color,
        },
      },
    ]);
    this.registeredAccounts.set(tool, entry.id);
    return entry.id;
  }

  syncSessions(tool: IntegrationTool, configDir: string, sessions: readonly IntegrationSession[]): void {
    const accountId = this.ensureAccount(tool, configDir);
    const activeKeys = new Set<string>();

    // Main sessions first, then subagents so parentKey exists
    const mains = sessions.filter((s) => !s.parentSessionId);
    const subs = sessions.filter((s) => !!s.parentSessionId);

    for (const s of [...mains, ...subs]) {
      const key = `${tool}:${s.externalId}`;
      activeKeys.add(key);
      const isSub = !!s.parentSessionId;
      const status = mapStatus(s.status, isSub);
      const prev = this.knownAgents.get(key);

      if (!prev) {
        if (isSub && s.parentSessionId) {
          const parentKey = `${tool}:${s.parentSessionId}`;
          const added = this.office.addSub({
            id: key,
            parentId: parentKey,
            sessionId: s.externalId,
            role: s.title || `${TOOL_ACCOUNT_META[tool].name} Subagent`,
            background: false,
            startedAt: s.startedAt,
            idle: status === 'idle',
            provider: TOOL_ACCOUNT_META[tool].provider,
            account: accountId,
          });
          if (!added) {
            // Fallback to main agent if parent isn't in office
            this.office.addMain({
              id: key,
              provider: TOOL_ACCOUNT_META[tool].provider,
              account: accountId,
              sessionId: s.externalId,
              cwd: s.cwd,
              role: s.title || `${TOOL_ACCOUNT_META[tool].name} Agent`,
              startedAt: s.startedAt,
              status,
              waitingFor: s.status === 'waiting' ? 'Autorización / respuesta' : undefined,
            });
          }
        } else {
          this.office.addMain({
            id: key,
            provider: TOOL_ACCOUNT_META[tool].provider,
            account: accountId,
            sessionId: s.externalId,
            cwd: s.cwd,
            role: s.title || `${TOOL_ACCOUNT_META[tool].name} Agent`,
            startedAt: s.startedAt,
            status,
            waitingFor: s.status === 'waiting' ? 'Autorización / respuesta' : undefined,
          });
        }
        this.knownAgents.set(key, { status, isSub });
      } else if (prev.status !== status) {
        this.office.setStatus(key, status, s.status === 'waiting' ? 'Autorización / respuesta' : undefined);
        prev.status = status;
      }

      const lastAct = s.activities[s.activities.length - 1];
      const state = this.knownAgents.get(key)!;
      if (lastAct && lastAct.id !== state.lastActivityId) {
        const kind = mapActivityKind(lastAct.kind);
        const activity: Activity = {
          id: lastAct.id,
          at: lastAct.at,
          kind,
          icon: KIND_ICON[kind] ?? '🛠️',
          text: lastAct.text.slice(0, 46),
          ...(lastAct.detail ? { detail: lastAct.detail.slice(0, 300) } : {}),
          ...(lastAct.error ? { error: true } : {}),
        };
        this.office.addActivity(key, activity, status === 'working', { feed: true });
        state.lastActivityId = lastAct.id;
      }
    }

    // Mark sessions from this tool that disappeared as offline
    const prefix = `${tool}:`;
    for (const [key, state] of this.knownAgents.entries()) {
      if (key.startsWith(prefix) && !activeKeys.has(key) && state.status !== 'offline') {
        this.office.setStatus(key, 'offline');
        state.status = 'offline';
      }
    }
  }
}
