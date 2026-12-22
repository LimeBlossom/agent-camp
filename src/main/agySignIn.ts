/**
 * One-click sign-in for Camp's agy token store. Camp's probe and jailed workers run agy with
 * the jail env (a file token store), so a plain `agy` run signs in the wrong store. This opens
 * a terminal running agy with that same env; the user signs in there and Camp probes again
 * when the terminal closes. Nothing is typed, passed or stored.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { jailProviderEnv } from './agentJail';
import { campTempDir } from './campTempDir';

export interface AgySignInChild {
  once(event: 'spawn' | 'exit', cb: () => void): unknown;
  once(event: 'error', cb: (e: Error) => void): unknown;
}
export type AgySignInSpawn = (file: string, args: string[], opts: { cwd: string; env: Record<string, string>; stdio: 'ignore'; detached?: boolean }) => AgySignInChild;

/** The env agy runs under for Camp: the caller's env minus hive identity, plus the jail env. */
export function agyCliEnv(baseEnv: Record<string, string | undefined>, path: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) if (typeof v === 'string') env[k] = v;
  // Not a hive agent: the agy hook shim must stay a no-op for this session.
  for (const k of Object.keys(env)) if (k === 'AGENT_ID' || k === 'AGENT_NAME' || k.startsWith('HIVE_')) delete env[k];
  env.PATH = path;
  env.TERM = 'xterm-256color';
  Object.assign(env, jailProviderEnv('antigravity'));
  return env;
}

const KNOWN_SHAPES = ['kitty', 'gnome-terminal', 'xfce4-terminal'] as const;

/** Which argument shape a terminal takes: its own name, or what x-terminal-emulator points at. */
export function terminalShape(file: string, resolved: string = file): string {
  const name = basename(resolved).replace(/\.wrapper$/, '');
  return (KNOWN_SHAPES as readonly string[]).includes(name) ? name : 'xterm';
}

/** One launch line per terminal, in preference order; each runs `cmd` and blocks until the window closes. */
export function terminalArgs(shape: string, cmd: string[]): string[] {
  if (shape === 'kitty') return cmd;
  if (shape === 'gnome-terminal') return ['--wait', '--', ...cmd];
  if (shape === 'xfce4-terminal') return ['--disable-server', '-x', ...cmd];
  return ['-e', ...cmd];
}

function terminalLaunches(terminal: string | undefined, cmd: string[], resolve: (f: string) => string): Array<{ file: string; args: string[] }> {
  const files = [...(terminal ? [terminal] : []), 'kitty', 'x-terminal-emulator', 'gnome-terminal'];
  return files.map((file) => ({ file, args: terminalArgs(terminalShape(file, resolve(file)), cmd) }));
}

/** Follows a PATH symlink (x-terminal-emulator -> gnome-terminal.wrapper) to the terminal's real name. */
function realTerminal(file: string): string {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    try { return realpathSync(join(dir, file)); } catch { /* next dir */ }
  }
  return file;
}

export interface AgySignInOptions {
  cwd: string | null;
  bin: string;
  baseEnv: Record<string, string | undefined>;
  path: string;
  terminal: string | undefined;
  platform?: NodeJS.Platform;
  spawn?: AgySignInSpawn;
  /** Where the sign-in command leaves its "agy really ran" marker; defaults to a fresh temp folder. */
  markerDir?: string;
  refresh: (force: boolean) => unknown;
}

/** The agyQuota:signIn IPC handler: the sign-in terminal closing forces a probe on the live gauge. */
export function agySignInHandler(
  gauge: { refresh(force: boolean): Promise<void> },
  deps: { cwd: () => string | null; bin: string; baseEnv: Record<string, string | undefined>; path: () => string; terminal: () => string | undefined; spawn?: AgySignInSpawn; markerDir?: string; platform?: NodeJS.Platform }
): () => Promise<{ ok: true } | { error: string }> {
  return () => signInAgy({ cwd: deps.cwd(), bin: deps.bin, baseEnv: deps.baseEnv, path: deps.path(), terminal: deps.terminal(), spawn: deps.spawn, markerDir: deps.markerDir, platform: deps.platform, refresh: (f) => gauge.refresh(f) });
}

export async function signInAgy(o: AgySignInOptions): Promise<{ ok: true } | { error: string }> {
  if (!o.cwd) return { error: 'no folder agy already trusts, so Camp cannot open its sign-in' };
  if ((o.platform ?? process.platform) !== 'linux') return { error: 'the agy sign-in terminal is only wired up on Linux' };
  const env = agyCliEnv(o.baseEnv, o.path);
  const jail = jailProviderEnv('antigravity');
  const marker = join(o.markerDir ?? campTempDir('agy-signin'), 'ran');
  // The marker proves agy itself started: a terminal that exits without it never ran the sign-in
  // (wrong flags, a launcher that forked away), so Camp tries the next one instead of probing early.
  // env(1) sets the jail vars even where the terminal is a long-lived server (gnome-terminal).
  const cmd = ['sh', '-c', 'm=$1; cd "$2" && : > "$m" && shift 2 && exec "$@"', 'sh', marker, o.cwd, 'env', ...Object.entries(jail).map(([k, v]) => `${k}=${v}`), o.bin];
  const spawn = o.spawn ?? (nodeSpawn as unknown as AgySignInSpawn);
  const launches = terminalLaunches(o.terminal, cmd, realTerminal);
  const launch = async (from: number): Promise<number> => {
    for (let i = from; i < launches.length; i++) {
      const t = launches[i];
      const started = await new Promise<AgySignInChild | null>((resolve) => {
        let child: AgySignInChild;
        try { child = spawn(t.file, t.args, { cwd: o.cwd as string, env, stdio: 'ignore' }); } catch { resolve(null); return; }
        child.once('error', () => resolve(null));
        child.once('spawn', () => resolve(child));
      });
      if (!started) continue;
      started.once('exit', () => {
        if (existsSync(marker)) { void o.refresh(true); return; }
        void launch(i + 1);
      });
      return i;
    }
    return -1;
  };
  if ((await launch(0)) >= 0) return { ok: true };
  return { error: 'no terminal would start (tried $TERMINAL, kitty, x-terminal-emulator, gnome-terminal)' };
}
