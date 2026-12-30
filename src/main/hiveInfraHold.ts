// HiveManager: card 5370, an approved merge that failed for an infrastructure cause keeps Lime's approval
// (approveAction.infraHold) and the scan retries it without asking again, up to the cap in mergeInfraHold.ts.
import { type ApproveAction, type SettledAttempt, bossExceptionNote, classifyAskAnswer, holdsApproved, resolveBranchTip } from './approvedMerge';
import { type InfraCause, type InfraHold, type InfraHoldKind, CAP_ATTEMPTS, REVIEW_RERUN_ATTEMPTS, backoffMs, capReached, classifyInfra, errnoCause, recordHold } from './mergeInfraHold';
import { resolveHeldDoneCard } from './doneCard';
import { isBacklogged } from '../shared/backlog';
import { bossHeldSinceApproval, liveMergeApproval } from '../shared/liveApproval';
import { cardOwner } from '../shared/settleHandoff';
import { bossAskedOptions } from './hiveDocs';
import { coversSentBack } from './sentBackWork';
import { planTaskMessage } from './taskPatch';
import type { HiveMessage, HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';
import { acceptCheckSettled } from './acceptLanded';
import { gateResolutionsOf } from './gateResolution';
import { mergesOf, owedFindingsOf } from './reviewVerdicts';
import { verdictsLanded } from './verdictsReady';

type Outcome = { assignee: string | null; boss: boolean };

/** A later answer that turns the merge down ("no", "hold off", "wait"): the approval no longer stands. */
const DECLINE = /^[\s`'"*_]*(?:no|nope|nah|not|wait|hold|reject(?:ed)?|don'?t|do not|decline[ds]?)\b/i;
/** A later ask about this merge: only a decline of one of these drops the hold; a "no" to an unrelated ask does not. */
const MERGE_ASK = /\b(?:merg(?:e|es|ed|ing)|approv(?:e|es|ed|al|ing))\b/i;

/** One approved merge at one head (hive.approvedMergeTries). */
export const approvedMergeKey = (id: string, action: ApproveAction): string => `${id}@${action.head}`;

function ledgerCard(hive: HiveManager, id: string): HiveTask | undefined {
  return ((hive.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === id) as HiveTask | undefined;
}

/** Whether the Boss holds the card right now, read from the ledger: a hold can arrive while a merge is in hand. */
export const bossHoldsNow = (hive: HiveManager, id: string): boolean => bossHeldSinceApproval(ledgerCard(hive, id));

/** Nothing lands for a Boss-held card. The merge leaves its attempt and its infra hold (whose cap would otherwise drop
 *  the approval while the Boss decides), so resumeApprovedMerges lands it once the hold is lifted. */
export function leaveBossHeld(hive: HiveManager, id: string, action: ApproveAction): { assignee: null; boss: false } {
  const current = ledgerCard(hive, id)?.approveAction;
  if (current?.infraHold) hive.patchTask(id, { approveAction: { ...current, infraHold: undefined } } as Partial<Omit<HiveTask, 'id'>>);
  hive.approvedMergeTries.delete(approvedMergeKey(id, action));
  hive.appendLog({ kind: 'approved-merge-boss-held', id, branch: action.branch, head: action.head });
  return { assignee: null, boss: false };
}

/** The infra cause of a settled exception: its tagged source (an errno overrides it), or a bare host errno. */
export function infraCauseOf(attempt: SettledAttempt): InfraCause | undefined {
  if (attempt.kind !== 'exception') return undefined;
  return attempt.infra ? classifyInfra(attempt.infra, attempt.reason) : errnoCause(attempt.reason);
}

/** The card patch for a harness note (planTaskMessage keeps the notes format); {} if the planner refuses. */
function notePatch(hive: HiveManager, id: string, note: string): Partial<Omit<HiveTask, 'id'>> {
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: hive.readLedger() ?? [], now: new Date().toISOString(), body: { id, notesAppend: note } });
  return p.ok && p.kind === 'patch' ? p.patch as Partial<Omit<HiveTask, 'id'>> : {};
}

/** One infrastructure failure (or a retry that is still waiting) on an approved merge: approveAction stays, with the
 *  hold counting attempts and setting the next retry. Logs a typed row each time; a new hold feeds the recurrence file,
 *  which mails the Boss once when the cause holds two cards in a day (a cause change counts as new). Past the cap the Boss gets the exception. */
export function holdInfraMerge(this: HiveManager, task: HiveTask, action: ApproveAction, answer: string, cause: InfraCause, kind: InfraHoldKind, reason: string, opts: { cap?: boolean } = {}): Outcome {
  const card = ledgerCard(this, task.id) ?? task;
  const base = card.approveAction ?? action;
  const prev = base.infraHold ?? action.infraHold;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  // The settle of a retry that entered a test run replaces its tests-pending hold: one retry, one attempt, one failure row.
  const settlesRun = prev?.kind === 'tests-pending' && kind !== 'tests-pending';
  const attempts = (prev?.attempts ?? 0) + (settlesRun ? 0 : 1);
  const firstAt = prev?.firstAt ?? now;
  this.appendLog({ kind: kind === 'tests-pending' ? 'merge-infra-retry' : 'merge-infra-failure', id: task.id, cause, hold: kind, attempts, branch: action.branch, reason });
  const infraHold: InfraHold = { cause, kind, reason, head: action.head, firstAt, lastAt: now, attempts, nextAt: new Date(nowMs + backoffMs(attempts)).toISOString() };
  if (opts.cap !== false && capReached(infraHold, nowMs)) return this.capInfraHold(card, base, answer, infraHold);
  this.patchTask(task.id, { approveAction: { ...base, head: action.head, infraHold } } as Partial<Omit<HiveTask, 'id'>>);
  // A new hold, or one whose cause changed (fetch, then host-limit), counts toward that cause's recurrence; a same-cause retry does not.
  if (!prev || prev.cause !== cause) {
    const root = this.root();
    const mail = root ? recordHold(root, cause, task.id, nowMs).mail : null;
    if (mail) {
      const godId = this.registry().godId;
      if (godId) this.send({ to: godId, act: 'inform', subject: `Merge infra cause recurring: ${cause} held ${mail.ids.length} approved merges in 24 h`, body: `The ${cause} infrastructure failure held Lime-approved merges of ${mail.ids.join(', ')} within 24 h (latest: ${reason}). Camp keeps each approval and retries; file a fix card for the cause. This mail goes once a day per cause.` }, 'harness');
    }
  }
  return { assignee: null, boss: false };
}

/** The hold ran out (48 attempts or 48 h): today's exception path, once. The Boss takes it over. */
export function capInfraHold(this: HiveManager, card: HiveTask, action: ApproveAction, answer: string, h: InfraHold): Outcome {
  const reason = `${h.reason}. The ${h.cause} hold reached its cap after ${h.attempts} attempt(s) since ${h.firstAt} (cap ${CAP_ATTEMPTS} attempts or 48 h), so the harness stopped retrying`;
  this.unrunnableReviews.delete(card.id);
  this.reviewWaits.delete(card.id);
  this.appendLog({ kind: 'merge-infra-hold-dropped', id: card.id, why: 'cap', cause: h.cause, attempts: h.attempts });
  this.appendLog({ kind: 'approved-merge-exception', id: card.id, branch: action.branch, target: action.target, reason });
  this.patchTask(card.id, { ...notePatch(this, card.id, `Lime approved; harness did not merge: ${reason}`), approveAction: undefined } as Partial<Omit<HiveTask, 'id'>>);
  this.routeReviewWait(card.id, { cause: 'infra-hold-cap', reason: `Lime approved, but the harness did not merge: ${reason}`, told: true });
  this.mailBossAnswer(card, action.q ?? '', answer, bossExceptionNote(action, reason), false, true);
  return { assignee: null, boss: true };
}

/** Ends a hold without merging: the card note says why; `keepAction` leaves the ask open for Lime's newer answer. */
function dropHold(hive: HiveManager, card: HiveTask, action: ApproveAction, why: string, note: string, keepAction: boolean): void {
  hive.appendLog(action.infraHold ? { kind: 'merge-infra-hold-dropped', id: card.id, why, cause: action.infraHold.cause } : { kind: 'approved-merge-dropped', id: card.id, why });
  hive.patchTask(card.id, { ...notePatch(hive, card.id, note), approveAction: keepAction ? { ...action, infraHold: undefined } : undefined } as Partial<Omit<HiveTask, 'id'>>);
}

/** Before a retry: Lime's approval must still stand for the head about to land. Returns what to merge with, or null
 *  when the hold was dropped (a newer ask, a decline, or new commits the approval does not cover). A merge with no infra
 *  hold whose branch has new commits is returned as it is: the attempt refuses the moved head as it does without a restart. */
export function infraRetryGate(this: HiveManager, card: HiveTask, action: ApproveAction): { action: ApproveAction; answer: string } | null {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const own = qa.filter((e) => e?.q === action.q).pop();
  if (!own || typeof own.a !== 'string' || classifyAskAnswer(own, own.a) !== 'approve') {
    dropHold(this, card, action, 'superseded', 'Infra-held merge superseded by a newer ask: the harness stopped retrying and waits for Lime\'s answer to it.', true);
    return null;
  }
  const answeredAt = Date.parse(String(own.answeredAt ?? ''));
  const declined = qa.find((e) => e !== own && typeof e?.a === 'string' && MERGE_ASK.test(String(e.q ?? '')) && DECLINE.test(e.a) && Date.parse(String(e.answeredAt ?? e.askedAt ?? '')) > (Number.isFinite(answeredAt) ? answeredAt : 0));
  if (declined) {
    dropHold(this, card, action, 'declined', `${action.infraHold ? 'Infra-held' : 'Approved'} merge dropped: Lime declined since approving ("${String(declined.a).slice(0, 80)}"), so the harness will not retry it.`, false);
    return null;
  }
  // A Boss hold keeps the approval and the hold both; lifting it lets the next pass land the merge.
  if (bossHeldSinceApproval(card)) return null;
  const tip = resolveBranchTip(action.worktree, action.branch);
  if (tip && !tip.toLowerCase().startsWith(action.head.toLowerCase())) {
    const approved = (card.limeApproval as { patchIds?: unknown } | undefined)?.patchIds;
    if (!holdsApproved(action.repo, action.target, { head: action.head, ids: Array.isArray(approved) ? approved.map(String) : [] }, tip, gateResolutionsOf(card))) {
      if (!action.infraHold) return { action, answer: own.a };
      const note = `Infra-held merge dropped: ${action.branch} head moved to ${tip.slice(0, 8)} with new commits since Lime approved ${action.head.slice(0, 8)}, so the approval does not cover it. Ask Lime again on the new head.`;
      dropHold(this, card, action, 'head-moved', note, false);
      this.mailBossAnswer(card, action.q ?? '', own.a, note, false, true);
      return null;
    }
    // The same commits under a new sha (an amend or a rebase): the approval covers them, so the hold re-pins the head.
    const repinned: ApproveAction = { ...action, head: tip, infraHold: action.infraHold ? { ...action.infraHold, head: tip } : undefined };
    this.patchTask(card.id, { approveAction: repinned } as Partial<Omit<HiveTask, 'id'>>);
    return { action: repinned, answer: own.a };
  }
  return { action, answer: own.a };
}

/** The scan (credits job timer, about once a minute): retries every held merge whose nextAt passed. The cap is checked
 *  first, so a hold behind a busy repo or an unrunnable review still ends; a busy skip is not an attempt. */
export async function retryInfraHolds(this: HiveManager, now: number = Date.now()): Promise<void> {
  for (const t of (this.readLedger() ?? []) as HiveTask[]) {
    if (!t || typeof t !== 'object' || t.status === 'done') continue;
    if (t.acceptCheckHeld) retryAcceptClose.call(this, t);
    const action = t.approveAction;
    const h = action?.infraHold;
    if (!action || !h) continue;
    try {
      // A cherry-picked run of this card is still in flight: it can go green and merge, so the cap waits for it to settle.
      if (this.approvedRuns.get(action.repo)?.cardId === t.id) continue;
      if (bossHeldSinceApproval(t)) { leaveBossHeld(this, t.id, action); continue; }
      if (capReached(h, now)) {
        const own = (t.humanQA ?? []).filter((e) => e?.q === action.q).pop();
        this.capInfraHold(t, action, typeof own?.a === 'string' ? own.a : '', h);
        continue;
      }
      if (this.approvedRuns.has(action.repo) || this.unrunnableReviews.has(t.id) || this.reviewWaits.has(t.id)) continue;
      if (!(Date.parse(h.nextAt) <= now)) continue;
      const gated = this.infraRetryGate(t, action);
      if (!gated) continue;
      let retry = gated.action;
      // A tests-pending hold with no run in flight was stranded by a restart: this retry is a new attempt, not its settle.
      if (retry.infraHold?.kind === 'tests-pending') {
        retry = { ...retry, infraHold: { ...retry.infraHold, kind: 'exception' } };
        this.patchTask(t.id, { approveAction: retry } as Partial<Omit<HiveTask, 'id'>>);
      }
      // Nothing else reruns a stored failed review, so a retry would read it again until the cap and Lime's yes never landed.
      if (retry.infraHold && retry.infraHold.attempts <= REVIEW_RERUN_ATTEMPTS && this.mergeReviewer?.reviewStatus(retry.repo, retry.head).state === 'failed') {
        this.holdForMergeReview(t, retry, gated.answer, retry.head);
        continue;
      }
      this.mergeApprovedCard(t, retry, gated.answer);
    } catch (e) {
      this.appendLog({ kind: 'approved-merge-exception', id: t.id, branch: action.branch, target: action.target, reason: `retrying the infra-held merge threw: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
}

/** A close git could not check: once it answers, the close runs again by the route that owns it. */
function retryAcceptClose(this: HiveManager, t: HiveTask): void {
  try {
    if (!acceptCheckSettled.call(this, t)) return;
    const card = this.cardRecord(t.id) as HiveTask | null;
    const replay = t.acceptCheckReplay;
    if (replay) {
      this.closeReplayedReviewDone(t.id, replay.head, replay.target, replay.alreadyOnTarget, undefined, replay.heldAccept);
      return;
    }
    if (!card || !mergesOf(card as unknown as Record<string, unknown>).length) return;
    if (owedFindingsOf(card).length) verdictsLanded.call(this, t.id);
    else this.closeAfterMerge('harness', card);
  } catch (e) {
    this.appendLog({ kind: 'accept-check-retry-failed', id: t.id, reason: e instanceof Error ? e.message : String(e) });
  }
}

/** Card 658: lands every merge Lime approved that nothing in this process is landing. What the merge waited on lived in
 *  memory (reviewWaits, unrunnableReviews, approvedRuns), so after a restart the card is the only record of it. Runs at
 *  startup, on the credits job timer and when a test run frees its repo (releaseRepo). Oldest approval first. */
export function resumeApprovedMerges(this: HiveManager): void {
  const godId = this.registry().godId ?? 'god';
  const approvedAt = (t: unknown): string => (t as HiveTask).limeApproval?.answeredAt ?? '';
  for (const { id } of [...this.reviewLedger()].sort((a, b) => approvedAt(a).localeCompare(approvedAt(b)))) {
    // Read per card: the merge before this one wrote the ledger.
    const t = ledgerCard(this, id);
    const action = t?.approveAction;
    if (!t || !action || action.infraHold) continue;
    try {
      const answer = liveMergeApproval(t);
      if (answer === undefined || isBacklogged(t) || t.reviewOf || t.verifying) continue;
      if (this.approvedMergeTries.has(approvedMergeKey(id, action)) || this.approvedRuns.has(action.repo)) continue;
      if (this.reviewWaits.has(id) || this.unrunnableReviews.has(id)) continue;
      // Waiting on Lime's keep or cut, or on the Boss's writingLoadAccept.
      if (t.playerTextHold || t.writingLoadHold) continue;
      // A replayed done, or a done waiting on its merge review, lands this card itself.
      if (this.replayedReviewDones.has(id) || t.review?.stage === 'merge-review') continue;
      // The accept of an open review lands it (limeApprovalCovers); an accept newer than the ask has its own replay.
      if (this.reviewFlowOn() && !t.reviewPassed && this.openReviewCardsOf(id).length) continue;
      const tip = resolveBranchTip(action.worktree, action.branch);
      if (tip && !tip.startsWith(action.head.toLowerCase()) && t.reviewPassed?.head === tip && t.review?.by) continue;
      // The Boss dispatches a pick between options, and a head sent back since is the worker's.
      if (bossAskedOptions(t, action.q ?? '', answer, godId) || coversSentBack(this, t, action.head, action.worktree)) continue;
      const gated = this.infraRetryGate(t, action);
      if (!gated) continue;
      this.appendLog({ kind: 'approved-merge-resumed', id, branch: gated.action.branch, head: gated.action.head });
      this.mergeApprovedCard(t, gated.action, gated.answer);
    } catch (e) {
      this.approvedMergeTries.add(approvedMergeKey(id, action));
      this.appendLog({ kind: 'approved-merge-exception', id, branch: action.branch, target: action.target, reason: `resuming the approved merge threw: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
}

/** A worker's done on its infra-held card (it fixed the cause, say): the next scan retries, not this routing pass. */
export function pullInfraHoldOnDone(this: HiveManager, sender: string, msg: HiveMessage): void {
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod) return;
  const ledger = (this.readLedger() ?? []) as unknown[];
  const held = ledger.filter((t): t is HiveTask => !!t && typeof t === 'object' && cardOwner(t as HiveTask) === sender && (t as HiveTask).status !== 'done' && !!(t as HiveTask).approveAction?.infraHold);
  const card = resolveHeldDoneCard(msg, ledger, held);
  const action = card?.approveAction;
  if (!card || !action?.infraHold) return;
  this.patchTask(card.id, { approveAction: { ...action, infraHold: { ...action.infraHold, nextAt: new Date().toISOString() } } } as Partial<Omit<HiveTask, 'id'>>);
}
