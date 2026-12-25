import type { HiveManager } from './hive';
import { deadlinePassed, raceDeadline } from './jobDeadline';

/** One suite process run in flight on either merge lane. */
export interface SuiteLaneRun {
  lane: 'camp' | 'gt';
  repo: string;
  candidate: string;
  since: number;
  /** A window close reached its cap and ended this run. */
  cut: boolean;
  abort: AbortController;
}

/** Runs one lane suite under its lane's bound, where a close drain can end it. A restart waits for this run with no cap of
 *  its own, so every run on a lane goes through here (card 914). A run the close ended judges nothing: it waits out the
 *  hold, which a completed quit never releases, and runs again when a failed quit does. */
export async function laneSuiteRun<T>(hive: HiveManager, lane: SuiteLaneRun['lane'], plan: { repo: string; candidate: string }, start: (abort: AbortController) => Promise<T>): Promise<T> {
  const [boundMs, label] = lane === 'gt' ? [hive.gtSuiteJobBoundMs, 'WWR gate'] : [hive.campSuiteJobBoundMs, 'Camp suite'];
  for (;;) {
    const run: SuiteLaneRun = { lane, repo: plan.repo, candidate: plan.candidate, since: Date.now(), cut: false, abort: new AbortController() };
    hive.suiteLaneRuns.add(run);
    try {
      const result = await raceDeadline(start(run.abort), boundMs, label);
      if (!run.cut) return result;
    } catch (error) {
      if (!run.cut) {
        run.abort.abort(error);
        throw error;
      }
    } finally {
      hive.suiteLaneRuns.delete(run);
    }
    while (hive.gateDrainWait) await hive.gateDrainWait;
  }
}

/** A gate run that no lane link started, so nothing else holds it back while a drain holds. */
export async function gateRunOutsideQueue<T>(hive: HiveManager, branch: string, run: () => Promise<T>): Promise<T> {
  while (hive.gateDrainWait) await hive.gateDrainWait;
  return hive.withBatchGateRun(branch, run);
}

/** raceDeadline for a job that waits its turn on the lanes: time they are held for a quit does not count. */
export function raceRunDeadline<T>(hive: HiveManager, promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  const startedAt = Date.now();
  const heldBefore = hive.gateHeldMs();
  const deadline = new Promise<never>((_, reject) => {
    const arm = (): void => {
      if (settled) return;
      const left = ms - (Date.now() - startedAt - (hive.gateHeldMs() - heldBefore));
      if (left <= 0) { reject(deadlinePassed(ms, label)); return; }
      timer = setTimeout(() => {
        if (hive.gateDrainWait) void hive.gateDrainWait.then(arm);
        else arm();
      }, left);
    };
    arm();
  });
  return Promise.race([promise, deadline]).finally(() => { settled = true; clearTimeout(timer); });
}

/** Ends every lane run's process tree for a window close that stopped waiting, and logs what it cut. */
export function cutSuiteLanes(hive: HiveManager, by: 'close'): void {
  const branches = hive.runningGates().map((r) => r.branch);
  if (!hive.suiteLaneRuns.size && !branches.length) return;
  const runs = [...hive.suiteLaneRuns];
  try {
    hive.appendLog({ kind: 'suite-lane-cut', by, branches, runs: runs.map((r) => ({ lane: r.lane, repo: r.repo, candidate: r.candidate, ranMs: Date.now() - r.since })) });
  } catch (error) {
    console.error('[suite-lane-cut]', error);
  }
  for (const run of runs) {
    run.cut = true;
    run.abort.abort();
  }
}
