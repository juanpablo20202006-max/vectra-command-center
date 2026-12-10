import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { validateProjectDir } from '../shared/security';
import type { IntegrationTool } from '../shared/types';

export interface RegisteredProject {
  id: string;
  name: string;
  path: string;
  gitRemote?: string;
  branch?: string;
  stack?: string;
  description?: string;
  allowedTools: IntegrationTool[];
  source: 'builtin' | 'discovered' | 'user';
  addedAt: number;
}

export interface ProjectRegistryOptions {
  dataDir: string;
  vectraRoot: string;
  allowedRoots?: readonly string[];
}

function readGitMeta(dir: string): { gitRemote?: string; branch?: string } {
  if (!existsSync(join(dir, '.git'))) return {};
  try {
    const remote = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
      timeout: 2_000,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    const branch = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeout: 2_000,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    return { gitRemote: remote || undefined, branch: branch || undefined };
  } catch {
    return {};
  }
}

export class ProjectRegistry {
  private readonly file: string;
  private projects: RegisteredProject[] = [];

  constructor(private readonly opts: ProjectRegistryOptions) {
    this.file = join(opts.dataDir, 'vectra-projects.json');
    this.load();
    this.ensureDefaults();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        this.projects = raw.filter(
          (p): p is RegisteredProject =>
            Boolean(p && typeof p === 'object' && typeof p.id === 'string' && typeof p.path === 'string'),
        );
      }
    } catch {
      this.projects = [];
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, `${JSON.stringify(this.projects, null, 2)}\n`, 'utf8');
    } catch {
      // Non-fatal
    }
  }

  private ensureDefaults(): void {
    let changed = false;

    // 1. Vectra Command Center itself
    if (existsSync(this.opts.vectraRoot) && !this.projects.some((p) => p.id === 'vectra-command-center')) {
      const git = readGitMeta(this.opts.vectraRoot);
      this.projects.push({
        id: 'vectra-command-center',
        name: 'Vectra Command Center',
        path: this.opts.vectraRoot,
        ...git,
        stack: 'TypeScript · Node 22 · Vite · Habblaud',
        description: 'Local-first AI agent & creative production command center.',
        allowedTools: ['antigravity', 'hermes', 'opencode'],
        source: 'builtin',
        addedAt: Date.now(),
      });
      changed = true;
    }

    // 2. Discovered Civica project (verify remote matches termijow/civica)
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const civicaCandidates = [
      join(home, 'civica'),
      join(home, 'repos', 'civica'),
    ];
    for (const dir of civicaCandidates) {
      if (!existsSync(dir) || this.projects.some((p) => p.id === 'civica')) continue;
      const git = readGitMeta(dir);
      if (git.gitRemote && /termijow\/civica/i.test(git.gitRemote)) {
        this.projects.push({
          id: 'civica',
          name: 'Civica',
          path: dir,
          ...git,
          stack: 'NestJS 11 · Prisma · Next.js 16 · PostgreSQL',
          description: 'Discovered local Civica repository (verified remote termijow/civica).',
          allowedTools: ['antigravity', 'hermes', 'opencode'],
          source: 'discovered',
          addedAt: Date.now(),
        });
        changed = true;
      }
    }

    // 3. NeoPOS project if present
    const neoposDir = join(home, 'NeoPOS');
    if (existsSync(neoposDir) && !this.projects.some((p) => p.id === 'neopos')) {
      const git = readGitMeta(neoposDir);
      this.projects.push({
        id: 'neopos',
        name: 'NeoPOS',
        path: neoposDir,
        ...git,
        stack: 'POS & Inventory System',
        description: 'Local NeoPOS project directory.',
        allowedTools: ['antigravity', 'hermes', 'opencode'],
        source: 'discovered',
        addedAt: Date.now(),
      });
      changed = true;
    }

    if (changed) this.save();
  }

  list(): RegisteredProject[] {
    return this.projects.map((p) => ({ ...p }));
  }

  get(id: string): RegisteredProject | undefined {
    return this.projects.find((p) => p.id === id);
  }

  register(input: {
    name?: string;
    path: string;
    stack?: string;
    description?: string;
    allowedTools?: IntegrationTool[];
  }): { ok: true; project: RegisteredProject } | { ok: false; error: string } {
    const check = validateProjectDir(input.path, this.opts.allowedRoots);
    if (!check.ok) return { ok: false, error: check.error };

    const existing = this.projects.find(
      (p) => p.path.toLowerCase() === check.value.toLowerCase(),
    );
    if (existing) {
      return { ok: true, project: existing };
    }

    const name = input.name?.trim() || basename(check.value);
    const slugBase = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'project';
    let id = slugBase;
    let n = 2;
    while (this.projects.some((p) => p.id === id)) {
      id = `${slugBase}-${n++}`;
    }

    const git = readGitMeta(check.value);
    const project: RegisteredProject = {
      id,
      name,
      path: check.value,
      ...git,
      stack: input.stack?.trim() || undefined,
      description: input.description?.trim() || undefined,
      allowedTools: input.allowedTools?.length ? input.allowedTools : ['antigravity', 'hermes', 'opencode'],
      source: 'user',
      addedAt: Date.now(),
    };
    this.projects.push(project);
    this.save();
    return { ok: true, project };
  }

  remove(id: string): boolean {
    const idx = this.projects.findIndex((p) => p.id === id && p.source === 'user');
    if (idx < 0) return false;
    this.projects.splice(idx, 1);
    this.save();
    return true;
  }
}
