/** The Unity editors running on this machine, and which one holds a project's lock, read from /proc. */
import { basename, isAbsolute, join, resolve } from 'node:path';
import { disk, groupAlive } from './unityBrokerOs';
import type { UnityProcessSeen } from './unityHeavy';

/** A Unity editor's comm: "Unity" when started directly, "unityhub-unity-" (the 15-char cut
 *  of unityhub-unity-editor-<version>) when Unity Hub opened it. */
export function isUnityComm(comm: string): boolean {
  return comm === 'Unity' || comm.startsWith('unityhub-unity');
}

/** False when the process runs another binary under a Unity name, as the scripts in Camp's own Unity tests do.
 *  An unreadable link counts as Unity. */
function isUnityBinary(procDir: string): boolean {
  try { return isUnityComm(basename(disk.realpathSync(join(procDir, 'exe')))); } catch { return true; }
}

/** The real project folder a Unity process has open: its absolute -projectPath, else its working directory, which
 *  Unity sets to the project it opens. Undefined when neither names one. */
function projectOf(procDir: string, argv: string[]): string | undefined {
  const i = argv.findIndex((a) => a.toLowerCase() === '-projectpath');
  const given = i >= 0 ? argv[i + 1] : undefined;
  if (given && isAbsolute(given)) {
    try { return disk.realpathSync(given); } catch { return given; }
  }
  let cwd: string;
  try { cwd = disk.realpathSync(join(procDir, 'cwd')); } catch { return undefined; }
  if (disk.existsSync(join(cwd, 'ProjectSettings', 'ProjectVersion.txt'))) return cwd;
  if (!given) return undefined;
  // A relative -projectPath, in an editor that has not moved into its project yet.
  try { return disk.realpathSync(resolve(cwd, given)); } catch { return undefined; }
}

/** Running Unity editors, direct or Hub-launched, and the real project each has open. */
export function listUnityProcesses(procRoot = '/proc'): UnityProcessSeen[] {
  const out: UnityProcessSeen[] = [];
  let entries: string[] = [];
  try { entries = disk.readdirSync(procRoot); } catch { return out; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (!isUnityComm(disk.readFileSync(join(procRoot, e, 'comm'), 'utf8').trim())) continue;
      if (!isUnityBinary(join(procRoot, e))) continue;
      const argv = disk.readFileSync(join(procRoot, e, 'cmdline'), 'utf8').split('\0');
      // An exiting process keeps its name but has no arguments left; it holds no slot.
      if (!argv[0]) continue;
      // An editor's asset import workers are Unity processes of their own, not instances.
      if (argv.some((a) => a.startsWith('AssetImportWorker'))) continue;
      const projectPath = projectOf(join(procRoot, e), argv);
      const runs = argv.some((a) => a === '-executeMethod' || a === '-testPlatform');
      out.push({ pid: Number(e), projectPath, ...(runs ? { argv } : {}) });
    } catch { /* process exited mid-scan */ }
  }
  return out;
}

/** The lock Unity keeps open while it has a project open; a crashed or killed one leaves the file behind. */
export function unityLockPath(projectReal: string): string {
  return join(projectReal, 'Temp', 'UnityLockfile');
}

/** Whether a process has `file` open; null when its open files cannot be read. Compared by device and inode,
 *  since a sandboxed run sees the file through its own mounts. */
function hasOpen(pid: number, file: { dev: number; ino: number }, procRoot: string): boolean | null {
  const fdDir = join(procRoot, String(pid), 'fd');
  let fds: string[];
  try { fds = disk.readdirSync(fdDir); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? false : null; // gone, or not ours to read
  }
  return fds.some((fd) => {
    try { const st = disk.statSync(join(fdDir, fd)); return st.ino === file.ino && st.dev === file.dev; } catch { return false; }
  });
}

/** `open`: the process has this project open. `lock`: it has the project's lock file open. `unknown`: the lock file
 *  exists, and neither this process's project nor its open files could be read, so it may be the holder. */
export interface UnityHolder { pid: number; how: 'open' | 'lock' | 'unknown' }

/** The live Unity that holds this project, or null. A lock file nobody has open is a leftover and holds nothing. */
export function unityHolder(projectReal: string, procs: UnityProcessSeen[], procRoot = '/proc'): UnityHolder | null {
  const opener = procs.find((p) => p.projectPath === projectReal);
  if (opener) return { pid: opener.pid, how: 'open' };
  let lock: { dev: number; ino: number };
  try { lock = disk.statSync(unityLockPath(projectReal)); } catch { return null; }
  let unknown: UnityHolder | null = null;
  for (const p of procs) {
    const open = hasOpen(p.pid, lock, procRoot);
    if (open) return { pid: p.pid, how: 'lock' };
    if (open === null && p.projectPath === undefined) unknown ??= { pid: p.pid, how: 'unknown' };
  }
  return unknown;
}

/** Why Unity cannot open this project right now, or null. Never touches the lock file. */
export function projectBusyReason(projectReal: string, procs = listUnityProcesses(), procRoot = '/proc'): string | null {
  const holder = unityHolder(projectReal, procs, procRoot);
  if (!holder) return null;
  const lock = unityLockPath(projectReal);
  if (holder.how === 'open') return `Unity (pid ${holder.pid}) already has ${projectReal} open (holds ${lock})`;
  if (holder.how === 'lock') return `Unity (pid ${holder.pid}) holds ${lock}`;
  return `${lock} exists, and Unity (pid ${holder.pid}) may hold it: neither its project nor its open files can be read`;
}

/** Removes Temp/UnityLockfile when no live Unity holds this project (a killed or crashed
 *  editor leaves it behind); true when it was removed. A lock held by a live editor stays. */
export function clearStaleUnityLock(projectReal: string, procs = listUnityProcesses(), procRoot = '/proc'): boolean {
  if (unityHolder(projectReal, procs, procRoot)) return false;
  try { disk.unlinkSync(unityLockPath(projectReal)); return true; } catch { return false; }
}

/** How often, and how many times, an ended run's exit is checked before its leftover lock is dealt with. A lock still
 *  held after the last check stays; the next request for the project clears it once its holder is gone. */
const ENDED_RUN_CHECK_MS = 100;
const ENDED_RUN_CHECKS = 20;

/** Clears the lock an ended run left (a crashed or killed Unity never removes its own) once its process group is gone
 *  and no live Unity holds the project, then calls `then`. An editor opened on the project meanwhile keeps its lock. */
export function clearEndedRunLock(
  project: string, pgid: number | undefined, processes: () => UnityProcessSeen[],
  later: (fn: () => void, ms: number) => void, then: () => void, checks = ENDED_RUN_CHECKS
): void {
  if (disk.existsSync(unityLockPath(project))) {
    const procs = processes();
    if (checks > 0 && ((pgid !== undefined && groupAlive(pgid)) || unityHolder(project, procs))) {
      later(() => clearEndedRunLock(project, pgid, processes, later, then, checks - 1), ENDED_RUN_CHECK_MS);
      return;
    }
    clearStaleUnityLock(project, procs);
  }
  then();
}
