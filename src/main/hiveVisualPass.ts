// HiveManager: a card's visual PASS (its merge source, carrying it over a rebase, judging it at the branch tip).
// Split from hiveTaskMessages.ts (card 4500 line ceiling); the class keeps a one-line delegate, so call each as this.name().
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import { joinNote } from './taskPatch';
import {
  type VisualCarry,
  type VisualMergeSource,
  type VisualPass,
  carriedPassNote,
  hasValidVisualPass,
  resolveBranchTipSha,
  visualVerdictOf
} from './visualVerdict';
import { visualSourceForCard } from './visualSource';

/** Move a carried PASS to the rebased head: the verdict names the new head, and the card notes and the log say it was carried.
 *  No-op unless the card still holds the PASS judged at `carry.from`. */
export function recordCarriedVisualPass(this: HiveManager, cardId: string, carry: VisualCarry): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  const prior = visualVerdictOf(card);
  if (!card || prior?.verdict !== 'PASS' || prior.head !== carry.from) return false;
  const notes = (card as { notes?: unknown }).notes;
  // The blind naming is bound to the head it judged: it moves with the PASS or the moved PASS would not hold.
  const blind = prior.blind ? { blind: { ...prior.blind, head: carry.to } } : {};
  const patch = { visualVerdict: { ...prior, ...blind, head: carry.to }, notes: joinNote(notes, carriedPassNote(carry)) ?? notes, gateLookOwed: undefined };
  if (!this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
  this.appendLog({ kind: 'visual-verdict-carried', id: cardId, from: carry.from, to: carry.to });
  return true;
}

/** Judge `card`'s visual PASS at its live branch tip and record what that means: a PASS carried by a rebase moves to the tip,
 *  and any other verdict for an earlier head is voided with cause head-moved. When git cannot resolve the tip, the verdict is
 *  kept, the tip is null and the pass is refused (fail-closed). */
export function visualPassAtHead(this: HiveManager, card: HiveTask, source?: VisualMergeSource): { tip: string | null; pass: VisualPass } {
  const src = visualSourceForCard(this, card, source);
  const repo = src?.repo ?? src?.worktree ?? '';
  const branch = src?.branch ?? '';
  const tip = repo && branch ? resolveBranchTipSha(repo, branch) : null;
  const pass = hasValidVisualPass(card as unknown as Record<string, unknown>, tip, src);
  const prior = visualVerdictOf(card);
  if (pass.ok && pass.carried) this.recordCarriedVisualPass(card.id, pass.carried);
  else if (!pass.ok && tip && prior && prior.head !== tip) {
    this.voidVisualVerdict(card.id, 'head-moved', { oldHead: prior.head, newHead: tip, reason: pass.reason });
    // Only the base moved under the judged picture: the capture limit owes one look, if the merge gate made this head.
    if (pass.sharedBase) this.patchTask(card.id, { gateLookOwed: { judged: prior.head, head: tip } } as Partial<Omit<HiveTask, 'id'>>);
  }
  return { tip, pass };
}
