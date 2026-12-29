/** Card 658: whether a card holds a merge Lime approved that has not landed. Derived from the card, so a restart reads the
 *  same answer the running Camp did, and no startup sweep treats the card as unfinished work. */
import { classifyAskAnswer } from './askAnswerClass';
import { tokensHasApproval, tokensMovedSinceAsk } from './closeFields';

type Raw = Record<string, unknown>;

const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

/** The triage reason older builds' startup migration wrote on an approved card: bookkeeping, not a hold. */
export const MIGRATED_ASK_NOTE = 'lime-ask-note';

/** A rebase the worker still owes: asked for, and no done for it yet. */
export function rebaseOwed(pending: unknown): boolean {
  return isRaw(pending) && !pending.doneAt;
}

/** Whether the Boss holds the card. The migration's own triage (`MIGRATED_ASK_NOTE`, or no reason) is not a hold. */
export function bossHeld(card: unknown): card is Raw & { bossTriage: Raw } {
  return isRaw(card) && isRaw(card.bossTriage) && typeof card.bossTriage.reason === 'string' && card.bossTriage.reason !== MIGRATED_ASK_NOTE;
}

/** Whether the Boss has held the card since Lime approved it. The approval stands, but the merge waits until the hold is
 *  lifted. */
export function bossHeldSinceApproval(card: unknown): boolean {
  if (!bossHeld(card) || !isRaw(card.limeApproval)) return false;
  return Date.parse(String(card.bossTriage.at)) >= Date.parse(String(card.limeApproval.answeredAt ?? ''));
}

/** Lime's approving answer when the card's recorded approval still stands for its approveAction, else undefined. A closed
 *  card, a reassigned one (its branch leaves the action with the previous worker), a rebase the worker still owes, a newer or unanswered merge ask, a hold the Boss set after the answer, and a token net
 *  that moved to higher since the ask are not live. */
export function liveMergeApproval(card: unknown): string | undefined {
  if (!isRaw(card) || card.status === 'done') return undefined;
  const { limeApproval: approval, approveAction: action, tokens } = card;
  if (!isRaw(approval) || !isRaw(action) || rebaseOwed(action.pendingRebase) || typeof action.q !== 'string' || typeof action.branch !== 'string') return undefined;
  if (Date.parse(String(card.approvalHeldAt ?? '')) > Date.parse(String(approval.answeredAt ?? ''))) return undefined;
  if (tokensMovedSinceAsk(action.tokensAtAsk, tokens) && !tokensHasApproval(tokens)) return undefined;
  const asks = Array.isArray(card.humanQA) ? card.humanQA.filter((e): e is Raw => isRaw(e) && e.q === action.q) : [];
  const last = asks[asks.length - 1];
  if (!last || last.dismissedAt || typeof last.a !== 'string') return undefined;
  return classifyAskAnswer(last, last.a) === 'approve' ? last.a : undefined;
}
