/**
 * Camp's own ledger of the promo API credit. No API returns the balance, so Lime reads it off
 * the Console Billing page and sets an anchor (balance, expiry, read time); Camp subtracts the
 * cost_usd of every credits-usage row logged after the anchor. The figure is an estimate at
 * list price, not the Console's number.
 */

export const CREDITS_SEED_BALANCE_USD = 100;
export const CREDITS_SEED_EXPIRES_ON = '2026-12-12';
export const CREDITS_SEED_READ_AT = '2026-12-01T00:00:00Z';
const DAY_MS = 86_400_000;
const EXPIRY_END_OF_DAY_MS = DAY_MS - 1;
const BILLING_PATTERN = /billing_error|credit balance (is )?too low|insufficient[_ ]credit/i;
const NOTICE_DETAIL_CHARS = 300;

export interface CreditsLedgerState {
  balanceUsd: number;
  expiresOn: string;
  /** When the balance was read off the Console, ms. */
  readAt: number;
  /** Estimated list-price spend logged since readAt. */
  spentUsd: number;
  exhausted?: boolean;
}
export interface CreditsUsageRow { ts: number; costUsd: number }

export interface CreditsLedgerDeps {
  load: () => CreditsLedgerState | null;
  save: (s: CreditsLedgerState) => void;
  /** Every logged credits-usage row; read only to seed. */
  usageRows: () => CreditsUsageRow[];
  now: () => number;
  notifyBoss: (subject: string, body: string, opts?: { digest?: boolean }) => void;
  /** Config creditsReservedFor, read on every check (hot-reloaded). Only "merge-review" is a value that reserves. */
  reservedFor?: () => string | undefined;
}

/** Whether an agent-sdk worker is quota-blocked by the credit: the ledger is marked exhausted (a billing error) and
 *  has not lapsed. Release and claim treat it like a provider limit; a fresh Billing reading (setAnchor) clears it. */
export function sdkCreditQuotaBlocked(sdkEnrolled: boolean, ledger: { refusal(): string | null }): boolean {
  return sdkEnrolled && ledger.refusal() !== null;
}

/** What a credits spend is for: a merge review may spend a reserved credit; everything else may not while it is reserved. */
export type CreditsSpendKind = 'merge-review' | 'sdk-wake' | 'credits-card' | 'credits-job' | 'camp-job';

const usd = (n: number): string => `$${n.toFixed(2)}`;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function isBillingError(text: unknown): boolean {
  return typeof text === 'string' && BILLING_PATTERN.test(text);
}

export class CreditsLedger {
  /** Spend kinds the Boss was already told were refused by the reserve (one mail per kind per activation). */
  private readonly noticed = new Set<string>();

  constructor(private readonly deps: CreditsLedgerDeps) {}

  /** The stored state; the first read seeds $100 read 2026-12-01 less any job logged before that read. */
  state(): CreditsLedgerState {
    const have = this.deps.load();
    if (have) return have;
    const readAt = Date.parse(CREDITS_SEED_READ_AT);
    const rows = this.deps.usageRows();
    const before = rows.filter((r) => r.ts < readAt).reduce((a, r) => a + r.costUsd, 0);
    const after = rows.filter((r) => r.ts >= readAt).reduce((a, r) => a + r.costUsd, 0);
    const s: CreditsLedgerState = {
      balanceUsd: Math.max(0, CREDITS_SEED_BALANCE_USD - before), expiresOn: CREDITS_SEED_EXPIRES_ON, readAt, spentUsd: after
    };
    this.deps.save(s);
    return s;
  }

  /** Lime's Billing reading: a new anchor taken now, spend counted from this moment. */
  setAnchor(balanceUsd: number, expiresOn?: string): { ok: boolean; error?: string } {
    if (typeof balanceUsd !== 'number' || !Number.isFinite(balanceUsd) || balanceUsd < 0) return { ok: false, error: 'balance must be a number of USD, 0 or more' };
    const cur = this.state();
    const expiry = expiresOn?.trim() || cur.expiresOn;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(expiry))) return { ok: false, error: 'expiry must be YYYY-MM-DD' };
    this.deps.save({ balanceUsd, expiresOn: expiry, readAt: this.deps.now(), spentUsd: 0 });
    return { ok: true };
  }

  /** Adds one logged job cost to the estimated spend. */
  record(costUsd: unknown): void {
    if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd <= 0) return;
    const s = this.state();
    this.deps.save({ ...s, spentUsd: s.spentUsd + costUsd });
  }

  remaining(): number { const s = this.state(); return Math.max(0, s.balanceUsd - s.spentUsd); }

  expired(): boolean { return this.deps.now() > Date.parse(this.state().expiresOn) + EXPIRY_END_OF_DAY_MS; }

  /** Why a credits job must not start, or null. Only a real billing rejection stops spend: the estimate gates
   *  nothing, and a stop lifts at the expiry day or with Lime's next Billing reading (setAnchor clears it). */
  refusal(): string | null {
    const s = this.state();
    if (!s.exhausted || this.expired()) return null;
    return 'the credit is marked exhausted after a billing error; Lime must set a new Billing reading before a credits job runs';
  }

  /** Why a spend of this kind is refused by the reserve (config creditsReservedFor: "merge-review"), or null. */
  reserveRefusal(kind: CreditsSpendKind): string | null {
    if (this.deps.reservedFor?.() !== 'merge-review') { this.noticed.clear(); return null; }
    if (kind === 'merge-review') return null;
    const why = `the promo credit is reserved for merge-review jobs (config creditsReservedFor); this ${kind} run is refused`;
    if (!this.noticed.has(kind)) {
      this.noticed.add(kind);
      this.deps.notifyBoss('promo credit reserve refused a spend', `Camp refused a ${kind} run because creditsReservedFor is "merge-review": the promo credit is kept for merge reviews. Further ${kind} runs are refused quietly until the switch is cleared.`, { digest: true });
    }
    return why;
  }

  /** refusal() and reserveRefusal() together: the first reason a spend of this kind must not start, or null. */
  refusalFor(kind: CreditsSpendKind): string | null {
    return this.refusal() ?? this.reserveRefusal(kind);
  }

  /** A billing_error from a job: mark the credit exhausted and tell the Boss once. */
  exhaust(detail: string): void {
    const s = this.state();
    if (s.exhausted) return;
    this.deps.save({ ...s, exhausted: true });
    this.deps.notifyBoss('promo credit exhausted', `A credits job hit a billing error, so Camp marked the credit exhausted and refuses new jobs until Lime sets a new Billing reading. Estimated left was ${usd(this.remaining())}. ${detail.slice(0, NOTICE_DETAIL_CHARS)}`);
  }

  /** One line for the key area and floor view. */
  line(): string {
    const s = this.state();
    const days = Math.max(0, Math.ceil((Date.parse(s.expiresOn) + EXPIRY_END_OF_DAY_MS - this.deps.now()) / DAY_MS));
    const head = s.exhausted ? 'credit exhausted (billing error)' : `credit left ~${usd(this.remaining())}`;
    return `${head}, estimate (list price) from the ${isoDay(s.readAt)} reading of ${usd(s.balanceUsd)}; ${this.expired() ? 'expired' : `${days} day(s) to expiry (${s.expiresOn})`}`;
  }
}
