/** One unity-defer row when a queued request's reason to wait first appears or changes. */

type Who = { agentId: string } | { gate: 'unity-preflight' };

/** Seconds, GB, memory pressure and the number of live instances move between ticks without the reason changing. */
const sameReason = (reason: string): string => reason.replace(/\b\d+(\.\d+)?(?=s\b| GB\b)/g, '#').replace(/avg10 [\d.]+/, 'avg10 #').replace(/^\d+(?= Unity instances| agent Unity runs)/, '#');

export class DeferLog {
  private readonly last = new Map<string, string>();
  constructor(private readonly log: (row: Record<string, unknown>) => void) {}

  /** Watches the outcome without changing it. */
  watch<T extends { status: string; reason?: string }>(who: Who, filePath: string, reqId: string, outcome: Promise<T>): Promise<T> {
    outcome.then((o) => {
      if (o.status !== 'deferred' || !o.reason) { this.last.delete(filePath); return; }
      const key = sameReason(o.reason);
      if (this.last.get(filePath) === key) return;
      this.last.set(filePath, key);
      this.log({ kind: 'unity-defer', reqId, ...who, reason: o.reason });
    }).catch(() => { /* the row is side work; the caller sees the outcome's own failure */ });
    return outcome;
  }
}
