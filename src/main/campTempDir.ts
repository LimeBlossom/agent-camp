/**
 * Every throwaway folder Camp makes in the OS temp root comes from here, and its NAME says which process made it:
 * `camp-tmp-<kind>-<pid>.<start|x>.<pidns|x>-XXXXXX`. The owner is in the name at mkdtemp time, so there is no instant
 * in which a folder exists without one. A sweep then decides from state, never from the clock: a folder whose owner
 * process is gone is an orphan at any age, and one whose owner is alive is never touched. The owner is the pid plus
 * that process's start time (/proc/<pid>/stat field 22), so a pid the OS has reused for another process does not count
 * as alive, plus its pid-namespace id, since a pid means nothing across namespaces.
 *
 * A camp-tmp-* folder whose name does not parse names no owner and is judged like a pre-camp-tmp folder: removed only
 * while no process has its cwd inside it.
 */

import { mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';

export const CAMP_TEMP_PREFIX = 'camp-tmp-';

export interface CampTempOwner {
  pid: number;
  /** The owner's start time in clock ticks since boot, or null where /proc is not readable. */
  start: string | null;
  /** The owner's pid-namespace inode number, or null where it cannot be read. */
  pidns: string | null;
}

/** Start time of `pid` (field 22 of /proc/<pid>/stat), or null where it cannot be read. */
export function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm (field 2) may hold spaces and parens, so count fields from the last ')': the next field is 3.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch { return null; }
}

/** The pid-namespace id of this process (the inode in /proc/self/ns/pid), or null where it cannot be read. */
export function pidNamespace(): string | null {
  try { return /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'))?.[1] ?? null; } catch { return null; }
}

export function thisOwner(): CampTempOwner {
  return { pid: process.pid, start: processStartTime(process.pid), pidns: pidNamespace() };
}

function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * True while the process the folder names is still that process. Fails closed: an owner in another pid namespace
 * than this process cannot be looked up by pid here, so it counts as alive.
 */
export function ownerAlive(owner: CampTempOwner): boolean {
  const here = pidNamespace();
  if (owner.pidns !== null && here !== null && owner.pidns !== here) return true;
  if (!pidExists(owner.pid)) return false;
  if (owner.start === null) return true;
  const now = processStartTime(owner.pid);
  return now === null || now === owner.start;
}

/** A kind is lowercase words joined by single hyphens, so it can hold neither the owner's dots nor a spoofed owner. */
const KIND = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME = /^camp-tmp-([a-z0-9]+(?:-[a-z0-9]+)*)-(\d+)\.(\d+|x)\.(\d+|x)-[A-Za-z0-9]{6}$/;

/** The mkdtemp prefix for `kind` owned by `owner`: `camp-tmp-<kind>-<pid>.<start|x>.<pidns|x>-`. */
export function campTempPrefix(kind: string, owner: CampTempOwner = thisOwner()): string {
  if (!KIND.test(kind)) throw new Error(`campTempDir: kind ${JSON.stringify(kind)} must be lowercase words joined by hyphens`);
  return `${CAMP_TEMP_PREFIX}${kind}-${owner.pid}.${owner.start ?? 'x'}.${owner.pidns ?? 'x'}-`;
}

/** The kind and owner a folder name encodes, or null when it is not a name campTempDir made. */
export function parseCampTempName(name: string): { kind: string; owner: CampTempOwner } | null {
  const m = NAME.exec(basename(name));
  if (!m) return null;
  const pid = Number(m[2]);
  if (!Number.isSafeInteger(pid)) return null;
  return { kind: m[1]!, owner: { pid, start: m[3] === 'x' ? null : m[3]!, pidns: m[4] === 'x' ? null : m[4]! } };
}

/** A new folder `<root>/camp-tmp-<kind>-<owner>-<random>`; it names its owner from the moment it exists. */
export function campTempDir(kind: string, root: string = tmpdir()): string {
  return mkdtempSync(join(root, campTempPrefix(kind)));
}

export async function campTempDirAsync(kind: string, root: string = tmpdir()): Promise<string> {
  return mkdtemp(join(root, campTempPrefix(kind)));
}

/** The working directory of every process we can see, or null where /proc is not readable. */
export function processCwds(): string[] | null {
  let pids: string[];
  try { pids = readdirSync('/proc'); } catch { return null; }
  const cwds: string[] = [];
  for (const p of pids) {
    if (!/^\d+$/.test(p)) continue;
    try { cwds.push(readlinkSync(`/proc/${p}/cwd`)); } catch { /* gone, or not ours to read */ }
  }
  return cwds;
}

function held(dir: string, cwds: readonly string[]): boolean {
  let real: string;
  try { real = realpathSync(dir); } catch { return true; }
  return cwds.some((c) => c === real || c.startsWith(real + sep));
}

/**
 * Whether a folder in the temp root has lost its owner. A folder whose name encodes an owner is an orphan exactly when
 * that owner is dead. Any other folder is an orphan only when `legacy` says its name is a known old prefix or it is a
 * camp-tmp-* name that does not parse, and then only while no process has its cwd inside it; where /proc cannot be
 * read (`cwds` null) none of those is an orphan.
 */
export function isOrphan(dir: string, legacy: boolean, cwds: readonly string[] | null): boolean {
  const named = parseCampTempName(dir);
  if (named) return !ownerAlive(named.owner);
  return (legacy || basename(dir).startsWith(CAMP_TEMP_PREFIX)) && cwds !== null && !held(dir, cwds);
}
