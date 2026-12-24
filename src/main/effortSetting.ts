/** The effort a session launches at, read from the saved setting at every launch so a change
 *  needs no restart. config.ts supplies the reader; this module stays free of electron. */
import { DEFAULT_EFFORT, effortLevelsError, isEffortLevel, type EffortLevel } from '../shared/effort';
import { currentStep, type StepsCard } from '../shared/cardSteps';

let read: () => unknown = () => undefined;

export function setEffortReader(fn: () => unknown): void {
  read = fn;
}

let write: ((level: EffortLevel) => void) | null = null;

export function setEffortWriter(fn: (level: EffortLevel) => void): void {
  write = fn;
}

export function saveEffort(level: EffortLevel): void {
  if (!write) throw new Error('the effort setting cannot be saved: no writer is wired');
  write(level);
}

/** The saved setting; unset, invalid or unreadable is the default, and the last two are logged. */
export function settingEffort(): EffortLevel {
  let saved: unknown;
  // An unreadable config must not stop a launch: the session runs at the default.
  try { saved = read(); } catch (err) { console.error(`[effort] setting unreadable, running ${DEFAULT_EFFORT}: ${String(err)}`); }
  if (isEffortLevel(saved)) return saved;
  if (saved !== undefined && saved !== null) console.error(`[effort] saved setting ignored, running ${DEFAULT_EFFORT}: ${effortLevelsError(saved)}`);
  return DEFAULT_EFFORT;
}

/** The effort of a session on `card`: its current step's, else the card's, else the setting. */
export function effortFor(card: (StepsCard & { effort?: unknown }) | null | undefined): EffortLevel {
  if (card) {
    for (const own of [currentStep(card).effort, card.effort]) if (isEffortLevel(own)) return own;
  }
  return settingEffort();
}
