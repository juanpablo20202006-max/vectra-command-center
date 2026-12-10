import type { UiContext } from './context';
import { h } from './dom';

interface ToolSnapshot {
  tool: 'antigravity' | 'hermes' | 'opencode';
  displayName: string;
  installation: { installed: boolean; version?: string; details?: string };
  availability: { available: boolean; mode: 'live' | 'passive' | 'offline'; reason?: string };
  capabilities: {
    canSpawnSession: boolean;
    canSendInstruction: boolean;
    canApprovePermissions: boolean;
    canStopExecution: boolean;
    limitations: string[];
  };
  activeSessions: number;
  controllableSessions: number;
}

interface SessionItem {
  id: string;
  tool: 'antigravity' | 'hermes' | 'opencode';
  externalId: string;
  title?: string;
  cwd: string;
  status: string;
  parentSessionId?: string;
  model?: string;
  controllable: boolean;
  controlReason?: string;
  lastEventAt: number;
  lastError?: string;
  resultSummary?: string;
  activities: Array<{ id: string; at: number; kind: string; text: string; error?: boolean }>;
}

interface AuditItem {
  at: string;
  actor: string;
  action: string;
  tool?: string;
  sessionId?: string;
  ok: boolean;
  detail?: string;
}

export class VectraPanel {
  readonly el: HTMLElement;
  private open = false;
  private toolsEl: HTMLElement;
  private sessionsEl: HTMLElement;
  private auditEl: HTMLElement;
  private folderSelect: HTMLSelectElement;
  private folderInput: HTMLInputElement;
  private toolSelect: HTMLSelectElement;
  private modelInput: HTMLInputElement;
  private promptInput: HTMLTextAreaElement;
  private feedbackEl: HTMLElement;
  private refreshTimer: number | null = null;

  constructor(private readonly ctx: UiContext) {
    const closeBtn = h('button', {
      class: 'ui-btn vectra-close',
      type: 'button',
      text: '✕',
      on: { click: () => this.hide() },
    });

    const header = h(
      'div',
      { class: 'vectra-header' },
      h('div', { class: 'vectra-title' }, 'VECTRA COMMAND CENTER · Antigravity + Hermes + OpenCode'),
      closeBtn,
    );

    this.toolsEl = h('div', { class: 'vectra-tools' });
    this.feedbackEl = h('div', { class: 'vectra-feedback', hidden: true });

    this.toolSelect = h('select', { class: 'vectra-input' }) as HTMLSelectElement;
    for (const [val, label] of [
      ['antigravity', 'Google Antigravity (agy)'],
      ['hermes', 'Hermes Agent'],
      ['opencode', 'OpenCode'],
    ]) {
      this.toolSelect.append(h('option', { attrs: { value: val }, text: label }));
    }

    this.folderSelect = h('select', {
      class: 'vectra-input',
      on: {
        change: () => {
          if (this.folderSelect.value) this.folderInput.value = this.folderSelect.value;
        },
      },
    }) as HTMLSelectElement;

    this.folderInput = h('input', {
      class: 'vectra-input',
      attrs: { type: 'text', placeholder: 'Project directory (e.g. C:\\Users\\...\\project)' },
    }) as HTMLInputElement;

    this.modelInput = h('input', {
      class: 'vectra-input',
      attrs: { type: 'text', placeholder: 'Optional model override' },
    }) as HTMLInputElement;

    this.promptInput = h('textarea', {
      class: 'vectra-input vectra-textarea',
      attrs: { rows: '3', placeholder: 'Instruction for the agent...' },
    }) as HTMLTextAreaElement;

    const launchBtn = h('button', {
      class: 'ui-btn vectra-primary',
      type: 'button',
      text: 'Launch Agent',
      on: { click: () => void this.launch() },
    });

    const spawnForm = h(
      'section',
      { class: 'vectra-section' },
      h('h3', { class: 'vectra-section-title', text: 'Start Agent Task' }),
      h(
        'div',
        { class: 'vectra-form-grid' },
        this.toolSelect,
        this.folderSelect,
        this.folderInput,
        this.modelInput,
      ),
      this.promptInput,
      h('div', { class: 'vectra-actions' }, launchBtn, this.feedbackEl),
    );

    this.sessionsEl = h('div', { class: 'vectra-sessions' });
    const sessionsSec = h(
      'section',
      { class: 'vectra-section' },
      h('h3', { class: 'vectra-section-title', text: 'Active & Recent Sessions' }),
      this.sessionsEl,
    );

    this.auditEl = h('div', { class: 'vectra-audit' });
    const auditSec = h(
      'section',
      { class: 'vectra-section' },
      h('h3', { class: 'vectra-section-title', text: 'Security Audit Log' }),
      this.auditEl,
    );

    const body = h('div', { class: 'vectra-body' }, this.toolsEl, spawnForm, sessionsSec, auditSec);
    const dialog = h('div', { class: 'vectra-dialog', role: 'dialog', attrs: { 'aria-label': 'Vectra Command Center' } }, header, body);

    this.el = h('div', {
      class: 'vectra-backdrop',
      hidden: true,
      on: {
        click: (e) => {
          if (e.target === this.el) this.hide();
        },
      },
    }, dialog);
  }

  toggle(): void {
    if (this.open) this.hide();
    else this.show();
  }

  show(): void {
    this.open = true;
    this.el.hidden = false;
    void this.loadFolders();
    void this.refresh();
    if (this.refreshTimer === null) {
      this.refreshTimer = window.setInterval(() => {
        if (this.open) void this.refresh();
      }, 4_000);
    }
  }

  hide(): void {
    this.open = false;
    this.el.hidden = true;
    if (this.refreshTimer !== null) {
      window.clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private showFeedback(msg: string, isError = false): void {
    this.feedbackEl.hidden = false;
    this.feedbackEl.textContent = msg;
    this.feedbackEl.classList.toggle('is-error', isError);
  }

  private async loadFolders(): Promise<void> {
    this.folderSelect.innerHTML = '';
    this.folderSelect.append(h('option', { attrs: { value: '' }, text: 'Select recent project...' }));
    const seen = new Set<string>();
    try {
      const res = await fetch('/api/spawn/folders');
      if (res.ok) {
        const data = (await res.json()) as { folders?: Array<{ path: string }> };
        for (const f of data.folders ?? []) {
          if (f.path && !seen.has(f.path)) {
            seen.add(f.path);
            this.folderSelect.append(h('option', { attrs: { value: f.path }, text: f.path }));
          }
        }
      }
    } catch {
      // Optional
    }
  }

  private async launch(): Promise<void> {
    const tool = this.toolSelect.value;
    const cwd = this.folderInput.value.trim();
    const prompt = this.promptInput.value.trim();
    const model = this.modelInput.value.trim();
    if (!cwd || !prompt) {
      this.showFeedback('Project directory and instruction are required.', true);
      return;
    }
    this.showFeedback('Launching agent...');
    try {
      const res = await fetch('/api/integrations/spawn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, cwd, prompt, ...(model ? { model } : {}) }),
      });
      const data = (await res.json()) as { ok?: boolean; sessionId?: string; error?: string };
      if (!res.ok || !data.ok) {
        this.showFeedback(data.error || `HTTP ${res.status}`, true);
        return;
      }
      this.promptInput.value = '';
      this.showFeedback(`Launched ${tool} (${data.sessionId ?? 'ok'})`);
      void this.refresh();
    } catch (err) {
      this.showFeedback(err instanceof Error ? err.message : 'Request failed', true);
    }
  }

  private async sendInstruction(session: SessionItem, text: string): Promise<void> {
    if (!text.trim()) return;
    try {
      const res = await fetch(`/api/integrations/sessions/${encodeURIComponent(session.id)}/instruction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: session.tool, prompt: text.trim() }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        this.showFeedback(data.error || `HTTP ${res.status}`, true);
      } else {
        this.showFeedback(`Instruction sent to ${session.externalId}`);
        void this.refresh();
      }
    } catch (err) {
      this.showFeedback(err instanceof Error ? err.message : 'Failed to send instruction', true);
    }
  }

  private async stopSession(session: SessionItem): Promise<void> {
    try {
      const res = await fetch(`/api/integrations/sessions/${encodeURIComponent(session.id)}/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: session.tool }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        this.showFeedback(data.error || `HTTP ${res.status}`, true);
      } else {
        this.showFeedback(`Stopped ${session.externalId}`);
        void this.refresh();
      }
    } catch (err) {
      this.showFeedback(err instanceof Error ? err.message : 'Failed to stop session', true);
    }
  }

  async refresh(): Promise<void> {
    try {
      const [statusRes, sessRes] = await Promise.all([
        fetch('/api/integrations/status'),
        fetch('/api/integrations/sessions'),
      ]);
      if (statusRes.ok) {
        const st = (await statusRes.json()) as { tools?: ToolSnapshot[]; audit?: AuditItem[] };
        this.renderTools(st.tools ?? []);
        this.renderAudit(st.audit ?? []);
      }
      if (sessRes.ok) {
        const ss = (await sessRes.json()) as { sessions?: SessionItem[] };
        this.renderSessions(ss.sessions ?? []);
      }
    } catch {
      // Ignore transient network errors while polling
    }
  }

  private renderTools(tools: ToolSnapshot[]): void {
    this.toolsEl.innerHTML = '';
    for (const t of tools) {
      const badge = h('span', {
        class: `vectra-badge is-${t.availability.mode}`,
        text: `${t.availability.mode.toUpperCase()} · v${t.installation.version ?? '?'}`,
      });
      const lim = t.capabilities.limitations[0] ?? '';
      this.toolsEl.append(
        h(
          'div',
          { class: 'vectra-tool-card' },
          h('div', { class: 'vectra-tool-head' }, h('strong', { text: t.displayName }), badge),
          h('div', { class: 'vectra-tool-meta', text: `Active: ${t.activeSessions} · Controllable: ${t.controllableSessions}` }),
          lim ? h('div', { class: 'vectra-tool-lim', text: lim }) : '',
        ),
      );
    }
  }

  private renderSessions(sessions: SessionItem[]): void {
    this.sessionsEl.innerHTML = '';
    if (sessions.length === 0) {
      this.sessionsEl.append(h('div', { class: 'vectra-empty', text: 'No recent Antigravity, Hermes, or OpenCode sessions.' }));
      return;
    }
    for (const s of sessions.slice(0, 20)) {
      const instInput = h('input', {
        class: 'vectra-input vectra-inline-input',
        attrs: { type: 'text', placeholder: s.controllable ? 'Follow-up instruction...' : (s.controlReason ?? 'Read-only') },
      }) as HTMLInputElement;
      instInput.disabled = !s.controllable;

      const sendBtn = h('button', {
        class: 'ui-btn',
        type: 'button',
        text: 'Send',
        on: { click: () => void this.sendInstruction(s, instInput.value) },
      }) as HTMLButtonElement;
      sendBtn.disabled = !s.controllable;

      const stopBtn = h('button', {
        class: 'ui-btn vectra-danger',
        type: 'button',
        text: 'Stop',
        on: { click: () => void this.stopSession(s) },
      }) as HTMLButtonElement;
      stopBtn.disabled = !s.controllable || s.status === 'offline' || s.status === 'done';

      const subTag = s.parentSessionId ? ` · subagent of ${s.parentSessionId.slice(0, 8)}` : '';
      const lastAct = s.activities[s.activities.length - 1];
      this.sessionsEl.append(
        h(
          'div',
          { class: 'vectra-session-card' },
          h(
            'div',
            { class: 'vectra-session-head' },
            h('strong', { text: `[${s.tool}] ${s.title || s.externalId.slice(0, 12)}${subTag}` }),
            h('span', { class: `vectra-status is-${s.status}`, text: s.status }),
          ),
          h('div', { class: 'vectra-session-cwd', text: s.cwd }),
          lastAct ? h('div', { class: 'vectra-session-act', text: lastAct.text }) : '',
          s.lastError ? h('div', { class: 'vectra-session-err', text: `Error: ${s.lastError}` }) : '',
          s.resultSummary ? h('div', { class: 'vectra-session-res', text: `Result: ${s.resultSummary}` }) : '',
          h('div', { class: 'vectra-session-ctrl' }, instInput, sendBtn, stopBtn),
        ),
      );
    }
  }

  private renderAudit(items: AuditItem[]): void {
    this.auditEl.innerHTML = '';
    if (items.length === 0) {
      this.auditEl.append(h('div', { class: 'vectra-empty', text: 'No control actions recorded yet.' }));
      return;
    }
    for (const a of items.slice(0, 8)) {
      this.auditEl.append(
        h('div', {
          class: 'vectra-audit-row',
          text: `${a.at.slice(11, 19)} [${a.actor}] ${a.action} ${a.tool ?? ''} ${a.ok ? 'OK' : 'FAIL'} ${a.detail ?? ''}`,
        }),
      );
    }
  }
}
