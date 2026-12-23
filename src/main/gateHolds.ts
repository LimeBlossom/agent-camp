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
  /** Failures of the target's run, counted apart so they do not spend the branch's attempts. */
  targetAttempts?: number;
  reason: string;
  since: string;
  retryAt: number;
  /** repo|target|rebased head of the suite run that failed (card 807). */
  headKey?: string;
  /** The branch ref when the hold was made; the hold ends early once the ref moves off it. */
  headRef?: string;
}

/** A could-not-verify result kept for one repo|target|head: sibling outbox files at that head share it. */
export interface HeadHold { runs: number; retryAt: number; reason: string; branch?: string; capLogged?: boolean; onTarget?: boolean }

/** Wait between gate-side failures of one done. */
export const GATE_HOLD_RETRY_MS = 5 * 60_000;
/** Gate-side failures one done may take before it is declined as before: a suite that always hangs is the branch's. */
export const GATE_HOLD_MAX_ATTEMPTS = 4;
/** Target-run failures one done may wait through: enough for a flaky target to come back, bounded so a target that never verifies still ends the hold. */
export const GATE_HOLD_MAX_TARGET_ATTEMPTS = 12;

/** Done-file path to hold. Persisted by the caller so a Camp restart keeps the holds. */
export class GateHoldTable {
  private rows = new Map<string, GateHold>();
  private headRows = new Map<string, HeadHold>();
  /** Reads gate-holds.json on the first look at the table (set by the hive). */
  lazyLoad?: () => void;
  get heads(): Map<string, HeadHold> { this.lazyLoad?.(); return this.headRows; }

  load(saved: Record<string, GateHold>): void {
    for (const [path, row] of Object.entries(saved)) {
      if (path === '__heads') { for (const [k, h] of Object.entries(row as unknown as Record<string, HeadHold>)) if (!this.headRows.has(k)) this.headRows.set(k, h); continue; }
      if (!this.rows.has(path)) this.rows.set(path, row);
    }
  }

  snapshot(): Record<string, GateHold> { return Object.fromEntries(this.rows); }

  /** What gate-holds.json stores: the file rows plus the head rows under __heads. */
  fileSnapshot(): Record<string, unknown> { return { ...this.snapshot(), ...(this.heads.size ? { __heads: Object.fromEntries(this.heads) } : {}) }; }

  /** One more suite run at this head could not verify; the row keeps the run count and the shared retry time. */
  failHead(key: string, branch: string, reason: string, now: number, onTarget = false): HeadHold {
    const prior = this.heads.get(key);
    const row: HeadHold = { runs: (prior?.runs ?? 0) + (onTarget ? 0 : 1), retryAt: now + GATE_HOLD_RETRY_MS, reason, branch, ...(onTarget ? { onTarget } : {}) };
    this.heads.set(key, row);
    return row;
  }

  /** Rows for other heads of the same repo, target and branch are stale once the branch moved. */
  pruneHeads(keep: string, repo: string, target: string, branch: string): void {
    const prefix = `${repo}|${target}|`;
    for (const [k, h] of this.heads) if (k !== keep && k.startsWith(prefix) && h.branch === branch) this.heads.delete(k);
  }

  get(path: string): GateHold | undefined { this.lazyLoad?.(); return this.rows.get(path); }

  paths(): string[] { return [...this.rows.keys()]; }

  /** A gate-side failure: held for the next retry, or dropped once the cap is spent. */
  fail(path: string, { onTarget, ...info }: { cardId?: string; branch: string; reason: string; headKey?: string; headRef?: string; onTarget?: boolean }, now: number, retryAt?: number): 'held' | 'dropped' {
    const prior = this.rows.get(path);
    const attempts = (prior?.attempts ?? 0) + (onTarget ? 0 : 1);
    const targetAttempts = (prior?.targetAttempts ?? 0) + (onTarget ? 1 : 0);
    if (attempts > GATE_HOLD_MAX_ATTEMPTS || targetAttempts > GATE_HOLD_MAX_TARGET_ATTEMPTS) { this.rows.delete(path); return 'dropped'; }
    this.rows.set(path, {
      path, ...info, state: 'held', attempts, ...(targetAttempts ? { targetAttempts } : {}),
      since: prior?.since ?? new Date(now).toISOString(), retryAt: retryAt ?? now + GATE_HOLD_RETRY_MS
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

  /** Rows whose hold ended at the gate's verdict; the release is logged when the done's routing finishes. */
  readonly pendingRelease = new Map<string, GateHold>();

  /** The gate judged the done: the row stops holding now (gate-holds.json no longer lists it); endGateHold logs the release later. */
  release(path: string): boolean {
    const row = this.rows.get(path);
    if (!row) return false;
    this.rows.delete(path);
    this.pendingRelease.set(path, row);
    return true;
  }

  /** The gate judged the done (or the file is gone): the row ends. Returns whether there was one. */
  end(path: string): boolean { return this.rows.delete(path) || this.pendingRelease.delete(path); }
}
