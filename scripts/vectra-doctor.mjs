#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { AntigravityAdapter } from '../integrations/antigravity/adapter';
import { HermesAdapter } from '../integrations/hermes/adapter';
import { OpenCodeAdapter } from '../integrations/opencode/adapter';

async function main() {
  console.log('=== VECTRA COMMAND CENTER - DIAGNOSTICS ===');
  console.log(`OS: ${process.platform} (${process.arch}) | Node: ${process.version}`);

  const agy = new AntigravityAdapter();
  const hermes = new HermesAdapter();
  const oc = new OpenCodeAdapter();

  for (const adapter of [agy, hermes, oc]) {
    const inst = await adapter.detectInstallation();
    const avail = await adapter.checkAvailability();
    console.log(`\n[${adapter.displayName}]`);
    console.log(`  Installed: ${inst.installed} | Version: ${inst.version ?? 'n/a'}`);
    console.log(`  Binary:    ${inst.binaryPath ?? 'not found'}`);
    console.log(`  Data dir:  ${inst.dataPath ?? 'n/a'} (exists=${inst.dataPath ? existsSync(inst.dataPath) : false})`);
    console.log(`  Status:    ${avail.available ? 'READY' : 'OFFLINE'} (${avail.mode})${avail.reason ? ` - ${avail.reason}` : ''}`);
  }

  const hermesCfg = hermes.getConfigSummary();
  console.log('\n[Hermes -> OpenCode Relationship]');
  console.log(`  Uses OpenCode inference provider: ${hermesCfg.usesOpenCodeProvider} (${hermesCfg.provider ?? 'none'})`);
  console.log(`  Default model: ${hermesCfg.model ?? 'n/a'}`);

  console.log('\n[Local Network Interfaces (for mobile LAN access)]');
  const nets = networkInterfaces();
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) {
        console.log(`  ${name}: ${a.address}`);
      }
    }
  }
  console.log('\nRun `npm start` for local UI (http://127.0.0.1:4747) or configure remote HTTPS on port 4748.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
