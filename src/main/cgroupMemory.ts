import { join } from 'path';
import { AGENT_SLICE } from './agentScope';
import { UNITY_SLICE } from './unitySlice';

/**
 * Memory readings of the cgroups under the user manager. The machine-wide /proc/pressure/memory also counts
 * processes stalled at their own group's limit, so one full worker read as a short machine (2026-12-28).
 */

export interface CgroupIo { read(path: string): string; list(dir: string): string[] }

export interface GroupMemory { name: string; dir: string; someAvg10: number; someAvg60: number; currentBytes: number; limitBytes: number | null }

/** A group this close to its memory.high or max is at its own limit: the kernel holds it just around that line. */
const AT_LIMIT_SHARE = 0.95;
/** A worker is told only after being held at its limit this long; shorter peaks pass by themselves. */
export const CAPPED_NOTICE_MS = 5 * 60_000;
const GIB = 1024 ** 3;
const KIB = 1024;
const MINUTE_MS = 60_000;
const COMMAND_CHARS = 80;

export const atOwnLimit = (g: GroupMemory): boolean => g.limitBytes !== null && g.currentBytes >= g.limitBytes * AT_LIMIT_SHARE;

const absent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** The user manager's cgroup directory, under which systemd puts agents.slice and unity.slice. */
function managerDir(io: CgroupIo, uid: number): string {
  let own: string | undefined;
  try { own = /^0::(.*?\/user@\d+\.service)/m.exec(io.read('/proc/self/cgroup'))?.[1]; } catch (err) {
    if (!absent(err)) throw err;
  }
  return join('/sys/fs/cgroup', own ?? `/user.slice/user-${uid}.slice/user@${uid}.service`);
}

/** One group's reading; null when it does not exist (a slice before its first run, a scope that ended). */
function readGroup(io: CgroupIo, dir: string, name: string): GroupMemory | null {
  try {
    const psi = /^some avg10=([\d.]+) avg60=([\d.]+)/m.exec(io.read(join(dir, 'memory.pressure')));
    if (!psi) throw new Error(`unparseable memory.pressure in ${dir}`);
    // "max" reads as NaN and is no limit.
    const limits = ['memory.high', 'memory.max'].map((f) => Number(io.read(join(dir, f)))).filter((n) => Number.isFinite(n) && n > 0);
    return {
      name, dir, someAvg10: Number(psi[1]), someAvg60: Number(psi[2]),
      currentBytes: Number(io.read(join(dir, 'memory.current'))), limitBytes: limits.length ? Math.min(...limits) : null
    };
  } catch (err) {
    if (absent(err)) return null;
    throw err;
  }
}

function scopesIn(io: CgroupIo, dir: string): GroupMemory[] {
  let names: string[];
  try { names = io.list(dir); } catch (err) {
    if (absent(err)) return [];
    throw err;
  }
  return names.filter((n) => n.endsWith('.scope')).flatMap((n) => readGroup(io, join(dir, n), n) ?? []);
}

/**
 * The unity.slice pressure that says Unity is short of memory, or null when there is none. A full slice always
 * counts. Otherwise pressure that only runs at their own limit feel is theirs, and holds nothing back.
 */
export function unitySliceShortage(io: CgroupIo, maxAvg10: number, uid = process.getuid?.() ?? 0): number | null {
  const dir = join(managerDir(io, uid), UNITY_SLICE);
  const slice = readGroup(io, dir, UNITY_SLICE);
  if (!slice || slice.someAvg10 <= maxAvg10) return null;
  if (!atOwnLimit(slice)) {
    const stalled = scopesIn(io, dir).filter((s) => s.someAvg10 > maxAvg10);
    if (stalled.length && stalled.every(atOwnLimit)) return null;
  }
  return slice.someAvg10;
}

/** A signal that cannot be read is skipped with a warning, so a missing /proc never blocks runs. */
export function readSignal(name: string, read: () => number | null, warn: (message: string) => void): number | null {
  try {
    const v = read();
    if (v === null) warn(`mem gate: ${name} unparseable; signal skipped`);
    return v;
  } catch (err) {
    warn(`mem gate: ${name} unreadable (${err instanceof Error ? err.message : String(err)}); signal skipped`);
    return null;
  }
}

export interface MemoryGate {
  minGb: number;
  maxPsi: number;
  /** MemAvailable in GB, or null when it cannot be read. */
  availableGb(): number | null;
  io: CgroupIo;
  warn(message: string): void;
}

/** Why a new Unity run waits for memory, or null. */
export function memoryShortageReason({ minGb, maxPsi, availableGb, io, warn }: MemoryGate): string | null {
  if (minGb > 0) {
    const gb = availableGb();
    if (gb !== null && gb < minGb) return `memory is tight: MemAvailable ${gb.toFixed(1)} GB < ${minGb} GB; this one starts when memory frees`;
  }
  if (maxPsi > 0) {
    try {
      const psi = unitySliceShortage(io, maxPsi);
      if (psi !== null) return `memory is tight: unity.slice pressure some avg10 ${psi.toFixed(1)} > ${maxPsi}; this one starts when pressure eases`;
    } catch (err) {
      warn(`mem gate: unity.slice pressure unreadable (${err instanceof Error ? err.message : String(err)}); signal skipped`);
    }
  }
  return null;
}

interface ProcessGroup { command: string; processes: number; bytes: number }

/** The process group holding the most resident memory in a scope, named by its leader's command. */
function largestProcessGroup(io: CgroupIo, dir: string): ProcessGroup | null {
  const groups = new Map<number, { pids: number[]; bytes: number }>();
  for (const pid of io.read(join(dir, 'cgroup.procs')).split('\n').filter(Boolean).map(Number)) {
    try {
      const stat = io.read(`/proc/${pid}/stat`);
      const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      const rssKb = Number(/^VmRSS:\s+(\d+)/m.exec(io.read(`/proc/${pid}/status`))?.[1] ?? 0);
      const g = groups.get(pgrp) ?? { pids: [], bytes: 0 };
      g.pids.push(pid);
      g.bytes += rssKb * KIB;
      groups.set(pgrp, g);
    } catch { /* exited between the list and the read */ }
  }
  const top = [...groups].sort((a, b) => b[1].bytes - a[1].bytes)[0];
  if (!top) return null;
  const [pgrp, g] = top;
  let command = '';
  for (const pid of [pgrp, ...g.pids]) {
    try { command = io.read(`/proc/${pid}/cmdline`).split('\0').join(' ').replace(/\s+/g, ' ').trim(); } catch { continue; }
    if (command) break;
  }
  return { command: command.slice(0, COMMAND_CHARS), processes: g.pids.length, bytes: g.bytes };
}

/** The scope names a worker's processes run in: its session and the jobs it started. */
const scopePrefixes = (agentId: string): string[] => {
  const id = agentId.replace(/[^A-Za-z0-9:_.\\-]/g, '-');
  return [`camp-agent-${id}-`, `camp-job-${id}-`];
};

/** Tells a worker, once per scope, that it has stayed stalled at its own memory limit. */
export class CappedScopeWatch {
  private readonly since = new Map<string, number>();
  private readonly told = new Set<string>();

  constructor(private readonly io: CgroupIo, private readonly tell: (agentId: string, line: string) => void) {}

  /** Stalled means avg60, which rides out the gap between two test files. */
  check(nowMs: number, workers: readonly string[], maxAvg: number, uid = process.getuid?.() ?? 0): void {
    const scopes = scopesIn(this.io, join(managerDir(this.io, uid), AGENT_SLICE));
    const capped = new Map(scopes.filter((s) => s.someAvg60 > maxAvg && atOwnLimit(s)).map((s) => [s.name, s]));
    for (const name of this.since.keys()) if (!capped.has(name)) this.since.delete(name);
    for (const name of this.told) if (!scopes.some((s) => s.name === name)) this.told.delete(name);
    for (const [name, scope] of capped) {
      const from = this.since.get(name) ?? nowMs;
      this.since.set(name, from);
      if (this.told.has(name) || nowMs - from < CAPPED_NOTICE_MS) continue;
      // The longest match: one id may begin another.
      const worker = workers.filter((id) => scopePrefixes(id).some((p) => name.startsWith(p))).sort((a, b) => b.length - a.length)[0];
      if (!worker) continue;
      this.told.add(name);
      const top = largestProcessGroup(this.io, scope.dir);
      const cause = top ? `; the largest process group is "${top.command}" (${top.processes} processes, ${(top.bytes / GIB).toFixed(1)} GB)` : '';
      this.tell(worker, `Your processes have stalled at your own ${Math.round((scope.limitBytes ?? 0) / GIB)} GB memory limit for ${Math.round((nowMs - from) / MINUTE_MS)} minutes${cause}. Run fewer at once.`);
    }
  }
}
