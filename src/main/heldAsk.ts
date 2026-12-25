/** Card task-20261224195745-1002: a held merge ask (card 3961) that Lime has already answered, that a send-back
 *  overtook, or that the Boss takes back. */
import type { HiveManager } from './hive';
import type { HiveTask, HumanQA } from './hiveTypes';
import { type ApproveAction, classifyAskAnswer, limeApprovalCovers, limeApprovalFor } from './approvedMerge';
import { needsLimeApproval } from './harnessFfMerge';
import { tokensHasApproval, tokensNetHigher } from '../shared/closeFields';
import { joinNote } from './taskPatchShared';

const labels = (v: unknown): string => (Array.isArray(v) ? JSON.stringify(v.map(String).sort()) : '');

/** True when the held ask is the question Lime answered, asked again: both carried the card's Token cost and offer the
 *  same options. A held ask that asks anything else is not settled by that answer and still goes to Lime. */
const sameAsk = (held: HumanQA | undefined, answered: HumanQA): boolean =>
  !!held?.tokensAsk && !!answered.tokensAsk && !!labels(held.answers)
  && labels(held.answers) === labels(answered.answers) && labels(held.approves) === labels(answered.approves);

/** Lime's latest answer to the held ask's own question, given after the ask was held. */
function answerSinceHeld(card: HiveTask): HumanQA | undefined {
  const since = Date.parse(card.heldAsk?.since ?? '');
  return [...(card.humanQA ?? [])].reverse().find((e) => sameAsk(card.heldAsk?.entry, e) && !!e.a && Date.parse(e.answeredAt ?? '') > since);
}

const saidYes = (e: HumanQA): boolean => classifyAskAnswer(e, e.a as string) === 'approve';

function dropHeldAsk(hive: HiveManager, card: HiveTask, reason: string, why: string, extra: Record<string, unknown> = {}): void {
  const notes = (card as { notes?: unknown }).notes;
  hive.patchTask(card.id, { ...extra, heldAsk: undefined, notes: joinNote(notes, `held merge ask dropped: ${why}`) ?? notes } as Partial<Omit<HiveTask, 'id'>>);
  hive.appendLog({ kind: 'merge-ask-held-dropped', id: card.id, head: card.heldAsk?.action.head ?? null, reason });
}

/** Lime answered the cost question with anything but a yes: the held ask is stale and nothing merges on it. */
export function dropDeclinedHeldAsk(hive: HiveManager, card: HiveTask): boolean {
  const answer = answerSinceHeld(card);
  if (!answer || saidYes(answer)) return false;
  dropHeldAsk(hive, card, 'declined', `Lime answered "${String(answer.a).slice(0, 80)}" to the cost question; ask again if the change now fits that answer`);
  return true;
}

/** At release: true when the ask must not go to Lime, because an approval given after it was written already covers
 *  this merge. A yes to the cost question merges through the approved-merge gates, and only when the cost was the one
 *  thing left to approve. It records nothing Lime did not say. */
export function settleHeldAsk(hive: HiveManager, card: HiveTask, action: ApproveAction): boolean {
  const since = Date.parse(card.heldAsk?.since ?? '');
  const own = card.limeApproval;
  if (own && own.repo === action.repo && own.target === action.target && Date.parse(own.answeredAt) > since
    && limeApprovalCovers(card, action.repo, action.target, action.head, action.branch, false)) {
    dropHeldAsk(hive, card, 'merge-approved', `Lime approved this merge after it was written`);
    return true;
  }
  const yes = answerSinceHeld(card);
  if (!yes || !saidYes(yes)) return false;
  const record = card as unknown as Record<string, unknown>;
  const tokens = record.tokens;
  if (!tokensNetHigher(tokens) || !tokensHasApproval(tokens) || card.approveAction || needsLimeApproval(record)) return false;
  // The approved path would have nothing to hold this yes on yet: the ask stays held and the next sweep retries.
  if (hive.approvedRuns.has(action.repo) || (hive.reviewFlowOn() && !card.reviewPassed && hive.openReviewCardsOf(card.id).length)) return true;
  // Pinned to the question Lime answered: an infra retry reads the yes from that entry, and none is written for the
  // held one. limeApproval carries it through a review fix round, dated when Lime said it.
  const approveAction = { ...action, q: yes.q, askedAt: new Date().toISOString(), infraHold: undefined };
  const limeApproval = limeApprovalFor(approveAction, String(yes.answeredAt), (tokens as { net?: string }).net);
  dropHeldAsk(hive, card, 'cost-approved', `Lime approved the cost on ${String(yes.answeredAt).slice(0, 10)}; merging on that yes`, { approveAction, limeApproval });
  const now = (hive.readLedger() ?? []).find((t) => (t as HiveTask | null)?.id === card.id) as HiveTask | undefined;
  if (now) hive.mergeApprovedCard(now, approveAction, String(yes.a));
  return true;
}

/** Camp's own fix rounds before an ask goes up: the held ask waits these out and then releases (cards 3961, 827). */
const HELD_ASK_FIX_ROUNDS: ReadonlySet<string> = new Set(['merge-review', 'player-text-cut']);

/** Whether this send-back drops the card's held ask for good. */
export const sendBackDropsHeldAsk = (card: HiveTask, sender: string, msgId: string): boolean =>
  !!card.heldAsk && !(sender === 'harness' && HELD_ASK_FIX_ROUNDS.has(msgId));

/** The Boss hears once that the send-back took their held ask with it, so they know to ask again. */
export function noteHeldAskSentBack(hive: HiveManager, card: HiveTask): void {
  hive.appendLog({ kind: 'merge-ask-held-dropped', id: card.id, head: card.heldAsk?.action.head ?? null, reason: 'sent-back' });
  const body = `The send-back of ${card.id} dropped your held merge ask. Ask again once the fix is ready.`;
  hive.routeMessage(hive.normalize({ to: hive.registry().godId ?? 'god', act: 'inform', subject: `Held merge ask dropped: ${card.id}`, body, digest: true }, 'harness'));
}
