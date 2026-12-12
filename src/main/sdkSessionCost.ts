/**
 * Resumed Agent SDK sessions report a CUMULATIVE total_cost_usd on every result row, so charging
 * or showing each row adds the whole session again. This meter keeps the last known cumulative
 * figure per session (persisted across restarts) and turns each row into the spend since the
 * previous one. Earlier log rows are only read, never rewritten, to seed baselines.
 */

export interface SessionCostStore {
  load: () => Record<string, number>;
  save: (baselines: Record<string, number>) => void;
}

export class SessionCostMeter {
  private baselines: Record<string, number>;

  constructor(private readonly store: SessionCostStore) {
    // A missing, unreadable or corrupt file leaves a session unknown (log seeding or zero), never a bad number.
    this.baselines = {};
    try {
      const loaded = store.load();
      for (const [id, v] of Object.entries(loaded && typeof loaded === 'object' ? loaded : {})) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) this.baselines[id] = v;
      }
    } catch { /* start empty */ }
  }

  /** Persists best-effort: a failed write keeps the in-memory baseline and the log re-seeds after a restart. */
  private persist(): void {
    try { this.store.save(this.baselines); } catch { /* ENOSPC, EACCES: metering must not break */ }
  }

  /** Records a baseline for a session not seen yet (an already-known baseline wins). */
  seed(sessionId: string, cumulativeUsd: number): void {
    if (!sessionId || !Number.isFinite(cumulativeUsd) || sessionId in this.baselines) return;
    this.baselines[sessionId] = cumulativeUsd;
    this.persist();
  }

  /** The last cumulative figure of each session in earlier `credits-usage` log rows. */
  seedFromLog(rows: ReadonlyArray<Record<string, unknown>>): void {
    const last: Record<string, number> = {};
    for (const r of rows) {
      if (r?.kind !== 'credits-usage' || typeof r.session_id !== 'string' || !r.session_id) continue;
      const c = typeof r.cumulative_cost_usd === 'number' ? r.cumulative_cost_usd : r.cost_usd;
      if (typeof c === 'number' && Number.isFinite(c)) last[r.session_id] = c;
    }
    for (const [id, c] of Object.entries(last)) this.seed(id, c);
  }

  /** Spend since the previous snapshot of this session. A repeat is 0; a total that went backwards is a new counter. */
  delta(sessionId: string, cumulativeUsd: number): number {
    if (!Number.isFinite(cumulativeUsd)) return 0;
    const before = this.baselines[sessionId] ?? 0;
    const spend = cumulativeUsd >= before ? cumulativeUsd - before : cumulativeUsd;
    this.baselines[sessionId] = cumulativeUsd;
    this.persist();
    return spend;
  }
}

export interface CreditsSpendRow { ts: number; costUsd: number }

/**
 * The spend each logged `credits-usage` row adds, read back from log.jsonl in order. A metered row
 * (it carries cumulative_cost_usd) already holds its own delta. A row logged before the meter existed
 * holds the session's cumulative total, so it is turned into its increase over the session's row before,
 * the same rule the live meter applies. Rows with no session are taken as logged; non-numeric costs are skipped.
 */
export function creditsSpendFromLog(rows: ReadonlyArray<Record<string, unknown>>): CreditsSpendRow[] {
  const meter = new SessionCostMeter({ load: () => ({}), save: () => {} });
  const out: CreditsSpendRow[] = [];
  for (const r of rows) {
    if (r?.kind !== 'credits-usage' || typeof r.ts !== 'number' || typeof r.cost_usd !== 'number' || !Number.isFinite(r.cost_usd)) continue;
    const metered = typeof r.cumulative_cost_usd === 'number';
    const session = typeof r.session_id === 'string' && r.session_id ? r.session_id : '';
    const costUsd = !metered && session ? meter.delta(session, r.cost_usd) : r.cost_usd;
    out.push({ ts: r.ts, costUsd });
  }
  return out;
}
