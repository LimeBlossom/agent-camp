// HiveManager: route a Boss hold to where it can be acted on (cards held for the Boss rot, so only a ruling stays there).
// Each function is a HiveManager method; hive.ts keeps a one-line delegate, so call it as this.name().
import { type BossHoldCause, classifyBossHold, openBossHolds, bossHoldsSection as holdsSectionText } from '../shared/bossHold';
import { approvalAskBody, approvalSourceOf, rebaseInstruction } from './bossHoldRouting';
import { hasOpenAsk } from '../shared/openAsk';
import { declaresNetHigher } from './harnessFfMerge';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { planTaskMessage } from './taskPatch';
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

export interface BossHoldRoute { reason: string; source?: Record<string, unknown> }

/** Sends one held card where it can be acted on. True when routed (the caller skips the Boss hold and mail); false leaves the hold to the caller. */
export function routeBossHold(this: HiveManager, cardId: string, cause: BossHoldCause, o: BossHoldRoute): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  if (!card || card.status === 'done') return false;
  const now = new Date().toISOString();
  if (cause === 'approval') {
    if (hasOpenAsk(card)) return false;
    const raw = card as unknown as Record<string, unknown>;
    const netHigher = declaresNetHigher(raw);
    const action = approvalSourceOf(raw, o.source);
    const body = approvalAskBody(card, { reason: o.reason, netHigher, action });
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body });
    if (!plan.ok || plan.kind !== 'patch') return false;
    if (!this.patchTask(cardId, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, bossTriage: undefined, ...(netHigher ? { approvalRequired: true } : {}) })) return false;
    this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause, ...(action ? { head: action.head } : { yesNo: true }) });
    return true;
  }
  if (cause === 'tests-head') {
    // The next worker done at the implement step re-requests review; a lingering hold is all that blocked it.
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: cardId, notesAppend: `${cardId}: the held head was a tests-only checkpoint. Implement the step, then send your done; review requests itself.` } });
    const base = plan.ok && plan.kind === 'patch' ? (plan.patch as Partial<Omit<HiveTask, 'id'>>) : {};
    if (!this.patchTask(cardId, { ...base, review: undefined, bossTriage: undefined })) return false;
    this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause });
    return true;
  }
  const branch = typeof (o.source?.branch ?? (card as unknown as { reviewPassed?: { branch?: string } }).reviewPassed?.branch) === 'string' ? String(o.source?.branch ?? (card as unknown as { reviewPassed?: { branch?: string } }).reviewPassed?.branch) : undefined;
  const instruction = rebaseInstruction(cardId, o.reason, branch);
  if (cardOwner(card)) {
    if (!this.cardMove(cardId, instruction, { bossTriage: undefined })) return false;
  } else {
    // A pool card with no owner goes back to the pool with the instruction in its notes.
    const author = cardAuthor(card as never);
    // Card 887: planTaskMessage refuses todo with reviewPassed, so an ownerless pool card requeues whole.
    if (card.assignment === 'pool' && this.requeuePoolCard(cardId, instruction, { bossTriage: undefined, verifying: undefined, ...(author && !card.preferredAssignee ? { preferredAssignee: author } : {}) })) { this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause }); return true; }
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: cardId, status: 'todo', notesAppend: instruction } });
    if (!plan.ok || plan.kind !== 'patch') return false;
    if (!this.patchTask(cardId, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, reviewPassed: undefined, ...(author && !card.preferredAssignee ? { preferredAssignee: author } : {}), verifying: undefined, bossTriage: undefined })) return false;
  }
  this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause });
  return true;
}

/** Startup sweep: legacy holds whose reason says approval, tests-only head or stale branch are routed once. Returns the ids. */
export function sweepBossHolds(this: HiveManager): string[] {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const routed: string[] = [];
  for (const card of ledger) {
    if (!card || card.status === 'done' || !card.bossTriage || typeof card.id !== 'string') continue;
    const cls = classifyBossHold(card);
    if (cls === 'boss') continue;
    const reason = typeof card.bossTriage.reason === 'string' ? card.bossTriage.reason : '';
    if (this.routeBossHold(card.id, cls, { reason })) {
      routed.push(card.id);
      this.appendLog({ kind: 'boss-hold-swept', id: card.id, cause: cls });
    }
  }
  return routed;
}

/** The post-compact list of cards still held for the Boss, oldest first ('' when none). */
export function bossHoldsSection(this: HiveManager): string {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  return holdsSectionText(openBossHolds(ledger), Date.now());
}
