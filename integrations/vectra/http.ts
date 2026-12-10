import { createReadStream, existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { HttpError, readJson, sendJson } from '../../server/http/app';
import type { RemoteFeature } from '../../server/http/remote';
import type { CreativeDirectorService } from '../creative/director';
import type { ProjectRegistry } from '../projects/registry';
import type { IntegrationTool } from '../shared/types';
import type { VideoEngineAdapter } from '../video-engine/adapter';

const PROJECT_ITEM = /^\/api\/vectra\/projects\/([^/]+)$/;
const CREATIVE_ACTION = /^\/api\/vectra\/creative\/([^/]+)\/(conceptualize|produce|evaluate|decide|render|voice|full-produce)$/;
const CREATIVE_ARTIFACT = /^\/api\/vectra\/creative\/([^/]+)\/artifact\/([^/]+)$/;
const TOOLS: ReadonlySet<string> = new Set(['antigravity', 'hermes', 'opencode']);

export interface VectraRoutesDeps {
  projects: ProjectRegistry;
  videoEngine: VideoEngineAdapter;
  creative: CreativeDirectorService;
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
            const r = await deps.creative.produceFull(id, {
              quality,
              voiceId: typeof b.voiceId === 'string' ? b.voiceId : undefined,
              model: typeof b.model === 'string' ? b.model : undefined,
              delegateTo,
            });
            return sendJson(res, r.ok ? 200 : 400, r);
          }
        })
        .catch((err) => fail(res, err));
      return true;
    }

    return false;
  };
}
