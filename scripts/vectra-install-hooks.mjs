#!/usr/bin/env node
/**
 * Safely installs Vectra's Antigravity hooks into ~/.gemini/config/hooks.json
 * (creating a timestamped .bak backup before modifying any existing file).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const hookScript = resolve(__dirname, 'antigravity-hook.mjs');
const home = process.env.USERPROFILE || process.env.HOME || '';
const hooksFile = join(home, '.gemini', 'config', 'hooks.json');
const cmd = `node "${hookScript}"`;

const EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'];
const MATCHER_EVENTS = ['PreToolUse', 'PostToolUse'];

let config = {};
if (existsSync(hooksFile)) {
  const backup = `${hooksFile}.bak.${Date.now()}`;
  copyFileSync(hooksFile, backup);
  console.log(`Backup created: ${backup}`);
  try {
    config = JSON.parse(readFileSync(hooksFile, 'utf8'));
  } catch {
    console.error(`Existing ${hooksFile} is not valid JSON. Aborting without changes.`);
    process.exit(1);
  }
}

config.hooks = config.hooks && typeof config.hooks === 'object' ? config.hooks : {};

for (const ev of EVENTS) {
  const list = Array.isArray(config.hooks[ev]) ? config.hooks[ev] : [];
  const exists = list.some((h) => h && h.command === cmd);
  if (!exists) {
    list.push({ type: 'command', command: cmd });
  }
  config.hooks[ev] = list;
}

for (const ev of MATCHER_EVENTS) {
  const list = Array.isArray(config.hooks[ev]) ? config.hooks[ev] : [];
  const exists = list.some(
    (g) => g && Array.isArray(g.hooks) && g.hooks.some((h) => h && h.command === cmd),
  );
  if (!exists) {
    list.push({ matcher: '.*', hooks: [{ type: 'command', command: cmd }] });
  }
  config.hooks[ev] = list;
}

mkdirSync(dirname(hooksFile), { recursive: true });
writeFileSync(hooksFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
console.log(`Antigravity hooks installed in ${hooksFile}`);
