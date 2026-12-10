import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface BinaryProbeResult {
  found: boolean;
  path?: string;
  version?: string;
}

/**
 * Resolves the first existing executable path from candidate paths or system PATH
 * without invoking a shell.
 */
export async function findBinary(
  names: readonly string[],
  candidatePaths: readonly string[] = [],
): Promise<string | undefined> {
  for (const p of candidatePaths) {
    if (p && existsSync(p)) return p;
  }
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of names) {
    const resolved = await new Promise<string | undefined>((resolve) => {
      execFile(finder, [name], { timeout: 3_000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return resolve(undefined);
        const first = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && existsSync(l));
        resolve(first);
      });
    });
    if (resolved) return resolved;
  }
  return undefined;
}

/**
 * Executes `<binary> --version` safely (no shell) and extracts the first version-like line.
 */
export async function probeBinaryVersion(
  binaryPath: string,
  args: readonly string[] = ['--version'],
  timeoutMs = 5_000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
    const file = isCmd ? 'cmd.exe' : binaryPath;
    const finalArgs = isCmd ? ['/c', binaryPath, ...args] : [...args];
    execFile(file, finalArgs, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      const text = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
      if (err && !text) return resolve(undefined);
      const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (!firstLine) return resolve(undefined);
      const verMatch = /\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)\b/.exec(firstLine);
      resolve(verMatch ? verMatch[1] : firstLine.slice(0, 80));
    });
  });
}

export function userHomeDir(): string {
  return process.env.USERPROFILE || process.env.HOME || '';
}

export function windowsLocalAppData(): string {
  return process.env.LOCALAPPDATA || join(userHomeDir(), 'AppData', 'Local');
}
