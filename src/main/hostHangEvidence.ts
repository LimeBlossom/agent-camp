import { readFileSync } from 'node:fs';
import { readProcEntries, readProcUptime, type ProcEntry } from './agentJobs';

const CLK_TCK = 100;
/** Children started this long before the silence still count: the last pong precedes the blocking call. */
const START_SLACK_SEC = 10;
const MAX_CMD = 240;
const MAX_CHILDREN = 8;

export interface HangEvidence extends Record<string, unknown> {
  /** Kernel state of the host: R is a loop in our own code, S a wait on a child or lock, D a wait on disk. */
  hostState?: string;
  /** Direct children started since about when the host went silent; a synchronous child process is one of them. */
  children: { pid: number; ageSec: number; state: string; cmd: string }[];
}

/** True when the process's main thread is in an uninterruptible wait, which for the host is a disk read or write. */
export function waitsOnDisk(pid: number | undefined, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): boolean {
  if (!pid) return false;
  try {
    const stat = read(`/proc/${pid}/stat`);
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('D');
  } catch { return false; }
}

export function hangEvidence(
  pid: number | undefined, silentMs: number,
  read: () => ProcEntry[] = readProcEntries, uptime: () => number | null = readProcUptime,
): HangEvidence {
  const up = uptime();
  if (!pid || up === null) return { children: [] };
  const entries = read();
  const children = entries.filter((e) => e.ppid === pid)
    .map((e) => ({ pid: e.pid, ageSec: Math.round(up - e.starttimeTicks / CLK_TCK), state: e.state, cmd: e.argv.join(' ').slice(0, MAX_CMD) }))
    .filter((c) => c.ageSec <= silentMs / 1000 + START_SLACK_SEC)
    .sort((a, b) => b.ageSec - a.ageSec).slice(0, MAX_CHILDREN);
  return { hostState: entries.find((e) => e.pid === pid)?.state, children };
}
