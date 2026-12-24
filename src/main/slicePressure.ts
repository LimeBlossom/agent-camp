import { readFileSync } from 'fs';
import { AGENT_SLICE } from './agentScope';
import { UNITY_SLICE } from './unitySlice';

/** Total microseconds every task of a group stood stalled, by name, at one moment. */
export interface Stalls { atMs: number; fullUs: Record<string, number> }

const US_PER_MS = 1000;

/** The `full ... total=` counter from PSI text, or null when absent. */
function fullTotalUs(text: string): number | null {
  const m = /^full\b.*\btotal=(\d+)/m.exec(text);
  return m ? Number(m[1]) : null;
}

/** Memory stalls of agents.slice and unity.slice plus the machine's disk stalls. What cannot be read is left out. */
export function readStalls(read: (path: string) => string = (p) => readFileSync(p, 'utf8'), nowMs = Date.now()): Stalls {
  const fullUs: Record<string, number> = {};
  const take = (key: string, path: string): void => {
    try {
      const v = fullTotalUs(read(path));
      if (v !== null) fullUs[key] = v;
    } catch { /* no PSI, or the slice does not exist yet */ }
  };
  let manager: string | undefined;
  try { manager = /^0::(.*\/user@\d+\.service)\//m.exec(read('/proc/self/cgroup'))?.[1]; } catch { /* not Linux */ }
  if (manager) {
    take('agentsMemFullPct', `/sys/fs/cgroup${manager}/${AGENT_SLICE}/memory.pressure`);
    take('unityMemFullPct', `/sys/fs/cgroup${manager}/${UNITY_SLICE}/memory.pressure`);
  }
  take('ioFullPct', '/proc/pressure/io');
  return { atMs: nowMs, fullUs };
}

/** Percent of the time between two readings each group stood fully stalled; null when neither reading shares one. */
export function stallShare(before: Stalls, after: Stalls): Record<string, number> | null {
  const spanUs = Math.max(1, after.atMs - before.atMs) * US_PER_MS;
  const out: Record<string, number> = {};
  for (const [key, us] of Object.entries(after.fullUs)) {
    const from = before.fullUs[key];
    if (from !== undefined) out[key] = Math.min(100, Math.max(0, Math.round(((us - from) / spanUs) * 100)));
  }
  return Object.keys(out).length ? out : null;
}