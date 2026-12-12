/** Retry schedule for a Boss PTY start held while its headless SDK wake runs (review ea649f948#2). */
export const BOSS_HOLD_RETRY_MS = 5_000;
export const BOSS_HOLD_RETRY_MAX_MS = 60_000;
/** Held retries before the caller gives up with one visible notice (5+10+20+40+60+60 = about 3 min). */
export const BOSS_HOLD_MAX_RETRIES = 6;

/** Delay before retry number `attempt` (0-based), doubling to a cap; null once the bound is spent. */
export function bossHoldRetryDelay(attempt: number): number | null {
  if (attempt >= BOSS_HOLD_MAX_RETRIES) return null;
  return Math.min(BOSS_HOLD_RETRY_MS * 2 ** attempt, BOSS_HOLD_RETRY_MAX_MS);
}

export const BOSS_HOLD_GAVE_UP_NOTE = 'Boss restart still held by its SDK wake after repeated retries; restart it from the roster once the wake ends';
