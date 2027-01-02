import type { HiveManager } from './hive';
import { deadlinePassed, raceDeadline } from './jobDeadline';

/** Grace window before the hard bound so a runner aborted by the deadline can kill its child and return unfinished files. */
const DEADLINE_SETTLE_MS = 10_000;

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

/** A laneSuiteRun call from start to end, the waits between its runs included. */
interface LaneCall {
  repo: string;
  candidate: string;
  /** abortSuiteRun: its caller no longer wants the result, so no run starts again. */
  dropped: boolean;
}

const laneCalls = new WeakMap<HiveManager, Set<LaneCall>>();

/** Runs one lane suite under its lane's bound, where a close drain can end it. A restart waits for this run with no cap of
 *  its own, so every run on a lane goes through here (card 914). A run the close ended judges nothing: it waits out the
 *  hold, which a completed quit never releases, and runs again when a failed quit does, unless abortSuiteRun dropped it. */
export async function laneSuiteRun<T>(hive: HiveManager, lane: SuiteLaneRun['lane'], plan: { repo: string; candidate: string }, start: (abort: AbortController, deadlineMs: number) => Promise<T>): Promise<T> {
  const [boundMs, label] = lane === 'gt' ? [hive.gtSuiteJobBoundMs, 'WWR gate'] : [hive.campSuiteJobBoundMs, 'Camp suite'];
  const call: LaneCall = { repo: plan.repo, candidate: plan.candidate, dropped: false };
  const calls = laneCalls.get(hive) ?? new Set<LaneCall>();
  laneCalls.set(hive, calls.add(call));
  try {
    return await runUntilUncut(hive, lane, plan, start, boundMs, label, call);
  } finally {
    calls.delete(call);
  }
}

async function runUntilUncut<T>(hive: HiveManager, lane: SuiteLaneRun['lane'], plan: { repo: string; candidate: string }, start: (abort: AbortController, deadlineMs: number) => Promise<T>, boundMs: number, label: string, call: LaneCall): Promise<T> {
  for (;;) {
    const since = Date.now();
    const run: SuiteLaneRun = { lane, repo: plan.repo, candidate: plan.candidate, since, cut: false, abort: new AbortController() };
    hive.suiteLaneRuns.add(run);
    const pending = start(run.abort, since + boundMs);
    const settleMs = Math.min(DEADLINE_SETTLE_MS, Math.floor(boundMs / 2));
    let deadlineFired: Error | undefined;
    const abortTimer = setTimeout(() => {
      if (run.cut || run.abort.signal.aborted) return;
      deadlineFired = deadlinePassed(boundMs, label);
      run.abort.abort(deadlineFired);
    }, Math.max(0, boundMs - settleMs));
    try {
      const result = await raceDeadline(pending, boundMs, label);
      if (!run.cut) return result;
    } catch (error) {
      if (!run.cut) {
        if (!run.abort.signal.aborted) run.abort.abort(error);
        throw deadlineFired ?? error;
      }
    } finally {
      clearTimeout(abortTimer);
      hive.suiteLaneRuns.delete(run);
    }
    while (hive.gateDrainWait) await hive.gateDrainWait;
    if (call.dropped) throw new Error(`${label} run dropped: its job ended while a close held the lanes`);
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

/** Ends the suite run of one candidate, also one a close cut that waits to start again. Its caller must no longer want
 *  the result: the run settles as aborted. */
export function abortSuiteRun(hive: HiveManager, plan: { repo: string; candidate: string }): void {
  for (const call of laneCalls.get(hive) ?? []) if (call.repo === plan.repo && call.candidate === plan.candidate) call.dropped = true;
  for (const run of [...hive.suiteLaneRuns]) if (run.repo === plan.repo && run.candidate === plan.candidate) run.abort.abort();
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
