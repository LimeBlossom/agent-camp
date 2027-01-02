/**
 * report_card_done on the camp-propose MCP (cardProposals.ts): a session outside the hive reports
 * that it finished the work a card covers. The tool only queues a JSON file in
 * <hive>/outside-done/. Main closes the card through patchTask when Lime approved the work and
 * nobody in the hive holds the card; any other report goes on the card as a note and to the Boss
 * to review. The harness stays the only writer of tasks.json. Runs under plain node: no electron.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { RELAY_VIA, openQuestion } from './askRelay';
import { RULINGS_PROJECT } from './rulingClose';
import { joinNote } from './taskPatch';

export const OUTSIDE_DONE_DIR = 'outside-done';

type Raw = Record<string, unknown>;
export interface OutsideDone { cardId: string; result: string; limeApproval: string; source: string; queuedAt: string }

export type CloseOutcome = 'closed' | 'held' | 'refused';

export interface ApplyOutsideDoneDeps {
  tasks: () => unknown;
  patchTask: (id: string, patch: Record<string, unknown>) => boolean;
  closeTask?: (id: string, patch: Record<string, unknown>) => CloseOutcome;
  log: (entry: Record<string, unknown>) => void;
  isBoss: (agentId: string) => boolean;
  /** A report main did not close itself: the Boss reviews it and closes the card. */
  review: (report: OutsideDone, why: string) => void;
  /** A queued report whose card is gone or already done. */
  reject: (report: OutsideDone, reason: string) => void;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const from = (report: OutsideDone): string => report.source || 'unknown folder';

function cardsOf(raw: unknown): Raw[] {
  const list = isRaw(raw) && Array.isArray(raw.tasks) ? raw.tasks : [];
  return list.filter((t): t is Raw => isRaw(t) && typeof t.id === 'string');
}

/** Why main leaves the close to the Boss; '' when main may close the card itself. A done patch with merge false
 *  drops a worker's branch and pulls a card from under whoever holds it, so only an idle, branchless card closes here. */
export function reviewReason(card: Raw, limeApproval: string, isBoss: (agentId: string) => boolean): string {
  if (!limeApproval) return 'the report carries no approval from Lime';
  if (card.project === RULINGS_PROJECT) return 'it is a Rulings card, which closes on a ruling';
  if (card.status !== 'todo') return 'the card is ' + (str(card.status) || 'in no known status');
  const assignee = str(card.assignee);
  if (assignee && !isBoss(assignee)) return assignee + ' holds the card';
  if (card.assignment === 'pool') return 'the card is in the worker pool';
  const formerBranch = Array.isArray(card.priorBranches) && card.priorBranches.length > 0;
  if (str(card.branch) || str(card.resolvedBranch) || formerBranch) return 'the card has a branch, which a close from outside would leave unmerged';
  if (card.review || card.reviewOf) return 'the card is in review';
  if (openQuestion(card)) return 'the card has an open ASK ME';
  return '';
}

let reportSeq = 0;

export function writeOutsideDone(
  hiveRoot: string,
  args: Raw,
  source: string,
  now = new Date()
): { ok: boolean; cardId?: string; title?: string; approved?: boolean; path?: string; error?: string } {
  const cardId = str(args.cardId);
  const result = str(args.result);
  const limeApproval = str(args.limeApproval);
  if (!cardId) return { ok: false, error: 'cardId is required' };
  if (!result) return { ok: false, error: 'result is required' };
  if (!hiveRoot || !fs.existsSync(hiveRoot)) return { ok: false, error: 'hive root not found: ' + (hiveRoot || '(HIVE_ROOT unset)') };
  const card = cardsOf(JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'))).find((t) => t.id === cardId);
  if (!card) return { ok: false, error: 'unknown card id: ' + cardId };
  if (card.status === 'done') return { ok: false, error: 'card ' + cardId + ' is already done' };
  if (card.project === RULINGS_PROJECT) return { ok: false, error: 'card ' + cardId + ' is a Rulings card; close it with close_ruling' };
  const report: OutsideDone = { cardId, result, limeApproval, source, queuedAt: now.toISOString() };
  const dir = path.join(hiveRoot, OUTSIDE_DONE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  reportSeq = (reportSeq + 1) % 1_000_000;
  const file = path.join(dir, now.getTime() + '-' + process.pid + '-' + reportSeq + '.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(report, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
  return { ok: true, cardId, title: str(card.title), approved: !!limeApproval, path: file };
}

function moveTo(dir: string, sub: string, f: string): void {
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.renameSync(path.join(dir, f), path.join(dir, sub, f));
}

/** Settles each queued report; returns how many cards it closed. A failed close leaves the file for the next tick. */
export function applyOutsideDone(hiveRoot: string, deps: ApplyOutsideDoneDeps): number {
  const dir = path.join(hiveRoot, OUTSIDE_DONE_DIR);
  if (!hiveRoot || !fs.existsSync(dir)) return 0;
  let closed = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    let report: OutsideDone;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Raw;
      if (!str(raw.cardId) || !str(raw.result)) throw new Error('malformed');
      report = { cardId: str(raw.cardId), result: str(raw.result), limeApproval: str(raw.limeApproval), source: str(raw.source), queuedAt: str(raw.queuedAt) };
    } catch {
      moveTo(dir, '.failed', f);
      continue;
    }
    const card = cardsOf(deps.tasks()).find((t) => t.id === report.cardId);
    const gone = !card ? 'the card no longer exists' : card.status === 'done' ? 'the card is already done' : '';
    if (gone || !card) {
      moveTo(dir, '.failed', f);
      deps.reject(report, gone);
      continue;
    }
    const why = reviewReason(card, report.limeApproval, deps.isBoss);
    if (why) {
      // The mail carries the whole report, so a note the ledger refuses costs nothing and is not retried.
      const noted = joinNote(card.notes, 'Work reported done by a session outside the hive (' + from(report) + ') via report_card_done; left for the Boss because ' + why + '.');
      if (noted !== undefined) deps.patchTask(report.cardId, { notes: noted });
      moveTo(dir, '.done', f);
      deps.review(report, why);
      deps.log({ kind: 'outside-done-review', id: report.cardId, via: RELAY_VIA, source: report.source, why });
      continue;
    }
    const patch: Record<string, unknown> = {
      status: 'done',
      result: report.result + '\nLime: ' + report.limeApproval,
      merge: false
    };
    const joined = joinNote(card.notes, 'Closed on Lime\'s approval by a session outside the hive (' + from(report) + ') via report_card_done.');
    if (joined !== undefined) patch.notes = joined;
    const outcome: CloseOutcome = deps.closeTask
      ? deps.closeTask(report.cardId, patch)
      : (deps.patchTask(report.cardId, patch) ? 'closed' : 'refused');
    if (outcome === 'refused') continue;
    moveTo(dir, '.done', f);
    if (outcome === 'held') {
      deps.log({ kind: 'outside-done-held', id: report.cardId, via: RELAY_VIA, source: report.source });
      continue;
    }
    deps.log({ kind: 'outside-done-closed', id: report.cardId, via: RELAY_VIA, source: report.source });
    closed++;
  }
  return closed;
}

/** The Boss's mail for a report main did not close itself. */
export function outsideDoneReviewMail(report: OutsideDone, why: string): { subject: string; body: string } {
  return {
    subject: 'Outside work reported done: ' + report.cardId,
    body: 'A session outside the hive (' + from(report) + ') reports that it finished the work card ' + report.cardId + ' covers. Camp did not close the card because ' + why + '.\n'
      + 'Report: ' + report.result + '\n'
      + (report.limeApproval ? 'Lime: ' + report.limeApproval + '\n' : '')
      + 'Check the report against the card, then close the card or say on it what remains. There is nothing new to build.'
  };
}

/** The Boss's notice for a queued report that could not land. */
export function outsideDoneRejectionMail(report: OutsideDone, reason: string): { subject: string; body: string } {
  return {
    subject: 'Outside done report not applied: ' + report.cardId,
    body: 'A session outside the hive (' + from(report) + ') reported card ' + report.cardId + ' done with report_card_done, but ' + reason + '. Nothing was changed.\n'
      + 'Report: ' + report.result
      + (report.limeApproval ? '\nLime: ' + report.limeApproval : '')
  };
}
