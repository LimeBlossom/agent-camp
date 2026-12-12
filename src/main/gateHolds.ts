/** A done whose Camp suite could not run (a temp-folder leak, the suite timeout, broken preparation) says nothing about
 *  the branch, so it waits for a retry with its review kept instead of being declined and pooled. */

/** held: waiting for retryAt. retried: the wait ended and the suite runs again. released: the gate judged the branch
 *  (the row is removed). dropped: the gate stayed broken past the cap or the done file is gone (the row is removed). */
export type GateHoldState = 'held' | 'retried' | 'released' | 'dropped';

export interface GateHold {
  path: string;
  cardId?: string;
  branch: string;
  state: 'held' | 'retried';
  attempts: number;
  reason: string;
  since: string;
  retryAt: number;
}

/** Wait between gate-side failures of one done. */
export const GATE_HOLD_RETRY_MS = 5 * 60_000;
/** Gate-side failures one done may take before it is declined as before: a suite that always hangs is the branch's. */
export const GATE_HOLD_MAX_ATTEMPTS = 4;

/** Done-file path to hold. Persisted by the caller so a Camp restart keeps the holds. */
export class GateHoldTable {
  private rows = new Map<string, GateHold>();

  load(saved: Record<string, GateHold>): void {
    for (const [path, row] of Object.entries(saved)) if (!this.rows.has(path)) this.rows.set(path, row);
  }

  snapshot(): Record<string, GateHold> { return Object.fromEntries(this.rows); }

  get(path: string): GateHold | undefined { return this.rows.get(path); }

  paths(): string[] { return [...this.rows.keys()]; }

  /** A gate-side failure: held for the next retry, or dropped once the cap is spent. */
  fail(path: string, info: { cardId?: string; branch: string; reason: string }, now: number): 'held' | 'dropped' {
    const prior = this.rows.get(path);
    const attempts = (prior?.attempts ?? 0) + 1;
    if (attempts > GATE_HOLD_MAX_ATTEMPTS) { this.rows.delete(path); return 'dropped'; }
    this.rows.set(path, {
      path, ...info, state: 'held', attempts,
      since: prior?.since ?? new Date(now).toISOString(), retryAt: now + GATE_HOLD_RETRY_MS
    });
    return 'held';
  }

  /** True while the done must stay out of routing; the first call after retryAt marks it retried and lets it through. */
  waits(path: string, now: number): boolean {
    const row = this.rows.get(path);
    if (!row) return false;
    if (row.state === 'retried' || now >= row.retryAt) { row.state = 'retried'; return false; }
    return true;
  }

  /** The gate judged the done (or the file is gone): the row ends. Returns whether there was one. */
  end(path: string): boolean { return this.rows.delete(path); }
}
