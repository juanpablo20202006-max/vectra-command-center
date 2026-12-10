import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findBinary } from '../shared/binary';

export const DEFAULT_VIDEO_ZIP_PATH =
  'C:\\Users\\JUAN PABLO\\AppData\\Local\\Packages\\5319275A.WhatsAppDesktop_cv1g1gvanyjgm\\LocalState\\sessions\\9DD7115970AAC8F4C43D76BD3DA2D7035D01763F\\transfers\\2026-49\\videos-explicativos-claude.zip';

export interface VideoEngineDepsStatus {
  zipExists: boolean;
  zipPath: string;
  installed: boolean;
  installDir: string;
  nodeOk: boolean;
  pythonOk: boolean;
  ffmpegOk: boolean;
  chromeOk: boolean;
  playwrightOk: boolean;
  missing: string[];
}

export interface VideoRenderResult {
  ok: boolean;
  command: string;
  stdout: string;
  stderr: string;
  artifacts: string[];
}

function execAsync(
  file: string,
  args: readonly string[],
  cwd?: string,
  timeoutMs = 120_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { cwd, timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: (stdout ?? '').trim(),
          stderr: (stderr ?? '').trim(),
        });
      },
    );
  });
}

/**
 * Isolated adapter for the `videos-explicativos-claude.zip` HTML/SVG/JS + Playwright + FFmpeg video engine.
 * Never modifies the original ZIP file.
 */
export class VideoEngineAdapter {
  readonly zipPath: string;
  readonly installRoot: string;
  readonly engineDir: string;

  constructor(dataDir: string, zipPath = DEFAULT_VIDEO_ZIP_PATH) {
    this.zipPath = zipPath;
    this.installRoot = join(dataDir, 'video-engine');
    this.engineDir = join(this.installRoot, 'videos-explicativos-claude');
  }

  isInstalled(): boolean {
    return (
      existsSync(join(this.engineDir, 'scripts', 'render.mjs')) &&
      existsSync(join(this.engineDir, 'motor', 'explica.js'))
    );
  }

  /**
   * Safely extracts the original ZIP into Vectra's isolated dataDir without modifying the ZIP.
   */
  async installFromZip(): Promise<{ ok: boolean; error?: string; installDir: string }> {
    if (!existsSync(this.zipPath)) {
      return { ok: false, error: `ZIP not found at ${this.zipPath}`, installDir: this.engineDir };
    }
    if (this.isInstalled()) {
      return { ok: true, installDir: this.engineDir };
    }
    mkdirSync(this.installRoot, { recursive: true });
    if (process.platform === 'win32') {
      const res = await execAsync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${this.zipPath.replace(/'/g, "''")}' -DestinationPath '${this.installRoot.replace(/'/g, "''")}' -Force`,
      ]);
      if (!res.ok) {
        return { ok: false, error: res.stderr || 'Expand-Archive failed', installDir: this.engineDir };
      }
    } else {
      const res = await execAsync('unzip', ['-oq', this.zipPath, '-d', this.installRoot]);
      if (!res.ok) {
        return { ok: false, error: res.stderr || 'unzip failed', installDir: this.engineDir };
      }
    }
    return {
      ok: this.isInstalled(),
      installDir: this.engineDir,
      ...(this.isInstalled() ? {} : { error: 'Extracted archive is missing scripts/render.mjs' }),
    };
  }

  async checkStatus(): Promise<VideoEngineDepsStatus> {
    const zipExists = existsSync(this.zipPath);
    const installed = this.isInstalled();
    const [pythonBin, ffmpegBin, chromeBin] = await Promise.all([
      findBinary(['python', 'python3']),
      findBinary(['ffmpeg']),
      findBinary(
        ['chrome', 'google-chrome'],
        [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ],
      ),
    ]);
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const playwrightOk =
      existsSync(join(this.engineDir, 'node_modules', 'playwright')) ||
      existsSync(join(home, 'Documents', 'Videos explicativos', 'node_modules', 'playwright')) ||
      existsSync(join(home, 'Documentos', 'Videos explicativos', 'node_modules', 'playwright'));

    const missing: string[] = [];
    if (!zipExists) missing.push('source-zip');
    if (!installed) missing.push('extracted-engine');
    if (!pythonBin) missing.push('python');
    if (!ffmpegBin) missing.push('ffmpeg');
    if (!chromeBin) missing.push('chrome');
    if (!playwrightOk) missing.push('playwright');

    return {
      zipExists,
      zipPath: this.zipPath,
      installed,
      installDir: this.engineDir,
      nodeOk: true,
      pythonOk: Boolean(pythonBin),
      ffmpegOk: Boolean(ffmpegBin),
      chromeOk: Boolean(chromeBin),
      playwrightOk,
      missing,
    };
  }

  /**
   * Scaffolds a video project directory using the engine's official `plantillas/escena.html` template.
   */
  scaffoldProject(
    projectDir: string,
    opts: { voiceText: string; style?: Record<string, unknown>; title?: string },
  ): { ok: boolean; error?: string; files: string[] } {
    if (!this.isInstalled()) {
      return { ok: false, error: 'Video engine is not extracted yet. Run installFromZip() first.', files: [] };
    }
    mkdirSync(projectDir, { recursive: true });
    const vozPath = join(projectDir, 'voz.txt');
    const escenaPath = join(projectDir, 'escena.html');
    const estiloPath = join(projectDir, 'estilo.json');

    writeFileSync(vozPath, `${opts.voiceText.trim()}\n`, 'utf8');

    const tplPath = join(this.engineDir, 'plantillas', 'escena.html');
    if (existsSync(tplPath) && !existsSync(escenaPath)) {
      let tpl = readFileSync(tplPath, 'utf8');
      if (opts.title) {
        tpl = tpl.replace(/<title>.*?<\/title>/i, `<title>${opts.title.replace(/[<>]/g, '')}</title>`);
      }
      writeFileSync(escenaPath, tpl, 'utf8');
    }

    if (!existsSync(estiloPath)) {
      writeFileSync(
        estiloPath,
        `${JSON.stringify(
          opts.style ?? { musica: 'ambient-2', musica_db: -22, sfx_db: -9, voz_fx: 'natural' },
          null,
          2,
        )}\n`,
        'utf8',
      );
    }

    return { ok: true, files: [vozPath, escenaPath, estiloPath] };
  }

  async runRenderStep(
    projectDir: string,
    step: 'comprobar' | 'gancho' | 'video',
  ): Promise<VideoRenderResult> {
    if (!this.isInstalled()) {
      return {
        ok: false,
        command: `render.mjs ${step}`,
        stdout: '',
        stderr: 'Video engine not installed',
        artifacts: [],
      };
    }
    const renderScript = join(this.engineDir, 'scripts', 'render.mjs');
    const res = await execAsync(process.execPath, [renderScript, projectDir, step], this.engineDir, 180_000);
    const outDir = join(projectDir, 'resultados');
    const artifacts = existsSync(outDir)
      ? readdirSync(outDir).map((f) => join(outDir, f))
      : [];
    return {
      ok: res.ok,
      command: `node render.mjs "${projectDir}" ${step}`,
      stdout: res.stdout.slice(0, 1500),
      stderr: res.stderr.slice(0, 1500),
      artifacts,
    };
  }
}
