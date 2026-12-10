import { createReadStream, existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { HttpError, readJson, sendJson } from '../../server/http/app';
import type { RemoteFeature } from '../../server/http/remote';
import type { CreativeDirectorService } from '../creative/director';
import type { GeneralDirectorService } from '../coordinator/general-director';
import type { ProjectRegistry } from '../projects/registry';
import type { LifecycleManager } from '../shared/lifecycle';
import type { IntegrationManager } from '../shared/manager';
import { validatePrompt } from '../shared/security';
import type { IntegrationTool } from '../shared/types';
import type { VideoEngineAdapter } from '../video-engine/adapter';

const PROJECT_ITEM = /^\/api\/vectra\/projects\/([^/]+)$/;
const CREATIVE_ACTION = /^\/api\/vectra\/creative\/([^/]+)\/(conceptualize|produce|evaluate|decide|render|voice|full-produce)$/;
const CREATIVE_ARTIFACT = /^\/api\/vectra\/creative\/([^/]+)\/artifact\/([^/]+)$/;
const PROPOSAL_PRODUCE = /^\/api\/vectra\/creative\/proposals\/([^/]+)\/produce$/;
const COORD_APPROVAL = /^\/api\/vectra\/coordinator\/approvals\/([^/]+)$/;
const TOOLS: ReadonlySet<string> = new Set(['antigravity', 'hermes', 'opencode']);

export interface VectraRoutesDeps {
  projects: ProjectRegistry;
  videoEngine: VideoEngineAdapter;
  creative: CreativeDirectorService;
  coordinator?: GeneralDirectorService;
  integrations?: IntegrationManager;
  lifecycle?: LifecycleManager;
  vectraRoot?: string;
  isRemote: (req: IncomingMessage) => boolean;
  remoteAllows: (req: IncomingMessage, feature: RemoteFeature) => boolean;
}

export function createVectraRoutes(deps: VectraRoutesDeps) {
  const fail = (res: ServerResponse, err: unknown) => {
    if (res.headersSent) return void res.destroy();
    if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
  };

  return (req: IncomingMessage, res: ServerResponse, path: string): boolean => {
    const method = req.method ?? 'GET';

    if (path === '/api/vectra/coordinator/state') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (!deps.coordinator) {
        sendJson(res, 503, { error: 'Coordinator unavailable' });
        return true;
      }
      sendJson(res, 200, deps.coordinator.getState());
      return true;
    }

    if (path === '/api/vectra/coordinator/message') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'messages')) {
        sendJson(res, 403, { error: 'Remote messages disabled' });
        return true;
      }
      if (!deps.coordinator) {
        sendJson(res, 503, { error: 'Coordinator unavailable' });
        return true;
      }
      readJson(req)
        .then(async (body) => {
          const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const text = typeof b.text === 'string' ? b.text : '';
          const actor = deps.isRemote(req) ? 'remote-mobile' : 'local-ui';
          const r = await deps.coordinator!.handleUserMessage(text, actor);
          sendJson(res, r.ok ? 200 : 400, r);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    const appMatch = COORD_APPROVAL.exec(path);
    if (appMatch) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'permissions')) {
        sendJson(res, 403, { error: 'Remote approval requires permissions feature' });
        return true;
      }
      if (!deps.coordinator) {
        sendJson(res, 503, { error: 'Coordinator unavailable' });
        return true;
      }
      readJson(req)
        .then(async (body) => {
          const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const decision = b.decision === 'approve' || b.decision === 'reject' ? b.decision : undefined;
          if (!decision) return sendJson(res, 400, { error: 'Expected decision: approve | reject' });
          const r = await deps.coordinator!.decideApproval(decodeURIComponent(appMatch[1]), decision);
          sendJson(res, r.ok ? 200 : 400, r);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/vectra/creative/proposals') {
      if (method === 'GET') {
        sendJson(res, 200, { proposals: deps.creative.listProposals() });
        return true;
      }
      if (method === 'POST') {
        if (deps.isRemote(req) && !deps.remoteAllows(req, 'messages')) {
          sendJson(res, 403, { error: 'Forbidden' });
          return true;
        }
        readJson(req)
          .then((body) => {
            const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
            const topic = typeof b.topic === 'string' ? b.topic.trim() : '';
            if (!topic) return sendJson(res, 400, { error: 'Topic is required' });
            const proposals = deps.creative.generateProposals({
              topic,
              count: typeof b.count === 'number' ? b.count : 5,
              projectId: typeof b.projectId === 'string' ? b.projectId : undefined,
            });
            sendJson(res, 201, { ok: true, proposals });
          })
          .catch((err) => fail(res, err));
        return true;
      }
    }

    const propProdMatch = PROPOSAL_PRODUCE.exec(path);
    if (propProdMatch && method === 'POST') {
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
        sendJson(res, 403, { error: 'Remote production requires spawn permission' });
        return true;
      }
      deps.creative
        .promoteProposalToProduction(decodeURIComponent(propProdMatch[1]))
        .then((r) => sendJson(res, r.ok ? 200 : 400, r))
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/vectra/system/status') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (!deps.lifecycle) {
        sendJson(res, 503, { error: 'Lifecycle manager unavailable' });
        return true;
      }
      sendJson(res, 200, deps.lifecycle.getStatus());
      return true;
    }

    if (path === '/api/vectra/system/restart') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
        sendJson(res, 403, { error: 'Remote restart requires spawn permission' });
        return true;
      }
      if (!deps.lifecycle) {
        sendJson(res, 503, { error: 'Lifecycle manager unavailable' });
        return true;
      }
      const r = deps.lifecycle.requestRestart();
      sendJson(res, r.ok ? 202 : 409, r);
      return true;
    }

    if (path === '/api/vectra/hub/instruction') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'messages')) {
        sendJson(res, 403, { error: 'Remote messages are disabled (add messages to HABBLAUD_REMOTE_ALLOW)' });
        return true;
      }
      readJson(req)
        .then(async (body) => {
          const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const agentId = typeof b.agentId === 'string' ? b.agentId.trim() : '';
          const promptCheck = validatePrompt(b.prompt);
          if (!promptCheck.ok) return sendJson(res, 400, { ok: false, error: promptCheck.error });
          const actor = deps.isRemote(req) ? 'remote-mobile' : 'local-ui';

          if (agentId === 'vectra:creative-director') {
            const brief = deps.creative.createBrief({ idea: promptCheck.value });
            if (!brief.ok) return sendJson(res, 400, brief);
            const conc = deps.creative.conceptualize(brief.production.id);
            if (!conc.ok) return sendJson(res, 400, conc);
            return sendJson(res, 200, {
              ok: true,
              productionId: brief.production.id,
              message: `Brief y guion creados: ${brief.production.title}`,
            });
          }

          if (agentId === 'vectra:civica-hub') {
            if (!deps.integrations) return sendJson(res, 503, { ok: false, error: 'Integrations unavailable' });
            const civica = deps.projects.get('civica');
            if (!civica) return sendJson(res, 404, { ok: false, error: 'Proyecto Civica no registrado' });
            const tool: IntegrationTool =
              typeof b.tool === 'string' && TOOLS.has(b.tool) ? (b.tool as IntegrationTool) : 'opencode';
            const resSpawn = await deps.integrations.spawn(tool, { cwd: civica.path, prompt: promptCheck.value }, actor);
            return sendJson(res, resSpawn.ok ? 200 : 400, resSpawn);
          }

          if (agentId === 'vectra:superagentes-hub') {
            if (!deps.integrations) return sendJson(res, 503, { ok: false, error: 'Integrations unavailable' });
            const root = deps.vectraRoot || deps.projects.get('vectra-command-center')?.path || '';
            if (!root) return sendJson(res, 404, { ok: false, error: 'Proyecto raíz no encontrado' });
            const tool: IntegrationTool =
              typeof b.tool === 'string' && TOOLS.has(b.tool) ? (b.tool as IntegrationTool) : 'antigravity';
            const resSpawn = await deps.integrations.spawn(tool, { cwd: root, prompt: promptCheck.value }, actor);
            return sendJson(res, resSpawn.ok ? 200 : 400, resSpawn);
          }

          return sendJson(res, 404, { ok: false, error: `Agente de Hub desconocido: ${agentId}` });
        })
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/vectra/projects') {
      if (method === 'GET') {
        sendJson(res, 200, { projects: deps.projects.list() });
        return true;
      }
      if (method === 'POST') {
        if (deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
          sendJson(res, 403, { error: 'Remote project registration requires spawn permission' });
          return true;
        }
        readJson(req)
          .then((body) => {
            const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
            const r = deps.projects.register({
              name: typeof b.name === 'string' ? b.name : undefined,
              path: typeof b.path === 'string' ? b.path : '',
              stack: typeof b.stack === 'string' ? b.stack : undefined,
              description: typeof b.description === 'string' ? b.description : undefined,
            });
            sendJson(res, r.ok ? 201 : 400, r);
          })
          .catch((err) => fail(res, err));
        return true;
      }
      res.setHeader('Allow', 'GET, POST');
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }

    const projMatch = PROJECT_ITEM.exec(path);
    if (projMatch) {
      if (method === 'DELETE') {
        if (deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
          sendJson(res, 403, { error: 'Forbidden' });
          return true;
        }
        const ok = deps.projects.remove(decodeURIComponent(projMatch[1]));
        sendJson(res, ok ? 200 : 404, { ok });
        return true;
      }
    }

    if (path === '/api/vectra/video-engine/status') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      deps.videoEngine
        .checkStatus()
        .then((status) => sendJson(res, 200, status))
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/vectra/video-engine/install') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
        sendJson(res, 403, { error: 'Remote install requires spawn permission' });
        return true;
      }
      deps.videoEngine
        .installFromZip()
        .then((r) => sendJson(res, r.ok ? 200 : 400, r))
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/vectra/creative/productions') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      sendJson(res, 200, { productions: deps.creative.list() });
      return true;
    }

    if (path === '/api/vectra/creative/brief') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'messages')) {
        sendJson(res, 403, { error: 'Remote brief requires messages permission' });
        return true;
      }
      readJson(req)
        .then((body) => {
          const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const r = deps.creative.createBrief({
            title: typeof b.title === 'string' ? b.title : undefined,
            idea: typeof b.idea === 'string' ? b.idea : '',
            projectId: typeof b.projectId === 'string' ? b.projectId : undefined,
          });
          sendJson(res, r.ok ? 201 : 400, r);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    const artMatch = CREATIVE_ARTIFACT.exec(path);
    if (artMatch && method === 'GET') {
      const id = decodeURIComponent(artMatch[1]);
      const name = basename(decodeURIComponent(artMatch[2]));
      const prod = deps.creative.get(id);
      if (!prod) {
        sendJson(res, 404, { error: 'Producción no encontrada' });
        return true;
      }
      const candidates = [join(prod.workDir, 'resultados', name), join(prod.workDir, 'voz', name)];
      const file = candidates.find((p) => existsSync(p));
      if (!file) {
        sendJson(res, 404, { error: 'Archivo no encontrado' });
        return true;
      }
      const ext = name.split('.').pop()?.toLowerCase();
      const mime =
        ext === 'mp4' ? 'video/mp4'
        : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
        : ext === 'wav' ? 'audio/wav'
        : ext === 'json' ? 'application/json'
        : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      createReadStream(file).pipe(res);
      return true;
    }

    const actMatch = CREATIVE_ACTION.exec(path);
    if (actMatch) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const id = decodeURIComponent(actMatch[1]);
      const action = actMatch[2];

      if (action === 'decide' && deps.isRemote(req) && !deps.remoteAllows(req, 'permissions')) {
        sendJson(res, 403, { error: 'Remote approval requires permissions feature' });
        return true;
      }
      if (action !== 'decide' && deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
        sendJson(res, 403, { error: 'Remote creative action requires spawn permission' });
        return true;
      }

      readJson(req)
        .then(async (body) => {
          const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          if (action === 'conceptualize') {
            const r = deps.creative.conceptualize(id, {
              audience: typeof b.audience === 'string' ? b.audience : undefined,
              audiovisualStyle: typeof b.audiovisualStyle === 'string' ? b.audiovisualStyle : undefined,
              objective: typeof b.objective === 'string' ? b.objective : undefined,
            });
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (action === 'produce') {
            const delegateTo =
              typeof b.delegateTo === 'string' && TOOLS.has(b.delegateTo)
                ? (b.delegateTo as IntegrationTool)
                : undefined;
            const r = await deps.creative.startProduction(id, { delegateTo });
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (action === 'evaluate') {
            const r = await deps.creative.evaluate(id);
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (action === 'decide') {
            const decision =
              b.decision === 'approve' || b.decision === 'changes' || b.decision === 'reject'
                ? b.decision
                : undefined;
            if (!decision) {
              return sendJson(res, 400, { error: 'Expected decision: approve | changes | reject' });
            }
            const r = deps.creative.decide(id, decision, typeof b.note === 'string' ? b.note : undefined);
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (action === 'render') {
            const prod = deps.creative.get(id);
            if (!prod) return sendJson(res, 404, { error: 'Producción no encontrada' });
            const step =
              b.step === 'comprobar' || b.step === 'gancho' || b.step === 'video'
                ? b.step
                : 'comprobar';
            const quality = b.quality === 'final' ? 'final' : 'previa';
            const r = await deps.videoEngine.runRenderStep(prod.workDir, step, quality);
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (action === 'voice') {
            const r = await deps.creative.generateVoice(id, {
              voiceId: typeof b.voiceId === 'string' ? b.voiceId : undefined,
              model: typeof b.model === 'string' ? b.model : undefined,
            });
            return sendJson(res, r.ok ? 200 : 400, r);
          }
          if (action === 'full-produce') {
            const delegateTo =
              typeof b.delegateTo === 'string' && TOOLS.has(b.delegateTo)
                ? (b.delegateTo as IntegrationTool)
                : undefined;
            const quality = b.quality === 'final' ? 'final' : 'previa';
            const r = deps.creative.startFullProductionBackground(id, {
              quality,
              voiceId: typeof b.voiceId === 'string' ? b.voiceId : undefined,
              model: typeof b.model === 'string' ? b.model : undefined,
              delegateTo,
            });
            return sendJson(res, r.ok ? 202 : 400, r);
          }
        })
        .catch((err) => fail(res, err));
      return true;
    }

    return false;
  };
}
