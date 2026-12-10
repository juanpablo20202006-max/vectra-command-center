import type { AgentInfo } from '../../../shared/types';
import { access } from '../net/access';
import type { UiContext } from './context';
import { h, setHidden } from './dom';

interface IntegrationSessionDto {
  id: string;
  tool: 'antigravity' | 'hermes' | 'opencode';
  externalId: string;
  title?: string;
  cwd: string;
  status: string;
  controllable: boolean;
  controlReason?: string;
  lastError?: string;
  resultSummary?: string;
  activities: Array<{ id: string; at: number; kind: string; text: string; detail?: string; error?: boolean }>;
}

const VECTRA_PROVIDERS = new Set(['antigravity', 'hermes', 'opencode']);

export function isVectraManagedAgent(a: AgentInfo | undefined): boolean {
  if (!a) return false;
  return a.id.startsWith('vectra:') || VECTRA_PROVIDERS.has(a.provider ?? '');
}

/**
 * Mobile-friendly launcher & live chat section inside the Agent Drawer for
 * Superagentes, Civica, Antigravity, Hermes, and OpenCode.
 */
export class VectraChatSection {
  readonly el: HTMLElement;
  private launchBox: HTMLElement;
  private chatBox: HTMLElement;
  private readonlyNotice: HTMLElement;
  private messagesEl: HTMLElement;
  private statusEl: HTMLElement;
  private inputEl: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private stopBtn: HTMLButtonElement;

  private activeAgent?: AgentInfo;
  private activeSession?: IntegrationSessionDto;
  private pollTimer: number | null = null;
  private sending = false;

  constructor(private readonly ctx: UiContext) {
    const startAgyBtn = h('button', {
      class: 'ui-btn vectra-primary vectra-touch-btn',
      type: 'button',
      text: 'Iniciar Antigravity',
      on: { click: () => void this.spawnTool('antigravity') },
    });
    const startHermesBtn = h('button', {
      class: 'ui-btn vectra-touch-btn',
      type: 'button',
      text: 'Iniciar Hermes',
      on: { click: () => void this.spawnTool('hermes') },
    });
    const startOcBtn = h('button', {
      class: 'ui-btn vectra-touch-btn',
      type: 'button',
      text: 'Iniciar OpenCode',
      on: { click: () => void this.spawnTool('opencode') },
    });

    this.launchBox = h(
      'div',
      { class: 'vectra-drawer-launch' },
      h('div', { class: 'vectra-drawer-label', text: 'Iniciar sesión controlable desde Vectra:' }),
      h('div', { class: 'vectra-actions' }, startAgyBtn, startHermesBtn, startOcBtn),
    );

    const fallbackStartBtn = h('button', {
      class: 'ui-btn vectra-primary vectra-touch-btn',
      type: 'button',
      text: 'Iniciar Antigravity controlable',
      on: { click: () => void this.spawnTool('antigravity') },
    });
    this.readonlyNotice = h(
      'div',
      { class: 'vectra-readonly-box', hidden: true },
      h('p', { class: 'vectra-tool-lim', text: 'Esta sesión es externa de solo observación (iniciada fuera de Vectra). Inicia una sesión controlada para chatear desde el celular.' }),
      fallbackStartBtn,
    );

    this.messagesEl = h('div', { class: 'vectra-chat-log' });
    this.statusEl = h('div', { class: 'vectra-feedback', hidden: true });
    this.inputEl = h('textarea', {
      class: 'vectra-input vectra-textarea',
      attrs: { rows: '2', placeholder: 'Escribe una instrucción para Antigravity' },
    }) as HTMLTextAreaElement;

    this.sendBtn = h('button', {
      class: 'ui-btn vectra-primary vectra-touch-btn',
      type: 'button',
      text: 'Enviar instrucción',
      on: { click: () => void this.sendPrompt() },
    }) as HTMLButtonElement;

    this.stopBtn = h('button', {
      class: 'ui-btn vectra-danger vectra-touch-btn',
      type: 'button',
      text: 'Detener',
      on: { click: () => void this.stopCurrent() },
    }) as HTMLButtonElement;

    this.inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void this.sendPrompt();
      }
    });

    this.chatBox = h(
      'div',
      { class: 'vectra-chat-box', hidden: true },
      this.messagesEl,
      this.inputEl,
      h('div', { class: 'vectra-actions' }, this.sendBtn, this.stopBtn),
    );

    this.el = h(
      'section',
      { class: 'ui-sec vectra-drawer-sec', hidden: true },
      h('h3', { class: 'ui-sec__title', text: 'Control Vectra (Móvil / Tailscale)' }),
      this.launchBox,
      this.readonlyNotice,
      this.chatBox,
      this.statusEl,
    );
  }

  render(agent: AgentInfo | undefined): boolean {
    const show = isVectraManagedAgent(agent) && agent?.id !== 'vectra:creative-director';
    setHidden(this.el, !show);
    if (!show || !agent) {
      this.stopPolling();
      this.activeAgent = undefined;
      return false;
    }

    const changed = this.activeAgent?.id !== agent.id;
    this.activeAgent = agent;
    const isGeneral = agent.id === 'vectra:general-director';
    const isHub = agent.id === 'vectra:superagentes-hub' || agent.id === 'vectra:civica-hub';
    setHidden(this.launchBox, !isHub);

    if (changed) {
      this.activeSession = undefined;
      this.setStatus('');
      if (isGeneral) {
        void this.refreshCoordinator();
      } else {
        void this.refreshSession();
      }
    }
    this.startPolling();
    return true;
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = window.setInterval(() => {
      if (this.el.hidden || !this.activeAgent) return;
      if (this.activeAgent.id === 'vectra:general-director') void this.refreshCoordinator();
      else void this.refreshSession();
    }, 1_800);
  }

  private async refreshCoordinator(): Promise<void> {
    try {
      const res = await fetch('/api/vectra/coordinator/state');
      if (!res.ok) return;
      const st = (await res.json()) as {
        messages: Array<{ id: string; role: string; text: string; office?: string; agent?: string }>;
        pendingApprovals: Array<{ id: string; office: string; agent: string; task: string }>;
      };
      setHidden(this.readonlyNotice, true);
      setHidden(this.chatBox, false);
      this.stopBtn.hidden = true;
      this.inputEl.placeholder = 'Escribe una instrucción para Antigravity (Coordinador Central)';
      this.messagesEl.innerHTML = '';
      if (!st.messages.length) {
        this.messagesEl.append(
          h('div', { class: 'vectra-chat-msg is-agent' }, h('div', { class: 'vectra-chat-text', text: 'Dirección General lista. Escribe una instrucción para coordinar Dirección Creativa, Civica o Superagentes.' })),
        );
      }
      for (const m of st.messages.slice(-20)) {
        const cls = m.role === 'user' ? 'is-user' : m.role === 'error' ? 'is-error' : 'is-agent';
        const tag = m.office ? `${m.role} · ${m.office}${m.agent ? ` (${m.agent})` : ''}` : m.role;
        this.messagesEl.append(
          h('div', { class: `vectra-chat-msg ${cls}` }, h('div', { class: 'vectra-chat-who', text: tag }), h('div', { class: 'vectra-chat-text', text: m.text })),
        );
      }
      for (const ap of st.pendingApprovals ?? []) {
        const appBtn = h('button', {
          class: 'ui-btn vectra-primary',
          type: 'button',
          text: 'Aprobar',
          on: { click: () => void this.decideCoordinator(ap.id, 'approve') },
        });
        const rejBtn = h('button', {
          class: 'ui-btn vectra-danger',
          type: 'button',
          text: 'Rechazar',
          on: { click: () => void this.decideCoordinator(ap.id, 'reject') },
        });
        this.messagesEl.append(
          h('div', { class: 'vectra-readonly-box' }, h('div', { class: 'vectra-chat-text', text: `Aprobación requerida (${ap.office} · ${ap.agent}): ${ap.task}` }), h('div', { class: 'vectra-actions' }, appBtn, rejBtn)),
        );
      }
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    } catch {
      // Ignore transient errors
    }
  }

  private async decideCoordinator(id: string, decision: 'approve' | 'reject'): Promise<void> {
    const res = await fetch(`/api/vectra/coordinator/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    const d = (await res.json()) as { ok?: boolean; error?: string };
    this.setStatus(d.ok ? (decision === 'approve' ? 'Delegación aprobada y en ejecución.' : 'Delegación rechazada.') : (d.error || 'Error'), !d.ok);
    void this.refreshCoordinator();
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private setStatus(msg: string, isError = false): void {
    this.statusEl.hidden = !msg;
    this.statusEl.textContent = msg;
    this.statusEl.classList.toggle('is-error', isError);
  }

  private projectPath(): string {
    const a = this.activeAgent;
    if (!a) return '';
    const room = this.ctx.store.snapshot?.rooms.find((r) => r.id === a.roomId);
    return room?.path || '';
  }

  private async spawnTool(tool: 'antigravity' | 'hermes' | 'opencode'): Promise<void> {
    if (access().remote && !access().messages && !access().spawn) {
      this.setStatus('Sin permiso remoto para iniciar agentes (habilita spawn/messages).', true);
      return;
    }
    const cwd = this.projectPath();
    if (!cwd) {
      this.setStatus('No se encontró el directorio del proyecto para esta sala.', true);
      return;
    }
    const label = tool === 'antigravity' ? 'Antigravity' : tool === 'hermes' ? 'Hermes' : 'OpenCode';
    this.setStatus(`Iniciando ${label} controlable...`);
    try {
      const res = await fetch('/api/integrations/spawn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tool,
          cwd,
          prompt: `Sesión iniciada desde Vectra Command Center. Responde "Listo" y espera instrucciones.`,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; sessionId?: string; error?: string };
      if (!res.ok || !data.ok || !data.sessionId) {
        this.setStatus(data.error || `Error HTTP ${res.status}`, true);
        return;
      }
      const newOfficeId = `${tool}:${data.sessionId}`;
      this.setStatus(`${label} iniciado (${data.sessionId}). Cargando chat...`);
      await this.refreshSession(newOfficeId);
      // Select the newly spawned controllable agent in the drawer
      window.setTimeout(() => {
        if (this.ctx.agent(newOfficeId)) {
          this.ctx.select({ type: 'agent', id: newOfficeId }, { focus: false });
        }
      }, 600);
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : 'Error de red', true);
    }
  }

  private async refreshSession(explicitId?: string): Promise<void> {
    const targetId = explicitId || this.activeSession?.id || this.activeAgent?.id;
    if (!targetId) return;
    try {
      const res = await fetch('/api/integrations/sessions');
      if (!res.ok) return;
      const data = (await res.json()) as { sessions?: IntegrationSessionDto[] };
      const list = data.sessions ?? [];
      const found = list.find((s) => s.id === targetId || `${s.tool}:${s.externalId}` === targetId);
      if (found) {
        this.activeSession = found;
        this.renderSession(found);
      } else if (this.activeAgent?.id.startsWith('vectra:')) {
        // Show most recent controllable session in the same project if one exists
        const cwd = this.projectPath().toLowerCase();
        const inRoom = list.find((s) => s.controllable && s.cwd.toLowerCase() === cwd);
        if (inRoom) {
          this.activeSession = inRoom;
          this.renderSession(inRoom);
        } else {
          setHidden(this.chatBox, true);
          setHidden(this.readonlyNotice, true);
        }
      }
    } catch {
      // Ignore transient network errors
    }
  }

  private renderSession(s: IntegrationSessionDto): void {
    const label = s.tool === 'antigravity' ? 'Antigravity' : s.tool === 'hermes' ? 'Hermes' : 'OpenCode';
    this.inputEl.placeholder = `Escribe una instrucción para ${label}`;

    if (!s.controllable) {
      setHidden(this.chatBox, true);
      setHidden(this.readonlyNotice, false);
      return;
    }

    setHidden(this.readonlyNotice, true);
    setHidden(this.chatBox, false);
    this.stopBtn.disabled = s.status === 'offline' || s.status === 'done';

    this.messagesEl.innerHTML = '';
    for (const a of s.activities.slice(-16)) {
      const roleCls = a.kind === 'prompt' ? 'is-user' : a.error ? 'is-error' : 'is-agent';
      const who = a.kind === 'prompt' ? 'Tú' : a.error ? 'Error' : label;
      const body = a.detail || a.text;
      this.messagesEl.append(
        h(
          'div',
          { class: `vectra-chat-msg ${roleCls}` },
          h('div', { class: 'vectra-chat-who', text: `${who} · ${s.status}` }),
          h('div', { class: 'vectra-chat-text', text: body }),
        ),
      );
    }
    if (s.resultSummary && !s.activities.some((a) => (a.detail || a.text) === s.resultSummary)) {
      this.messagesEl.append(
        h(
          'div',
          { class: 'vectra-chat-msg is-agent' },
          h('div', { class: 'vectra-chat-who', text: `${label} (respuesta)` }),
          h('div', { class: 'vectra-chat-text', text: s.resultSummary }),
        ),
      );
    }
    if (s.lastError) {
      this.messagesEl.append(
        h('div', { class: 'vectra-chat-msg is-error' }, h('div', { class: 'vectra-chat-text', text: s.lastError })),
      );
    }
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private async sendPrompt(): Promise<void> {
    if (this.sending) return;
    const text = this.inputEl.value.trim();
    if (!text) return;

    if (this.activeAgent?.id === 'vectra:general-director') {
      this.sending = true;
      this.sendBtn.disabled = true;
      this.setStatus('Coordinando instrucción con Antigravity...');
      try {
        const res = await fetch('/api/vectra/coordinator/message', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        const data = (await res.json()) as { ok?: boolean; error?: string };
        if (!res.ok || !data.ok) {
          this.setStatus(data.error || `Error HTTP ${res.status}`, true);
        } else {
          this.inputEl.value = '';
          this.setStatus('Instrucción procesada por Dirección General.');
          await this.refreshCoordinator();
        }
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Error de red', true);
      } finally {
        this.sending = false;
        this.sendBtn.disabled = false;
      }
      return;
    }

    if (!this.activeSession) return;
    this.sending = true;
    this.sendBtn.disabled = true;
    this.setStatus('Enviando instrucción...');
    try {
      const res = await fetch(`/api/integrations/sessions/${encodeURIComponent(this.activeSession.id)}/instruction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: this.activeSession.tool, prompt: text }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        this.setStatus(data.error || `Error HTTP ${res.status}`, true);
      } else {
        this.inputEl.value = '';
        this.setStatus(`Instrucción entregada a ${this.activeSession.tool}. Esperando respuesta...`);
        await this.refreshSession(this.activeSession.id);
      }
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : 'Error de red', true);
    } finally {
      this.sending = false;
      this.sendBtn.disabled = false;
    }
  }

  private async stopCurrent(): Promise<void> {
    if (!this.activeSession) return;
    const res = await fetch(`/api/integrations/sessions/${encodeURIComponent(this.activeSession.id)}/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: this.activeSession.tool }),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    this.setStatus(data.ok ? 'Sesión detenida.' : (data.error || 'No se pudo detener'), !data.ok);
    if (data.ok) await this.refreshSession(this.activeSession.id);
  }
}
