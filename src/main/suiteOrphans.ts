import fs from 'node:fs';
import path from 'node:path';

// Finds what a suite run left running by the run's own folders, whose random names no other process has. This catches a
// process that opened its own session under a scrubbed environment, which neither a group kill nor the CAMP_TEST_RUN tag reaches.

export interface SuiteOrphan { pid: number; cmd: string }

const INTERPRETER = /^(?:sh|dash|bash|busybox|node|python[\d.]*)$/;
const PASSES = 50;
const PAUSE_MS = 20;

const read = (pid: number, name: string): string[] => {
  try { return fs.readFileSync(`/proc/${pid}/${name}`, 'utf8').split('\0'); } catch { return []; }
};
const isZombie = (pid: number): boolean => {
  try { return /^\d+ \(.*\) [ZX]/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};

/** Live processes that run a program from one of `folders` or hold a path into one in their environment. A path that is only
 *  an argument (a person's `less` on a log) or a working directory does not count. */
export function processesOf(folders: readonly string[]): SuiteOrphan[] {
  const inside = (p: string | undefined): boolean => !!p && folders.some((f) => p === f || p.startsWith(f + path.sep));
  let pids: number[];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch { return []; }
  const found: SuiteOrphan[] = [];
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const argv = read(pid, 'cmdline');
    const program = inside(argv[0]) || (INTERPRETER.test(path.basename(argv[0] ?? '')) && inside(argv[1]));
    if (!program && !read(pid, 'environ').some((e) => !/^(?:OLD)?PWD=/.test(e) && inside(e.slice(e.indexOf('=') + 1)))) continue;
    if (!isZombie(pid)) found.push({ pid, cmd: argv.join(' ').trim() });
  }
  return found;
}

/** SIGKILLs every process of the run and returns what it found. Scans again, so one forked during a scan is caught too. */
export function killProcessesOf(folders: readonly string[]): SuiteOrphan[] {
  const all = new Map<number, SuiteOrphan>();
  let left = processesOf(folders);
  for (let pass = 0; left.length && pass < PASSES; pass++) {
    for (const o of left) {
      all.set(o.pid, o);
      try { process.kill(o.pid, 'SIGKILL'); } catch { /* gone */ }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
    left = processesOf(folders);
  }
  return [...all.values()];
}
