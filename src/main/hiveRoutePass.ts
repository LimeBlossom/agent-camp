// HiveManager: one routing pass over the registry.
// Each function is a HiveManager method moved verbatim (card 920); the class keeps a one-line delegate, so call it as this.name().
import type { HiveManager } from './hive';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** routeOnce, then again whenever a done's merge evaluation, router git read or done typecheck settles, until none
 *  is in flight: the done is routed to the end, as one routeOnce did before card 3045. */
export async function routeSettled(this: HiveManager): Promise<number> {
  let routed = this.routeOnce();
  for (;;) {
    const open = [...this.ffEvals.values()].filter((e) => !e.settled).map((e) => e.done);
    const reads = this.gitReads.inFlight();
    const typechecks = [...this.doneTypechecks.inFlight(), ...this.donePrechecks.inFlight()];
    if (!open.length && !reads.length && !typechecks.length) return routed;
    await Promise.all([...open, ...reads, ...typechecks]);
    routed += this.routeOnce();
  }
}

export function routeOnce(this: HiveManager): number {
  if (this.routeDepth++ === 0) this.passMemo = {};
  try { return this.routePass(); } finally {
    if (this.routeDepth === 1) try { this.sweepSuiteQueueState(); } catch (e) { console.error('[suite queue sweep]', e); }
    if (this.routeDepth === 1) try { this.restartForUnreadReworks(); } catch (e) { console.error('[unread rework sweep]', e); }
    // Card 858: a review wait with no one to act (bare, 'boss', a gone reviewer, a lost ask) is rerouted every pass.
    if (this.routeDepth === 1) try { this.rerouteBareReviews(); } catch (e) { console.error('[review wait sweep]', e); }
    if (--this.routeDepth === 0) { this.reviewerMemo = null; this.passMemo = null; }
  }
}

export function routePass(this: HiveManager): number {
  const root = this.root();
  if (!root) return 0;
  // A held done's git reads are fresh enough when they started in the previous pass or later.
  this.heldReadsSince = this.passStartedAt;
  this.passStartedAt = Date.now();
  const agentsDir = join(root, 'agents');
  if (!this.store.exists(agentsDir)) return 0;
  let routed = 0;
  try {
    routed = this.drainOutboxes(agentsDir);
  } finally {
    const batch = this.ledgerBatch;
    this.ledgerBatch = null;
    if (batch && !batch.dirty) {
      // Under node:test only (the compare walks the whole ledger): a pass that edits a card in place must mark the batch dirty.
      if (process.env.NODE_TEST_CONTEXT && !isDeepStrictEqual(batch.tasks, batch.source)) throw new Error('a ledger batch changed a card and was left clean');
      this.cleanBatchCopy = { of: batch.source, tasks: batch.tasks };
    }
    if (batch?.dirty) {
      this.atomicWriteLedgerKeep(join(root, 'tasks.json'), { tasks: batch.tasks });
      this.poolLedgerChanged?.();
      this.appendLog({ kind: 'tasks', count: batch.tasks.length });
      if (batch.relationNotices) this.mailRelatedChanges(batch.relationNotices);
      // Kick off only assignments that survived the full batch and reached disk.
      for (const [cardId, assignee] of batch.todoStarts ?? []) {
        this.startOrRequeueTodoCard(cardId, assignee);
      }
    }
    if (batch?.flushDeferredAsks) this.flushDeferredAsks();
  }
  if (this.replayPieceHeldDones() > 0) routed += this.routeOnce();
  if (routed > 0) this.commit(`hive: routed ${routed} message(s)`);
  return routed;
}
