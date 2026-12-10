import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findBinary, userHomeDir } from '../shared/binary';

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
  elevenLabsConfigured: boolean;
  elevenLabsSource: 'env' | 'viegas-env' | 'none';
  missing: string[];
}

export interface VoiceGenResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  audioPath?: string;
  timelinePath?: string;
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

  checkElevenLabsStatus(): { configured: boolean; source: 'env' | 'viegas-env' | 'none' } {
    if (process.env.ELEVENLABS_API_KEY?.trim()) {
      return { configured: true, source: 'env' };
    }
    const viegasEnv = join(userHomeDir(), '.viegas', 'elevenlabs.env');
    if (existsSync(viegasEnv)) {
      try {
        const txt = readFileSync(viegasEnv, 'utf8');
        if (/ELEVENLABS_API_KEY\s*=\s*\S+/i.test(txt)) {
          return { configured: true, source: 'viegas-env' };
        }
      } catch {
        // Ignore read error
      }
    }
    return { configured: false, source: 'none' };
  }

  async checkStatus(): Promise<VideoEngineDepsStatus> {
    const zipExists = existsSync(this.zipPath);
    const installed = this.isInstalled();
    const eleven = this.checkElevenLabsStatus();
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
    const home = userHomeDir();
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
      elevenLabsConfigured: eleven.configured,
      elevenLabsSource: eleven.source,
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
      const words = opts.voiceText
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4);
      const anchor = words[Math.min(2, Math.max(0, words.length - 1))] || 'proyecto';
      const safeTitle = (opts.title || 'Vectra').replace(/[<>]/g, '').slice(0, 40);
      tpl = tpl
        .replace(/<title>.*?<\/title>/i, `<title>${safeTitle}</title>`)
        .replace(/PALABRA/g, anchor)
        .replace(/¿Por qué <em>pasa esto<\/em>\?/g, safeTitle)
        .replace(/DATO CLAVE/g, anchor.toUpperCase())
        .replace(/PIEZA/g, safeTitle.toUpperCase());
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

  async generateVoice(
    projectDir: string,
    opts?: { voiceId?: string; model?: string; testMode?: boolean },
  ): Promise<VoiceGenResult> {
    if (!this.isInstalled()) {
      return { ok: false, stdout: '', stderr: 'Video engine not installed' };
    }
    const pythonBin = await findBinary(['python', 'python3']);
    if (!pythonBin) {
      return { ok: false, stdout: '', stderr: 'Python not found' };
    }
    const vozScript = join(this.engineDir, 'scripts', 'voz.py');
    const args = [vozScript, projectDir];
    if (opts?.testMode) {
      args.push('--prueba', '--permitir-prueba');
    } else {
      args.push('--api');
      if (opts?.voiceId) args.push('--voz', opts.voiceId);
      if (opts?.model) args.push('--modelo', opts.model);
    }
    const res = await execAsync(pythonBin, args, this.engineDir, 120_000);
    const audioPath = join(projectDir, 'voz', 'voz.wav');
    const timelinePath = join(projectDir, 'voz', 'timeline.json');
    return {
      ok: res.ok && existsSync(audioPath) && existsSync(timelinePath),
      stdout: res.stdout.slice(0, 1500),
      stderr: res.stderr.slice(0, 1500),
      ...(existsSync(audioPath) ? { audioPath } : {}),
      ...(existsSync(timelinePath) ? { timelinePath } : {}),
    };
  }

  async runRenderStep(
    projectDir: string,
    step: 'comprobar' | 'gancho' | 'video',
    quality: 'previa' | 'final' = 'previa',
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
    const args = [renderScript, projectDir, step];
    if (step === 'video') {
      args.push('--calidad', quality);
    }
    const res = await execAsync(process.execPath, args, this.engineDir, 240_000);
    const outDir = join(projectDir, 'resultados');
    const artifacts = existsSync(outDir)
      ? readdirSync(outDir).map((f) => join(outDir, f))
      : [];
    return {
      ok: res.ok,
      command: `node render.mjs "${projectDir}" ${step}${step === 'video' ? ` --calidad ${quality}` : ''}`,
      stdout: res.stdout.slice(0, 1500),
      stderr: res.stderr.slice(0, 1500),
      artifacts,
    };
  }
}
