/**
 * What a starting CLI is doing, read from /proc: the spawn-stall watch uses it to tell a slow start from a hung
 * one. Off Linux there is no /proc, so a start reads as making no progress and only the load decides.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { readMachineLoad, type MachineLoad } from './unityLoad';

/** CPU time and disk bytes of a process tree so far. */
export interface StartSample { cpuMs: number; readBytes: number }

/** `/proc/<pid>/stat` counts in USER_HZ ticks, 100 a second on every Linux ABI Camp runs on. */
const MS_PER_TICK = 10;
/** A run queue this many times the CPU count makes a start slow; the 3-minute stalls of 12-23 03:19 sat above it. */
const LOADED_PER_CPU = 2;
/** Percent of the last 10 s that some task waited on disk (46% over a minute at 12-23 03:45). */
const LOADED_IO_PRESSURE = 40;

export function machineIsLoaded(load: MachineLoad = readMachineLoad()): boolean {
  return load.load1 > load.cpus * LOADED_PER_CPU || (load.ioPressure ?? 0) >= LOADED_IO_PRESSURE;
}

export interface ProcReader { list(): string[]; read(path: string): string }
const PROC: ProcReader = { list: () => readdirSync('/proc'), read: (p) => readFileSync(p, 'utf8') };

/** `pid` and its descendants, or null when `pid` cannot be read. CPU includes reaped children (hooks exit). */
export function sampleProcessTree(pid: number, proc: ProcReader = PROC): StartSample | null {
  const children = new Map<number, number[]>();
  const ticks = new Map<number, number>();
  try {
    for (const name of proc.list()) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string;
      try { stat = proc.read(`/proc/${name}/stat`); } catch { continue; }
      // Fields after the parenthesised command: state ppid ... utime(11) stime cutime cstime(14).
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const id = Number(name);
      const parent = Number(f[1]);
      children.set(parent, [...(children.get(parent) ?? []), id]);
      ticks.set(id, Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]));
    }
  } catch { return null; }
  if (!ticks.has(pid)) return null;
  const sample: StartSample = { cpuMs: 0, readBytes: 0 };
  const queue = [pid];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    queue.push(...(children.get(id) ?? []));
    sample.cpuMs += (ticks.get(id) ?? 0) * MS_PER_TICK;
    try { sample.readBytes += Number(/^read_bytes: (\d+)/m.exec(proc.read(`/proc/${id}/io`))?.[1] ?? 0); } catch { /* gone, or not ours */ }
  }
  return sample;
}
