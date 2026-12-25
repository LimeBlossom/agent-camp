import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';

export interface LauncherProc { pid: number; ppid: number; args: string }

/** Camp AppImage launchers (current.AppImage or builds/PokeCamp-*) whose parent is init. */
const LAUNCHER = /pokecamp\/(current\.AppImage|builds\/)/;

/** Pids from selfPid up through its parents: the live Camp main and its own AppImage runtime. */
export function ancestorPids(procs: LauncherProc[], selfPid: number, extra: number[] = []): Set<number> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const out = new Set<number>(extra);
  for (let pid = selfPid, n = 0; pid > 1 && n < 64; n++) {
    out.add(pid);
    const next = byPid.get(pid)?.ppid;
    if (!next || out.has(next)) break;
    pid = next;
  }
  return out;
}

export function findOrphanLaunchers(procs: LauncherProc[], selfPid: number, protectedPids: Set<number> = new Set()): LauncherProc[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  // Orphaned means init, or a systemd --user manager, adopted it.
  const adopted = (p: LauncherProc) => p.ppid === 1 || /(^|\/)systemd\b/.test(byPid.get(p.ppid)?.args ?? '');
  return procs.filter((p) => adopted(p) && p.pid !== selfPid && !protectedPids.has(p.pid) && LAUNCHER.test(p.args));
}

export function readProcs(): LauncherProc[] {
  const out: LauncherProc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
      out.push({ pid: Number(name), ppid, args });
    } catch { /* process ended */ }
  }
  return out;
}

export interface ReapDeps {
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  sleep: (ms: number) => Promise<void>;
  readCmdline: (pid: number) => string;
  mountUse: (pid: number) => MountUse | null;
  ownPids: number[];
  graceMs: number;
  /** The image this Camp runs from (APPIMAGE). A setsid launch leaves its runtime beside main, not above it, and killing that runtime unmounts Camp. */
  ownImage?: string;
  exeOf?: (pid: number) => string;
}

const exePath = (pid: number): string => { try { return readlinkSync(`/proc/${pid}/exe`); } catch { return ''; } };
const resolved = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

/** Launchers running this Camp's own image: its runtime serves the FUSE mount Camp executes from. */
export function ownImageLaunchers(procs: LauncherProc[], ownImage: string | undefined, exeOf: (pid: number) => string = exePath): number[] {
  if (!ownImage) return [];
  const want = resolved(ownImage);
  return procs.filter((p) => LAUNCHER.test(p.args) && exeOf(p.pid).replace(/ \(deleted\)$/, '') === want).map((p) => p.pid);
}

function realCmdline(pid: number): string {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim(); } catch { return ''; }
}

export type MountUse =
  | { reason: 'no-mount' | 'several-mounts' }
  | { reason: 'unreadable'; blind: number }
  | { reason: 'held'; holders: Array<{ pid: number; args: string }> };

const DELETED = / \(deleted\)$/;
/** mountinfo escapes space, tab, newline and backslash as three octal digits. */
const unescapeMount = (s: string): string => s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
const gone = (e: unknown): boolean => ['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '');

/** State and start time from /proc/<pid>/stat (fields 3 and 22). */
function procStat(root: string, pid: number | string): { state: string; start: number } {
  const stat = readFileSync(`${root}/${pid}/stat`, 'utf8');
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state: f[0], start: Number(f[19]) };
}

/** Why the launcher `pid` must not be signalled, or null when its image backs exactly one mount that
 *  nothing is using. Anything it cannot find out is a reason: a lingering runtime is harmless, and
 *  stopping one that serves a live Camp kills it with SIGBUS. */
export function mountUse(pid: number, root = '/proc'): MountUse | null {
  let blind = 0;
  try {
    // A FUSE AppImage mount names its image by bare file name, as the source after the " - <fstype> ".
    const image = basename(readlinkSync(`${root}/${pid}/exe`).replace(DELETED, ''));
    const mounts = new Set<string>();
    for (const line of readFileSync(`${root}/self/mountinfo`, 'utf8').split('\n')) {
      const [before, after] = line.split(' - ');
      const [fstype, source] = (after ?? '').split(' ');
      if (fstype?.startsWith('fuse.') && unescapeMount(source ?? '') === image) mounts.add(unescapeMount(before.split(' ')[4]));
    }
    if (mounts.size !== 1) return { reason: mounts.size ? 'several-mounts' : 'no-mount' };
    const [mount] = mounts;
    const under = (path: string) => path === mount || path.startsWith(`${mount}/`);
    const born = procStat(root, pid).start;
    const holders: Array<{ pid: number; args: string }> = [];
    for (const name of readdirSync(root)) {
      if (!/^\d+$/.test(name) || Number(name) === pid) continue;
      const dir = `${root}/${name}`;
      let start = Infinity;
      try {
        if (statSync(dir).uid !== process.getuid?.()) continue; // cannot enter another user's FUSE mount
        const stat = procStat(root, name);
        if (stat.state === 'Z' || stat.state === 'X') continue;
        start = stat.start;
      } catch (e) { if (!gone(e)) blind++; continue; }
      let hit = false;
      let denied = false;
      const look = (read: () => boolean) => {
        try { hit ||= read(); } catch (e) { if (!gone(e)) denied = true; }
      };
      look(() => under(readlinkSync(`${dir}/exe`)));
      look(() => under(readlinkSync(`${dir}/cwd`)));
      look(() => readdirSync(`${dir}/fd`).some((fd) => { look(() => under(readlinkSync(`${dir}/fd/${fd}`))); return hit; }));
      look(() => readFileSync(`${dir}/maps`, 'utf8').includes(`${mount}/`));
      if (hit) {
        let args = '';
        try { args = readFileSync(`${dir}/cmdline`, 'utf8').split('\0').join(' ').trim().slice(0, 200); } catch { /* the pid is enough */ }
        holders.push({ pid: Number(name), args });
      // systemd --user, sd-pam and ssh-agent are never readable. One older than the runtime did not
      // start from its mount; counting it would stop every sweep.
      } else if (denied && start >= born) blind++;
    }
    if (holders.length) return { reason: 'held', holders };
    return blind ? { reason: 'unreadable', blind } : null;
  } catch { return { reason: 'unreadable', blind }; }
}

const realDeps = (): ReapDeps => ({
  kill: (pid, signal) => { process.kill(pid, signal); },
  sleep: (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
  readCmdline: realCmdline,
  mountUse: (pid) => mountUse(pid),
  ownPids: [process.ppid],
  graceMs: 3000,
  ownImage: process.env.APPIMAGE,
  exeOf: exePath,
});

/** Card 849: TERM each orphan launcher, KILL after a grace period; never one whose mount is in use. */
export async function reapOrphanLaunchers(orphans: LauncherProc[], log: (event: Record<string, unknown>) => void, deps: ReapDeps): Promise<void> {
  const mayStop = (pid: number): boolean => {
    // pid-reuse guard: the cmdline must still name a pokecamp image.
    if (!LAUNCHER.test(deps.readCmdline(pid))) return false;
    const use = deps.mountUse(pid);
    if (use) log({ kind: 'launcher-orphan-skipped', pid, ...use });
    return !use;
  };
  const sent: LauncherProc[] = [];
  for (const o of orphans) {
    try {
      if (!mayStop(o.pid)) continue;
      deps.kill(o.pid, 'SIGTERM');
      sent.push(o);
    } catch (err) {
      log({ kind: 'launcher-orphans-stop-error', pid: o.pid, error: String(err) });
    }
  }
  if (!sent.length) return;
  await deps.sleep(deps.graceMs);
  const killed: number[] = [];
  for (const o of sent) {
    try {
      if (!mayStop(o.pid)) continue;
      deps.kill(o.pid, 'SIGKILL');
      killed.push(o.pid);
    } catch { /* already gone */ }
  }
  log({ kind: 'launcher-orphans-stopped', termed: sent.map((o) => o.pid), killed });
}

/** What tells the live Camp from a development or throwaway one. */
export interface Sweeper {
  packaged: boolean;
  appImage: string | undefined;
  /** userData is the profile Electron picks itself, not a --user-data-dir one with its own hive. */
  defaultProfile: boolean;
}

/** Logs when more than one orphan launcher is alive, then stops the unused ones. Only the live Camp
 *  looks at all: another instance has no business with its launchers. Never breaks startup. */
export function checkOrphanLaunchers(
  log: (event: Record<string, unknown>) => void,
  sweeper: Sweeper,
  read: () => LauncherProc[] = readProcs,
  selfPid: number = process.pid,
  deps: ReapDeps = realDeps(),
): Promise<void> {
  if (!sweeper.packaged || !sweeper.appImage || !sweeper.defaultProfile) return Promise.resolve();
  try {
    const procs = read();
    const protectedPids = ancestorPids(procs, selfPid, [...deps.ownPids, ...ownImageLaunchers(procs, deps.ownImage, deps.exeOf)]);
    const orphans = findOrphanLaunchers(procs, selfPid, protectedPids);
    if (orphans.length > 1) {
      log({ kind: 'launcher-orphans-error', count: orphans.length, pids: orphans.map((o) => o.pid) });
    }
    if (orphans.length) return reapOrphanLaunchers(orphans, log, deps).catch(() => {});
  } catch { /* /proc unavailable */ }
  return Promise.resolve();
}
