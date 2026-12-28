// One review card for every merged card whose close waits on merge-review verdicts (card task-20261221132824-648).
// The covered cards are read from the open card's owedVerdictsFor, so a refusal seen twice never files a second card.
import { REVIEW_CARD_TERMINAL, owedVerdictsCardOf } from '../shared/reviewWait';
import { reviewerSeatIdsOf } from '../shared/reviewReport';
import { inheritedPriority, priorityRank } from '../shared/taskPriority';
import { REVIEW_VERDICTS_ACT, mergesOf, owedFindingsOf, ownedFindingLines } from './reviewVerdicts';
import { reviewVerdictsCloseError } from './taskPatchGates';
import { heldAfterSendBacks } from './mergeNote';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';

type Raw = Record<string, unknown>;

const isOpen = (t: HiveTask): boolean => !REVIEW_CARD_TERMINAL.has(String(t.status));

/** The findings on the card's merged commits that the close gate still refuses it for, each with the gate's reason. */
export function owedVerdictsOf(this: HiveManager, card: HiveTask): Array<{ id: string; why: string }> {
  const seats = reviewerSeatIdsOf(this.registry().agents as never);
  const cards = this.reviewLedger() as unknown as Raw[];
  return this.reviewFindingIdsOf(card).flatMap((id) => {
    const why = reviewVerdictsCloseError(card as unknown as Raw, {}, cards, [id], seats, (c) => !!this.archivedCard(c));
    return why ? [{ id, why }] : [];
  });
}

const coveredBy = (batch: HiveTask, ledger: readonly HiveTask[]): HiveTask[] =>
  (batch.owedVerdictsFor ?? []).flatMap((id) => ledger.find((t) => t.id === id) ?? []);

function describe(this: HiveManager, covered: readonly HiveTask[]): string {
  const sections = covered.flatMap((card) => {
    const ids = owedVerdictsOf.call(this, card).map((o) => o.id);
    if (!ids.length) return [];
    const known = new Map(owedFindingsOf(card).map((f) => [f.id, f]));
    const merges = mergesOf(card as unknown as Raw);
    const last = merges[merges.length - 1];
    return [`${card.id} (${card.title ?? ''}), merged at ${last?.sha ?? '?'} into ${last?.target ?? '?'}:\n${ownedFindingLines(ids.map((id) => known.get(id) ?? { id, text: 'read it on the merge-review scorecard' }))}`];
  });
  return [
    'These cards are merged, but none can close until each finding below has a verdict. Read-only: judge each finding against the current tip of the target branch, where a later commit may already have fixed it.',
    `Send the verdicts in one outbox message: {"to": "harness", "act": "${REVIEW_VERDICTS_ACT}", "body": {"verdicts": {"<finding id>": "false" | "fixed" | {"verdict": "real", "card": "<follow-up card id>", "outOfScope": "<why it is outside the merged card>"}}}}`,
    'A finding still real on merged code needs a follow-up card: ask the Boss to create it, then send that verdict with its id.',
    'Camp closes each card as its last verdict lands, then closes this one. No done is needed.',
    ...sections
  ].join('\n\n');
}

const titleFor = (n: number): string => `Merge review: owed verdicts on ${n} merged card${n === 1 ? '' : 's'}`;

/** Puts merged cards that owe verdicts on the one open owed-verdicts card, filing it when there is none. Cards held after
 *  send-backs, cards owing nothing and floors without a reviewer seat are left alone. Side work: it never throws. */
export function requestOwedVerdicts(this: HiveManager, cardIds: readonly string[]): string | undefined {
  try {
    const seats = reviewerSeatIdsOf(this.registry().agents as never);
    if (!seats.length) return undefined;
    const ledger = this.reviewLedger();
    const fresh = ledger.filter((t) => cardIds.includes(t.id) && isOpen(t) && !t.reviewOf && !t.owedVerdictsFor && !heldAfterSendBacks(t)
      && !owedVerdictsCardOf(ledger, t.id) && owedVerdictsOf.call(this, t).length > 0);
    if (!fresh.length) return undefined;
    const batch = ledger.find((t) => Array.isArray(t.owedVerdictsFor) && isOpen(t));
    const covered = [...(batch ? coveredBy(batch, ledger) : []), ...fresh];
    const owedVerdictsFor = covered.map((t) => t.id);
    const title = titleFor(covered.length);
    const description = describe.call(this, covered);
    const added = fresh.map((t) => t.id);
    if (batch) {
      if (!this.patchTask(batch.id, { owedVerdictsFor, title, description } as Partial<Omit<HiveTask, 'id'>>)) throw new Error(`${batch.id} could not be extended`);
      this.appendLog({ kind: 'owed-verdicts-extended', id: batch.id, added });
      if (batch.status === 'doing' && batch.assignee) {
        this.send({ to: batch.assignee, act: 'inform', subject: `${batch.id}: ${added.length} more merged card(s) owe verdicts`, body: `Added to ${batch.id}:\n${added.join('\n')}\nIts description lists their findings.` }, 'harness');
      }
      return batch.id;
    }
    const id = this.harnessCardId('ov');
    const project = fresh[0].project;
    // With no reviewer live the card waits on a seat; requeueReviewCards moves it to the next live reviewer.
    const assignee = this.reviewerId(project) ?? seats[0];
    const priority = covered.map((t) => inheritedPriority(t.priority)).sort((a, b) => priorityRank(a) - priorityRank(b))[0];
    const card = {
      id, title, assignee, status: 'todo', project, priority, kind: 'review', steps: [{ title: 'review', kind: 'code' }], merge: false,
      dependsOn: [], createdAt: new Date().toISOString(), description, owedVerdictsFor
    } as unknown as HiveTask;
    if (!this.writeTasks([...ledger, card])) throw new Error('the ledger refused the new card');
    this.appendLog({ kind: 'owed-verdicts-filed', id, assignee, cards: added });
    return id;
  } catch (e) {
    this.appendLog({ kind: 'owed-verdicts-failed', cards: cardIds, reason: (e as Error).message });
    return undefined;
  }
}

/** Startup sweep: merged cards whose replayed close was already refused take no other route back to a reviewer. */
export function sweepOwedVerdicts(this: HiveManager): void {
  requestOwedVerdicts.call(this, this.reviewLedger().filter((t) => t.reviewPassed && t.replayedHead === t.reviewPassed.head).map((t) => t.id));
}

/** After a covered card's verdicts or close land: closes the owed-verdicts card once no card on it owes one, and logs each that still cannot close. */
export function settleOwedVerdicts(this: HiveManager, cardId: string): void {
  try {
    const ledger = this.reviewLedger();
    const batch = owedVerdictsCardOf(ledger, cardId);
    if (!batch) return;
    const waiting = coveredBy(batch, ledger).filter(isOpen);
    if (waiting.some((t) => owedVerdictsOf.call(this, t).length > 0)) return;
    const result = `Every owed verdict is recorded; ${(batch.owedVerdictsFor ?? []).length - waiting.length} of ${(batch.owedVerdictsFor ?? []).length} merged cards closed.${waiting.length ? ` Still open: ${waiting.map((t) => t.id).join(', ')}.` : ''}`;
    if (!this.patchTask(batch.id, { status: 'done', merge: false, result } as Partial<Omit<HiveTask, 'id'>>)) return;
    this.appendLog({ kind: 'owed-verdicts-closed', id: batch.id });
    for (const t of waiting) {
      const v = this.closeVerdictOf(t);
      this.appendLog({ kind: 'owed-verdicts-card-still-open', id: t.id, via: batch.id, reason: heldAfterSendBacks(t) ? String(t.bossTriage?.reason) : v.close ? 'its close did not run' : v.reason });
    }
  } catch (e) {
    this.appendLog({ kind: 'owed-verdicts-failed', cards: [cardId], reason: (e as Error).message });
  }
}

/** A reviewer's done on the owed-verdicts card: Camp closes that card itself, so a done only earns the list of what is still owed. */
export function answerOwedVerdictsDone(this: HiveManager, from: string, batch: HiveTask): void {
  const owed = isOpen(batch) ? coveredBy(batch, this.reviewLedger()).filter(isOpen).flatMap((t) => owedVerdictsOf.call(this, t)) : [];
  this.appendLog({ kind: 'owed-verdicts-done', id: batch.id, from, owed: owed.map((o) => o.id) });
  if (!owed.length) return;
  this.send({ to: from, act: 'inform', subject: `${batch.id} still owes ${owed.length} verdict(s)`, body: `${batch.id} stays open until each has a verdict the close gate takes:\n${owed.map((o) => `- ${o.id}: ${o.why}`).join('\n')}` }, 'harness');
}
