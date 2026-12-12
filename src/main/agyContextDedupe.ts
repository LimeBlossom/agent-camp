export interface AgyContextSample {
  tokens: number;
  limit: number;
}

export interface ContextUpdateSender {
  send(channel: 'hive:contextUpdate', payload: { agentId: string; tokens: number; limit: number }): void;
}

/**
 * Deduplicates `hive:contextUpdate` IPC emissions per agent across fleet snapshot ticks.
 * Only records a sent sample after a live sender actually receives it, prunes dormant or
 * disappeared agents, and resets on renderer reload so a fresh window gets current gauges.
 */
export class AgyContextDedupe {
  private readonly lastSent = new Map<string, AgyContextSample>();

  /** Emit `hive:contextUpdate` if `ctx` changed and `sender` is non-null; delete entry when `ctx` is undefined. */
  maybeSend(id: string, ctx: AgyContextSample | undefined, sender: ContextUpdateSender | null | undefined): boolean {
    if (!ctx) {
      this.lastSent.delete(id);
      return false;
    }
    const prev = this.lastSent.get(id);
    if (prev && prev.tokens === ctx.tokens && prev.limit === ctx.limit) {
      return false;
    }
    if (!sender) return false;
    sender.send('hive:contextUpdate', { agentId: id, tokens: ctx.tokens, limit: ctx.limit });
    this.lastSent.set(id, { tokens: ctx.tokens, limit: ctx.limit });
    return true;
  }

  /** Drop cached entries for agents no longer present in the live snapshot. */
  prune(liveIds: ReadonlySet<string>): void {
    for (const id of this.lastSent.keys()) {
      if (!liveIds.has(id)) this.lastSent.delete(id);
    }
  }

  /** Clear all cached entries (e.g. on renderer reload / did-finish-load). */
  clear(): void {
    this.lastSent.clear();
  }
}
