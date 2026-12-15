import { readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';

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
  holdersOf: (pid: number, args: string) => Array<{ pid: number; args: string }>;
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

/** Live processes whose exe, cwd, fd or maps point under a mount that this launcher's image backs. */
export function realHoldersOf(pid: number, args: string, procs: LauncherProc[] = readProcs()): Array<{ pid: number; args: string }> {
  try {
    const image = args.split(' ')[0];
    const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
      .filter((l) => l.includes(image) || l.includes(` ${pid} `))
      .map((l) => l.split(' ')[4]).filter((m) => m && m.startsWith('/tmp/.mount_'));
    if (!mounts.length) return [];
    const under = (t: string) => mounts.some((m) => t.startsWith(m));
    const out: Array<{ pid: number; args: string }> = [];
    for (const p of procs) {
      if (p.pid === pid) continue;
      let hit = false;
      try { hit = under(readlinkSync(`/proc/${p.pid}/exe`)) || under(readlinkSync(`/proc/${p.pid}/cwd`)); } catch { /* gone */ }
      try {
        if (!hit) hit = readdirSync(`/proc/${p.pid}/fd`).some((fd) => { try { return under(readlinkSync(`/proc/${p.pid}/fd/${fd}`)); } catch { return false; } });
      } catch { /* gone */ }
      try { if (!hit) hit = mounts.some((m) => readFileSync(`/proc/${p.pid}/maps`, 'utf8').includes(m)); } catch { /* gone */ }
      if (hit) out.push({ pid: p.pid, args: p.args.slice(0, 200) });
    }
    return out;
  } catch { return []; }
}

const realDeps = (): ReapDeps => ({
  kill: (pid, signal) => { process.kill(pid, signal); },
  sleep: (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
  readCmdline: realCmdline,
  holdersOf: (pid, args) => realHoldersOf(pid, args),
  ownPids: [process.ppid],
  graceMs: 3000,
  ownImage: process.env.APPIMAGE,
  exeOf: exePath,
});

/** Card 849: TERM each orphan launcher, KILL after a grace period; never the live Camp or its runtime. */
export async function reapOrphanLaunchers(orphans: LauncherProc[], log: (event: Record<string, unknown>) => void, deps: ReapDeps): Promise<void> {
  const sent: LauncherProc[] = [];
  for (const o of orphans) {
    // pid-reuse guard: the cmdline must still name a pokecamp image.
    if (!LAUNCHER.test(deps.readCmdline(o.pid))) continue;
    try {
      const holders = deps.holdersOf(o.pid, o.args);
      if (holders.length) log({ kind: 'launcher-orphan-holders', pid: o.pid, holders: holders.slice(0, 20) });
    } catch { /* diagnostic */ }
    try { deps.kill(o.pid, 'SIGTERM'); sent.push(o); } catch { /* already gone */ }
  }
  if (!sent.length) return;
  await deps.sleep(deps.graceMs);
  const killed: number[] = [];
  for (const o of sent) {
    if (!LAUNCHER.test(deps.readCmdline(o.pid))) continue;
    try { deps.kill(o.pid, 'SIGKILL'); killed.push(o.pid); } catch { /* gone */ }
  }
  log({ kind: 'launcher-orphans-stopped', termed: sent.map((p) => p.pid), killed });
}

/** Startup check (cards 1146, 849): logs old launchers that linger, then stops them. */
export function checkOrphanLaunchers(log: (event: Record<string, unknown>) => void, procs: () => LauncherProc[] = readProcs, selfPid = process.pid, deps: Partial<ReapDeps> = {}): Promise<void> {
  try {
    const all = procs();
    const d = { ...realDeps(), ...deps };
    const own = [...d.ownPids, ...ownImageLaunchers(all, d.ownImage, d.exeOf)];
    const orphans = findOrphanLaunchers(all, selfPid, ancestorPids(all, selfPid, own));
    if (orphans.length > 1) log({ kind: 'launcher-orphans-error', count: orphans.length, launchers: orphans.slice(0, 20).map((p) => ({ pid: p.pid, args: p.args.slice(0, 200) })) });
    return reapOrphanLaunchers(orphans, log, d).catch(() => {});
  } catch { /* diagnostic only */ return Promise.resolve(); }
}
