import type { HiveManager } from './hive';

/** One suite process run in flight on either merge lane. */
export interface SuiteLaneRun {
  lane: 'camp' | 'gt';
  repo: string;
  candidate: string;
  since: number;
  /** A drain reached its cap and ended this run for a quit. */
  cut: boolean;
  abort: AbortController;
}

/** Runs one lane suite where a capped drain can end it. A run ended that way judges nothing: it waits out the drain's
 *  hold, which a completed quit never releases, and runs again when a failed quit does. */
export async function laneSuiteRun<T>(hive: HiveManager, lane: SuiteLaneRun['lane'], plan: { repo: string; candidate: string }, start: (abort: AbortController) => Promise<T>): Promise<T> {
  for (;;) {
    const run: SuiteLaneRun = { lane, repo: plan.repo, candidate: plan.candidate, since: Date.now(), cut: false, abort: new AbortController() };
    hive.suiteLaneRuns.add(run);
    try {
      const result = await start(run.abort);
      if (!run.cut) return result;
    } catch (error) {
      if (!run.cut) throw error;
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

/** Ends every lane run's process tree for a quit that stopped waiting, and logs what it cut. */
export function cutSuiteLanes(hive: HiveManager, by: 'restart' | 'close' | 'external'): void {
  const branches = [...hive.batchGateRuns].map((r) => r.branch);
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
