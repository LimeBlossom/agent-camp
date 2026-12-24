/** The Boss's change of the effort setting: only with an exact quote of Lime's words, checked the
 *  way an engine grant's engineQuote is, and logged with the old value, the new one and the quote. */
import { effortLevelsError, isEffortLevel, type EffortLevel } from './effort';

export const SET_EFFORT_ACT = 'set-effort';

export function checkSetEffort(body: unknown): { ok: true; effort: EffortLevel; quote: string } | { ok: false; error: string } {
  const b = (body ?? {}) as { effort?: unknown; effortQuote?: unknown };
  if (!isEffortLevel(b.effort)) return { ok: false, error: effortLevelsError(b.effort) };
  const quote = typeof b.effortQuote === 'string' ? b.effortQuote.trim() : '';
  if (!quote) return { ok: false, error: 'changing the effort setting needs effortQuote, the exact quote of Lime ordering it' };
  return { ok: true, effort: b.effort, quote };
}

export function applySetEffort(
  body: unknown,
  deps: { current: () => EffortLevel; save: (v: EffortLevel) => void; log: (row: { old: EffortLevel; new: EffortLevel; quote: string }) => void }
): { ok: boolean; error?: string } {
  const check = checkSetEffort(body);
  if (!check.ok) return check;
  const old = deps.current();
  deps.save(check.effort);
  deps.log({ old, new: check.effort, quote: check.quote });
  return { ok: true };
}
