import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AccountsService } from '../server/accounts/service';
import { NameStore } from '../server/model/names';
import { Office } from '../server/model/office';
import { CreativeDirectorService } from './creative/director';
import { ProjectRegistry } from './projects/registry';
import { IntegrationManager } from './shared/manager';
import { createVectraRoutes } from './vectra/http';
import { DEFAULT_VIDEO_ZIP_PATH, VideoEngineAdapter } from './video-engine/adapter';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // Ignore transient Windows handle lock on temp dir cleanup
    }
  }
});

describe('Project Discovery (Civica & Vectra)', () => {
  it('discovers Civica with verified GitHub remote and registers custom projects', () => {
    const dataDir = makeTempDir('vectra-proj-');
    const vectraRoot = 'C:\\Users\\JUAN PABLO\\repos\\vectra-command-center';
    const registry = new ProjectRegistry({ dataDir, vectraRoot });
    const list = registry.list();

    const vectra = list.find((p) => p.id === 'vectra-command-center');
    expect(vectra).toBeDefined();

    const civica = list.find((p) => p.id === 'civica');
    expect(civica).toBeDefined();
    expect(civica?.path).toBe('C:\\Users\\JUAN PABLO\\civica');
    expect(civica?.gitRemote).toContain('termijow/civica');

    const customDir = makeTempDir('vectra-custom-proj-');
    const addRes = registry.register({ name: 'Custom Demo', path: customDir });
    expect(addRes.ok).toBe(true);
    if (addRes.ok) {
      expect(registry.remove(addRes.project.id)).toBe(true);
    }

    const badRes = registry.register({ name: 'Bad', path: 'relative/path' });
    expect(badRes.ok).toBe(false);
  });
});

describe('Video Engine ZIP Integration (videos-explicativos-claude.zip)', () => {
  it('verifies ZIP exists, extracts safely to isolated dir, checks deps, and scaffolds a project', { timeout: 20_000 }, async () => {
    expect(existsSync(DEFAULT_VIDEO_ZIP_PATH)).toBe(true);
    const dataDir = makeTempDir('vectra-vid-');
    const adapter = new VideoEngineAdapter(dataDir);

    const installRes = await adapter.installFromZip();
    expect(installRes.ok).toBe(true);
    expect(adapter.isInstalled()).toBe(true);

    const status = await adapter.checkStatus();
    expect(status.zipExists).toBe(true);
    expect(status.installed).toBe(true);

    const projDir = makeTempDir('vectra-vid-proj-');
    const scaffold = adapter.scaffoldProject(projDir, {
      voiceText: 'Hola mundo de Vectra Command Center.',
      title: 'Test Video',
    });
    expect(scaffold.ok).toBe(true);
    expect(existsSync(join(projDir, 'voz.txt'))).toBe(true);
    expect(existsSync(join(projDir, 'escena.html'))).toBe(true);
    expect(existsSync(join(projDir, 'estilo.json'))).toBe(true);
  });
});

describe('Creative Direction & Vectra HTTP API', () => {
  it('runs 6-stage creative workflow, syncs office presence, and enforces remote permissions', { timeout: 45_000 }, async () => {
    const dataDir = makeTempDir('vectra-cd-');
    const names = new NameStore(join(dataDir, 'names.json'));
    const accounts = new AccountsService({ dirs: [], home: dataDir, env: {}, onChange: () => {} });
    const office = new Office({
      names,
      version: '1.0.7',
      startedAt: Date.now(),
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
    });
    const integrations = new IntegrationManager({ office, accounts, dataDir, pollMs: 60_000 });
    const projects = new ProjectRegistry({
      dataDir,
      vectraRoot: 'C:\\Users\\JUAN PABLO\\repos\\vectra-command-center',
    });
    const videoEngine = new VideoEngineAdapter(dataDir);
    const creative = new CreativeDirectorService({
      dataDir,
      office,
      accounts,
      projects,
      videoEngine,
      integrations,
    });
    creative.syncOfficePresence();

    let remoteFlag = false;
    let allowPerms = false;
    let allowMessages = false;
    let allowSpawn = false;
    const router = createVectraRoutes({
      projects,
      videoEngine,
      creative,
      isRemote: () => remoteFlag,
      remoteAllows: (_req, f) =>
        f === 'permissions' ? allowPerms : f === 'messages' ? allowMessages : f === 'spawn' ? allowSpawn : false,
    });

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!router(req, res, url.pathname)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Brief
      const bRes = await fetch(`${base}/api/vectra/creative/brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idea: 'Video promocional para Civica', projectId: 'civica' }),
      });
      expect(bRes.status).toBe(201);
      const bJson = (await bRes.json()) as { production: { id: string } };
      const prodId = bJson.production.id;

      // 2. Conceptualize
      const cRes = await fetch(`${base}/api/vectra/creative/${prodId}/conceptualize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(cRes.status).toBe(200);

      // 3. Produce
      const pRes = await fetch(`${base}/api/vectra/creative/${prodId}/produce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(pRes.status).toBe(200);

      // 4. Evaluate
      const eRes = await fetch(`${base}/api/vectra/creative/${prodId}/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(eRes.status).toBe(200);

      // 5. Remote approval blocked without 'permissions'
      remoteFlag = true;
      allowPerms = false;
      const deniedDecide = await fetch(`${base}/api/vectra/creative/${prodId}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      });
      expect(deniedDecide.status).toBe(403);

      // 6. Local approval succeeds
      remoteFlag = false;
      const okDecide = await fetch(`${base}/api/vectra/creative/${prodId}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', note: 'Aprobado para fase final' }),
      });
      expect(okDecide.status).toBe(200);
      expect(creative.get(prodId)?.stage).toBe('approved');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
