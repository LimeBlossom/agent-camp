/** The merge queue's progress strip: one snapshot per suite lane, built from the live queue, the suites running now
 *  and the recent finished runs. Pure: the caller supplies every input, including the clock. */

export type MergeLane = 'camp' | 'gt';
export const MERGE_LANES: readonly MergeLane[] = ['camp', 'gt'];

/** Finished runs that feed a lane's expected duration: the newest of them, by log order. */
export const MERGE_ESTIMATE_SAMPLES = 9;
/** A queued job this many passes short of the starvation limit is marked as near it. */
export const MERGE_STARVATION_WARN_MARGIN = 2;
/** The log rows read once to seed the run history after a start. */
export const MERGE_HISTORY_LOG_ROWS = 5000;
/** Finished runs kept in memory; only the newest MERGE_ESTIMATE_SAMPLES per lane are read, so this bounds growth with room for both lanes. */
export const MERGE_HISTORY_KEPT = 200;
const MS_PER_MINUTE = 60_000;
/** The only suite-finished outcome that measures a real run: a reused green, a conflict exit or a failure says nothing about run time. */
export const MERGE_REAL_RUN_OUTCOME = 'ran';

/** `runs` counts the suite runs the job's gate has started (a bisecting batch makes several); `runStartedAtMs` is when the newest began. */
export interface MergeRunningInput { lane: MergeLane; branch: string; cardId?: string; startedAtMs: number; cards: number; runs?: number; runStartedAtMs?: number }
export interface MergeQueuedInput { lane: MergeLane; branch: string; cardId?: string; passedOver?: number }
/** One suite-finished log row; `early` marks a conflict exit and `job` a merge-review job, neither is a suite run.
 *  `suiteRuns` is how many suite runs the job made: 0 for a batch verdict reused, more than 1 for a bisect. Older rows lack it. */
export interface MergeFinishedInput { lane?: string; durationMs?: number; outcome?: string; early?: unknown; job?: unknown; suiteRuns?: number }

export interface MergeProgressInput {
  running: readonly MergeRunningInput[];
  queued: readonly MergeQueuedInput[];
  finished: readonly MergeFinishedInput[];
  nowMs: number;
  passedOverMax: number;
  /** The most suite runs one batch gate may make (CAMP_BATCH_RUNS_MAX). */
  batchRunsMax: number;
}

export interface MergeChip { id: string; branch: string; passedOver: number; nearStarved: boolean }
export interface MergeLaneSnapshot {
  lane: MergeLane;
  running: boolean;
  /** Cards in the batch running now; 0 when idle. */
  cards: number;
  /** Since the job started, across every run of a batch. */
  elapsedMin: number;
  /** Median of recent single suite runs, in minutes; null with no history. */
  expectedMin: number | null;
  /** For a batch of several cards: which suite run is going now, out of at most runsMax, and how long it has gone. Null otherwise. */
  run: number | null;
  runsMax: number | null;
  runElapsedMin: number | null;
  /** 0 to 1 through the current run (the job itself when it is not a batch), held at 1 once over the estimate; null when there is no estimate (an indeterminate bar). */
  fraction: number | null;
  overrun: boolean;
  queue: MergeChip[];
}
export interface MergeProgressSnapshot { lanes: MergeLaneSnapshot[] }

export function medianMs(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The expected time of one suite run in a lane: the median of its newest MERGE_ESTIMATE_SAMPLES jobs that made exactly one run. */
export function expectedRunMs(finished: readonly MergeFinishedInput[], lane: MergeLane): number | null {
  const real = finished.filter((r) => r.lane === lane && r.outcome === MERGE_REAL_RUN_OUTCOME && !r.early && !r.job
    && (r.suiteRuns === undefined || r.suiteRuns === 1)
    && typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0);
  return medianMs(real.slice(-MERGE_ESTIMATE_SAMPLES).map((r) => r.durationMs as number));
}

export function mergeProgressSnapshot(input: MergeProgressInput): MergeProgressSnapshot {
  const lanes: MergeLaneSnapshot[] = [];
  for (const lane of MERGE_LANES) {
    const running = input.running.filter((r) => r.lane === lane).sort((a, b) => a.startedAtMs - b.startedAtMs)[0];
    const queue = input.queued.filter((j) => j.lane === lane).map((j) => {
      const passedOver = j.passedOver ?? 0;
      return { id: j.cardId ?? j.branch, branch: j.branch, passedOver, nearStarved: passedOver >= input.passedOverMax - MERGE_STARVATION_WARN_MARGIN };
    });
    if (!running && !queue.length) continue;
    const expectedMs = expectedRunMs(input.finished, lane);
    const elapsedMs = running ? Math.max(0, input.nowMs - running.startedAtMs) : 0;
    const batchRun = running && running.cards > 1 && running.runs && running.runStartedAtMs !== undefined ? running.runs : null;
    const runElapsedMs = batchRun === null ? elapsedMs : Math.max(0, input.nowMs - (running?.runStartedAtMs ?? input.nowMs));
    const expectedMin = expectedMs === null ? null : Math.max(1, Math.round(expectedMs / MS_PER_MINUTE));
    lanes.push({
      lane,
      running: !!running,
      cards: running ? Math.max(1, running.cards) : 0,
      elapsedMin: Math.floor(elapsedMs / MS_PER_MINUTE),
      expectedMin,
      run: batchRun,
      runsMax: batchRun === null ? null : input.batchRunsMax,
      runElapsedMin: batchRun === null ? null : Math.floor(runElapsedMs / MS_PER_MINUTE),
      fraction: !running || expectedMs === null ? null : Math.min(1, runElapsedMs / expectedMs),
      overrun: !!running && expectedMs !== null && runElapsedMs > expectedMs,
      queue
    });
  }
  return { lanes };
}
