#!/usr/bin/env node
/**
 * Official Google Antigravity hook bridge for Vectra Command Center.
 * Reads Antigravity hook JSON from stdin, forwards it to local Vectra server
 * (/api/integrations/antigravity/events), and outputs `{}` (fail-open).
 */
const port = Number(process.env.HABBLAUD_PORT || process.env.VECTRA_PORT || 4747);
const url = `http://127.0.0.1:${port}/api/integrations/antigravity/events`;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});

process.stdin.on('end', async () => {
  try {
    if (raw.trim()) {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw,
        signal: AbortSignal.timeout(2_500),
      }).catch(() => undefined);
    }
  } finally {
    process.stdout.write('{}\n');
  }
});
