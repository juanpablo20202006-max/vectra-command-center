import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AccountsService } from '../../server/accounts/service';
import type { Office } from '../../server/model/office';
import type { ProjectRegistry } from '../projects/registry';
import type { IntegrationManager } from '../shared/manager';
import type { IntegrationTool } from '../shared/types';
import type { VideoEngineAdapter } from '../video-engine/adapter';

export type ProductionStage =
  | 'brief'
  | 'conceptualized'
  | 'producing'
  | 'review'
  | 'pending_approval'
  | 'approved'
  | 'changes_requested'
  | 'rejected';

export interface CreativeScene {
  index: number;
  title: string;
  durationSec: number;
  onScreenText: string;
  visualDirection: string;
  narration: string;
}

export interface CreativeConcept {
  objective: string;
  audience: string;
  concept: string;
  keyMessage: string;
  audiovisualStyle: string;
  approxDurationSec: number;
  voiceScript: string;
  scenes: CreativeScene[];
  productionNotes: string[];
}

export interface CreativeTask {
  id: string;
  label: string;
  tool: IntegrationTool | 'video-engine';
  sessionId?: string;
  status: 'pending' | 'running' | 'done' | 'error';
  error?: string;
}

export interface CreativeReview {
  checkedAt: number;
  passed: boolean;
  findings: string[];
  improvements: string[];
}

export interface CreativeProposal {
  id: string;
  title: string;
  projectId: string;
  format: 'reel' | 'tiktok' | 'short' | 'explainer';
  hook: string;
  concept: string;
  visualSketch: string;
  script: string;
  status: 'proposed' | 'in_production' | 'approved' | 'rejected';
  productionId?: string;
  createdAt: number;
}

export interface CreativeProduction {
  id: string;
  title: string;
  idea: string;
  projectId: string;
  projectPath: string;
  workDir: string;
  stage: ProductionStage;
  currentStep?: string;
  createdAt: number;
  updatedAt: number;
  concept?: CreativeConcept;
  tasks: CreativeTask[];
  artifacts: string[];
  review?: CreativeReview;
  approvalNote?: string;
  version: number;
}

export interface CreativeDirectorDeps {
  dataDir: string;
  office: Office;
  accounts: AccountsService;
  projects: ProjectRegistry;
  videoEngine: VideoEngineAdapter;
  integrations: IntegrationManager;
}

export class CreativeDirectorService {
  private readonly file: string;
  private readonly proposalsFile: string;
  private readonly studioDir: string;
  private productions: CreativeProduction[] = [];
  private proposals: CreativeProposal[] = [];
  private accountId?: string;
  private agentRegistered = false;
  private activeCreativeJobs = 0;

  constructor(private readonly deps: CreativeDirectorDeps) {
    this.file = join(deps.dataDir, 'vectra-productions.json');
    this.proposalsFile = join(deps.dataDir, 'vectra-creative-proposals.json');
    this.studioDir = join(deps.dataDir, 'creative-studio');
    mkdirSync(this.studioDir, { recursive: true });
    this.load();
  }

  private load(): void {
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
        if (Array.isArray(raw)) {
          this.productions = raw.filter(
            (p): p is CreativeProduction => Boolean(p && typeof p === 'object' && typeof p.id === 'string'),
          );
        }
      } catch {
        this.productions = [];
      }
    }
    if (existsSync(this.proposalsFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.proposalsFile, 'utf8')) as unknown;
        if (Array.isArray(raw)) {
          this.proposals = raw.filter(
            (p): p is CreativeProposal => Boolean(p && typeof p === 'object' && typeof p.id === 'string'),
          );
        }
      } catch {
        this.proposals = [];
      }
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, `${JSON.stringify(this.productions, null, 2)}\n`, 'utf8');
      writeFileSync(this.proposalsFile, `${JSON.stringify(this.proposals, null, 2)}\n`, 'utf8');
    } catch {
      // Non-fatal
    }
  }

  /**
   * Ensures the Creative Director character ("Elena · Directora Creativa") has a room
   * ("DIRECCIÓN CREATIVA") and presence in Habblaud's pixel-art virtual office.
   */
  syncOfficePresence(activityText?: string): void {
    if (!this.accountId) {
      const [entry] = this.deps.accounts.setProviderAccounts('external', [
        {
          dir: this.studioDir,
          detected: {
            id: 'creative-direction',
            configDir: this.studioDir,
            short: 'DC',
            name: 'Dirección Creativa',
            color: '#e879f9',
          },
        },
      ]);
      this.accountId = entry.id;
    }

    const pendingApproval = this.productions.some((p) => p.stage === 'pending_approval');
    const producing =
      this.activeCreativeJobs > 0 ||
      this.productions.some(
        (p) =>
          p.stage === 'producing' ||
          p.stage === 'review' ||
          p.tasks.some((t) => t.status === 'running'),
      );
    const status = producing ? 'working' : pendingApproval ? 'waiting' : 'idle';
    const agentId = 'vectra:creative-director';

    if (!this.agentRegistered) {
      this.deps.office.addMain({
        id: agentId,
        provider: 'external',
        account: this.accountId,
        sessionId: 'creative-director',
        cwd: this.studioDir,
        role: 'Directora Creativa',
        startedAt: Date.now(),
        status,
        waitingFor: pendingApproval ? 'Aprobación de producción audiovisual' : undefined,
      });
      this.agentRegistered = true;
    } else {
      this.deps.office.setStatus(
        agentId,
        status,
        pendingApproval ? 'Aprobación de producción audiovisual' : undefined,
      );
    }

    if (activityText) {
      this.deps.office.addActivity(
        agentId,
        {
          id: `dc:${Date.now()}`,
          at: Date.now(),
          kind: pendingApproval ? 'ask' : producing ? 'plan' : 'done',
          icon: pendingApproval ? '🎬' : producing ? '🎥' : '✅',
          text: activityText.slice(0, 46),
          detail: activityText.slice(0, 300),
        },
        status === 'working',
        { feed: true },
      );
    }
  }

  listProposals(): CreativeProposal[] {
    return [...this.proposals].sort((a, b) => b.createdAt - a.createdAt);
  }

  generateProposals(input: {
    topic: string;
    count?: number;
    projectId?: string;
    format?: CreativeProposal['format'];
  }): CreativeProposal[] {
    const count = Math.max(1, Math.min(8, input.count ?? 5));
    const project = (input.projectId && this.deps.projects.get(input.projectId)) || this.deps.projects.list()[0];
    const projectId = project?.id || 'general';
    const subject = input.topic.trim();
    const formats: CreativeProposal['format'][] = ['reel', 'tiktok', 'short', 'explainer', 'reel'];
    const angles = [
      { tag: 'Problema vs Solución', hook: `¿Sigues perdiendo tiempo con ${subject}?`, visual: 'Split-screen animado SVG + métrica de ahorro' },
      { tag: 'Caso Real en 30s', hook: `Cómo funciona ${subject} en un flujo real`, visual: 'Recorrido paso a paso con tarjetas y anclas X.en()' },
      { tag: 'Mito vs Realidad', hook: `Lo que nadie te cuenta sobre ${subject}`, visual: 'Tipografía cinética de alto contraste + sellos' },
      { tag: 'Antes y Después', hook: `Así cambia tu operación con ${subject}`, visual: 'Transición de caos manual a tablero ordenado' },
      { tag: '3 Beneficios Clave', hook: `3 razones para usar ${subject} hoy`, visual: 'Lista numerada dinámica + cierre con CTA' },
    ];

    const created: CreativeProposal[] = [];
    const now = Date.now();
    for (let i = 0; i < count; i++) {
      const ang = angles[i % angles.length];
      const fmt = input.format || formats[i % formats.length];
      const prop: CreativeProposal = {
        id: `prop-${now.toString(36)}-${i + 1}-${Math.random().toString(36).slice(2, 5)}`,
        title: `${subject} · ${ang.tag}`,
        projectId,
        format: fmt,
        hook: ang.hook,
        concept: `Propuesta ${i + 1} (${fmt.toUpperCase()}): ${ang.tag} enfocado en ${subject}.`,
        visualSketch: ang.visual,
        script: `${ang.hook} Con ${subject} automatizas el proceso, reduces errores y mantienes el control total desde un solo lugar. Pruébalo hoy.`,
        status: 'proposed',
        createdAt: now + i,
      };
      this.proposals.push(prop);
      created.push(prop);
    }
    this.save();
    this.syncOfficePresence(`Generadas ${created.length} propuestas: ${subject.slice(0, 24)}`);
    return created;
  }

  async promoteProposalToProduction(proposalId: string): Promise<{ ok: true; production: CreativeProduction } | { ok: false; error: string }> {
    const prop = this.proposals.find((p) => p.id === proposalId);
    if (!prop) return { ok: false, error: 'Propuesta creativa no encontrada' };
    const brief = this.createBrief({
      title: prop.title,
      idea: `${prop.concept} | Hook: ${prop.hook} | Visual: ${prop.visualSketch}`,
      projectId: prop.projectId,
    });
    if (!brief.ok) return brief;
    const conc = this.conceptualize(brief.production.id);
    if (!conc.ok) return conc;
    conc.production.concept!.voiceScript = prop.script;
    prop.status = 'in_production';
    prop.productionId = conc.production.id;
    this.save();
    return this.startProduction(conc.production.id);
  }

  /**
   * Starts a real controllable agent task inside DIRECCIÓN CREATIVA (studioDir)
   * and marks Creative Director as working in the virtual office.
   */
  async startCreativeAgentTask(opts: {
    topic: string;
    projectId: string;
    count?: number;
    prompt: string;
  }): Promise<{ ok: true; productionId: string; sessionId: string } | { ok: false; error: string }> {
    const brief = this.createBrief({
      title: opts.topic.slice(0, 48),
      idea: opts.prompt,
      projectId: opts.projectId,
    });
    if (!brief.ok) return brief;
    const prod = brief.production;
    prod.stage = 'producing';
    this.activeCreativeJobs += 1;
    this.syncOfficePresence(`Recibida tarea: ${prod.title}`);

    const agentPrompt = [
      `Eres el agente creativo de DIRECCIÓN CREATIVA en Vectra Command Center.`,
      `Proyecto objetivo: ${opts.projectId} (${prod.projectPath}).`,
      `Tarea: ${opts.prompt}`,
      `Responde con ${opts.count ?? 5} conceptos concretos en español (formato Reel/TikTok/Explainer, título, hook, boceto visual y guion corto).`,
    ].join('\n');

    const spawnRes = await this.deps.integrations.spawn(
      'antigravity',
      { cwd: this.studioDir, prompt: agentPrompt },
      'creative-director',
    );
    if (!spawnRes.ok) {
      this.activeCreativeJobs = Math.max(0, this.activeCreativeJobs - 1);
      prod.tasks.push({
        id: `task-cd-${Date.now()}`,
        label: opts.topic,
        tool: 'antigravity',
        status: 'error',
        error: spawnRes.error,
      });
      prod.stage = 'changes_requested';
      this.save();
      this.syncOfficePresence(`Error iniciando agente creativo`);
      return { ok: false, error: spawnRes.error };
    }

    const fullSessionId = `antigravity:${spawnRes.sessionId}`;
    prod.tasks.push({
      id: `task-cd-${Date.now()}`,
      label: opts.topic,
      tool: 'antigravity',
      sessionId: fullSessionId,
      status: 'running',
    });
    this.save();
    this.syncOfficePresence(`Trabajando en: ${prod.title}`);
    return { ok: true, productionId: prod.id, sessionId: fullSessionId };
  }

  completeCreativeAgentTask(
    productionId: string,
    sessionId: string,
    projectId: string,
    topic: string,
    resultText: string,
    ok: boolean,
  ): void {
    this.activeCreativeJobs = Math.max(0, this.activeCreativeJobs - 1);
    const prod = this.get(productionId);
    if (prod) {
      for (const t of prod.tasks) {
        if (t.sessionId === sessionId) {
          t.status = ok ? 'done' : 'error';
          if (!ok) t.error = resultText;
        }
      }
      prod.stage = ok ? 'pending_approval' : 'changes_requested';
      prod.updatedAt = Date.now();
    }
    if (ok && resultText.trim()) {
      const prop: CreativeProposal = {
        id: `prop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        title: topic.slice(0, 60),
        projectId,
        format: 'reel',
        hook: resultText.split('\n')[0]?.slice(0, 120) || topic,
        concept: resultText.slice(0, 1200),
        visualSketch: 'Generado por agente creativo en Dirección Creativa',
        script: resultText.slice(0, 600),
        status: 'proposed',
        productionId,
        createdAt: Date.now(),
      };
      this.proposals.push(prop);
    }
    this.save();
    this.syncOfficePresence(ok ? `Listo para revisión: ${topic.slice(0, 28)}` : `Error en tarea creativa`);
  }

  list(): CreativeProduction[] {
    return [...this.productions].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): CreativeProduction | undefined {
    return this.productions.find((p) => p.id === id);
  }

  /** Stage 1: Brief creativo */
  createBrief(input: {
    title?: string;
    idea: string;
    projectId?: string;
  }): { ok: true; production: CreativeProduction } | { ok: false; error: string } {
    const idea = input.idea?.trim();
    if (!idea) return { ok: false, error: 'La idea o brief no puede estar vacía' };

    const allProjects = this.deps.projects.list();
    const project =
      (input.projectId && this.deps.projects.get(input.projectId)) ||
      allProjects[0];
    if (!project) return { ok: false, error: 'No hay proyectos registrados' };

    const id = `prod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const workDir = join(this.studioDir, id);
    mkdirSync(workDir, { recursive: true });

    const title =
      input.title?.trim() ||
      (idea.length > 48 ? `${idea.slice(0, 45)}...` : idea);

    const prod: CreativeProduction = {
      id,
      title,
      idea,
      projectId: project.id,
      projectPath: project.path,
      workDir,
      stage: 'brief',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      tasks: [],
      artifacts: [],
      version: 1,
    };
    this.productions.push(prod);
    this.save();
    this.syncOfficePresence(`Nuevo brief: ${title}`);
    return { ok: true, production: prod };
  }

  /** Stage 2: Conceptualización */
  conceptualize(
    id: string,
    overrides?: Partial<Pick<CreativeConcept, 'audience' | 'audiovisualStyle' | 'objective'>>,
  ): { ok: true; production: CreativeProduction } | { ok: false; error: string } {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };

    const project = this.deps.projects.get(prod.projectId);
    const projectName = project?.name ?? prod.projectId;
    const objective =
      overrides?.objective?.trim() ||
      `Comunicar el valor principal de ${projectName} a partir del brief: "${prod.idea}"`;
    const audience =
      overrides?.audience?.trim() ||
      'Equipos técnicos, fundadores y clientes potenciales interesados en soluciones digitales claras.';
    const style =
      overrides?.audiovisualStyle?.trim() ||
      'Vertical 1080×1920, ritmo dinámico con SVG/CSS determinista (explica.js), tipografía editorial y música ambient-2.';

    const scenes: CreativeScene[] = [
      {
        index: 1,
        title: 'Gancho inicial',
        durationSec: 6,
        onScreenText: `${projectName}: el problema real`,
        visualDirection: 'Entrada de cámara con título de alto contraste y elemento SVG central.',
        narration: `¿Sabías que la mayoría de equipos pierde horas coordinando procesos que deberían fluir solos?`,
      },
      {
        index: 2,
        title: 'Propuesta y enfoque',
        durationSec: 12,
        onScreenText: prod.title,
        visualDirection: 'Diagrama animado conectado con anclas de voz X.en().',
        narration: `Con ${projectName} transformamos esta necesidad: ${prod.idea}. Todo queda organizado en un flujo claro y medible.`,
      },
      {
        index: 3,
        title: 'Demostración visual',
        durationSec: 14,
        onScreenText: 'Flujo real · Sin fricción',
        visualDirection: 'Secuencia de tarjetas, métricas o arquitectura animada sobre fondo oscuro.',
        narration: `Cada paso se ejecuta con trazabilidad, control y resultados listos para revisar antes de publicar.`,
      },
      {
        index: 4,
        title: 'Cierre y llamado a la acción',
        durationSec: 8,
        onScreenText: `Descubre ${projectName}`,
        visualDirection: 'Cierre limpio con marca, resumen y transición final.',
        narration: `Conoce ${projectName} y lleva tu operación al siguiente nivel hoy mismo.`,
      },
    ];

    const voiceScript = scenes.map((s) => s.narration).join(' ');
    prod.concept = {
      objective,
      audience,
      concept: `Narrativa problema → solución → demostración → cierre para ${projectName}`,
      keyMessage: `${projectName} resuelve el reto planteado con control, claridad y velocidad.`,
      audiovisualStyle: style,
      approxDurationSec: scenes.reduce((acc, s) => acc + s.durationSec, 0),
      voiceScript,
      scenes,
      productionNotes: [
        'Motor: videos-explicativos-claude (HTML/SVG + window.seek(t) + Playwright + FFmpeg).',
        'Validar anclas de palabras con `render.mjs comprobar` antes del render final.',
        'Mantener mezcla de audio normalizada a -14 LUFS.',
      ],
    };
    prod.stage = 'conceptualized';
    prod.updatedAt = Date.now();
    this.save();
    this.syncOfficePresence(`Concepto y guion listos: ${prod.title}`);
    return { ok: true, production: prod };
  }

  /** Stage 3: Producción (prepara ZIP/plantilla y opcionalmente delega a un agente) */
  async startProduction(
    id: string,
    opts?: { delegateTo?: IntegrationTool },
  ): Promise<{ ok: true; production: CreativeProduction } | { ok: false; error: string }> {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };
    if (!prod.concept) {
      this.conceptualize(id);
    }

    prod.stage = 'producing';
    prod.updatedAt = Date.now();

    const installRes = await this.deps.videoEngine.installFromZip();
    if (!installRes.ok) {
      prod.tasks.push({
        id: `task-zip-${Date.now()}`,
        label: 'Extraer motor de video desde ZIP',
        tool: 'video-engine',
        status: 'error',
        error: installRes.error,
      });
      this.save();
      this.syncOfficePresence(`Error en motor de video: ${installRes.error ?? 'ZIP'}`);
      return { ok: false, error: installRes.error ?? 'No se pudo preparar el motor de video' };
    }

    const scaffold = this.deps.videoEngine.scaffoldProject(prod.workDir, {
      voiceText: prod.concept!.voiceScript,
      title: prod.title,
    });
    prod.tasks.push({
      id: `task-scaffold-${Date.now()}`,
      label: 'Preparar plantilla escena.html, voz.txt y estilo.json',
      tool: 'video-engine',
      status: scaffold.ok ? 'done' : 'error',
      error: scaffold.error,
    });
    if (scaffold.ok) {
      prod.artifacts = [...new Set([...prod.artifacts, ...scaffold.files])];
    }

    if (opts?.delegateTo) {
      const prompt = [
        `Eres parte del equipo de producción audiovisual de Vectra Command Center.`,
        `Proyecto audiovisual en: ${prod.workDir}`,
        `Lee voz.txt y escena.html (basada en videos-explicativos-claude) y personaliza las escenas SVG/CSS en escena.html según este concepto:`,
        `Objetivo: ${prod.concept!.objective}`,
        `Escenas: ${prod.concept!.scenes.map((s) => `${s.index}. ${s.title} (${s.onScreenText})`).join(' | ')}`,
      ].join('\n');

      const spawnRes = await this.deps.integrations.spawn(
        opts.delegateTo,
        { cwd: prod.workDir, prompt },
        'creative-director',
      );
      prod.tasks.push({
        id: `task-agent-${Date.now()}`,
        label: `Personalizar escena.html con ${opts.delegateTo}`,
        tool: opts.delegateTo,
        sessionId: spawnRes.ok ? spawnRes.sessionId : undefined,
        status: spawnRes.ok ? 'running' : 'error',
        error: spawnRes.ok ? undefined : spawnRes.error,
      });
    }

    this.save();
    this.syncOfficePresence(`Produciendo: ${prod.title}`);
    return { ok: true, production: prod };
  }

  /** Stage 5b: Generar narración con ElevenLabs (voz.py --api) */
  async generateVoice(
    id: string,
    opts?: { voiceId?: string; model?: string },
  ): Promise<{ ok: boolean; error?: string; production?: CreativeProduction }> {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };
    this.syncOfficePresence(`Generando voz ElevenLabs: ${prod.title}`);
    const vRes = await this.deps.videoEngine.generateVoice(prod.workDir, opts);
    prod.tasks.push({
      id: `task-voice-${Date.now()}`,
      label: 'Generar narración y timeline con ElevenLabs (voz.py)',
      tool: 'video-engine',
      status: vRes.ok ? 'done' : 'error',
      error: vRes.ok ? undefined : (vRes.stderr || 'Error generando voz con ElevenLabs'),
    });
    if (vRes.audioPath && !prod.artifacts.includes(vRes.audioPath)) prod.artifacts.push(vRes.audioPath);
    if (vRes.timelinePath && !prod.artifacts.includes(vRes.timelinePath)) prod.artifacts.push(vRes.timelinePath);
    prod.updatedAt = Date.now();
    this.save();
    return { ok: vRes.ok, ...(vRes.ok ? {} : { error: vRes.stderr || 'Error generando voz' }), production: prod };
  }

  /** Stage 6-9: Renderizar escenas con Playwright/Chrome y mezclar con FFmpeg/mezcla.py */
  async renderVideo(
    id: string,
    quality: 'previa' | 'final' = 'previa',
  ): Promise<{ ok: boolean; error?: string; production?: CreativeProduction }> {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };
    this.syncOfficePresence(`Renderizando video (${quality}): ${prod.title}`);
    const rRes = await this.deps.videoEngine.runRenderStep(prod.workDir, 'video', quality);
    prod.tasks.push({
      id: `task-render-${Date.now()}`,
      label: `Renderizar video (${quality}) con Playwright + FFmpeg`,
      tool: 'video-engine',
      status: rRes.ok ? 'done' : 'error',
      error: rRes.ok ? undefined : (rRes.stderr || 'Error en render.mjs'),
    });
    for (const a of rRes.artifacts) {
      if (!prod.artifacts.includes(a)) prod.artifacts.push(a);
    }
    prod.updatedAt = Date.now();
    this.save();
    return { ok: rRes.ok, ...(rRes.ok ? {} : { error: rRes.stderr || 'Error renderizando video' }), production: prod };
  }

  /** Flujo completo asíncrono: responde de inmediato, marca trabajando y ejecuta ElevenLabs + Render + Evaluación */
  startFullProductionBackground(
    id: string,
    opts?: { quality?: 'previa' | 'final'; voiceId?: string; model?: string; delegateTo?: IntegrationTool },
  ): { ok: boolean; error?: string; production?: CreativeProduction } {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };
    if (prod.stage === 'producing' && prod.currentStep?.startsWith('Ejecutando')) {
      return { ok: true, production: prod };
    }

    prod.stage = 'producing';
    prod.currentStep = 'Ejecutando: preparando motor audiovisual...';
    prod.updatedAt = Date.now();
    this.activeCreativeJobs += 1;
    this.save();
    this.syncOfficePresence(`Produciendo video: ${prod.title}`);

    void (async () => {
      try {
        const s1 = await this.startProduction(id, { delegateTo: opts?.delegateTo });
        if (!s1.ok) {
          prod.stage = 'changes_requested';
          prod.currentStep = `Error preparando motor: ${s1.error}`;
          return;
        }
        prod.currentStep = 'Ejecutando: generando voz con ElevenLabs...';
        this.save();
        this.syncOfficePresence(`Voz ElevenLabs: ${prod.title}`);

        const s2 = await this.generateVoice(id, { voiceId: opts?.voiceId, model: opts?.model });
        if (!s2.ok) {
          prod.stage = 'changes_requested';
          prod.currentStep = `Error en ElevenLabs: ${s2.error ?? 'fallo de voz'}`;
          return;
        }
        prod.currentStep = 'Ejecutando: renderizando escenas (Playwright + FFmpeg)...';
        this.save();
        this.syncOfficePresence(`Renderizando: ${prod.title}`);

        const s3 = await this.renderVideo(id, opts?.quality ?? 'previa');
        if (!s3.ok) {
          prod.stage = 'changes_requested';
          prod.currentStep = `Error en render: ${s3.error ?? 'fallo de render'}`;
          return;
        }
        await this.evaluate(id);
        prod.currentStep = 'Video renderizado y listo para tu aprobación.';
      } catch (err) {
        prod.stage = 'changes_requested';
        prod.currentStep = `Error inesperado: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        this.activeCreativeJobs = Math.max(0, this.activeCreativeJobs - 1);
        prod.updatedAt = Date.now();
        this.save();
        this.syncOfficePresence(prod.currentStep);
      }
    })();

    return { ok: true, production: prod };
  }

  /** Flujo completo síncrono (usado en pruebas o CLI) */
  async produceFull(
    id: string,
    opts?: { quality?: 'previa' | 'final'; voiceId?: string; model?: string; delegateTo?: IntegrationTool },
  ): Promise<{ ok: boolean; error?: string; production?: CreativeProduction }> {
    const s1 = await this.startProduction(id, { delegateTo: opts?.delegateTo });
    if (!s1.ok) return s1;
    const s2 = await this.generateVoice(id, { voiceId: opts?.voiceId, model: opts?.model });
    if (!s2.ok) return s2;
    const s3 = await this.renderVideo(id, opts?.quality ?? 'previa');
    if (!s3.ok) return s3;
    return this.evaluate(id);
  }

  /** Stage 4 & 5: Supervisión y Revisión frente al brief */
  async evaluate(id: string): Promise<{ ok: true; production: CreativeProduction } | { ok: false; error: string }> {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };

    const findings: string[] = [];
    const improvements: string[] = [];

    const vozOk = existsSync(join(prod.workDir, 'voz.txt'));
    const escenaOk = existsSync(join(prod.workDir, 'escena.html'));
    const estiloOk = existsSync(join(prod.workDir, 'estilo.json'));

    findings.push(`voz.txt: ${vozOk ? 'OK' : 'Falta'}`);
    findings.push(`escena.html: ${escenaOk ? 'OK' : 'Falta'}`);
    findings.push(`estilo.json: ${estiloOk ? 'OK' : 'Falta'}`);

    const outDir = join(prod.workDir, 'resultados');
    if (existsSync(outDir)) {
      for (const f of readdirSync(outDir)) {
        const full = join(outDir, f);
        if (!prod.artifacts.includes(full)) prod.artifacts.push(full);
      }
    }

    const timelineOk = existsSync(join(prod.workDir, 'voz', 'timeline.json'));
    findings.push(`voz/timeline.json: ${timelineOk ? 'OK' : 'Pendiente (voz.py)'}`);

    const engineStatus = await this.deps.videoEngine.checkStatus();
    if (engineStatus.missing.length > 0) {
      improvements.push(`Dependencias faltantes para render final: ${engineStatus.missing.join(', ')}`);
    } else if (!timelineOk) {
      improvements.push('Generar voz y timeline (voz/timeline.json) con scripts/voz.py antes de ejecutar render.mjs comprobar.');
    } else if (escenaOk && vozOk) {
      const check = await this.deps.videoEngine.runRenderStep(prod.workDir, 'comprobar');
      findings.push(`Validación render.mjs comprobar: ${check.ok ? 'OK' : 'Requiere revisión'}`);
      if (!check.ok && check.stderr) improvements.push(check.stderr.slice(0, 200));
    }

    const passed = vozOk && escenaOk && estiloOk;
    prod.review = {
      checkedAt: Date.now(),
      passed,
      findings,
      improvements,
    };
    prod.stage = 'pending_approval';
    prod.updatedAt = Date.now();
    this.save();
    this.syncOfficePresence(`Aprobación pendiente: ${prod.title}`);
    return { ok: true, production: prod };
  }

  /** Stage 6: Aprobación explícita del usuario */
  decide(
    id: string,
    decision: 'approve' | 'changes' | 'reject',
    note?: string,
  ): { ok: true; production: CreativeProduction } | { ok: false; error: string } {
    const prod = this.get(id);
    if (!prod) return { ok: false, error: 'Producción no encontrada' };

    prod.approvalNote = note?.trim() || undefined;
    if (decision === 'approve') {
      prod.stage = 'approved';
    } else if (decision === 'changes') {
      prod.stage = 'changes_requested';
      prod.version += 1;
    } else {
      prod.stage = 'rejected';
    }
    prod.updatedAt = Date.now();
    this.save();
    this.syncOfficePresence(
      decision === 'approve'
        ? `Aprobado: ${prod.title}`
        : decision === 'changes'
          ? `Cambios solicitados (v${prod.version}): ${prod.title}`
          : `Rechazado: ${prod.title}`,
    );
    return { ok: true, production: prod };
  }
}
