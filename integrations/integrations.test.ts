import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AccountsService } from '../server/accounts/service';
import { NameStore } from '../server/model/names';
import { Office } from '../server/model/office';
import { AntigravityAdapter } from './antigravity/adapter';
import { HermesAdapter, parseHermesConfigSummary } from './hermes/adapter';
import { OpenCodeAdapter } from './opencode/adapter';
import { createIntegrationRoutes } from './shared/http';
import { IntegrationManager } from './shared/manager';
import { AuditLogger, maskSensitiveText, validateProjectDir, validatePrompt } from './shared/security';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Security & Input Validation', () => {
  it('validates project directories and enforces workspace root isolation', () => {
    const root = makeTempDir('vectra-root-');
    const sub = mkdtempSync(join(root, 'proj-'));
    const outside = makeTempDir('vectra-out-');
    const filePath = join(root, 'not-a-dir.txt');
    writeFileSync(filePath, 'hello', 'utf8');

    expect(validateProjectDir(sub, [root]).ok).toBe(true);
    expect(validateProjectDir(outside, [root]).ok).toBe(false);
    expect(validateProjectDir('relative/path').ok).toBe(false);
    expect(validateProjectDir(`${root}\0evil`).ok).toBe(false);
    expect(validateProjectDir(filePath).ok).toBe(false);
    expect(validateProjectDir(join(root, 'missing-dir')).ok).toBe(false);
  });

  it('validates prompts and masks secrets in audit logs', () => {
    expect(validatePrompt('   ').ok).toBe(false);
    expect(validatePrompt('hello\0world').ok).toBe(false);
    expect(validatePrompt('x'.repeat(20_000)).ok).toBe(false);
    expect(validatePrompt('Run unit tests').ok).toBe(true);

    const masked = maskSensitiveText('Authorization: Bearer secret-token-123 sk-1234567890abcd password=mysecret');
    expect(masked).not.toContain('secret-token-123');
    expect(masked).not.toContain('sk-1234567890abcd');
    expect(masked).not.toContain('mysecret');

    const auditDir = makeTempDir('vectra-audit-');
    const audit = new AuditLogger(join(auditDir, 'audit.jsonl'));
    const entry = audit.record({
      actor: 'remote-mobile',
      action: 'spawn',
      tool: 'antigravity',
      ok: true,
      detail: 'token=abc12345',
    });
    expect(entry.detail).not.toContain('abc12345');
    expect(audit.list(5)).toHaveLength(1);
  });
});

describe('Antigravity Adapter', () => {
  it('detects real Antigravity installation and handles official hook lifecycle', async () => {
    const adapter = new AntigravityAdapter();
    const inst = await adapter.detectInstallation();
    expect(inst.installed).toBe(true);
    expect(inst.binaryPath).toBeTruthy();

    const avail = await adapter.checkAvailability();
    expect(avail.available).toBe(true);

    const caps = adapter.getCapabilities();
    expect(caps.canObserveSessions).toBe(true);
    expect(caps.canSpawnSession).toBe(true);
    expect(caps.limitations.length).toBeGreaterThan(0);

    // Simulate official Antigravity hooks
    const cwd = makeTempDir('vectra-agy-');
    expect(adapter.handleHookEvent({ conversationId: 'conv-test-1', hookEventName: 'SessionStart', cwd }).ok).toBe(true);
    expect(adapter.handleHookEvent({ conversationId: 'conv-test-1', hookEventName: 'PreInvocation', cwd }).ok).toBe(true);
    expect(
      adapter.handleHookEvent({
        conversationId: 'conv-test-1',
        hookEventName: 'PreToolUse',
        toolCall: { id: 'tc-1', name: 'run_command' },
        cwd,
      }).ok,
    ).toBe(true);
    expect(
      adapter.handleHookEvent({
        conversationId: 'conv-test-1',
        hookEventName: 'PostToolUse',
        toolCall: { id: 'tc-1', name: 'run_command' },
        error: 'Command failed',
        cwd,
      }).ok,
    ).toBe(true);
    expect(adapter.handleHookEvent({ conversationId: 'conv-test-1', hookEventName: 'Stop', cwd }).ok).toBe(true);

    const sessions = await adapter.readActivity();
    const hookSess = sessions.find((s) => s.externalId === 'conv-test-1');
    expect(hookSess).toBeDefined();
    expect(hookSess?.lastError).toContain('Command failed');
    expect(hookSess?.controllable).toBe(false);

    const instRes = await adapter.sendInstruction('conv-test-1', 'hello');
    expect(instRes.ok).toBe(false);
    expect(instRes.unsupported).toBe(true);

    const stopRes = await adapter.stopExecution('conv-test-1');
    expect(stopRes.ok).toBe(false);
    expect(stopRes.unsupported).toBe(true);
  });
});

describe('Hermes + OpenCode Adapters', () => {
  it('detects Hermes installation, OpenCode relationship, and reads state.db', { timeout: 15_000 }, async () => {
    const hermes = new HermesAdapter();
    const inst = await hermes.detectInstallation();
    expect(inst.installed).toBe(true);
    const cfg = hermes.getConfigSummary();
    expect(typeof cfg.usesOpenCodeProvider).toBe('boolean');

    // Verify parseHermesConfigSummary on synthetic config
    const tmp = makeTempDir('vectra-hermes-cfg-');
    const cfgFile = join(tmp, 'config.yaml');
    writeFileSync(cfgFile, 'model:\n  default: deepseek-v4-flash\n  provider: opencode-go\n', 'utf8');
    const parsed = parseHermesConfigSummary(cfgFile);
    expect(parsed.usesOpenCodeProvider).toBe(true);
    expect(parsed.model).toBe('deepseek-v4-flash');

    const sessions = await hermes.readActivity();
    expect(Array.isArray(sessions)).toBe(true);
  });

  it('detects OpenCode installation and reads opencode.db', async () => {
    const oc = new OpenCodeAdapter();
    const inst = await oc.detectInstallation();
    expect(inst.installed).toBe(true);
    const avail = await oc.checkAvailability();
    expect(avail.available).toBe(true);
    const sessions = await oc.readActivity();
    expect(Array.isArray(sessions)).toBe(true);
  });
});

describe('IntegrationManager & HTTP Security Routes', () => {
  it('bridges sessions to Office and enforces remote/loopback security', { timeout: 15_000 }, async () => {
    const dataDir = makeTempDir('vectra-mgr-');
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
    const manager = new IntegrationManager({ office, accounts, dataDir, pollMs: 60_000 });
    await manager.start();

    let remoteFlag = false;
    let allowSpawn = false;
    let loopbackFlag = true;
    const router = createIntegrationRoutes({
      manager,
      isRemote: () => remoteFlag,
      remoteAllows: (_req, f) => (f === 'spawn' ? allowSpawn : false),
      isLoopbackClient: () => loopbackFlag,
    });

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!router(req, res, url.pathname)) {
        res.statusCode = 404;
        res.end('Not found');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Status endpoint works
      const stRes = await fetch(`${base}/api/integrations/status`);
      expect(stRes.status).toBe(200);
      const stJson = (await stRes.json()) as { tools: Array<{ tool: string }> };
      expect(stJson.tools.map((t) => t.tool)).toEqual(['antigravity', 'hermes', 'opencode']);

      // 2. Hook endpoint accepts loopback
      const hookRes = await fetch(`${base}/api/integrations/antigravity/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'http-conv-1', hookEventName: 'SessionStart', cwd: dataDir }),
      });
      expect(hookRes.status).toBe(200);

      // 3. Hook endpoint blocks remote & non-loopback
      remoteFlag = true;
      const remoteHookRes = await fetch(`${base}/api/integrations/antigravity/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'http-conv-2', hookEventName: 'SessionStart', cwd: dataDir }),
      });
      expect(remoteHookRes.status).toBe(403);

      // 4. Remote spawn blocked when HABBLAUD_REMOTE_ALLOW lacks 'spawn'
      const remoteSpawnRes = await fetch(`${base}/api/integrations/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'antigravity', cwd: dataDir, prompt: 'test' }),
      });
      expect(remoteSpawnRes.status).toBe(403);

      // 5. Invalid spawn input rejected with 400
      remoteFlag = false;
      loopbackFlag = true;
      const badSpawnRes = await fetch(`${base}/api/integrations/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'antigravity', cwd: 'relative/bad', prompt: 'test' }),
      });
      expect(badSpawnRes.status).toBe(400);
    } finally {
      await manager.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
