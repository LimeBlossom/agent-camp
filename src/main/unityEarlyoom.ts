/** The low-memory guard (earlyoom) as the Unity broker sees it: where its line is, so a run starts only with room to
 *  finish above it, and the one requeue a run gets when the guard kills it. */
import { join } from 'node:path';
import { disk } from './unityBrokerOs';
import { earlyoomKillLine, earlyoomReason, UNITY_TESTS_FAILED_EXIT } from './unityLaunch';
import { updateRunOwner } from './unityRunOwner';
import { processesUnder } from './unityStartupHang';

/** The line assumed when no earlyoom is running or its command cannot be read (matches a `-m 12` guard). */
export const EARLYOOM_FALLBACK_PERCENT = 12;
/** What earlyoom itself uses when started without -m or -M. */
const EARLYOOM_OWN_DEFAULT_PERCENT = 10;
const KB_PER_GB = 1024 * 1024;

/** The running earlyoom's argv, or null when none is running or /proc is unreadable. */
export function readEarlyoomArgs(): string[] | null {
  let pids: string[];
  try { pids = disk.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch { return null; }
  for (const pid of pids) {
    try {
      if (disk.readFileSync(join('/proc', pid, 'comm'), 'utf8').trim() !== 'earlyoom') continue;
      return disk.readFileSync(join('/proc', pid, 'cmdline'), 'utf8').split('\0').filter(Boolean);
    } catch { /* the process ended while it was read */ }
  }
  return null;
}

/** The first number of -m or -M, which is where SIGTERM starts, in either spelling (`-m 12,9`, `-m12`). */
function option(args: string[], flag: '-m' | '-M'): number | null {
  const at = args.findIndex((a) => a.startsWith(flag));
  if (at < 0) return null;
  const value = Number.parseFloat(args[at].slice(flag.length) || (args[at + 1] ?? ''));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** MemAvailable in GB under which earlyoom starts killing; 0 when MemTotal is unknown. With both -m and -M,
 *  earlyoom takes the lower. */
export function earlyoomGuardGb(args: string[] | null, meminfo: string): number {
  const total = /^MemTotal:\s+(\d+)\s*kB/m.exec(meminfo);
  if (!total) return 0;
  const totalGb = Number(total[1]) / KB_PER_GB;
  if (!args) return (totalGb * EARLYOOM_FALLBACK_PERCENT) / 100;
  const percent = option(args, '-m');
  const kib = option(args, '-M');
  const lines = [
    ...(percent === null ? [] : [(totalGb * percent) / 100]),
    ...(kib === null ? [] : [kib / KB_PER_GB])
  ];
  return lines.length ? Math.min(...lines) : (totalGb * EARLYOOM_OWN_DEFAULT_PERCENT) / 100;
}

/** The host pids named Unity* among what the process groups `roots` started; null once none of it is alive. */
export function unityPidsUnder(roots: number[]): number[] | null {
  const under = [...processesUnder(roots)];
  if (!under.length) return null;
  return under.filter((pid) => {
    try { return disk.readFileSync(`/proc/${pid}/comm`, 'utf8').startsWith('Unity'); } catch { return false; }
  });
}

/** The Unity pids recorded for the run in this results folder. */
export function recordedUnityPids(resultsDir: string): number[] {
  try {
    const { unityPids } = JSON.parse(disk.readFileSync(join(resultsDir, 'owner.json'), 'utf8'));
    return Array.isArray(unityPids) ? unityPids.filter((p): p is number => typeof p === 'number') : [];
  } catch { return []; }
}

/** Notes each live run's Unity pids in its owner.json while they can still be read: a killed process leaves
 *  only its pid in the journal, and the next Camp needs them for a run that ends while none is watching. */
export class UnityRunPids {
  private readonly watched = new Map<string, number[]>();

  constructor(private readonly scan: (roots: number[]) => number[] | null) {}

  watch(resultsDir: string, roots: number[]): void {
    this.watched.set(resultsDir, roots);
    this.sample();
  }

  sample(): void {
    for (const [resultsDir, roots] of this.watched) {
      const found = this.scan(roots);
      if (!found) { this.watched.delete(resultsDir); continue; }
      const known = recordedUnityPids(resultsDir);
      const added = found.filter((p) => !known.includes(p));
      if (added.length) updateRunOwner(resultsDir, { unityPids: [...known, ...added] });
    }
  }
}

/** Reasons for an end Camp caused or refused itself, which the low-memory guard is never blamed for. */
export const NOT_OUR_KILL = /^(timed out|stalled|hung after work|hung on a repeated log line|cancelled|could not start|bwrap failed|ran out of its memory|refused: )/;

/** Why this failed run was the low-memory guard's doing, or null. Any exit code counts, except the one a finished
 *  test run reports (`testsFailed`: its log says it ran to the end). */
export async function earlyoomBlame(r: { exitCode: number | null; reason?: string | null }, startedMs: number, resultsDir: string,
  journal: ((sinceMs: number) => Promise<string>) | undefined, testsFailed: () => boolean): Promise<string | null> {
  if (!journal || NOT_OUR_KILL.test(r.reason ?? '')) return null;
  if (r.exitCode === UNITY_TESTS_FAILED_EXIT && testsFailed()) return null;
  try {
    const line = earlyoomKillLine(await journal(startedMs), recordedUnityPids(resultsDir));
    return line ? earlyoomReason(line) : null;
  } catch { return null; /* no journal access: keep the plain reason */ }
}

/** A claimed request lies in `<queue>/.running`; this is its place in the queue. */
export function queuedPathOf(claimed: string): string {
  return join(claimed, '..', '..', claimed.slice(claimed.lastIndexOf('/') + 1));
}

/** Logs a requeue and tells the agent that asked for the run (a merge check has none), returning the reason. */
export function announceEarlyoomRetry(deps: {
  log(entry: Record<string, unknown>): void;
  notify(agentId: string, subject: string, body: string, opts?: { progress: boolean }): void;
}, agentId: string, reqId: string): string {
  const reason = 'killed by earlyoom (low memory), retry queued';
  deps.log({ kind: 'unity-earlyoom-retry', agentId, reqId });
  if (agentId !== 'unity-preflight') {
    try {
      deps.notify(agentId, `[unity] ${reqId} ${reason}`,
        `The low-memory guard (earlyoom) killed request ${reqId}. It is queued again and starts when it fits; do not resubmit it.`, { progress: true });
    } catch (e) { console.error('[unity] notify failed:', e); }
  }
  return reason;
}

/** Runs requeued after an earlyoom kill. Held in memory, so a Camp restart in between allows one more. */
export class EarlyoomRetries {
  private readonly retried = new Set<string>();

  /** Puts a killed run back in its queue, once. The killed run's results folder moves aside, so the retry writes
   *  result.json where its requester already looks. False when this run had its retry or the request is gone. */
  requeue(runId: string, claimed: string, resultsDir: string): boolean {
    const queued = queuedPathOf(claimed);
    if (this.retried.has(runId) || !disk.existsSync(claimed) || disk.existsSync(queued)) return false;
    try {
      let aside = `${resultsDir}-earlyoom`;
      for (let n = 2; disk.existsSync(aside); n++) aside = `${resultsDir}-earlyoom-${n}`;
      if (disk.existsSync(resultsDir)) disk.renameSync(resultsDir, aside);
      disk.renameSync(claimed, queued);
    } catch (e) {
      console.error('[unity] could not requeue a run earlyoom killed:', e);
      return false;
    }
    this.retried.add(runId);
    return true;
  }

  /** The run was reported: a later request of the same name gets its own retry. */
  reported(runId: string): void {
    this.retried.delete(runId);
  }
}
