/** Holds new Claude card claims while the weekly meter runs ahead of an even spend across its window. */
export const PACER_WEEK_MS = 7 * 24 * 60 * 60_000;
/** Points of weekly percent the meter may run ahead of an even spend before new Claude cards wait. */
export const PACER_DEFAULT_MARGIN_POINTS = 5;

/** config.json `claudePacer`. On unless `enabled` is false. */
export interface PacerSettings {
  enabled?: boolean;
  marginPoints?: number;
}

export interface PacerWindow {
  percent: number;
  resetsAtMs?: number;
}

export interface PacerVerdict {
  hold: boolean;
  /** The weekly percent an even spend allows by now, margin included; absent when nothing could be judged. */
  allowedPercent?: number;
  reason?: string;
}

export function pacerEnabled(s: PacerSettings | undefined): boolean {
  return s?.enabled !== false;
}

/** Hold when the weekly percent exceeds the elapsed share of the week plus the margin. A missing
 *  reading, an unknown reset or a window already past its reset never holds. */
export function claudePacerVerdict(w: PacerWindow | undefined, nowMs: number, s?: PacerSettings): PacerVerdict {
  if (!pacerEnabled(s) || !w || !Number.isFinite(w.percent) || w.resetsAtMs === undefined) return { hold: false };
  const left = w.resetsAtMs - nowMs;
  if (!(left > 0)) return { hold: false };
  const elapsed = Math.min(1, Math.max(0, 1 - left / PACER_WEEK_MS));
  const m = s?.marginPoints;
  const margin = typeof m === 'number' && Number.isFinite(m) && m >= 0 ? m : PACER_DEFAULT_MARGIN_POINTS;
  const allowed = Math.min(100, elapsed * 100 + margin);
  if (w.percent <= allowed) return { hold: false, allowedPercent: allowed };
  return { hold: true, allowedPercent: allowed, reason: `Claude weekly usage ${Math.round(w.percent)}% is ahead of pace (${Math.round(allowed)}% allowed by now)` };
}
