/** How long scratch must sit untouched before the hourly clean-up acts on it. */

/** config.json `scratchCleanup`, read at every standup. A missing or bad value uses its default. */
export interface ScratchWaitSettings {
  /** Hours before a finished checkout is removed or archived. */
  finishedHours?: number;
  /** Hours before any Unity checkout loses its Library/, Temp/ and obj/. */
  unityCacheHours?: number;
  /** Folders outside the scratch root whose Unity checkouts get the same cache clean-up, each absolute or `~/…`.
   *  Not the home folder or a parent of it. An empty list turns it off (unityCacheRoots in main/scratchReclaim.ts). */
  unityCacheRoots?: string[];
}

export interface ScratchWaits { finishedMs: number; unityCacheMs: number }

export const DEFAULT_FINISHED_HOURS = 2;
export const DEFAULT_UNITY_CACHE_HOURS = 2;
/** Below this a checkout between two steps of one job would count as idle. */
export const MIN_SCRATCH_WAIT_HOURS = 0.5;
export const MAX_SCRATCH_WAIT_HOURS = 24 * 30;
const HOUR_MS = 3_600_000;

export function scratchWaits(s?: ScratchWaitSettings | null): ScratchWaits {
  const ms = (v: unknown, dflt: number): number =>
    (typeof v === 'number' && v >= MIN_SCRATCH_WAIT_HOURS && v <= MAX_SCRATCH_WAIT_HOURS ? v : dflt) * HOUR_MS;
  return { finishedMs: ms(s?.finishedHours, DEFAULT_FINISHED_HOURS), unityCacheMs: ms(s?.unityCacheHours, DEFAULT_UNITY_CACHE_HOURS) };
}
