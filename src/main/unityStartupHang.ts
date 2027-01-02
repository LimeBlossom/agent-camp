/** The editor startup hang: unity.log reaches "[MODES] Loading mode" and never prints its first "Unloading N unused Assets".
 *  Of 1028 run logs on 2026-12-24, the six that did that were all hangs; a healthy run passes from one to the other at once.
 *  The cause is not known, so every hang saves the process state before the kill. */
import { join } from 'node:path';
import { disk } from './unityBrokerOs';
import { logShows } from './unityLoadScan';

/** Minutes without progress allowed in that phase. A whole healthy startup takes 42 s at the median. */
export const UNITY_STARTUP_STALL_MINUTES_DEFAULT = 2;
export const STARTUP_BEGUN_MARKER = '[MODES] Loading mode';
export const STARTUP_DONE_MARKER = ' unused Assets / ';
/** Carried in the stall reason: what marks a run as hung at startup. */
export const STARTUP_HANG_NOTE = ' (Unity hung while starting the editor, after "[MODES] Loading mode" and before its first asset unload)';
/** Where the hung attempt's log and process state stay in the results folder. */
export const STARTUP_HANG_LOG = 'unity.startup-hang.log';
export const STARTUP_HANG_STATE = 'startup-hang-state.txt';
export const STARTUP_HANG_FILES = [STARTUP_HANG_LOG, STARTUP_HANG_STATE];
/** Most open files listed per process in the state file. */
const STATE_MAX_FDS = 400;

export function isStartupHang(reason: string | undefined): boolean {
  return !!reason?.includes(STARTUP_HANG_NOTE);
}

/** The stall window while the run is in the startup phase, or null outside it (or with the setting at 0). Never longer than `base`. */
export function startupStallWindow(configured: number | undefined, base: number, logPath: string, runKey: string): number | null {
  const min = typeof configured === 'number' && Number.isFinite(configured) && configured >= 0 ? configured : UNITY_STARTUP_STALL_MINUTES_DEFAULT;
  if (min <= 0 || !logShows(logPath, STARTUP_BEGUN_MARKER, runKey) || logShows(logPath, STARTUP_DONE_MARKER, runKey)) return null;
  return base > 0 ? Math.min(base, min) : min;
}

/** Runs `launch`, and once more when the editor hung at startup, unless the run was withdrawn meanwhile. A second hang
 *  comes back as the failure, saying it was already rerun. */
export async function rerunStartupHang<T extends { ok: boolean; reason?: string }>(
  launch: (attempt: 1 | 2) => Promise<T>, beforeRerun: () => void, afterRerun: (result: T) => void, withdrawn: () => boolean
): Promise<T> {
  const first = await launch(1);
  if (!isStartupHang(first.reason) || withdrawn()) return first;
  beforeRerun();
  const second = await launch(2);
  afterRerun(second);
  return isStartupHang(second.reason) ? { ...second, reason: `${second.reason}; it hung this way twice in a row, the broker's own rerun included` } : second;
}

/** Keeps the hung attempt's unity.log, which the rerun would overwrite. */
export function keepStartupHangLog(resultsDir: string): void {
  try { disk.renameSync(join(resultsDir, 'unity.log'), join(resultsDir, STARTUP_HANG_LOG)); } catch { /* no log to keep */ }
}

function read(path: string): string {
  try { return disk.readFileSync(path, 'utf8'); } catch (e) { return `(unreadable: ${(e as NodeJS.ErrnoException).code ?? 'error'})`; }
}

function list(path: string): string[] {
  try { return disk.readdirSync(path) as string[]; } catch { return []; }
}

/** Saves the hung run's process state into its results folder; the log row's `state` field, when it was written. */
export function saveStartupHangState(roots: number[], resultsDir: string): { state?: string } {
  const state = join(resultsDir, STARTUP_HANG_STATE);
  return saveProcessState(roots, state) ? { state } : {};
}

/** The pids of `roots` (pids or process groups) and of everything they started. */
export function processesUnder(roots: number[]): Set<number> {
  const procs = list('/proc').filter((n) => /^\d+$/.test(n)).map((n) => {
    const stat = read(`/proc/${n}/stat`);
    const [, ppid, pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number);
    return { pid: Number(n), ppid, pgrp };
  });
  const found = new Set(procs.filter((p) => roots.includes(p.pid) || roots.includes(p.pgrp)).map((p) => p.pid));
  for (let before = -1; before !== found.size;) {
    before = found.size;
    for (const p of procs) if (found.has(p.ppid)) found.add(p.pid);
  }
  return found;
}

/** Writes what the processes under `roots` (pids or process groups) are doing: memory, open files and every thread's state,
 *  wait channel and system call, plus the machine's memory and pressure. Best effort; false when nothing was written. */
export function saveProcessState(roots: number[], file: string): boolean {
  const found = processesUnder(roots);
  const out = ['== machine', ...['meminfo', 'loadavg', 'pressure/cpu', 'pressure/io', 'pressure/memory'].map((f) => `-- ${f}\n${read(`/proc/${f}`).trim()}`)];
  for (const pid of found) {
    const dir = `/proc/${pid}`;
    out.push(`== process ${pid}: ${read(`${dir}/cmdline`).split('\0').join(' ').trim()}`);
    out.push(read(`${dir}/status`).split('\n').filter((l) => /^(State|PPid|VmRSS|VmSwap|Threads):/.test(l)).join('\n'));
    out.push('-- threads: tid name state wchan syscall');
    for (const tid of list(`${dir}/task`)) {
      const t = `${dir}/task/${tid}`;
      const state = /^State:\s*(\S)/m.exec(read(`${t}/status`))?.[1] ?? '?';
      out.push([tid, read(`${t}/comm`).trim(), state, read(`${t}/wchan`).trim(), read(`${t}/syscall`).trim()].join(' '));
    }
    out.push('-- open files');
    for (const fd of list(`${dir}/fd`).slice(0, STATE_MAX_FDS)) {
      try { out.push(`${fd} ${disk.readlinkSync(`${dir}/fd/${fd}`)}`); } catch { /* closed meanwhile */ }
    }
  }
  try { disk.writeFileSync(file, out.join('\n') + '\n', 'utf8'); return true; } catch { return false; }
}
