/** Card snip-20261207-151431: the one record, per agent session, of which inbox ids a
 *  nudge or the start message already named. The renderer's queued nudge and the
 *  main-process worker-wake watchdog both claim ids here before typing, so one new
 *  message wakes an agent once, and a fresh session is not nudged for ids its start
 *  message listed. Closing-time text is a different message, so it keeps its own set. */
export class NudgeLedger {
  private named = new Map<string, { normal: Set<string>; closing: Set<string> }>();

  private sets(agentId: string): { normal: Set<string>; closing: Set<string> } {
    let s = this.named.get(agentId);
    if (!s) { s = { normal: new Set(), closing: new Set() }; this.named.set(agentId, s); }
    return s;
  }

  /** A fresh session: forget the old one, and count the ids its start message listed as named. */
  startSession(agentId: string, listedIds: readonly string[]): void {
    this.named.set(agentId, { normal: new Set(listedIds), closing: new Set() });
  }

  /** The pending ids no earlier nudge of this kind named; they are recorded as named now.
   *  Each set keeps only ids still pending, so filed mail leaves the ledger. */
  claim(agentId: string, pendingIds: readonly string[], closing: boolean): string[] {
    const s = this.sets(agentId);
    const pending = new Set(pendingIds.filter((id) => typeof id === 'string' && id.length > 0));
    for (const set of [s.normal, s.closing]) for (const id of set) if (!pending.has(id)) set.delete(id);
    const set = closing ? s.closing : s.normal;
    const fresh = [...pending].filter((id) => !set.has(id));
    for (const id of fresh) set.add(id);
    return fresh;
  }

  /** A nudge that claimed these ids never reached the agent: forget them so the next beat or drain names them again.
   *  Only the one set the claim used is touched, so the other kind of nudge keeps its record. */
  release(agentId: string, ids: readonly string[], closing: boolean): void {
    const s = this.named.get(agentId);
    if (!s) return;
    const set = closing ? s.closing : s.normal;
    for (const id of ids) set.delete(id);
  }

  /** How many distinct ids are remembered for the agent. */
  size(agentId: string): number {
    const s = this.named.get(agentId);
    return s ? new Set([...s.normal, ...s.closing]).size : 0;
  }
}
