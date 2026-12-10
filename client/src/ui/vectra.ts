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

interface ProjectItem {
  id: string;
  name: string;
  path: string;
  gitRemote?: string;
  branch?: string;
  stack?: string;
  source: string;
}

interface VideoEngineStatus {
  zipExists: boolean;
  installed: boolean;
  installDir: string;
  pythonOk: boolean;
  ffmpegOk: boolean;
  chromeOk: boolean;
  playwrightOk: boolean;
  elevenLabsConfigured?: boolean;
  elevenLabsSource?: string;
  missing: string[];
}

interface ProductionItem {
  id: string;
  title: string;
  idea: string;
  projectId: string;
  workDir: string;
  stage: string;
  currentStep?: string;
  version: number;
  concept?: {
    objective: string;
    audience: string;
    keyMessage: string;
    approxDurationSec: number;
    voiceScript: string;
  };
  tasks: Array<{ label: string; tool: string; status: string; error?: string }>;
  artifacts: string[];
  review?: { passed: boolean; findings: string[]; improvements: string[] };
  approvalNote?: string;
}

type VectraTab = 'coordinator' | 'agents' | 'projects' | 'creative';

export class VectraPanel {
  readonly el: HTMLElement;
  private open = false;
  private activeTab: VectraTab = 'agents';
  private tabBtns = new Map<VectraTab, HTMLButtonElement>();
  private tabViews = new Map<VectraTab, HTMLElement>();

  private toolsEl: HTMLElement;
  private sessionsEl: HTMLElement;
  private auditEl: HTMLElement;
  private folderSelect: HTMLSelectElement;
  private folderInput: HTMLInputElement;
  private toolSelect: HTMLSelectElement;
  private modelInput: HTMLInputElement;
  private promptInput: HTMLTextAreaElement;
  private feedbackEl: HTMLElement;

  private projectsEl: HTMLElement;
  private regNameInput: HTMLInputElement;
  private regPathInput: HTMLInputElement;

  private engineStatusEl: HTMLElement;
  private creativeProjectSelect: HTMLSelectElement;
  private creativeTitleInput: HTMLInputElement;
  private creativeIdeaInput: HTMLTextAreaElement;
  private creativeDelegateSelect: HTMLSelectElement;
  private productionsEl: HTMLElement;
  private proposalsEl: HTMLElement;
  private coordLogEl: HTMLElement;
  private coordInput: HTMLTextAreaElement;
  private coordSendBtn: HTMLButtonElement;
  private systemBarEl: HTMLElement;
  private refreshTimer: number | null = null;

  constructor(_ctx: UiContext) {
    const closeBtn = h('button', {
      class: 'ui-btn vectra-close',
      type: 'button',
      text: '✕',
      on: { click: () => this.hide() },
    });

    const header = h(
      'div',
      { class: 'vectra-header' },
      h('div', { class: 'vectra-title' }, 'VECTRA COMMAND CENTER'),
      closeBtn,
    );

    const tabsBar = h('div', { class: 'vectra-tabs' });
    for (const [key, label] of [
      ['coordinator', 'Dirección General'],
      ['agents', 'Agentes'],
      ['projects', 'Proyectos'],
      ['creative', 'Dirección Creativa'],
    ] as const) {
      const btn = h('button', {
        class: `ui-btn vectra-tab${key === 'coordinator' ? ' is-active' : ''}`,
        type: 'button',
        text: label,
        on: { click: () => this.switchTab(key) },
      }) as HTMLButtonElement;
      this.tabBtns.set(key, btn);
      tabsBar.append(btn);
    }
    this.activeTab = 'coordinator';

    // --- TAB 0: COORDINATOR (DIRECCIÓN GENERAL) ---
    this.coordLogEl = h('div', { class: 'vectra-chat-log' });
    this.coordInput = h('textarea', {
      class: 'vectra-input vectra-textarea',
      attrs: { rows: '3', placeholder: 'Ej: "Necesito 5 conceptos de video para NeoPOS" o "Corrige autenticación de Civica"' },
    }) as HTMLTextAreaElement;
    this.coordSendBtn = h('button', {
      class: 'ui-btn vectra-primary vectra-touch-btn',
      type: 'button',
      text: 'Enviar a Dirección General',
      on: { click: () => void this.sendCoordinator() },
    }) as HTMLButtonElement;
    const coordView = h(
      'div',
      { class: 'vectra-view' },
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Chat Principal · Antigravity Coordinador Central' }), this.coordLogEl, this.coordInput, h('div', { class: 'vectra-actions' }, this.coordSendBtn)),
    );
    this.tabViews.set('coordinator', coordView);

    this.feedbackEl = h('div', { class: 'vectra-feedback', hidden: true });
    this.systemBarEl = h('div', { class: 'vectra-tool-card' });

    // --- TAB 1: AGENTS ---
    this.toolsEl = h('div', { class: 'vectra-tools' });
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
      attrs: { type: 'text', placeholder: 'Directorio del proyecto (ej. C:\\Users\\...\\civica)' },
    }) as HTMLInputElement;

    this.modelInput = h('input', {
      class: 'vectra-input',
      attrs: { type: 'text', placeholder: 'Modelo opcional' },
    }) as HTMLInputElement;

    this.promptInput = h('textarea', {
      class: 'vectra-input vectra-textarea',
      attrs: { rows: '3', placeholder: 'Instrucción para el agente...' },
    }) as HTMLTextAreaElement;

    const launchBtn = h('button', {
      class: 'ui-btn vectra-primary',
      type: 'button',
      text: 'Iniciar agente',
      on: { click: () => void this.launch() },
    });

    const spawnForm = h(
      'section',
      { class: 'vectra-section' },
      h('h3', { class: 'vectra-section-title', text: 'Iniciar tarea en proyecto' }),
      h(
        'div',
        { class: 'vectra-form-grid' },
        this.toolSelect,
        this.folderSelect,
        this.folderInput,
        this.modelInput,
      ),
      this.promptInput,
      h('div', { class: 'vectra-actions' }, launchBtn),
    );

    this.sessionsEl = h('div', { class: 'vectra-sessions' });
    this.auditEl = h('div', { class: 'vectra-audit' });

    const agentsView = h(
      'div',
      { class: 'vectra-view', hidden: true },
      this.toolsEl,
      spawnForm,
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Sesiones activas y recientes' }), this.sessionsEl),
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Auditoría de seguridad' }), this.auditEl),
    );
    this.tabViews.set('agents', agentsView);

    // --- TAB 2: PROJECTS ---
    this.projectsEl = h('div', { class: 'vectra-sessions' });
    this.regNameInput = h('input', {
      class: 'vectra-input',
      attrs: { type: 'text', placeholder: 'Nombre del proyecto' },
    }) as HTMLInputElement;
    this.regPathInput = h('input', {
      class: 'vectra-input',
      attrs: { type: 'text', placeholder: 'Ruta absoluta (ej. C:\\Users\\JUAN PABLO\\mi-repo)' },
    }) as HTMLInputElement;
    const regBtn = h('button', {
      class: 'ui-btn vectra-primary',
      type: 'button',
      text: 'Registrar proyecto',
      on: { click: () => void this.registerProject() },
    });

    const projectsView = h(
      'div',
      { class: 'vectra-view', hidden: true },
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Proyectos registrados' }), this.projectsEl),
      h(
        'section',
        { class: 'vectra-section' },
        h('h3', { class: 'vectra-section-title', text: 'Registrar nuevo proyecto' }),
        h('div', { class: 'vectra-form-grid' }, this.regNameInput, this.regPathInput),
        h('div', { class: 'vectra-actions' }, regBtn),
      ),
    );
    this.tabViews.set('projects', projectsView);

    // --- TAB 3: CREATIVE DIRECTION ---
    this.engineStatusEl = h('div', { class: 'vectra-tool-card' });
    this.creativeProjectSelect = h('select', { class: 'vectra-input' }) as HTMLSelectElement;
    this.creativeTitleInput = h('input', {
      class: 'vectra-input',
      attrs: { type: 'text', placeholder: 'Título corto (opcional)' },
    }) as HTMLInputElement;
    this.creativeDelegateSelect = h('select', { class: 'vectra-input' }) as HTMLSelectElement;
    for (const [val, label] of [
      ['', 'Solo motor de video (sin agente)'],
      ['antigravity', 'Delegar escena a Antigravity'],
      ['opencode', 'Delegar escena a OpenCode'],
      ['hermes', 'Delegar escena a Hermes'],
    ]) {
      this.creativeDelegateSelect.append(h('option', { attrs: { value: val }, text: label }));
    }
    this.creativeIdeaInput = h('textarea', {
      class: 'vectra-input vectra-textarea',
      attrs: { rows: '3', placeholder: 'Idea o brief: ej. "Necesito un video promocional para una empresa de software"' },
    }) as HTMLTextAreaElement;

    const briefBtn = h('button', {
      class: 'ui-btn vectra-primary',
      type: 'button',
      text: 'Crear brief y conceptualizar',
      on: { click: () => void this.createAndConceptualize() },
    });

    this.productionsEl = h('div', { class: 'vectra-sessions' });
    this.proposalsEl = h('div', { class: 'vectra-sessions' });

    const creativeView = h(
      'div',
      { class: 'vectra-view', hidden: true },
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Motor audiovisual (videos-explicativos-claude.zip)' }), this.engineStatusEl),
      h(
        'section',
        { class: 'vectra-section' },
        h('h3', { class: 'vectra-section-title', text: 'Etapa 1 · Nuevo brief creativo' }),
        h('div', { class: 'vectra-form-grid' }, this.creativeProjectSelect, this.creativeTitleInput, this.creativeDelegateSelect),
        this.creativeIdeaInput,
        h('div', { class: 'vectra-actions' }, briefBtn),
      ),
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Propuestas creativas (Reels / TikTok / Guiones)' }), this.proposalsEl),
      h('section', { class: 'vectra-section' }, h('h3', { class: 'vectra-section-title', text: 'Producciones y aprobaciones' }), this.productionsEl),
    );
    this.tabViews.set('creative', creativeView);

    const body = h('div', { class: 'vectra-body' }, this.systemBarEl, this.feedbackEl, coordView, agentsView, projectsView, creativeView);
    const dialog = h(
      'div',
      { class: 'vectra-dialog', role: 'dialog', attrs: { 'aria-label': 'Vectra Command Center' } },
      header,
      tabsBar,
      body,
    );

    this.el = h(
      'div',
      {
        class: 'vectra-backdrop',
        hidden: true,
        on: {
          click: (e) => {
            if (e.target === this.el) this.hide();
          },
        },
      },
      dialog,
    );
  }

  private switchTab(tab: VectraTab): void {
    this.activeTab = tab;
    for (const [k, btn] of this.tabBtns.entries()) btn.classList.toggle('is-active', k === tab);
    for (const [k, view] of this.tabViews.entries()) view.hidden = k !== tab;
  }

  toggle(): void {
    if (this.open) this.hide();
    else this.show();
  }

  show(): void {
    this.open = true;
    this.el.hidden = false;
    void this.refresh();
    if (this.refreshTimer === null) {
      this.refreshTimer = window.setInterval(() => {
        if (this.open) void this.refresh();
      }, 4_500);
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
    this.feedbackEl.scrollIntoView?.({ block: 'nearest' });
  }

  private async launch(): Promise<void> {
    const tool = this.toolSelect.value;
    const cwd = this.folderInput.value.trim();
    const prompt = this.promptInput.value.trim();
    const model = this.modelInput.value.trim();
    if (!cwd || !prompt) {
      this.showFeedback('Selecciona un directorio de proyecto y escribe una instrucción.', true);
      return;
    }
    this.showFeedback('Iniciando agente...');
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
      this.showFeedback(`Agente iniciado: ${tool} (${data.sessionId ?? 'ok'})`);
      void this.refresh();
    } catch (err) {
      this.showFeedback(err instanceof Error ? err.message : 'Error de red', true);
    }
  }

  private async registerProject(): Promise<void> {
    const name = this.regNameInput.value.trim();
    const path = this.regPathInput.value.trim();
    if (!path) {
      this.showFeedback('Ingresa la ruta absoluta del proyecto.', true);
      return;
    }
    const res = await fetch('/api/vectra/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, path }),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    if (!res.ok || !data.ok) {
      this.showFeedback(data.error || 'No se pudo registrar el proyecto', true);
      return;
    }
    this.regNameInput.value = '';
    this.regPathInput.value = '';
    this.showFeedback('Proyecto registrado correctamente.');
    void this.refresh();
  }

  private async createAndConceptualize(): Promise<void> {
    const idea = this.creativeIdeaInput.value.trim();
    const projectId = this.creativeProjectSelect.value;
    const title = this.creativeTitleInput.value.trim();
    if (!idea) {
      this.showFeedback('Escribe una idea o brief creativo.', true);
      return;
    }
    const res1 = await fetch('/api/vectra/creative/brief', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idea, projectId, ...(title ? { title } : {}) }),
    });
    const d1 = (await res1.json()) as { ok?: boolean; production?: ProductionItem; error?: string };
    if (!res1.ok || !d1.ok || !d1.production) {
      this.showFeedback(d1.error || 'Error creando brief', true);
      return;
    }
    await fetch(`/api/vectra/creative/${encodeURIComponent(d1.production.id)}/conceptualize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    this.creativeIdeaInput.value = '';
    this.creativeTitleInput.value = '';
    this.showFeedback(`Brief conceptualizado: ${d1.production.title}`);
    void this.refresh();
  }

  private async sendInstruction(session: SessionItem, text: string): Promise<void> {
    if (!text.trim()) return;
    const res = await fetch(`/api/integrations/sessions/${encodeURIComponent(session.id)}/instruction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: session.tool, prompt: text.trim() }),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    this.showFeedback(data.ok ? `Instrucción enviada a ${session.externalId}` : (data.error || `HTTP ${res.status}`), !data.ok);
    if (data.ok) void this.refresh();
  }

  private async stopSession(session: SessionItem): Promise<void> {
    const res = await fetch(`/api/integrations/sessions/${encodeURIComponent(session.id)}/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: session.tool }),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    this.showFeedback(data.ok ? `Sesión detenida: ${session.externalId}` : (data.error || `HTTP ${res.status}`), !data.ok);
    if (data.ok) void this.refresh();
  }

  async refresh(): Promise<void> {
    try {
      const [statusRes, sessRes, projRes, engRes, prodRes, sysRes, coordRes] = await Promise.all([
        fetch('/api/integrations/status'),
        fetch('/api/integrations/sessions'),
        fetch('/api/vectra/projects'),
        fetch('/api/vectra/video-engine/status'),
        fetch('/api/vectra/creative/productions'),
        fetch('/api/vectra/system/status'),
        fetch('/api/vectra/coordinator/state'),
      ]);
      if (coordRes.ok) {
        const cs = (await coordRes.json()) as {
          messages: Array<{ role: string; text: string; office?: string; agent?: string }>;
          delegations?: Array<{ id: string; office: string; agent: string; status: string; stageLabel?: string; task: string }>;
          pendingApprovals: Array<{ id: string; office: string; agent: string; task: string }>;
          proposals?: Array<{ id: string; title: string; format: string; hook: string; status: string }>;
        };
        this.renderCoordinator(cs);
        this.renderProposals(cs.proposals ?? []);
      }
      if (sysRes.ok) {
        const sys = (await sysRes.json()) as { mode: string; pid: number; uptimeSec: number; tailscaleIp?: string; remotePort?: number };
        this.renderSystemBar(sys);
      }
      if (statusRes.ok) {
        const st = (await statusRes.json()) as { tools?: ToolSnapshot[]; audit?: AuditItem[] };
        this.renderTools(st.tools ?? []);
        this.renderAudit(st.audit ?? []);
      }
      if (sessRes.ok) {
        const ss = (await sessRes.json()) as { sessions?: SessionItem[] };
        this.renderSessions(ss.sessions ?? []);
      }
      if (projRes.ok) {
        const pr = (await projRes.json()) as { projects?: ProjectItem[] };
        this.renderProjects(pr.projects ?? []);
      }
      if (engRes.ok) {
        this.renderVideoEngine((await engRes.json()) as VideoEngineStatus);
      }
      if (prodRes.ok) {
        const pd = (await prodRes.json()) as { productions?: ProductionItem[] };
        this.renderProductions(pd.productions ?? []);
      }
    } catch {
      // Ignore transient polling errors
    }
  }

  private async sendCoordinator(): Promise<void> {
    const text = this.coordInput.value.trim();
    if (!text) return;
    this.coordSendBtn.disabled = true;
    this.showFeedback('Coordinando instrucción con Antigravity...');
    try {
      const res = await fetch('/api/vectra/coordinator/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const raw = await res.text();
      let d: { ok?: boolean; error?: string } = {};
      try {
        d = JSON.parse(raw) as { ok?: boolean; error?: string };
      } catch {
        d = { ok: false, error: raw.trim() || `Error HTTP ${res.status}` };
      }
      if (!res.ok || !d.ok) {
        this.showFeedback(d.error || `HTTP ${res.status}`, true);
      } else {
        this.coordInput.value = '';
        this.showFeedback('Instrucción coordinada.');
        void this.refresh();
      }
    } finally {
      this.coordSendBtn.disabled = false;
    }
  }

  private renderCoordinator(cs: {
    messages: Array<{ role: string; text: string; office?: string; agent?: string }>;
    delegations?: Array<{ id: string; office: string; agent: string; status: string; stageLabel?: string; task: string }>;
    pendingApprovals: Array<{ id: string; office: string; agent: string; task: string }>;
  }): void {
    this.coordLogEl.innerHTML = '';
    for (const d of (cs.delegations ?? []).slice(0, 4)) {
      const badgeCls = d.status === 'done' ? 'is-live' : d.status === 'error' ? 'is-offline' : 'is-passive';
      this.coordLogEl.append(
        h(
          'div',
          { class: 'vectra-tool-card' },
          h('div', { class: 'vectra-tool-head' }, h('strong', { text: `${d.office} · ${d.agent}` }), h('span', { class: `vectra-badge ${badgeCls}`, text: d.stageLabel || d.status })),
          h('div', { class: 'vectra-tool-meta', text: d.task.slice(0, 120) }),
        ),
      );
    }
    for (const m of cs.messages.slice(-20)) {
      const cls = m.role === 'user' ? 'is-user' : m.role === 'error' ? 'is-error' : 'is-agent';
      const tag = m.office ? `${m.role} · ${m.office}${m.agent ? ` (${m.agent})` : ''}` : m.role;
      this.coordLogEl.append(
        h('div', { class: `vectra-chat-msg ${cls}` }, h('div', { class: 'vectra-chat-who', text: tag }), h('div', { class: 'vectra-chat-text', text: m.text })),
      );
    }
    for (const ap of cs.pendingApprovals ?? []) {
      const appBtn = h('button', {
        class: 'ui-btn vectra-primary',
        type: 'button',
        text: 'Aprobar',
        on: {
          click: async () => {
            await fetch(`/api/vectra/coordinator/approvals/${encodeURIComponent(ap.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) });
            void this.refresh();
          },
        },
      });
      const rejBtn = h('button', {
        class: 'ui-btn vectra-danger',
        type: 'button',
        text: 'Rechazar',
        on: {
          click: async () => {
            await fetch(`/api/vectra/coordinator/approvals/${encodeURIComponent(ap.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'reject' }) });
            void this.refresh();
          },
        },
      });
      this.coordLogEl.append(
        h('div', { class: 'vectra-readonly-box' }, h('div', { class: 'vectra-chat-text', text: `Aprobación requerida (${ap.office} · ${ap.agent}): ${ap.task}` }), h('div', { class: 'vectra-actions' }, appBtn, rejBtn)),
      );
    }
    this.coordLogEl.scrollTop = this.coordLogEl.scrollHeight;
  }

  private renderProposals(items: Array<{ id: string; title: string; format: string; hook: string; status: string }>): void {
    this.proposalsEl.innerHTML = '';
    if (!items.length) {
      this.proposalsEl.append(h('div', { class: 'vectra-empty', text: 'Aún no hay propuestas creativas guardadas.' }));
      return;
    }
    for (const pr of items.slice(0, 12)) {
      const promoteBtn = h('button', {
        class: 'ui-btn vectra-primary',
        type: 'button',
        text: pr.status === 'in_production' ? 'En producción' : 'Pasar a Producción',
        on: {
          click: async () => {
            const r = await fetch(`/api/vectra/creative/proposals/${encodeURIComponent(pr.id)}/produce`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            const d = (await r.json()) as { ok?: boolean; error?: string };
            this.showFeedback(d.ok ? `Propuesta enviada a producción: ${pr.title}` : (d.error || 'Error'), !d.ok);
            void this.refresh();
          },
        },
      }) as HTMLButtonElement;
      promoteBtn.disabled = pr.status === 'in_production';
      this.proposalsEl.append(
        h('div', { class: 'vectra-session-card' }, h('div', { class: 'vectra-session-head' }, h('strong', { text: `[${pr.format.toUpperCase()}] ${pr.title}` }), h('span', { class: 'vectra-status is-working', text: pr.status })), h('div', { class: 'vectra-session-act', text: `Hook: ${pr.hook}` }), h('div', { class: 'vectra-actions' }, promoteBtn)),
      );
    }
  }

  private renderSystemBar(sys: { mode: string; pid: number; uptimeSec: number; tailscaleIp?: string; remotePort?: number }): void {
    this.systemBarEl.innerHTML = '';
    const restartBtn = h('button', {
      class: 'ui-btn vectra-danger',
      type: 'button',
      text: 'Reiniciar Vectra',
      on: { click: () => void this.restartSystem() },
    });
    const tsText = sys.tailscaleIp && sys.remotePort ? ` · Tailscale: https://${sys.tailscaleIp}:${sys.remotePort}` : '';
    this.systemBarEl.append(
      h(
        'div',
        { class: 'vectra-tool-head' },
        h('span', { text: `Entorno: ${sys.mode.toUpperCase()} · PID ${sys.pid} · Activo ${sys.uptimeSec}s${tsText}` }),
        restartBtn,
      ),
    );
  }

  private async restartSystem(): Promise<void> {
    if (!window.confirm('¿Reiniciar Vectra Command Center de forma segura?')) return;
    this.showFeedback('Reiniciando Vectra Command Center...');
    try {
      const res = await fetch('/api/vectra/system/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) {
        const d = (await res.json()) as { error?: string };
        this.showFeedback(d.error || `HTTP ${res.status}`, true);
        return;
      }
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1_000));
        try {
          const ping = await fetch('/api/vectra/system/status');
          if (ping.ok) {
            this.showFeedback('Vectra Command Center reiniciado y disponible.');
            void this.refresh();
            return;
          }
        } catch {
          // Still restarting
        }
      }
      this.showFeedback('Reinicio en curso; recarga la página en unos segundos.');
    } catch (err) {
      this.showFeedback(err instanceof Error ? err.message : 'Error al reiniciar', true);
    }
  }

  private renderProjects(projects: ProjectItem[]): void {
    const prevFolder = this.folderSelect.value;
    this.folderSelect.innerHTML = '';
    this.folderSelect.append(h('option', { attrs: { value: '' }, text: 'Seleccionar proyecto...' }));
    this.creativeProjectSelect.innerHTML = '';
    this.projectsEl.innerHTML = '';

    for (const p of projects) {
      this.folderSelect.append(h('option', { attrs: { value: p.path }, text: `${p.name} (${p.path})` }));
      this.creativeProjectSelect.append(h('option', { attrs: { value: p.id }, text: p.name }));

      const useBtn = h('button', {
        class: 'ui-btn',
        type: 'button',
        text: 'Usar en Agentes',
        on: {
          click: () => {
            this.folderInput.value = p.path;
            this.switchTab('agents');
          },
        },
      });
      this.projectsEl.append(
        h(
          'div',
          { class: 'vectra-session-card' },
          h('div', { class: 'vectra-session-head' }, h('strong', { text: p.name }), h('span', { class: 'vectra-badge is-live', text: p.source })),
          h('div', { class: 'vectra-session-cwd', text: p.path }),
          p.gitRemote ? h('div', { class: 'vectra-session-act', text: `Git: ${p.gitRemote} (${p.branch ?? 'main'})` }) : '',
          p.stack ? h('div', { class: 'vectra-session-res', text: p.stack }) : '',
          h('div', { class: 'vectra-actions' }, useBtn),
        ),
      );
    }
    if (prevFolder) this.folderSelect.value = prevFolder;
  }

  private renderVideoEngine(st: VideoEngineStatus): void {
    this.engineStatusEl.innerHTML = '';
    const installBtn = h('button', {
      class: 'ui-btn',
      type: 'button',
      text: st.installed ? 'Motor extraído' : 'Instalar desde ZIP',
      on: {
        click: async () => {
          const r = await fetch('/api/vectra/video-engine/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          const d = (await r.json()) as { ok?: boolean; error?: string };
          this.showFeedback(d.ok ? 'Motor de video instalado desde el ZIP.' : (d.error || 'Error instalando ZIP'), !d.ok);
          void this.refresh();
        },
      },
    }) as HTMLButtonElement;
    installBtn.disabled = st.installed;

    this.engineStatusEl.append(
      h('div', { class: 'vectra-tool-head' }, h('strong', { text: 'videos-explicativos-claude' }), h('span', { class: `vectra-badge ${st.installed ? 'is-live' : 'is-passive'}`, text: st.installed ? 'LISTO' : 'ZIP DISPONIBLE' })),
      h('div', { class: 'vectra-tool-meta', text: `Python: ${st.pythonOk ? 'OK' : 'No'} · FFmpeg: ${st.ffmpegOk ? 'OK' : 'No'} · Chrome: ${st.chromeOk ? 'OK' : 'No'} · Playwright: ${st.playwrightOk ? 'OK' : 'No'} · ElevenLabs: ${st.elevenLabsConfigured ? `OK (${st.elevenLabsSource})` : 'No configurado'}` }),
      st.missing.length ? h('div', { class: 'vectra-tool-lim', text: `Faltantes: ${st.missing.join(', ')}` }) : '',
      h('div', { class: 'vectra-actions' }, installBtn),
    );
  }

  private renderProductions(items: ProductionItem[]): void {
    this.productionsEl.innerHTML = '';
    if (!items.length) {
      this.productionsEl.append(h('div', { class: 'vectra-empty', text: 'Aún no hay producciones creadas.' }));
      return;
    }
    for (const p of items) {
      const produceBtn = h('button', {
        class: 'ui-btn',
        type: 'button',
        text: 'Producir',
        on: {
          click: async () => {
            const delegateTo = this.creativeDelegateSelect.value || undefined;
            const r = await fetch(`/api/vectra/creative/${encodeURIComponent(p.id)}/produce`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ delegateTo }),
            });
            const d = (await r.json()) as { ok?: boolean; error?: string };
            this.showFeedback(d.ok ? `Producción iniciada: ${p.title}` : (d.error || 'Error produciendo'), !d.ok);
            void this.refresh();
          },
        },
      });
      const evalBtn = h('button', {
        class: 'ui-btn',
        type: 'button',
        text: 'Evaluar',
        on: {
          click: async () => {
            this.showFeedback(`Evaluando entregables de "${p.title}"...`);
            const r = await fetch(`/api/vectra/creative/${encodeURIComponent(p.id)}/evaluate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            });
            const d = (await r.json()) as { ok?: boolean; error?: string };
            this.showFeedback(d.ok ? `Evaluación completada: ${p.title}` : (d.error || 'Error evaluando'), !d.ok);
            void this.refresh();
          },
        },
      });
      const approveBtn = h('button', {
        class: 'ui-btn vectra-primary',
        type: 'button',
        text: 'Aprobar',
        on: {
          click: async () => {
            this.showFeedback(`Aprobando "${p.title}"...`);
            const r = await fetch(`/api/vectra/creative/${encodeURIComponent(p.id)}/decide`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ decision: 'approve' }),
            });
            const d = (await r.json()) as { ok?: boolean; error?: string };
            this.showFeedback(d.ok ? `Producción aprobada: ${p.title}` : (d.error || 'Error al aprobar'), !d.ok);
            void this.refresh();
          },
        },
      });
      const changesBtn = h('button', {
        class: 'ui-btn vectra-danger',
        type: 'button',
        text: 'Pedir cambios',
        on: {
          click: async () => {
            this.showFeedback(`Solicitando cambios en "${p.title}"...`);
            const r = await fetch(`/api/vectra/creative/${encodeURIComponent(p.id)}/decide`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ decision: 'changes', note: 'Ajustar ritmo o visuales' }),
            });
            const d = (await r.json()) as { ok?: boolean; error?: string };
            this.showFeedback(d.ok ? `Cambios solicitados para ${p.title}` : (d.error || 'Error solicitando cambios'), !d.ok);
            void this.refresh();
          },
        },
      });

      const fullBtn = h('button', {
        class: 'ui-btn vectra-primary',
        type: 'button',
        text: 'Generar Video (ElevenLabs + Render)',
        on: {
          click: async () => {
            this.showFeedback(`Iniciando ElevenLabs + Render para "${p.title}"...`);
            const delegateTo = this.creativeDelegateSelect.value || undefined;
            const r = await fetch(`/api/vectra/creative/${encodeURIComponent(p.id)}/full-produce`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ quality: 'previa', delegateTo }),
            });
            const d = (await r.json()) as { ok?: boolean; error?: string };
            this.showFeedback(
              d.ok
                ? `Render en curso en Dirección Creativa para "${p.title}". El personaje pasó a TRABAJANDO.`
                : (d.error || 'Error iniciando producción audiovisual'),
              !d.ok,
            );
            void this.refresh();
          },
        },
      });
      const mp4 = p.artifacts.find((a) => /\.mp4$/i.test(a));
      const mp4Name = mp4 ? mp4.split(/[\\/]/).pop() : undefined;
      const previewLink = mp4Name
        ? h('a', {
            class: 'ui-btn',
            attrs: { href: `/api/vectra/creative/${encodeURIComponent(p.id)}/artifact/${encodeURIComponent(mp4Name)}`, target: '_blank' },
            text: `Ver ${mp4Name}`,
          })
        : '';

      this.productionsEl.append(
        h(
          'div',
          { class: 'vectra-session-card' },
          h('div', { class: 'vectra-session-head' }, h('strong', { text: `${p.title} (v${p.version})` }), h('span', { class: 'vectra-status is-working', text: p.stage })),
          h('div', { class: 'vectra-session-cwd', text: `Proyecto: ${p.projectId} · Carpeta: ${p.workDir}` }),
          p.currentStep ? h('div', { class: 'vectra-session-act', text: `Estado: ${p.currentStep}` }) : '',
          p.concept ? h('div', { class: 'vectra-session-act', text: `Guion (${p.concept.approxDurationSec}s): ${p.concept.voiceScript.slice(0, 140)}...` }) : '',
          p.review ? h('div', { class: 'vectra-session-res', text: `Revisión: ${p.review.findings.join(' | ')}` }) : '',
          h('div', { class: 'vectra-actions' }, fullBtn, produceBtn, evalBtn, approveBtn, changesBtn, previewLink),
        ),
      );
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
          h('div', { class: 'vectra-tool-meta', text: `Activas: ${t.activeSessions} · Controlables: ${t.controllableSessions}` }),
          lim ? h('div', { class: 'vectra-tool-lim', text: lim }) : '',
        ),
      );
    }
  }

  private renderSessions(sessions: SessionItem[]): void {
    this.sessionsEl.innerHTML = '';
    if (sessions.length === 0) {
      this.sessionsEl.append(h('div', { class: 'vectra-empty', text: 'Sin sesiones recientes de Antigravity, Hermes u OpenCode.' }));
      return;
    }
    for (const s of sessions.slice(0, 20)) {
      const instInput = h('input', {
        class: 'vectra-input vectra-inline-input',
        attrs: { type: 'text', placeholder: s.controllable ? 'Instrucción adicional...' : (s.controlReason ?? 'Solo lectura') },
      }) as HTMLInputElement;
      instInput.disabled = !s.controllable;

      const sendBtn = h('button', {
        class: 'ui-btn',
        type: 'button',
        text: 'Enviar',
        on: { click: () => void this.sendInstruction(s, instInput.value) },
      }) as HTMLButtonElement;
      sendBtn.disabled = !s.controllable;

      const stopBtn = h('button', {
        class: 'ui-btn vectra-danger',
        type: 'button',
        text: 'Detener',
        on: { click: () => void this.stopSession(s) },
      }) as HTMLButtonElement;
      stopBtn.disabled = !s.controllable || s.status === 'offline' || s.status === 'done';

      const subTag = s.parentSessionId ? ` · subagente de ${s.parentSessionId.slice(0, 8)}` : '';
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
          s.resultSummary ? h('div', { class: 'vectra-session-res', text: `Resultado: ${s.resultSummary}` }) : '',
          h('div', { class: 'vectra-session-ctrl' }, instInput, sendBtn, stopBtn),
        ),
      );
    }
  }

  private renderAudit(items: AuditItem[]): void {
    this.auditEl.innerHTML = '';
    if (items.length === 0) {
      this.auditEl.append(h('div', { class: 'vectra-empty', text: 'Sin acciones registradas todavía.' }));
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
