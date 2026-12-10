import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, readJson, sendJson } from '../../server/http/app';
import type { RemoteFeature } from '../../server/http/remote';
import type { IntegrationManager } from './manager';
import type { IntegrationTool } from './types';

const TOOLS: ReadonlySet<string> = new Set(['antigravity', 'hermes', 'opencode']);
const INSTRUCTION_ROUTE = /^\/api\/integrations\/sessions\/([^/]+)\/instruction$/;
const STOP_ROUTE = /^\/api\/integrations\/sessions\/([^/]+)\/stop$/;

function parseTool(raw: unknown): IntegrationTool | undefined {
  return typeof raw === 'string' && TOOLS.has(raw) ? (raw as IntegrationTool) : undefined;
}

function parseSessionTarget(rawId: string): { tool?: IntegrationTool; id: string } {
  const decoded = decodeURIComponent(rawId);
  const idx = decoded.indexOf(':');
  if (idx > 0) {
    const prefix = decoded.slice(0, idx);
    if (TOOLS.has(prefix)) {
      return { tool: prefix as IntegrationTool, id: decoded.slice(idx + 1) };
    }
  }
  return { id: decoded };
}

export interface IntegrationRoutesDeps {
  manager: IntegrationManager;
  isRemote: (req: IncomingMessage) => boolean;
  remoteAllows: (req: IncomingMessage, feature: RemoteFeature) => boolean;
  isLoopbackClient: (req: IncomingMessage) => boolean;
}

export function createIntegrationRoutes(deps: IntegrationRoutesDeps) {
  const actorOf = (req: IncomingMessage) => (deps.isRemote(req) ? 'remote-mobile' : 'local-ui');

  const fail = (res: ServerResponse, err: unknown) => {
    if (res.headersSent) return void res.destroy();
    if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
  };

  return (req: IncomingMessage, res: ServerResponse, path: string): boolean => {
    const method = req.method ?? 'GET';

    // Hook receiver: local loopback only (never exposed to remote port)
    if (path === '/api/integrations/antigravity/events') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) || !deps.isLoopbackClient(req)) {
        sendJson(res, 403, { error: 'Antigravity hook events are accepted from loopback only' });
        return true;
      }
      readJson(req)
        .then((body) => {
          const payload = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const r = deps.manager.antigravity.handleHookEvent(payload);
          sendJson(res, r.ok ? 200 : 400, r);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/integrations/status') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      deps.manager
        .getStatusSnapshot()
        .then((tools) => sendJson(res, 200, { tools, audit: deps.manager.getAuditLog(20) }))
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/integrations/sessions') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      deps.manager
        .getAllSessions()
        .then((sessions) => sendJson(res, 200, { sessions }))
        .catch((err) => fail(res, err));
      return true;
    }

    if (path === '/api/integrations/spawn') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'spawn')) {
        sendJson(res, 403, { error: 'Remote spawn is disabled (add spawn to HABBLAUD_REMOTE_ALLOW)' });
        return true;
      }
      readJson(req)
        .then(async (body) => {
          const r = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const tool = parseTool(r.tool);
          if (!tool) return sendJson(res, 400, { error: 'Invalid tool (expected antigravity | hermes | opencode)' });
          const cwd = typeof r.cwd === 'string' ? r.cwd : '';
          const prompt = typeof r.prompt === 'string' ? r.prompt : '';
          const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : undefined;
          const result = await deps.manager.spawn(tool, { cwd, prompt, model }, actorOf(req));
          sendJson(res, result.ok ? 201 : 400, result);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    const instMatch = INSTRUCTION_ROUTE.exec(path);
    if (instMatch) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'messages')) {
        sendJson(res, 403, { error: 'Remote instructions are disabled (add messages to HABBLAUD_REMOTE_ALLOW)' });
        return true;
      }
      readJson(req)
        .then(async (body) => {
          const r = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const target = parseSessionTarget(instMatch[1]);
          const tool = parseTool(r.tool) ?? target.tool;
          if (!tool) return sendJson(res, 400, { error: 'Missing or invalid tool' });
          const prompt = typeof r.prompt === 'string' ? r.prompt : '';
          const result = await deps.manager.sendInstruction(tool, target.id, prompt, actorOf(req));
          sendJson(res, result.ok ? 200 : result.unsupported ? 409 : 400, result);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    const stopMatch = STOP_ROUTE.exec(path);
    if (stopMatch) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (deps.isRemote(req) && !deps.remoteAllows(req, 'messages') && !deps.remoteAllows(req, 'spawn')) {
        sendJson(res, 403, { error: 'Remote stop is disabled' });
        return true;
      }
      readJson(req)
        .then(async (body) => {
          const r = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const target = parseSessionTarget(stopMatch[1]);
          const tool = parseTool(r.tool) ?? target.tool;
          if (!tool) return sendJson(res, 400, { error: 'Missing or invalid tool' });
          const result = await deps.manager.stopExecution(tool, target.id, actorOf(req));
          sendJson(res, result.ok ? 200 : result.unsupported ? 409 : 400, result);
        })
        .catch((err) => fail(res, err));
      return true;
    }

    return false;
  };
}
