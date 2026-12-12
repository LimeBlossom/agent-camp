/**
 * A headless SDK worker's settled spend, summed per agent and kept across restarts. A PTY row's total is folded
 * from the cost ledger on disk; an SDK wake's cost is the runner's result figure, so each finished wake adds to
 * this file-backed total instead. Loads lazily, so building it at startup never reads the disk.
 */

export interface SdkCostTotalsDeps {
  /** The persisted per-agent totals (agent id → usd). */
  load: () => Record<string, number>;
  save: (totals: Record<string, number>) => void;
}

export class SdkCostTotals {
  private totals: Record<string, number> | null = null;

  constructor(private readonly deps: SdkCostTotalsDeps) {}

  /** The agent's settled total, 0 when it has never been paid for a wake. */
  usdFor(agentId: string): number {
    return this.load()[agentId] ?? 0;
  }

  /** Every agent's settled total. */
  all(): Record<string, number> {
    return { ...this.load() };
  }

  /** Adds one finished wake's cost. A figure that is not a positive finite number adds nothing. */
  add(agentId: string, usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    const t = this.load();
    t[agentId] = (t[agentId] ?? 0) + usd;
    this.deps.save({ ...t });
  }

  private load(): Record<string, number> {
    if (this.totals) return this.totals;
    const raw = this.deps.load() ?? {};
    const clean: Record<string, number> = {};
    for (const [id, v] of Object.entries(raw)) if (typeof v === 'number' && Number.isFinite(v) && v > 0) clean[id] = v;
    this.totals = clean;
    return clean;
  }
}
