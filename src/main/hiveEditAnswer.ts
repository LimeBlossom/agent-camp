// HiveManager: answering a task edit (the receipt the writing tool waits on, the refusal mail, a step that throws).
// hiveTaskMessages.ts re-exports the two methods, so the class keeps its delegates there.
import type { HiveManager } from './hive';
import { join } from 'node:path';
import { type TaskAct, taskRefusalBody } from './taskPatch';
import { isAwaitedReceiptId, type HiveTask, type TaskEditOutcome } from './hiveTypes';

/** How far an edit got, for answering its sender when a later step of it throws. */
export interface EditProgress {
  /** The answer once the ledger holds the edit. Unset: the ledger never changed. */
  answer?: TaskEditOutcome;
  /** Set while a Camp close has neither merged nor queued its merge: the card, then its dependents, as they were. */
  openClose?: { card: HiveTask; dependents: HiveTask[] };
}

/** Runs an edit's steps and answers it. An error after the ledger took the edit is logged and noted on the answer, never
 *  thrown: the caller would refuse an edit that landed. A Camp close whose merge did not happen is put back and refused. */
export function answerEdit(this: HiveManager, sender: string, act: TaskAct, rawBody: unknown, awaited: boolean, run: (progress: EditProgress) => TaskEditOutcome): TaskEditOutcome {
  const progress: EditProgress = {};
  try { return run(progress); } catch (e) {
    if (!progress.answer) throw e;
    const why = e instanceof Error ? e.message : String(e);
    let answer = progress.answer;
    this.appendLog({ kind: 'outbox-after-apply-failed', reason: why, from: sender, act, id: answer.id ?? null });
    if (progress.openClose && !this.lastCloseMerged) {
      const { card, dependents } = progress.openClose;
      const undo = this.cardRecord(card.id)?.status === 'done' ? [card, ...dependents] : dependents;
      for (const was of undo) {
        try { this.restoreCard(was.id, was); } catch (err) {
          this.appendLog({ kind: 'close-restore-failed', id: was.id, reason: err instanceof Error ? err.message : String(err) });
        }
      }
      if (answer.ok) answer = { ok: false, id: card.id, reason: `the card stays open: a step of its close failed before the merge: ${why}` };
    }
    if (answer.ok) return { ...answer, note: [answer.note, `the edit is applied, do not send it again; a later step failed: ${why}`].filter(Boolean).join('; ') };
    const reason = answer.reason ?? why;
    const refusalMail = { subject: `${act} refused${answer.id ? ` for ${answer.id}` : ''}: ${reason}`, body: taskRefusalBody(act, rawBody, reason) };
    if (awaited) return { ...answer, refusalMail };
    this.deliverTaskRefusalMail(sender, refusalMail);
    return answer;
  }
}

export function deliverTaskRefusalMail(this: HiveManager, to: string, mail: { subject: string; body: string }): void {
  this.deliver(this.normalize({ to, act: 'inform', subject: mail.subject, body: mail.body, requires_reply: false, wake: true }, 'harness'), to);
}



/** The tool that wrote a task edit waits on this receipt: applied (with the real card id and
 *  applied fields) or refused (with the reason). Only edits that name a receiptId get one. */
export function writeEditReceipt(this: HiveManager, sender: string, receiptId: unknown, act: unknown, body: unknown, outcome: TaskEditOutcome): boolean {
  if (!isAwaitedReceiptId(receiptId)) return false;
  const dir = join(this.agentDir(sender), 'outbox', '.receipts');
  try {
    this.store.mkdirp(dir);
    const receipt = outcome.ok
      ? { receiptId, outcome: 'applied', act, id: outcome.id ?? null, ...(outcome.card ? { card: outcome.card } : {}), ...(outcome.applied ? { applied: outcome.applied } : {}), ...(outcome.note ? { note: outcome.note } : {}) }
      : { receiptId, outcome: outcome.held ? 'held' : 'refused', act, id: outcome.id ?? null, reason: outcome.reason, payload: body };
    this.store.writeText(join(dir, `${receiptId}.json`), JSON.stringify(receipt));
    return true;
  } catch { /* the waiting tool reports a timeout */ return false; }
}
