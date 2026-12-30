/** The private X display each Unity run gets, and the lookups for its server and the user's audio sockets. */
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { disk, groupAlive, os_ } from './unityBrokerOs';
import { parseDisplayLine } from './unityLaunch';
import { fenceHides } from './hostFence';

/** The broker's default wait between SIGTERM and SIGKILL for a run's process group. */
export const UNITY_KILL_GRACE_DEFAULT_SEC = 10;

/** The user's PipeWire and PulseAudio sockets under XDG_RUNTIME_DIR, so bwrapArgv can cover
 *  them. Only paths bwrap will find are returned: it fails on a mount target that is missing, and
 *  what the host fence hides is already out of Unity's reach. */
export function audioMounts(runtimeDir: string | undefined): { audioSockets: string[]; audioDirs: string[] } {
  if (!runtimeDir) return { audioSockets: [], audioDirs: [] };
  const there = (p: string) => disk.existsSync(p) && !fenceHides(p);
  const audioSockets = ['pipewire-0', 'pipewire-0-manager'].map((n) => join(runtimeDir, n)).filter(there);
  const audioDirs = [join(runtimeDir, 'pulse')].filter(there);
  return { audioSockets, audioDirs };
}

/** First executable file named <name> on PATH. */
export function findOnPath(name: string, pathVar = process.env.PATH ?? ''): string | null {
  for (const dir of pathVar.split(':')) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      if (disk.statSync(p).isFile()) { disk.accessSync(p, fsConstants.X_OK); return p; }
    } catch { /* next */ }
  }
  return null;
}

/** Xvfb when installed (no parent display involved at all), else Xephyr under a hidden parent. */
export function pickDisplayServer(pathVar?: string): string | null {
  return findOnPath('Xvfb', pathVar) ?? findOnPath('Xephyr', pathVar);
}

export interface PrivateDisplay {
  display: number;
  socket: string;
  /** Stops the server and the helper; resolves once the helper has exited. */
  stop(): Promise<void>;
  /** Names the run's process group: when the harness lets go while that group lives (a Camp
   *  restart), the helper keeps the server up until the group is gone. */
  watch?(pgid: number, reapAtMs?: number, killGraceSec?: number): void;
  /** Lets go without stopping; the helper keeps the server while the watched group lives. */
  release?(): void;
  /** The group named by watch(), if any. */
  watching?: number | null;
}

const liveDisplays = new Set<PrivateDisplay>();

/** App quit: a display whose run still lives is let go (its helper keeps it until the run ends, and
 *  the next broker adopts the run); every other display is stopped. Only processes the broker started. */
export function stopAllUnityDisplays(): Promise<void> {
  return Promise.all([...liveDisplays].map((d) => {
    if (d.release && d.watching && groupAlive(d.watching)) { d.release(); return undefined; }
    return d.stop();
  })).then(() => undefined);
}

/** The broker's timer and process-spawn boundaries, injectable so a test drives time and children without waiting or forking. */
export interface BrokerIo {
  spawn: typeof spawn;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(t: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(t: ReturnType<typeof setInterval>): void;
  /** Signals a process group (negative pid). */
  killGroup(pid: number, sig: NodeJS.Signals): void;
  existsSync(path: string): boolean;
}
export const realBrokerIo: BrokerIo = {
  spawn,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
  killGroup: (pid, sig) => { os_.kill(-pid, sig); },
  existsSync: (p) => disk.existsSync(p)
};

/** Starts a private X server through the helper script, outside any sandbox. The helper owns
 *  the server (the server dies with it) and stops it when its stdin closes, so a harness that
 *  dies without cleaning up still takes the display down. Once watch() has named the run's
 *  process group, the helper waits for that group to end first: the run keeps its display
 *  across a Camp restart. */
export function startPrivateDisplay(
  helperPath: string, server: string, env: NodeJS.ProcessEnv, readyTimeoutSec = 30, socketDir = '/tmp/.X11-unix', io: BrokerIo = realBrokerIo
): Promise<PrivateDisplay | { error: string }> {
  return new Promise((resolveStart) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = io.spawn('python3', [helperPath, '1920', '1080', server], { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env });
    } catch (e) {
      resolveStart({ error: `could not start the display helper (${String(e)})` });
      return;
    }
    let exited = false;
    // A write after the helper died is EPIPE on the stream; its exit handler already settles.
    child.stdin?.on('error', () => { /* helper gone */ });
    const exitedP = new Promise<void>((r) => child.once('exit', () => { exited = true; r(); }));
    const killGroup = (sig: NodeJS.Signals): void => {
      try { if (child.pid && !exited) io.killGroup(child.pid, sig); } catch { /* gone */ }
    };
    let stopping: Promise<void> | null = null;
    const handle: PrivateDisplay = {
      display: -1,
      socket: '',
      watching: null,
      watch: (pgid, reapAtMs, killGraceSec) => {
        handle.watching = pgid;
        const reap = reapAtMs !== undefined ? ` ${Math.round(reapAtMs)} ${Math.max(0, Math.round(killGraceSec ?? UNITY_KILL_GRACE_DEFAULT_SEC))}` : '';
        try { child.stdin?.write(`WATCH ${pgid}${reap}\n`); } catch { /* helper gone */ }
      },
      release: () => {
        try { child.stdin?.end(); } catch { /* closed */ }
        liveDisplays.delete(handle);
      },
      stop: () => {
        if (stopping) return stopping;
        stopping = (async () => {
          try { child.stdin?.end(); } catch { /* closed */ }
          const t1 = io.setTimeout(() => killGroup('SIGTERM'), 5000);
          const t2 = io.setTimeout(() => killGroup('SIGKILL'), 8000);
          await exitedP;
          io.clearTimeout(t1);
          io.clearTimeout(t2);
          liveDisplays.delete(handle);
        })();
        return stopping;
      }
    };
    liveDisplays.add(handle);
    let out = '';
    let settled = false;
    const settle = (v: PrivateDisplay | { error: string }): void => {
      if (settled) return;
      settled = true;
      io.clearTimeout(timer);
      if ('error' in v) void handle.stop().then(() => resolveStart(v));
      else resolveStart(v);
    };
    const timer = io.setTimeout(() => settle({ error: `the private display did not start within ${readyTimeoutSec}s` }), readyTimeoutSec * 1000);
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      const parsed = parseDisplayLine(out.slice(0, nl));
      if (!parsed.ok) { settle({ error: parsed.reason }); return; }
      const socket = join(socketDir, `X${parsed.display}`);
      if (!io.existsSync(socket)) { settle({ error: `display :${parsed.display} has no socket at ${socket}` }); return; }
      handle.display = parsed.display;
      handle.socket = socket;
      settle(handle);
    });
    child.once('error', (e) => settle({ error: `could not start the display helper (${e.message})` }));
    child.once('exit', () => {
      const first = parseDisplayLine(out.split('\n')[0]);
      settle({ error: first.ok ? 'the display helper exited early' : first.reason });
    });
  });
}
