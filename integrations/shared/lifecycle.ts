import { spawn } from 'node:child_process';
import { networkInterfaces } from 'node:os';

export interface LifecycleStatus {
  mode: 'docker' | 'node';
  pid: number;
  uptimeSec: number;
  port: number;
  remotePort?: number;
  tailscaleIp?: string;
  restarting: boolean;
}

export interface LifecycleManagerOptions {
  inDocker: boolean;
  rootDir: string;
  port: number;
  remotePort?: number;
  startedAt: number;
  onShutdown: (reason: string) => void;
}

function detectTailscaleIp(): string | undefined {
  const nets = networkInterfaces();
  for (const [name, addrs] of Object.entries(nets)) {
    if (!/tailscale/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  for (const addrs of Object.values(nets)) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address)) {
        return a.address;
      }
    }
  }
  return undefined;
}

export class LifecycleManager {
  private restarting = false;

  constructor(private readonly opts: LifecycleManagerOptions) {}

  getStatus(): LifecycleStatus {
    return {
      mode: this.opts.inDocker ? 'docker' : 'node',
      pid: process.pid,
      uptimeSec: Math.max(0, Math.round((Date.now() - this.opts.startedAt) / 1000)),
      port: this.opts.port,
      ...(this.opts.remotePort ? { remotePort: this.opts.remotePort } : {}),
      tailscaleIp: detectTailscaleIp(),
      restarting: this.restarting,
    };
  }

  /**
   * Triggers a clean restart without leaving duplicate processes or occupied ports.
   * In Docker mode, exits cleanly so Docker's restart policy brings the container back up.
   * In Node mode, spawns a delayed detached launcher after closing servers and exiting.
   */
  requestRestart(): { ok: boolean; mode: 'docker' | 'node'; message: string } {
    if (this.restarting) {
      return { ok: false, mode: this.opts.inDocker ? 'docker' : 'node', message: 'Restart already in progress' };
    }
    this.restarting = true;

    if (!this.opts.inDocker) {
      const entryArgs = process.argv.slice(1);
      const helper = `
        const { spawn } = require('node:child_process');
        setTimeout(() => {
          const child = spawn(process.execPath, ${JSON.stringify(entryArgs)}, {
            cwd: ${JSON.stringify(this.opts.rootDir)},
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          child.unref();
        }, 900);
      `;
      const launcher = spawn(process.execPath, ['-e', helper], {
        cwd: this.opts.rootDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      launcher.unref();
    }

    setTimeout(() => this.opts.onShutdown('RESTART'), 150).unref();
    return {
      ok: true,
      mode: this.opts.inDocker ? 'docker' : 'node',
      message: this.opts.inDocker
        ? 'Docker container shutting down for automatic restart'
        : 'Vectra Command Center restarting cleanly',
    };
  }
}
