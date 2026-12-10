import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AccountsService } from '../../server/accounts/service';
import type { Office } from '../../server/model/office';
import type { CreativeDirectorService } from '../creative/director';
import type { ProjectRegistry } from '../projects/registry';
import type { IntegrationManager } from '../shared/manager';
import type { IntegrationTool } from '../shared/types';

export interface CoordinatorChatMessage {
  id: string;
  at: number;
  role: 'user' | 'coordinator' | 'delegation' | 'result' | 'error';
  text: string;
  office?: string;
  agent?: string;
  delegationId?: string;
}

export interface CoordinatorDelegation {
  id: string;
  createdAt: number;
  updatedAt: number;
  office: 'DIRECCIÓN CREATIVA' | 'CIVICA' | 'SUPERAGENTES';
  agent: 'creative-director' | IntegrationTool;
  projectId: string;
  cwd: string;
  action: 'creative_proposals' | 'creative_production' | 'agent_task';
  task: string;
  count?: number;
  sensitive: boolean;
  status: 'awaiting_approval' | 'running' | 'done' | 'rejected' | 'error';
  stageLabel?: string;
  productionId?: string;
  sessionId?: string;
  result?: string;
  error?: string;
}

export interface GeneralDirectorDeps {
  dataDir: string;
  rootDir: string;
  office: Office;
  accounts: AccountsService;
  projects: ProjectRegistry;
  creative: CreativeDirectorService;
  integrations: IntegrationManager;
}

interface PendingPrompt {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent Antigravity Central Coordinator ("DIRECCIÓN GENERAL").
 * Routes natural-language instructions to DIRECCIÓN CREATIVA, CIVICA, and SUPERAGENTES,
 * enforces explicit approval for sensitive changes, and aggregates real results.
 */
export class GeneralDirectorService {
  private readonly file: string;
  private readonly generalDir: string;
  private messages: CoordinatorChatMessage[] = [];
  private delegations: CoordinatorDelegation[] = [];
  private accountId?: string;
  private agentRegistered = false;

  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private pending: PendingPrompt | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: GeneralDirectorDeps) {
    this.generalDir = join(deps.dataDir, 'direccion-general');
    this.file = join(deps.dataDir, 'vectra-coordinator.json');
    mkdirSync(this.generalDir, { recursive: true });
    this.load();
  }

  getDir(): string {
    return this.generalDir;
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as {
        messages?: CoordinatorChatMessage[];
        delegations?: CoordinatorDelegation[];
      };
      if (Array.isArray(raw.messages)) this.messages = raw.messages.slice(-80);
      if (Array.isArray(raw.delegations)) this.delegations = raw.delegations.slice(-50);
    } catch {
      this.messages = [];
      this.delegations = [];
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(
        this.file,
        `${JSON.stringify({ messages: this.messages.slice(-80), delegations: this.delegations.slice(-50) }, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // Non-fatal
    }
  }

  syncOfficePresence(activityText?: string): void {
    if (!this.accountId) {
      const [entry] = this.deps.accounts.setProviderAccounts('antigravity', [
        {
          dir: this.generalDir,
          detected: {
            id: 'general-director',
            configDir: this.generalDir,
            short: 'DG',
            name: 'Dirección General',
            color: '#4da6ff',
          },
        },
      ]);
      this.accountId = entry.id;
    }

    const waiting = this.delegations.some((d) => d.status === 'awaiting_approval');
    const running = this.delegations.some((d) => d.status === 'running') || Boolean(this.pending);
    const status = waiting ? 'waiting' : running ? 'working' : 'idle';
    const agentId = 'vectra:general-director';

    if (!this.agentRegistered) {
      this.deps.office.addMain({
        id: agentId,
        provider: 'antigravity',
        account: this.accountId,
        sessionId: 'general-director',
        cwd: this.generalDir,
        role: 'Antigravity · Coordinador Central',
        startedAt: Date.now(),
        status,
        waitingFor: waiting ? 'Aprobación de delegación sensible' : undefined,
      });
      this.agentRegistered = true;
    } else {
      this.deps.office.setStatus(
        agentId,
        status,
        waiting ? 'Aprobación de delegación sensible' : undefined,
      );
    }

    if (activityText) {
      this.deps.office.addActivity(
        agentId,
        {
          id: `dg:${Date.now()}`,
          at: Date.now(),
          kind: waiting ? 'ask' : running ? 'delegate' : 'done',
          icon: waiting ? '✋' : running ? '🧠' : '✅',
          text: activityText.slice(0, 46),
          detail: activityText.slice(0, 300),
        },
        status === 'working',
        { feed: true },
      );
    }
  }

  start(): void {
    this.syncOfficePresence();
    if (!this.watchTimer) {
      this.watchTimer = setInterval(() => void this.pollRunningDelegations(), 2_000);
      this.watchTimer.unref?.();
    }
  }

  stop(): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.child && !this.child.killed) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }

  getState() {
    return {
      messages: [...this.messages],
      delegations: [...this.delegations].sort((a, b) => b.createdAt - a.createdAt),
      pendingApprovals: this.delegations.filter((d) => d.status === 'awaiting_approval'),
      projects: this.deps.projects.list(),
      proposals: this.deps.creative.listProposals().slice(0, 20),
    };
  }

  private pushMessage(msg: Omit<CoordinatorChatMessage, 'id' | 'at'>): CoordinatorChatMessage {
    const full: CoordinatorChatMessage = {
      id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now(),
      ...msg,
    };
    this.messages.push(full);
    if (this.messages.length > 80) this.messages.shift();
    this.save();
    return full;
  }

  private async ensureAgyProcess(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child && !this.child.killed && !this.child.stdin.destroyed) {
      return this.child;
    }
    const inst = await this.deps.integrations.antigravity.detectInstallation();
    if (!inst.binaryPath) {
      throw new Error('Google Antigravity (agy) no está instalado');
    }
    const child = spawn(inst.binaryPath, ['--input-format', 'stream-json', '--output-format', 'stream-json', '-p='], {
      cwd: this.deps.rootDir,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.stdoutBuf = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      const lines = this.stdoutBuf.split(/\r?\n/);
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        this.onAgyLine(t);
      }
    });

    child.on('exit', () => {
      this.child = null;
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        clearTimeout(p.timer);
        p.reject(new Error('El proceso coordinador de Antigravity se cerró'));
      }
    });

    return child;
  }

  private onAgyLine(line: string): void {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.event === 'result' && this.pending) {
        const p = this.pending;
        this.pending = null;
        clearTimeout(p.timer);
        const resObj = ev.result && typeof ev.result === 'object' ? (ev.result as Record<string, unknown>) : ev;
        const err = typeof resObj.error === 'string' ? resObj.error : '';
        const resp = typeof resObj.response === 'string' ? resObj.response : '';
        if (err) p.reject(new Error(err));
        else p.resolve(resp);
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  private async askAntigravity(userInstruction: string): Promise<string> {
    const child = await this.ensureAgyProcess();
    if (this.pending) {
      throw new Error('El coordinador está procesando otra instrucción; espera un momento.');
    }

    const projectsText = this.deps.projects
      .list()
      .map((p) => `- id="${p.id}", name="${p.name}", path="${p.path}", stack="${p.stack ?? ''}"`)
      .join('\n');

    const systemInstruction = [
      'Eres Antigravity, Coordinador Central de Vectra Command Center (oficina DIRECCIÓN GENERAL).',
      'Analiza la instrucción del usuario y responde EXCLUSIVAMENTE con un JSON válido (sin markdown alrededor) con esta estructura:',
      '{',
      '  "reply": "Respuesta breve en español explicando a qué oficina y agente delegas",',
      '  "delegations": [',
      '    {',
      '      "office": "DIRECCIÓN CREATIVA" | "CIVICA" | "SUPERAGENTES",',
      '      "agent": "creative-director" | "antigravity" | "hermes" | "opencode",',
      '      "projectId": "civica" | "neopos" | "vectra-command-center",',
      '      "action": "creative_proposals" | "creative_production" | "agent_task",',
      '      "task": "instrucción clara para el agente destino",',
      '      "count": 5,',
      '      "sensitive": true o false',
      '    }',
      '  ]',
      '}',
      'Reglas:',
      '- Si pide conceptos, guiones, ideas de videos, Reels o TikTok -> office="DIRECCIÓN CREATIVA", agent="creative-director", action="creative_proposals", sensitive=false.',
      '- Si pide producir/renderizar un video -> office="DIRECCIÓN CREATIVA", agent="creative-director", action="creative_production", sensitive=false.',
      '- Si menciona Civica -> office="CIVICA", projectId="civica", agent="opencode" (o "antigravity"), action="agent_task". Marca sensitive=true si implica editar/corregir código o desplegar.',
      '- Si pide investigar herramientas o tareas generales/técnicas -> office="SUPERAGENTES", agent="antigravity" o "hermes", projectId="vectra-command-center", action="agent_task", sensitive=false para investigación.',
      '- Si es una pregunta conversacional sin delegación, devuelve delegations: [].',
      'Proyectos registrados:',
      projectsText,
      '',
      `Instrucción del usuario: ${userInstruction}`,
    ].join('\n');

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending) {
          this.pending = null;
          reject(new Error('Tiempo de espera agotado esperando respuesta de Antigravity'));
        }
      }, 45_000);
      this.pending = { resolve, reject, timer };
      const msg = JSON.stringify({
        event: 'user',
        message: { role: 'user', content: [{ type: 'text', text: systemInstruction }] },
      });
      child.stdin.write(`${msg}\n`);
    });
  }

  async handleUserMessage(
    rawText: string,
    actor: string,
  ): Promise<{ ok: boolean; error?: string; state: ReturnType<GeneralDirectorService['getState']> }> {
    const text = rawText.trim();
    if (!text) return { ok: false, error: 'La instrucción no puede estar vacía', state: this.getState() };

    this.pushMessage({ role: 'user', text });
    this.syncOfficePresence(`Coordinando: ${text}`);

    let rawResp = '';
    try {
      rawResp = await this.askAntigravity(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.pushMessage({ role: 'error', text: `Error en Coordinador Antigravity: ${msg}` });
      this.syncOfficePresence('Error en coordinación');
      return { ok: false, error: msg, state: this.getState() };
    }

    const plan = this.parsePlan(rawResp);
    this.pushMessage({
      role: 'coordinator',
      text: plan.reply || rawResp.slice(0, 600),
      office: 'DIRECCIÓN GENERAL',
      agent: 'antigravity',
    });

    for (const d of plan.delegations) {
      const proj = this.deps.projects.get(d.projectId) || this.deps.projects.list()[0];
      if (!proj) continue;

      const del: CoordinatorDelegation = {
        id: `del-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        office: d.office,
        agent: d.agent,
        projectId: proj.id,
        cwd: proj.path,
        action: d.action,
        task: d.task,
        count: d.count,
        sensitive: Boolean(d.sensitive),
        status: d.sensitive ? 'awaiting_approval' : 'running',
        stageLabel: d.sensitive ? 'Esperando mi aprobación' : `Delegando a ${d.office}`,
      };
      this.delegations.push(del);

      if (del.sensitive) {
        this.pushMessage({
          role: 'delegation',
          office: del.office,
          agent: del.agent,
          delegationId: del.id,
          text: `Requiere tu aprobación antes de ejecutar en ${proj.name} (${del.office} · ${del.agent}): ${del.task}`,
        });
      } else {
        await this.executeDelegation(del);
      }
    }

    this.save();
    this.syncOfficePresence();
    return { ok: true, state: this.getState() };
  }

  private parsePlan(raw: string): {
    reply: string;
    delegations: Array<{
      office: CoordinatorDelegation['office'];
      agent: CoordinatorDelegation['agent'];
      projectId: string;
      action: CoordinatorDelegation['action'];
      task: string;
      count?: number;
      sensitive?: boolean;
    }>;
  } {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const jsonMatch = /\{[\s\S]*\}/.exec(cleaned);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
        const reply = typeof parsed.reply === 'string' ? parsed.reply : '';
        const list = Array.isArray(parsed.delegations) ? parsed.delegations : [];
        const delegations = list
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          .map((x) => {
            const officeRaw = String(x.office || 'SUPERAGENTES').toUpperCase();
            const office: CoordinatorDelegation['office'] = officeRaw.includes('CREATIVA')
              ? 'DIRECCIÓN CREATIVA'
              : officeRaw.includes('CIVICA')
                ? 'CIVICA'
                : 'SUPERAGENTES';
            const agentRaw = String(x.agent || 'antigravity');
            const agent: CoordinatorDelegation['agent'] =
              agentRaw === 'creative-director' || agentRaw === 'hermes' || agentRaw === 'opencode'
                ? agentRaw
                : 'antigravity';
            const actionRaw = String(x.action || 'agent_task');
            const action: CoordinatorDelegation['action'] =
              actionRaw === 'creative_proposals' || actionRaw === 'creative_production'
                ? actionRaw
                : 'agent_task';
            return {
              office,
              agent,
              projectId: typeof x.projectId === 'string' ? x.projectId : 'vectra-command-center',
              action,
              task: typeof x.task === 'string' ? x.task : '',
              count: typeof x.count === 'number' ? x.count : undefined,
              sensitive: Boolean(x.sensitive),
            };
          })
          .filter((d) => d.task.length > 0);
        return { reply, delegations };
      } catch {
        // Fallback below
      }
    }
    return { reply: raw, delegations: [] };
  }

  async decideApproval(
    delegationId: string,
    decision: 'approve' | 'reject',
  ): Promise<{ ok: boolean; error?: string; state: ReturnType<GeneralDirectorService['getState']> }> {
    const del = this.delegations.find((d) => d.id === delegationId);
    if (!del) return { ok: false, error: 'Delegación no encontrada', state: this.getState() };
    if (del.status !== 'awaiting_approval') {
      return { ok: false, error: 'Esta delegación no está pendiente de aprobación', state: this.getState() };
    }
    if (decision === 'reject') {
      del.status = 'rejected';
      del.updatedAt = Date.now();
      this.pushMessage({
        role: 'result',
        office: del.office,
        agent: del.agent,
        delegationId: del.id,
        text: `Delegación rechazada por el usuario (${del.office}): ${del.task}`,
      });
      this.save();
      this.syncOfficePresence();
      return { ok: true, state: this.getState() };
    }

    del.status = 'running';
    del.updatedAt = Date.now();
    await this.executeDelegation(del);
    this.save();
    this.syncOfficePresence();
    return { ok: true, state: this.getState() };
  }

  private async executeDelegation(del: CoordinatorDelegation): Promise<void> {
    if (del.action === 'creative_proposals' || del.action === 'creative_production') {
      del.stageLabel = 'Delegando a Dirección Creativa';
      this.pushMessage({
        role: 'delegation',
        office: 'DIRECCIÓN CREATIVA',
        agent: 'creative-director',
        delegationId: del.id,
        text: `Delegando a Dirección Creativa (${del.projectId}): ${del.task}`,
      });

      const res = await this.deps.creative.startCreativeAgentTask({
        topic: del.task,
        projectId: del.projectId,
        count: del.count ?? 5,
        prompt: del.task,
      });
      if (!res.ok) {
        del.status = 'error';
        del.stageLabel = 'Error de ejecución';
        del.error = res.error;
        del.updatedAt = Date.now();
        this.pushMessage({
          role: 'error',
          office: 'DIRECCIÓN CREATIVA',
          agent: 'creative-director',
          delegationId: del.id,
          text: `No se pudo iniciar la tarea en Dirección Creativa: ${res.error}`,
        });
        return;
      }

      del.productionId = res.productionId;
      del.sessionId = res.sessionId;
      del.status = 'running';
      del.stageLabel = 'Agente trabajando';
      del.updatedAt = Date.now();
      this.pushMessage({
        role: 'delegation',
        office: 'DIRECCIÓN CREATIVA',
        agent: 'antigravity',
        delegationId: del.id,
        text: `Tarea recibida en Dirección Creativa (${res.sessionId}). Agente trabajando...`,
      });
      return;
    }

    const tool: IntegrationTool = del.agent === 'creative-director' ? 'antigravity' : del.agent;
    del.stageLabel = `Delegando a ${del.office}`;
    this.pushMessage({
      role: 'delegation',
      office: del.office,
      agent: tool,
      delegationId: del.id,
      text: `Delegando a ${tool} en ${del.office} (${del.cwd}): ${del.task}`,
    });

    const res = await this.deps.integrations.spawn(tool, { cwd: del.cwd, prompt: del.task }, 'general-director');
    if (!res.ok) {
      del.status = 'error';
      del.stageLabel = 'Error de ejecución';
      del.error = res.error;
      del.updatedAt = Date.now();
      this.pushMessage({ role: 'error', office: del.office, agent: tool, delegationId: del.id, text: `Error de ejecución: ${res.error}` });
      return;
    }
    del.sessionId = `${tool}:${res.sessionId}`;
    del.status = 'running';
    del.stageLabel = 'Agente trabajando';
    del.updatedAt = Date.now();
    this.pushMessage({
      role: 'delegation',
      office: del.office,
      agent: tool,
      delegationId: del.id,
      text: `Tarea recibida por ${tool} en ${del.office} (${del.sessionId}). Agente trabajando...`,
    });
  }

  private async pollRunningDelegations(): Promise<void> {
    const active = this.delegations.filter((d) => d.status === 'running' && d.sessionId);
    if (active.length === 0) return;

    const sessions = await this.deps.integrations.getAllSessions();
    let changed = false;

    for (const del of active) {
      const s = sessions.find((x) => x.id === del.sessionId);
      if (!s) continue;
      if (s.status === 'idle' || s.status === 'done') {
        if (s.resultSummary || s.activities.some((a) => a.kind === 'done' || a.kind === 'respond')) {
          del.status = 'done';
          del.stageLabel = 'Trabajo terminado';
          del.updatedAt = Date.now();
          del.result = s.resultSummary || s.activities[s.activities.length - 1]?.detail || s.activities[s.activities.length - 1]?.text || 'Tarea completada';
          if (del.productionId) {
            this.deps.creative.completeCreativeAgentTask(
              del.productionId,
              del.sessionId!,
              del.projectId,
              del.task,
              del.result,
              true,
            );
          }
          this.pushMessage({
            role: 'result',
            office: del.office,
            agent: del.agent,
            delegationId: del.id,
            text: `Trabajo terminado en ${del.office} (${del.agent}):\n${del.result}`,
          });
          changed = true;
        }
      } else if (s.status === 'error') {
        del.status = 'error';
        del.stageLabel = 'Error de ejecución';
        del.updatedAt = Date.now();
        del.error = s.lastError || 'Error en la ejecución del agente';
        if (del.productionId) {
          this.deps.creative.completeCreativeAgentTask(
            del.productionId,
            del.sessionId!,
            del.projectId,
            del.task,
            del.error,
            false,
          );
        }
        this.pushMessage({
          role: 'error',
          office: del.office,
          agent: del.agent,
          delegationId: del.id,
          text: `Error de ejecución en ${del.office} (${del.agent}): ${del.error}`,
        });
        changed = true;
      }
    }

    if (changed) {
      this.save();
      this.syncOfficePresence();
    }
  }
}
