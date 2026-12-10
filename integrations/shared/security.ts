import { appendFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import type { IntegrationLogEvent, IntegrationTool } from './types';

export const PROMPT_MAX_CHARS = 16_000;
export const CWD_MAX_CHARS = 1_024;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Validates that a project working directory is an absolute, existing directory
 * without null bytes, and optionally inside one of `allowedRoots` (project isolation).
 */
export function validateProjectDir(
  rawCwd: unknown,
  allowedRoots?: readonly string[],
): ValidationResult<string> {
  if (typeof rawCwd !== 'string') {
    return { ok: false, error: 'Project directory must be a string' };
  }
  const trimmed = rawCwd.trim();
  if (!trimmed || trimmed.length > CWD_MAX_CHARS || trimmed.includes('\0')) {
    return { ok: false, error: 'Invalid project directory path' };
  }
  const hasWinDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isAbsolute(trimmed) && !hasWinDrive) {
    return { ok: false, error: 'Project directory must be an absolute path' };
  }
  const resolved = resolve(trimmed);
  if (!existsSync(resolved)) {
    return { ok: false, error: `Project directory does not exist: ${resolved}` };
  }
  let real: string;
  try {
    const st = statSync(resolved);
    if (!st.isDirectory()) {
      return { ok: false, error: `Path is not a directory: ${resolved}` };
    }
    real = realpathSync(resolved);
  } catch {
    return { ok: false, error: `Cannot access project directory: ${resolved}` };
  }

  if (allowedRoots && allowedRoots.length > 0) {
    const normReal = process.platform === 'win32' ? real.toLowerCase() : real;
    const inside = allowedRoots.some((root) => {
      try {
        const realRoot = realpathSync(resolve(root));
        const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
        return normReal === normRoot || normReal.startsWith(normRoot.endsWith(sep) ? normRoot : normRoot + sep);
      } catch {
        return false;
      }
    });
    if (!inside) {
      return { ok: false, error: 'Project directory is outside allowed workspace roots' };
    }
  }

  return { ok: true, value: real };
}

/**
 * Validates an instruction prompt before passing it to an agent CLI or stdin stream.
 */
export function validatePrompt(rawPrompt: unknown, maxChars = PROMPT_MAX_CHARS): ValidationResult<string> {
  if (typeof rawPrompt !== 'string') {
    return { ok: false, error: 'Prompt must be a string' };
  }
  if (rawPrompt.includes('\0')) {
    return { ok: false, error: 'Prompt contains invalid null byte' };
  }
  const trimmed = rawPrompt.trim();
  if (!trimmed) {
    return { ok: false, error: 'Prompt cannot be empty' };
  }
  if (trimmed.length > maxChars) {
    return { ok: false, error: `Prompt exceeds maximum length (${maxChars} chars)` };
  }
  return { ok: true, value: trimmed };
}

/**
 * Masks common secret patterns (tokens, API keys, passwords) before logging.
 */
export function maskSensitiveText(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***')
    .replace(/((?:token|secret|password|api_key|apikey)\s*[=:]\s*)[^\s"']+/gi, '$1***');
}

export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  tool?: IntegrationTool | string;
  sessionId?: string;
  cwd?: string;
  ok: boolean;
  detail?: string;
}

/**
 * Records security-relevant control actions (spawn, instruction, stop, permission)
 * in memory and optionally to a local JSONL audit log file.
 */
export class AuditLogger {
  private readonly entries: AuditEntry[] = [];
  private readonly maxMemory: number;

  constructor(
    private readonly logFile?: string,
    maxMemory = 500,
  ) {
    this.maxMemory = maxMemory;
  }

  record(entry: Omit<AuditEntry, 'at'>): AuditEntry {
    const full: AuditEntry = {
      at: new Date().toISOString(),
      ...entry,
      detail: entry.detail ? maskSensitiveText(entry.detail).slice(0, 300) : undefined,
    };
    this.entries.push(full);
    if (this.entries.length > this.maxMemory) {
      this.entries.shift();
    }
    if (this.logFile) {
      try {
        mkdirSync(dirname(this.logFile), { recursive: true });
        appendFileSync(this.logFile, `${JSON.stringify(full)}\n`, 'utf8');
      } catch {
        // Non-fatal if audit file cannot be written
      }
    }
    return full;
  }

  list(limit = 100): AuditEntry[] {
    return this.entries.slice(-Math.max(1, limit)).reverse();
  }
}

/**
 * Bounded in-memory event ring buffer for each integration adapter.
 */
export class AdapterEventLog {
  private readonly items: IntegrationLogEvent[] = [];

  constructor(
    private readonly tool: IntegrationTool,
    private readonly maxItems = 200,
  ) {}

  add(level: IntegrationLogEvent['level'], event: string, message: string, sessionId?: string): void {
    this.items.push({
      at: Date.now(),
      tool: this.tool,
      level,
      event,
      message: maskSensitiveText(message).slice(0, 400),
      ...(sessionId ? { sessionId } : {}),
    });
    if (this.items.length > this.maxItems) {
      this.items.shift();
    }
  }

  list(limit = 50): IntegrationLogEvent[] {
    return this.items.slice(-Math.max(1, limit)).reverse();
  }
}
