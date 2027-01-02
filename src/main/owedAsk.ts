// A card that owes Lime a question stays open until the Boss closes it: Camp refuses or holds an earlier close.
import { askRecorded, askedHere, cardsWaitingOn, parseOwedQuestion, type OwedQuestion } from '../shared/owedQuestion';
import { isReviewerRole } from '../shared/reviewReport';
import { resolveDoneCardCached } from './doneCard';
import type { HiveManager } from './hive';
import type { HiveMessage, HiveTask } from './hiveTypes';

type Patch = Partial<Omit<HiveTask, 'id'>>;

/** Puts a question on the card; the same question keeps its first stamp, so an ask already made still counts. */
export function recordOwedQuestion(this: HiveManager, card: HiveTask, owed: OwedQuestion): void {
  if (card.owedQuestion?.question === owed.question) return;
  this.patchTask(card.id, { owedQuestion: { ...owed, at: new Date().toISOString() } });
}

/** Records a done's typed question. A done without one clears nothing: the harness replays stored dones, and a
 *  rework done that forgets the field must not drop the question. */
export function recordDoneQuestion(this: HiveManager, msg: HiveMessage): void {
  const reg = this.registry();
  if (msg.act !== 'done' || msg.partial === true || !msg.owedQuestion || isReviewerRole(reg.agents[msg.from]?.role)) return;
  const tasks = this.reviewLedger();
  const card = resolveDoneCardCached(msg.from, msg, tasks, this.wakeCardsForDone(msg.from, msg, this.writtenAtOf(msg))).card as unknown as HiveTask | undefined;
  if (!card || card.reviewOf || card.status === 'done') return;
  const owed = parseOwedQuestion(msg.owedQuestion);
  if (owed) recordOwedQuestion.call(this, card, owed);
}

/** Why a close is refused while the card owes a question, or undefined. Writes nothing: the Boss sends the close again. */
function owedCloseRefusal(card: HiveTask, patch: Patch, tasks: readonly HiveTask[]): string | undefined {
  const owed = patch.owedQuestion ?? card.owedQuestion;
  if (!owed || askRecorded({ ...card, ...patch, owedQuestion: owed }, tasks)) return undefined;
  const way = askedHere({ ...card })
    ? 'Lime has not answered the ask on it yet. Send the same close again once he has, or add owedQuestionSettled {reason} to it.'
    : 'Ask Lime on this card or a related one in a patch of its own, or add owedQuestionSettled {reason} to the close; then send the same close again.';
  return `card ${card.id} is not closed and nothing in this patch was applied: it owes Lime the question "${owed.question}" (${owed.options.join(' | ')}). ${way}`;
}

/** A harness close of such a card: the rest of its patch is kept and the card is held open for the Boss's close.
 *  An existing accept (reviewPassed) is kept and any active review wait is cleared so nothing replays or opens a new
 *  review. One mail for each question, and none when the ask is already on the card: Lime's answer is the wake. */
function holdForBossClose(this: HiveManager, card: HiveTask, patch: Patch, tasks: readonly HiveTask[]): void {
  const owed = (patch.owedQuestion ?? card.owedQuestion) as NonNullable<HiveTask['owedQuestion']>;
  const { status: _status, ...rest } = patch;
  if ('reviewPassed' in rest && rest.reviewPassed === undefined) delete rest.reviewPassed;
  const review = rest.review && typeof rest.review === 'object' && 'merged' in rest.review
    ? ({ merged: (rest.review as { merged?: unknown }).merged } as HiveTask['review'])
    : undefined;
  // The wait is derived from askHold (cardHold); an older bossTriage is replaced by it.
  this.patchTask(card.id, { ...rest, review, askHold: true, bossTriage: undefined });
  if (askedHere({ ...card, ...patch })) return;
  const waiting = cardsWaitingOn(card.id, tasks).map((c) => c.id).join(', ');
  this.bossException(card.id, 'owed-question', `owed-question:${owed.at}`, `${card.id}: ask Lime, then close it`,
    `${card.id} "${card.title}" is finished and owes Lime a question. Ask Lime, then close the card: Camp does not close it. ${waiting ? `Ask on every card waiting on this one (${waiting}), so none starts before the answer.` : 'Ask on this card or a card related to it.'} A close sent while an ask on this card is unanswered is refused. An on_approve or tokens ask does not count. If no ask is needed, send owedQuestionSettled {reason} with the close.\n\nQuestion: ${owed.question}\nOptions: ${owed.options.join(' | ')}`);
}

/** patchTask's gate. A card that owes Lime a question closes only once it is asked; Lime closing it has seen it, and
 *  the Boss sending merge:false has dropped it (a stored merge:false, from a no-repo or verdict-only done, is not a
 *  drop). Returns why the close is refused, 'held' when a harness close was held instead, or undefined to go on. */
export function gateOwedClose(this: HiveManager, card: HiveTask, patch: Patch, tasks: readonly HiveTask[], opts: { actor?: string; refused?: unknown }): string | 'held' | undefined {
  if (patch.status !== 'done' || card.status === 'done' || opts.actor === 'lime' || card.supersededBy || patch.supersededBy) return undefined;
  if (patch.merge === false && this.isBossLaneActor(opts.actor)) return undefined;
  const owes = owedCloseRefusal(card, patch, tasks);
  if (!owes) return undefined;
  // The Boss is refused whole. A harness close has nobody to tell: its work is kept and the card held for the Boss.
  if (opts.actor || opts.refused) return owes;
  holdForBossClose.call(this, card, patch, tasks);
  return 'held';
}
