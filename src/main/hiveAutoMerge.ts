// HiveManager: close after merge, pre-merge review, autoFfMergeOnDone, red on base.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { APPROVAL_PENDING, type QueuedCampSuite, approvalHoldInstruction, declaresNetHigher, declineMail, deriveRangeTokens, findWorktree, handleHarnessFfMerge, workerTreeOf, needsLimeApproval, patchKeyOf, visualApprovalCovers, rebaseIdleWorkerBranch, resolveRepoKind, targetBranch, typedCardBranches, typedMergeBranch } from './harnessFfMerge';
import { mergeRoster, type RosterEntry } from './harnessFfMergeRepo';
import { cardOwner, holdsWorker, poolClaimsOf } from '../shared/settleHandoff';
import { resolveBranchTipSha } from './visualVerdict';
import { type ApproveAction, approvalNewCommitsNote, approveReplyLine as approveReplyLineFor, branchChangedFiles, resolveBranchTip as branchTipOf } from './approvedMerge';
import { campToolEngine } from '../shared/campToolCall';
import { tellRuleHold } from './ruleHold';
import { type BranchHeadRead, autoCloseVerdict, derivedCoverage, joinNote, planTaskMessage, redOnBaseReopen, testFixConfirmed } from './taskPatch';
import { type CampSuiteEvidence, runCampMergeSuite } from './campMergeSuite';
import { TEST_FIX_CONTINUE } from './testsCheckpoint';
import { HAND_MERGE_NOTE, HELD_AFTER_SEND_BACKS, MERGE_WAIT_LINE, REVIEWER_HOLD_NOTE, SENT_BACK_HOLD_NOTE, inReview } from './mergeNote';
import { type MergeReviewer, needsNoCommit, reviewCardBrief } from './mergeReview';
import { PROJECTS_FILE } from './projects';
import { buildMovedSinceReviewMail } from './movedSinceReviewMail';
import { type RedOnBaseResult, baseCheckNotice, baseCheckWait, redOnBase } from './redOnBase';
import { type StepsCard, cardSteps, isTestsStep, onLastStep, wantsTests } from '../shared/cardSteps';
import { cardRepoEntry } from './claudeConfigFence';
import { cloneFolder } from './cardClone';
import { coverageText, tokensReviewText } from '../shared/closeFields';
import { describeDoneBinding, doneMessageText, resolveDoneCardCached, senderWorkerName } from './doneCard';
import { existsSync } from 'node:fs';
import { findingIdsForCard, mergesOf } from './reviewVerdicts';
import { acceptHoldsClose } from './acceptLanded';
import { hiveScratchRoot, projectForKind, suiteForRepo } from './workspacePaths';
import { isBossMailTarget } from './bossMail';
import { isSmallCard } from '../shared/smallLane';
import { join, resolve } from 'node:path';
import { gateRunOutsideQueue, laneSuiteRun } from './suiteLaneRuns';
import { deadlineError } from './jobDeadline';
import { SuiteRowNote } from './suiteRowFields';
import { reviewerSeatIdsOf } from '../shared/reviewReport';
import { spawnSync } from './childProcess';
import { HELD_ASK_SWEEP_MS, MAX_PRE_MERGE_REVIEWS, queueDeclineRecord, suiteDeclineDetail, type HiveMessage, type HiveTask, type HumanQA } from './hiveTypes';
import { visualVerdictOf } from './visualVerdict';
import { awaitsAccept, coversSentBack, dropSentBackWork, sendBackMark, sentBackUnanswered } from './sentBackWork';
import { smallCardSkipsReview } from './claudeCardState';
import { type ReviewStop, type StepLimit, reviewRunFailure, reviewWait, startReviewJob, stopReviewGate } from './reviewJobs';
import { dropDeclinedHeldAsk, settleHeldAsk } from './heldAsk';
import type { HiveManager } from './hive';
import { closeIfLanded } from './landedClose';
import { storedReview, writingReviewInput } from './playerTextGate';
import { owesYes } from './hiveBossHold';



/** The ids of the merge-review findings on the card's merged commits. */
export function reviewFindingIdsOf(this: HiveManager, card: HiveTask): string[] {
  return findingIdsForCard(this.root() ?? undefined, card as unknown as Record<string, unknown>, this.store);
}



/** Card 2231: a merged card closes from the worker's typed paperwork through the same close gates, with no Boss turn.
 *  A missing or wrong field is mailed to the worker once; a pending approval or net-higher stays with Lime and the Boss. */
export function closeVerdictOf(this: HiveManager, card: HiveTask): ReturnType<typeof autoCloseVerdict> {
  const ledger = (this.readLedger() ?? []) as Record<string, unknown>[];
  return autoCloseVerdict(card as unknown as Record<string, unknown>, ledger, { archived: (id) => !!this.archivedCard(id), findingIds: this.reviewFindingIdsOf(card), reviewerId: reviewerSeatIdsOf(this.registry().agents as never), exists: (p) => existsSync(p), branchFiles: (w, b, h2, m) => branchChangedFiles(w, b, h2, m) });
}



export function closeAfterMerge(this: HiveManager, sender: string, card: HiveTask, landed = true, mailWorker = false): 'closed' | 'held' | 'worker' | 'lime' | 'boss' | 'skipped' {
  if (!landed || card.status === 'done') return 'skipped';
  const verdict = this.closeVerdictOf(card);
  if (!verdict.close) {
    if (verdict.who === 'lime' || verdict.who === 'boss') {
      // The worker's last reason no longer stands, so the same reason mails again if the close falls back to the worker.
      if ((card as { closeHeld?: string }).closeHeld !== undefined) this.patchTask(card.id, { closeHeld: undefined } as Partial<Omit<HiveTask, 'id'>>);
      return verdict.who;
    }
    // Only a worker's own paperwork patch is answered with mail; at the merge the Boss notice goes out as before.
    if (mailWorker && onLastStep(card as unknown as StepsCard) && (card as { closeHeld?: string }).closeHeld !== verdict.reason) {
      this.patchTask(card.id, { closeHeld: verdict.reason } as Partial<Omit<HiveTask, 'id'>>);
      this.send({ to: sender, act: 'inform', subject: `${card.id} is merged but not closed`, body: `Your branch merged, but the card cannot close yet: ${verdict.reason}. Coverage was derived where your tests-first handoff or the reviewer covers a step; task-patch ${card.id} with only what that names (coverage: [{step, evidence}]). Camp closes the card when it passes.` }, 'harness');
    }
    return 'worker';
  }
  if (acceptHoldsClose.call(this, card)) return 'skipped';
  const coverage = derivedCoverage(card as unknown as Record<string, unknown>) as { step: number; evidence: string }[] | undefined;
  const c = { ...card, coverage } as unknown as { coverage?: { step: number; evidence: string }[]; tokens?: unknown };
  const result = ['Closed by the harness from the worker\'s paperwork, no Boss turn.', tokensReviewText(c.tokens), ...(c.coverage ?? []).map((e) => `Coverage ${e.step}: ${coverageText(e)}`)].filter((l): l is string => !!l).join('\n');
  const ledger = (this.readLedger() ?? []) as Record<string, unknown>[];
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: card.id, status: 'done', result, ...(coverage && coverage !== card.coverage ? { coverage } : {}), notesAppend: 'closed by the harness from the worker\'s paperwork' }, reviewFindingIds: (c2) => this.reviewFindingIdsOf(c2 as unknown as HiveTask) });
  const outcome = p.ok && p.kind === 'patch' ? this.closeTask(card.id, { ...p.patch, closeHeld: undefined } as Partial<Omit<HiveTask, 'id'>>) : 'refused';
  if (outcome === 'refused') return 'worker';
  this.appendLog({ kind: outcome === 'held' ? 'paperwork-auto-close-held' : 'paperwork-auto-close', id: card.id });
  return outcome;
}



/** The note a held small close leaves on its card, keyed by the merged head. */
const smallHeldMark = (head: string): string => `Small close held @ ${head.slice(0, 12)}`;



/** Card 2237: a merged small card closes from its merge record, git (with a tests step: a test red on the target tip it
 *  merged onto) and the harness's own price of the merged diff; no state from before the merge is read. Anything else stays open and the Boss hears once. */
export async function closeSmallAfterMerge(this: HiveManager, sender: string, godId: string, card: HiveTask, result: { repo: string; branch: string; head: string; target: string; before?: string }): Promise<void> {
  // Already closed (the Boss, or a replayed merge), already held at this head, or being decided: nothing to tell.
  const rec = this.cardRecord(card.id) as HiveTask | null;
  const key = `${card.id}@${result.head}`;
  if (rec?.status === 'done' || this.smallCloseInFlight.has(key)) return;
  if (String((rec as { notes?: unknown } | null)?.notes ?? '').includes(smallHeldMark(result.head))) return;
  this.smallCloseInFlight.add(key);
  try { await this.decideSmallClose(sender, godId, card, result); } finally { this.smallCloseInFlight.delete(key); }
}



/** A small card owes the red-on-base proof only when it has a tests step. */
const provesRed = (card: HiveTask): boolean => wantsTests(card as StepsCard) || cardSteps(card as StepsCard).some(isTestsStep);



export async function decideSmallClose(this: HiveManager, sender: string, godId: string, card: HiveTask, result: { repo: string; branch: string; head: string; target: string; before?: string }): Promise<void> {
  const verdict = await this.smallCloseVerdict(card, result);
  // Sent back while this was deciding: the card is the worker's again, so there is nothing to close or to tell.
  const now = this.cardRecord(card.id) as HiveTask | null;
  if (now && sentBackUnanswered(this, now, now)) return;
  if ('net' in verdict) {
    const ledger = this.readLedger() ?? [];
    const note = `Small card: ${result.branch} @ ${result.head.slice(0, 8)} auto-merged into ${result.target};${provesRed(now ?? card) ? ' test red on base,' : ''} token net ${verdict.net} measured by the harness. Closed by the harness with no Boss turn.`;
    // A card with no tokens of its own closes on the harness's measurement.
    const own = (this.cardRecord(card.id) as { tokens?: unknown } | null)?.tokens;
    const tokens = own ? {} : { tokens: { net: verdict.net, adds: 'measured by the harness', removes: 'measured by the harness', payer: 'worker', reason: `derived by the harness from the merged diff ${result.before?.slice(0, 8)}..${result.head.slice(0, 8)}` } };
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: card.id, status: 'done', result: note, notesAppend: note, ...tokens } });
    const outcome = p.ok && p.kind === 'patch' ? this.closeTask(card.id, p.patch as Partial<Omit<HiveTask, 'id'>>) : 'refused';
    if (outcome === 'closed' || outcome === 'held') {
      this.appendLog({ kind: outcome === 'held' ? 'small-auto-close-held' : 'small-auto-close', id: card.id, head: result.head, target: result.target });
      return;
    }
    return this.holdSmallClose(sender, godId, card, result, `the ledger refused the close${p.ok ? '' : `: ${p.reason}`}`);
  }
  this.holdSmallClose(sender, godId, card, result, verdict.hold);
}



/** Why the merged small card must not close, or the measured net it closes on. */
export async function smallCloseVerdict(this: HiveManager, card: HiveTask, result: { repo: string; head: string; before?: string }): Promise<{ hold: string } | { net: 'lower' | 'same' }> {
  const hold = (why: string): { hold: string } => ({ hold: why });
  const now = this.cardRecord(card.id) as HiveTask | null;
  if (!now || now.status === 'done') return hold('the card is gone or was closed meanwhile');
  if (!isSmallCard(now as { lane?: unknown })) return hold('no longer in the small lane (escalated)');
  // A small-close hold only notes the card and mails the Boss (holdSmallClose); it never writes bossTriage, so there is no waitingOn to set here.
  if (needsLimeApproval(now as unknown as Record<string, unknown>, result.before ? { repo: result.repo, target: result.before, head: result.head } : undefined) || (now as { netHigherHeld?: unknown }).netHigherHeld === true) return hold("needs Lime's approval (approvalRequired, an open ask or a net-higher hold)");
  // The card's commits are what its recorded merge landed, whatever their messages say.
  if (!mergesOf(now as unknown as Record<string, unknown>).some((m) => m.repo === result.repo && m.sha === result.head.toLowerCase())) return hold('the card has no merge record for this head');
  if (!result.before) return hold('merge base unknown');
  const range = spawnSync('git', ['-C', result.repo, 'rev-list', '--reverse', `${result.before}..${result.head}`], { encoding: 'utf8' });
  const shas = range.status === 0 ? range.stdout.split('\n').filter(Boolean) : [];
  if (!shas.length) return hold('its merge added no commit');
  if (provesRed(now)) {
    let red = false;
    for (const sha of shas) {
      const verdict = await redOnBase(result.repo, sha, `${sha}^`, undefined, result.before);
      if (verdict === null) return hold('the red-on-base check could not run');
      if (verdict.red === true) { red = true; break; }
    }
    if (!red) return hold('its test is not red on base');
  }
  // Camp's running cost cannot change from a commit in another project's repo, so there is no diff to read.
  const kind = resolveRepoKind(now as unknown as Record<string, unknown>, '', null, this.ffDeps().repos);
  const measured = kind && kind !== 'Camp' ? 'same' : this.measureMergeNet({ repo: result.repo, before: result.before, head: result.head });
  if (measured === null) return hold('the harness could not price the diff (wake, mail or nudge code)');
  const claimed = (now as unknown as { tokens?: { net?: unknown } }).tokens?.net;
  // The worker's claim can only make the close stricter: the harness's measurement decides.
  if (measured === 'higher' || claimed === 'higher') return hold('token net is higher');
  return { net: measured };
}



/** The harness's own token net of the merged diff (before..head), or null when it cannot be priced. */
export function measureMergeNet(this: HiveManager, o: { repo: string; before: string; head: string }): 'lower' | 'same' | 'higher' | null {
  return deriveRangeTokens(o.repo, o.before, o.head)?.net ?? null;
}



export function holdSmallClose(this: HiveManager, sender: string, godId: string, card: HiveTask, result: { branch: string; head: string; target: string }, reason: string): void {
  this.appendLog({ kind: 'small-close-held', id: card.id, head: result.head, reason });
  // The hold is written on the card, so a replayed merge of this head (a restart included) does not mail the Boss again.
  const notes = String((this.cardRecord(card.id) as { notes?: unknown } | null)?.notes ?? '');
  const line = `${smallHeldMark(result.head)}: ${reason}`;
  this.patchTask(card.id, { notes: notes ? `${notes}\n${line}` : line } as Partial<Omit<HiveTask, 'id'>>);
  this.send({ to: godId, act: 'inform', subject: `${card.id} small card merged ${result.head.slice(0, 8)} into ${result.target}; not closed`, body: `${sender}'s small card was merged (${result.branch} @ ${result.head}) but not closed: ${reason}. Review and close it.` }, 'harness');
}



/** The Boss gets exactly one line naming who acts next: the reviewer, the worker it was sent back to, or the Boss by a
 *  hand merge. Nothing is merged or dropped silently. `bossActs`: the reason itself asks the Boss for something. */
export function holdForBoss(this: HiveManager, sender: string, godId: string, initial: { repo?: string; branch: string; head?: string; cardId?: string; target?: string; worktree?: string }, subject: string, reason: string, bossActs = false): void {
  // Card 417: a branch already on the target closes as merged (or holds for an owed question), not held for a hand merge.
  if (initial.cardId && closeIfLanded.call(this, initial.cardId, initial) !== 'not-landed') return;
  this.revokeSizeSkip(initial.cardId, /conflict/i.test(`${subject} ${reason}`) ? 'merge-conflict' : 'merge-failed');
  let next = { note: HAND_MERGE_NOTE, line: 'Left in review for your hand merge.' };
  if (initial.cardId) {
    const existing = this.cardRecord(initial.cardId);
    const nextStatus = existing?.status === 'doing' ? 'doing' : 'todo';
    this.patchTask(initial.cardId, { status: nextStatus });
    // Card 858: a held auto-merge goes to a reviewer (review.by set), not to a Boss-only wait.
    // A card already held in boss-triage (the send-back cap) stays there: a reviewer route would let the reviewer path merge the unjudged head.
    this.lastApprovalMail = null;
    const route = existing?.bossTriage ? undefined : this.routeReviewWait(initial.cardId, { cause: 'auto-merge-refused', reason, told: true, bossKnows: true, head: initial.head, work: { repo: initial.repo, branch: initial.branch, target: initial.target, worktree: initial.worktree } });
    // An approval mail sent just now that carries the refusal is the one line; a "hand merge" line beside it would merge
    // past Lime's yes. Only the mail itself proves that: a hold is also recorded with no mail (an open ask stands in).
    const mailed = this.lastApprovalMail as { cardId: string; body: string } | null;
    if (mailed?.cardId === initial.cardId && mailed.body.includes(reason.trim())) {
      this.appendLog({ kind: 'auto-merge-held', from: sender, branch: initial.branch, id: initial.cardId, reason });
      return;
    }
    const held = this.cardRecord(initial.cardId) as unknown as HiveTask | undefined;
    const source = held?.approvalHandoff?.source as { head?: string } | undefined;
    const ask = held?.approveAction;
    const asked = !!ask?.head && ask.head === source?.head && (held?.humanQA ?? []).some((e) => e.q === ask.q && !e.a && !e.answeredAt && !e.dismissedAt);
    if (!bossActs && route === 'reviewer') next = { note: REVIEWER_HOLD_NOTE, line: 'The reviewer has it now; nothing is needed from you.' };
    if (!bossActs && route === 'awaiting-reviewer') next = { note: HAND_MERGE_NOTE, line: 'No reviewer is live, so it waits in review and goes to one that returns. Restore the reviewer, or merge it by hand.' };
    // The hand merge is not offered for work that still owes Lime a yes.
    if (!bossActs && route === 'awaiting-reviewer' && held && owesYes(held)) next = { note: HAND_MERGE_NOTE, line: "No reviewer is live, so it waits in review and goes to one that returns. Restore the reviewer; it needs Lime's approval too, so do not merge it by hand before Lime's yes." };
    if (!bossActs && route === 'kept') next = { note: SENT_BACK_HOLD_NOTE, line: 'It was already sent back and waits on its worker; nothing is needed from you.' };
    if (!bossActs && (route === 'worker' || route === 'pool')) next = { note: SENT_BACK_HOLD_NOTE, line: `No review could open on it, so it went back to ${route === 'worker' ? 'its worker' : 'the pool'}; nothing is needed from you.` };
    if (source) {
      const line = asked ? 'Lime already has the merge question: wait for the answer before any merge.' : "It waits for Lime's approval: ask them before any merge.";
      next = { note: '', line };
    }
    // Held wording or an unread skill load is the Boss's to answer first, so no hand merge is offered.
    if (held?.playerTextHold || held?.writingLoadHold) next = { ...next, line: source ? `${next.line} Answer this before any merge.` : 'Answer this before any merge.' };
    // A merge that waits for Lime's yes gets no note: the Boss mail carries it, and the line would outlive the merge.
    if (next.note) try { this.appendCardNote(initial.cardId, `${next.note} (${reason})`); } catch { /* the Boss mail still says it */ }
  }
  this.appendLog({ kind: 'auto-merge-held', from: sender, branch: initial.branch, id: initial.cardId ?? null, reason });
  this.send({ to: godId, act: 'inform', subject: `${initial.cardId ?? initial.branch}: ${subject}`, body: `${reason}. ${next.line}` }, 'harness');
}



export async function runPreMergeReviewAndFinish(this: HiveManager, sender: string,
  godId: string,
  msg: HiveMessage,
  initial: { repo: string; branch: string; head: string; target: string; testLine: string; cardId?: string; worktree?: string },
  tasks: readonly unknown[],
  roster: readonly RosterEntry[],
  closing: boolean,
  initialEvidence?: CampSuiteEvidence,
  abandoned: ReviewStop = { value: false },
  landed: { head?: string; suite?: SuiteRowNote } = {},
  beforeQueue?: { onEnding: () => void; onClean: (head: string) => void; onAbandoned: (rev: Awaited<ReturnType<MergeReviewer['reviewBranch']>>) => void }): Promise<void> {
  const reviewer = this.mergeReviewer;
  if (!reviewer) return;
  // Card 417: a branch already on the target closes as merged (or holds for an owed question) before any review.
  if (initial.cardId && closeIfLanded.call(this, initial.cardId, initial) !== 'not-landed') return;
  let evidence = initialEvidence;
  let head = initial.head;
  // The worker tip a scratch-rebased (or gate-resolved) `head` was made from: the probe below always names the worker's own tip.
  let headFrom = initialEvidence && !('rebaseFailure' in initialEvidence) && initialEvidence.candidate === initial.head ? initialEvidence.rebasedFrom : undefined;
  const key = `${initial.repo}\0${initial.branch}`;
  const reviewedCard = initial.cardId ? ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === initial.cardId) ?? undefined : undefined;
  const limit = (label: string): StepLimit => ({ hive: this, ms: this.campSuiteJobBoundMs, label });
  for (let round = 1; ; round++) {
    if (round > MAX_PRE_MERGE_REVIEWS) {
      return this.holdForBoss(sender, godId, initial, 'merge review kept chasing a moving branch', `${initial.branch} moved during each of ${MAX_PRE_MERGE_REVIEWS} merge reviews`);
    }
    abandoned.head = head;
    abandoned.headFrom = headFrom;
    abandoned.reviewed = false;
    // Card 2441: a head the reviewer accepted was merge-reviewed before its review card opened.
    const accepted = this.reviewerPassedAtTip(initial.cardId);
    const reviewed = !accepted && this.mergeReviewedAt(initial, head);
    const rev = reviewed
      ? { ok: true, skipped: true, skipReason: 'reviewed before it was queued', blocking: [], nonBlocking: [], findings: [] } as unknown as Awaited<ReturnType<MergeReviewer['reviewBranch']>>
      : accepted
      // Card 827: the model review is skipped, but the game-writing gate still runs on the accepted head.
      ? (reviewer.writingCheck?.({ repo: initial.repo, branch: initial.branch, head, base: initial.target, card: reviewCardBrief(reviewedCard, visualApprovalCovers(reviewedCard as Record<string, unknown> | undefined, initial.repo, initial.target, head)), writing: writingReviewInput(reviewedCard) })
        ?? { ok: true, skipped: true, skipReason: 'the reviewer accepted this head', blocking: [], nonBlocking: [], findings: [] } as unknown as Awaited<ReturnType<MergeReviewer['reviewBranch']>>)
      : await reviewWait(abandoned, reviewer.reviewBranch({ repo: initial.repo, branch: initial.branch, head, base: initial.target, card: reviewCardBrief(reviewedCard, visualApprovalCovers(reviewedCard as Record<string, unknown> | undefined, initial.repo, initial.target, head)), ...(initial.cardId ? { cardId: initial.cardId } : {}), writing: writingReviewInput(reviewedCard) }), limit('Merge review'));
    abandoned.reviewed = rev.ok;
    // Past its time bound the card is already held for the Boss, or it moved on: a late review must not merge or send rework.
    if (abandoned.value) return beforeQueue?.onAbandoned(rev);
    if (!rev.ok || rev.blocking.length > 0) beforeQueue?.onEnding();
    // Card lo9a1s: a send-back that landed while the review ran cancels this merge; the sent-back head must not land.
    if (this.cancelMergeForSendBack(initial, head, closing || this.preMergeCloseRequested.has(key), headFrom)) return;
    if (initial.cardId) this.recordOwedFindings(initial.cardId, rev.findings);
    // Card 827: unrequested wording waits for Lime, an unreadable skill load for the Boss; blocking findings go back first.
    if (this.holdPlayerText(sender, godId, msg, initial, head, rev, headFrom)) return;
    // Card 1485: a skipped small done goes to the Code Reviewer after all when its merge review has anything to say.
    const sizeSkip = !closing && !this.reviewWaitingOnMerge(initial.cardId) ? this.liveSizeSkip(initial.cardId, head, headFrom) : undefined;
    if (sizeSkip && rev.blocking.length === 0 && (!rev.ok || rev.nonBlocking.length > 0)) {
      this.revokeSizeSkip(initial.cardId, rev.ok ? 'review-findings' : 'review-unavailable');
      this.openReviewCard(initial.cardId as string, { ...this.reviewInfoOf(initial, { from: sender, subject: msg.subject, body: msg.body }), ...(rev.ok ? { findings: rev.nonBlocking } : { note: 'The merge review could not run on this small done; review without its findings.' }) });
      return;
    }
    if (sizeSkip && rev.blocking.length > 0) this.revokeSizeSkip(initial.cardId, 'review-declined');
    if (!rev.ok && this.reviewWaitingOnMerge(initial.cardId) && !closing) {
      this.openReviewCard(initial.cardId as string, { ...this.reviewInfoOf(initial, { from: sender, subject: msg.subject, body: msg.body }), note: rev.infra ? 'The merge review could not run (review service unavailable); review without its findings.' : 'The merge review failed or timed out; review without its findings.' });
      return;
    }
    if (!rev.ok && rev.infra) {
      return this.holdForBoss(sender, godId, initial, 'merge review unavailable; held, not failed', `The review service returned no verdict for ${initial.branch} @ ${head.slice(0, 8)} (billing, timeout or crash); the branch was not judged`);
    }
    if (!rev.ok) {
      return this.holdForBoss(sender, godId, initial, 'merge review failed; not merged', `Merge review failed or timed out for ${initial.branch} @ ${head.slice(0, 8)}`);
    }
    if (rev.skipped) this.appendLog({ kind: 'auto-merge-review-skipped', repo: initial.repo, branch: initial.branch, head, reason: rev.skipReason ?? 'review not running', id: initial.cardId ?? null });
    // A fresh dry run with no evidence names the commits the merge would take now.
    const probe = await reviewWait(abandoned, this.ffMergeOffMain(sender, msg, tasks, closing, undefined, true), limit('Merge check'));
    if (abandoned.value) return beforeQueue?.onAbandoned(rev);
    const plan = probe && 'pendingSuite' in probe ? probe.pendingSuite : undefined;
    const current = plan?.candidate ?? (probe && probe.ok ? probe.head : undefined);
    if (!current) {
      if (this.waitForCleanTree(probe)) return;
      const why = probe && 'reason' in probe ? probe.reason : 'the merge was declined';
      if (probe && 'ruleHold' in probe && probe.ruleHold && initial.cardId) tellRuleHold(this, sender, initial.cardId, probe.ruleHold, probe.reason);
      return this.holdForBoss(sender, godId, initial, 'not merged after review', `${initial.branch} could not be merged after the review: ${why}`);
    }
    const branchMoved = current !== head && current !== headFrom;
    const targetMoved = !!plan && !!evidence && plan.base !== evidence.base;
    // Blocking findings on these commits stand whatever the target did: a gate run before the send-back would only hold the lane.
    const goesBack = rev.blocking.length > 0 && !this.preMergeCloseRequested.has(key);
    // So does a review the reviewer agent judges next: the accept queues its own gate on the target as it is then.
    const opensReviewCard = (): boolean => !accepted && !closing && !this.preMergeCloseRequested.has(key) && this.reviewWaitingOnMerge(initial.cardId);
    if (branchMoved || (targetMoved && !goesBack && !opensReviewCard())) {
      // The branch or the target moved: the suite evidence and the review belong to the old commits. This runs
      // inside the suite queue's hold, so the suite is run here instead of being queued behind it.
      if (plan && evidence) {
        // A send-back names the branch tip of its moment, so the job follows each commit the rebase makes. The tip it
        // moved the branch from still counts: the send-back can land just before the move.
        const nowOn = (at: { candidate: string; rebasedFrom?: string; movedFrom?: string }): void => {
          abandoned.head = at.candidate;
          abandoned.headFrom = at.rebasedFrom ?? at.movedFrom;
        };
        try {
          nowOn(plan);
          const prepared = await reviewWait(abandoned, this.prepareSuiteOffMain(plan), limit('Merge preparation'));
          if (abandoned.value) return;
          nowOn(prepared);
          const fresh = await reviewWait(abandoned, this.resolveConflictAtGate(plan, prepared, initial.cardId, sender), limit('Conflict fix'));
          if (abandoned.value) return;
          nowOn(fresh);
          // A drain can hold the gate back past the job's end, so the run looks again as it starts.
          const startGate = (candidate: { repo: string; candidate: string }): void => {
            if (abandoned.value) throw new Error('the review job ended before its gate run started');
            abandoned.gate = { repo: candidate.repo, candidate: candidate.candidate };
          };
          evidence = 'rebaseFailure' in fresh || 'result' in fresh ? fresh : { ...fresh, result: await reviewWait(abandoned, gateRunOutsideQueue(this, initial.branch, async () => { startGate(fresh); return plan.kind === 'GT' ? this.runGtGate(fresh, plan.target, initial.branch, landed.suite) : laneSuiteRun(this, 'camp', fresh, (abort, jobDeadlineMs) => runCampMergeSuite(fresh, { suite: suiteForRepo(this.ffRepoDeps(), fresh.repo), signal: abort.signal, jobDeadlineMs, onCoreBareRestored: (info) => this.appendLog({ kind: 'camp-suite-core-bare-restored', ...info }), onSuiteFlake: (flake) => this.suiteFlakeSeen(initial.cardId ?? null, flake, plan), onSuiteLock: (lock) => this.logSuiteLock(initial.cardId ?? null, lock) })); }), 'bounds-itself') };
          abandoned.gate = undefined;
          if (abandoned.value) return;
          if (initial.cardId && plan.kind !== 'GT' && !('rebaseFailure' in fresh || 'result' in fresh)) this.suiteRan(initial.cardId, initial.branch, patchKeyOf(initial.repo, fresh.candidate, initial.target));
          head = 'candidate' in fresh ? fresh.candidate : current;
          headFrom = 'candidate' in fresh ? fresh.rebasedFrom : undefined;
        } catch (error) {
          abandoned.gate = undefined;
          if (abandoned.value) return;
          // A step past its limit ends the run: it is no rebase failure, so nothing is reviewed again or merged behind it.
          if (deadlineError(error)) throw error;
          evidence = { ...plan, rebaseFailure: `Camp suite preparation failed: ${error instanceof Error ? error.message : String(error)}` };
          head = current;
          headFrom = undefined;
        }
      } else {
        head = current;
        headFrom = undefined;
      }
      continue;
    }
    if (rev.blocking.length > 0 && this.preMergeCloseRequested.has(key)) {
      // The Boss closed the card while this review ran: the close wins, so no rework goes to the worker.
      const closed = await reviewWait(abandoned, this.ffMergeOffMain(sender, msg, tasks, true, evidence, false, head), limit('Merge'));
      if (closed && closed.ok) {
        if (landed) landed.head = closed.head;
        this.recordAutoMergeSuccess(sender, godId, closed, true);
        this.send({ to: godId, act: 'inform', subject: `${initial.cardId ?? initial.branch}: closed during merge review, merged anyway`, body: `You closed ${initial.cardId ?? initial.branch} while its merge review ran. The review found ${rev.blocking.length} blocking finding(s), not sent back: ${rev.blocking.map((f) => f.text).join('; ')}. Merged ${head.slice(0, 8)} as you closed it.` }, 'harness');
        return;
      }
      return this.holdForBoss(sender, godId, initial, 'closed during merge review; merge refused', `You closed it during the merge review (${rev.blocking.length} blocking finding(s), no rework sent) but the merge was refused: ${closed && 'reason' in closed ? closed.reason : 'declined'}`, true);
    }
    if (rev.blocking.length > 0) {
      const fixList = rev.blocking.map((f) => f.text).join('\n');
      const subject = `Rework ${initial.cardId ?? initial.branch}: blocking merge review findings`;
      const body = `Merge review found blocking issue(s) on ${initial.branch} @ ${head.slice(0, 8)}:\n${fixList}`;
      const reworkOutcome = initial.cardId
        ? this.applyRework('harness', { id: 'merge-review', from: 'harness', to: sender, act: 'request', subject, body, rework: initial.cardId, reworkHead: headFrom ?? head, escalate: false, ...(needsNoCommit(rev.blocking) ? { noCodeChange: true } : {}), timestamp: new Date().toISOString() } as unknown as HiveMessage)
        : undefined;
      if (initial.cardId && reworkOutcome && !reworkOutcome.ok) {
        return this.holdForBoss(sender, godId, initial, 'blocking merge review finding(s); send-back refused', `${sender}'s ${initial.branch} @ ${head.slice(0, 8)} had ${rev.blocking.length} blocking finding(s) (${rev.blocking.map((f) => f.text).join('; ')}), but rework could not be applied: ${reworkOutcome.reason}`);
      }
      // Card 2478: with no card there is nothing to send back; the Boss decides who takes the findings.
      if (!initial.cardId) return this.holdForBoss(sender, godId, initial, 'blocking merge review finding(s) on a done with no card', `${sender}'s ${initial.branch} @ ${head.slice(0, 8)} had ${rev.blocking.length} blocking finding(s) (${rev.blocking.map((f) => f.text).join('; ')}); no card names the branch, so nothing went back to ${sender}`);
      const requeued = !!reworkOutcome?.requeued;
      this.send({
        to: godId,
        act: 'inform',
        digest: true,
        bossKind: 'merge-review-findings',
        subject: `${initial.cardId ?? initial.branch}: blocking merge review finding(s), ${requeued ? 're-queued to pool' : `sent back to ${sender}`}`,
        body: `${sender}'s ${initial.branch} @ ${head.slice(0, 8)} had ${rev.blocking.length} blocking finding(s): ${rev.blocking.map((f) => f.text).join('; ')}${this.reviewEscalatedNote(initial.cardId)}`
      }, 'harness');
      return;
    }
    if (rev.nonBlocking.length > 0 && initial.cardId) {
      try { this.appendCardNote(initial.cardId, `Merge review (non-blocking): ${rev.nonBlocking.map((f) => f.text).join('; ')}`); } catch { /* a missing card has nothing to annotate */ }
    }
    if (opensReviewCard()) {
      this.openReviewCard(initial.cardId as string, { ...this.reviewInfoOf(initial, { from: sender, subject: msg.subject, body: msg.body }), findings: rev.nonBlocking });
      return;
    }
    // Card lorbp5: the suite re-run above can outlast a send-back that landed after the first check; look again just before merging.
    if (this.cancelMergeForSendBack(initial, head, closing || this.preMergeCloseRequested.has(key), headFrom)) return;
    if (beforeQueue) return beforeQueue.onClean(head);
    const finalRes = handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, closing || this.preMergeCloseRequested.has(key), evidence, false, head, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
    if (finalRes && finalRes.ok) {
      // A skip measured at the worker's tip follows its merge to the landed head, which the close gate pins.
      const live = this.liveSizeSkip(initial.cardId, head, headFrom);
      if (live) live.head = finalRes.head;
      landed.head = finalRes.head;
      return this.recordAutoMergeSuccess(sender, godId, finalRes, closing || this.preMergeCloseRequested.has(key));
    }
    if (this.waitForCleanTree(finalRes)) return;
    const why = !finalRes ? 'the merge was declined' : 'reason' in finalRes ? finalRes.reason : 'the target moved during the review';
    return this.holdForBoss(sender, godId, initial, 'reviewed but not merged', `${initial.branch} @ ${head.slice(0, 8)} passed the merge review but the merge was refused: ${why}`);
  }
}



/** An accept covers a merged head when it names that head or one the merged head contains, on the same target (card 5582). */
type GuardSkip = (op: 'tip' | 'is-ancestor' | 'accept-head', branch: string | undefined, detail: string) => void;
const gitDetail = (r: { status: number | null; signal?: string | null; error?: Error; stderr?: string | Buffer | null }): string =>
  `status=${r.status} signal=${r.signal ?? ''} ${r.error?.message ?? ''} ${String(r.stderr ?? '').trim()}`.trim().slice(0, 300);

function acceptedHeadOnMerged(passed: { repo?: string; head?: string; target?: string; branch?: string }, repo: string, head: string, target: string, skip?: GuardSkip): boolean {
  if (!passed.head || (passed.target && passed.target !== target)) return false;
  if (passed.head === head) return true;
  const r = spawnSync('git', ['-C', passed.repo || repo, 'merge-base', '--is-ancestor', passed.head, head], { encoding: 'utf8', timeout: 15000 });
  if (r.status === 0) return true;
  // Status 1 is a clean "not an ancestor"; anything else is a git error, which never closes.
  if (r.status !== 1 || r.error) skip?.('accept-head', passed.branch, gitDetail(r));
  return false;
}

/** True when the branch's tip (if the branch exists in the repo) is on the merged head: a close must not drop newer unreviewed commits (card 5582). */
function tipOnMerged(repo: string, branch: string | undefined, head: string, skip?: GuardSkip): boolean {
  if (!branch) return true;
  const tip = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { encoding: 'utf8', timeout: 15000 });
  if (tip.status === 0 && !tip.error) {
    const anc = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', tip.stdout.trim(), head], { encoding: 'utf8', timeout: 15000 });
    if (anc.status === 0) return true;
    if (anc.status !== 1 || anc.error) skip?.('is-ancestor', branch, gitDetail(anc));
    return false;
  }
  // A missing branch is status 1 with no stderr in a repo that opens; every other failure is an error and never closes.
  if (tip.status === 1 && !tip.error && !String(tip.stderr ?? '').trim()) {
    const repoOk = spawnSync('git', ['-C', repo, 'rev-parse', '--git-dir'], { encoding: 'utf8', timeout: 15000 });
    if (repoOk.status === 0 && !repoOk.error) return true;
    skip?.('tip', branch, `git-dir ${gitDetail(repoOk)}`);
    return false;
  }
  skip?.('tip', branch, gitDetail(tip));
  return false;
}

/** A reassigned card keeps the former assignee's branch in its fields. When the merged branch is the current sender's own
 *  and the card names another worker's, the field follows the done and a reviewPassed for another branch is cleared (card 4940). */
export function followDoneBranch(this: HiveManager, cardId: string, merged: string, sender: string, card: unknown): void {
  const c = card as { branch?: unknown; reviewPassed?: { branch?: unknown } | null } | null;
  if (!c || typeof c.branch !== 'string' || c.branch === merged) return;
  const roster = Object.values(this.registry().agents);
  const prefixes = new Set([senderWorkerName(sender), ...roster.filter((a) => a.id === sender).map((a) => String(a.name ?? '').toLowerCase())]);
  const own = (b: string) => prefixes.has(b.split('/')[0].toLowerCase());
  if (!own(merged) || own(c.branch)) return;
  const patch: Record<string, unknown> = { branch: merged };
  const passed = c.reviewPassed;
  if (passed && typeof passed.branch === 'string' && passed.branch !== merged) patch.reviewPassed = undefined;
  this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>);
  // The new branch may be a rebase of the judged one: judge the PASS at its tip, which carries it or voids it.
  const moved = ((this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === cardId);
  if (moved && visualVerdictOf(moved)) this.visualPassAtHead(moved);
  this.appendLog({ kind: 'card-branch-followed-done', cardId, from: c.branch, to: merged, sender, clearedReviewPassed: 'reviewPassed' in patch });
}



/** A PokeCamp done records the branch it resolved on its card (`resolvedBranch`), but only when that branch is one the
 *  card declares in a typed field. A branch read from the done's prose is never recorded, so a later close cannot
 *  merge it (card 1902). */
export function recordResolvedCampBranch(this: HiveManager, result: { branch: string; target: string; cardId?: string }, sender: string, msg: HiveMessage, tasks: readonly unknown[], wakeCards: readonly string[]): void {
  if (!result.cardId || !result.branch || result.branch === result.target || result.target !== targetBranch('Camp', this.ffRepoDeps().bases)) return;
  const card = resolveDoneCardCached(sender, msg, tasks, wakeCards).card;
  // Card 5582: a replayed done on a card that is not open (done, closed, declined, failed, unknown) changes nothing.
  if (!['todo', 'doing', 'blocked'].includes((card as { status?: unknown } | null)?.status as string)) return;
  this.followDoneBranch(result.cardId, result.branch, sender, card);
  if (!typedCardBranches(card).includes(result.branch)) return;
  this.patchTask(result.cardId, { resolvedBranch: result.branch } as Partial<Omit<HiveTask, 'id'>>);
}



/** A worker's done message naming a GT or HoHo branch head is fast-forward merged
 *  into that repo's main tree if all 3 gates hold, or declined and mailed back to the
 *  worker with what to do for the gate that declined it. */
export function autoFfMergeOnDone(this: HiveManager, sender: string, msg: HiveMessage, tasksOverride?: readonly unknown[], closing = false, evidence?: CampSuiteEvidence, rebased = false): string | QueuedCampSuite | undefined {
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod) return;
  const godId = reg.godId ?? 'god';
  const isBossTarget = isBossMailTarget(msg.to, godId);
  if (!isBossTarget || msg.act !== 'done') return;

  if (!tasksOverride) this.openLedgerBatch();
  const tasks = tasksOverride ?? this.ledgerBatch?.tasks ?? [];

  const roster = mergeRoster(this.registry().agents);
  const dryRun = !!this.mergeReviewer;
  // A routed done's evaluation already ran in the merge child (ffMergeGate); a close evaluates here.
  const preset = !tasksOverride && !closing ? this.presetFfResult : null;
  this.presetFfResult = null;
  const result = preset ? preset.result : handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, closing, evidence, dryRun, undefined, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
  if (!result) return;
  if (!closing) this.recordResolvedCampBranch(result, sender, msg, tasks, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
  // Cards 4161/loaqco: a fix-forward branch becomes the card's branch, merged, held or queued, so every later gate and the close pick it.
  if ('fixForwardBranch' in result && result.fixForwardBranch && result.cardId) this.patchTask(result.cardId, { branch: result.fixForwardBranch } as Partial<Omit<HiveTask, 'id'>>);
  if ('visualCarried' in result && result.visualCarried && result.cardId) this.recordCarriedVisualPass(result.cardId, result.visualCarried);
  if (result.kind === 'pending-suite') {
    // A Boss close would wait behind the review in the suite queue and arrive after its rework: record it now.
    const plan = result.pendingSuite;
    if (!closing) this.lastPendingCard = result.cardId ?? null;
    if (!closing) this.lastRequeueReason = result.requeue ?? null;
    const pendingKey = `${plan.repo}\0${plan.branch}`;
    if (closing && dryRun && this.preMergeInFlight.has(pendingKey)) {
      this.appendLog({ kind: 'auto-merge-review-inflight', repo: plan.repo, branch: plan.branch, id: null, closing });
      this.preMergeCloseRequested.add(pendingKey);
      return;
    }
    return plan;
  }

  switch (result.kind) {
  case 'passed': {
    // Card 4161: a fix-forward branch becomes the card's branch, so every later gate and the close pick it.
    if (result.fixForwardBranch && result.cardId) this.patchTask(result.cardId, { branch: result.fixForwardBranch } as Partial<Omit<HiveTask, 'id'>>);
    this.lastMergeFlowStarted = true;
    if (dryRun) {
      const key = `${result.repo}\0${result.branch}`;
      if (this.preMergeInFlight.has(key)) {
        this.appendLog({ kind: 'auto-merge-review-inflight', repo: result.repo, branch: result.branch, id: result.cardId ?? null, closing });
        if (closing) this.preMergeCloseRequested.add(key);
        return;
      }
      if (closing) {
        // The Boss is closing the card: it reviewed the work itself, so this merges exactly the dry-run head.
        const closed = handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, true, evidence, false, result.head, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
        if (closed && closed.ok) { this.recordAutoMergeSuccess(sender, godId, closed, true); }
        else {
          const why = closed && 'reason' in closed ? closed.reason : 'declined';
          this.lastCloseRefusal = { reason: why };
          this.holdForBoss(sender, godId, result, 'close merge refused', `closing merge of ${result.branch} refused: ${why}`, true);
        }
        return;
      }
      this.preMergeInFlight.add(key);
      const reviewStarted = Date.now();
      this.appendLog({ kind: 'suite-started', branch: result.branch, target: result.target, job: 'merge-review', agentId: sender });
      let reviewOutcome = 'finished';
      const abandoned: ReviewStop = { value: false };
      const landed: { head?: string; suite?: SuiteRowNote } = { suite: new SuiteRowNote() };
      const job = startReviewJob(this, { sender, repo: result.repo, head: result.head, headFrom: evidence?.rebasedFrom, cardId: result.cardId, stop: abandoned, closeRequested: () => this.preMergeCloseRequested.has(key) });
      // No limit on the whole run: a gate after the review may rightly outlast the review's own limit (reviewWait bounds each step).
      const run = Promise.race([this.runPreMergeReviewAndFinish(sender, godId, msg, result, tasks, roster, closing, evidence, abandoned, landed), job.ended])
        .catch((error) => {
          // Work that was sent back, reassigned or closed has no merge left to ask anyone for.
          const dead = job.dead();
          if (dead) {
            console.error('[pre-merge review]', error);
            job.end(dead);
            return;
          }
          stopReviewGate(this, abandoned);
          abandoned.value = true;
          const failure = reviewRunFailure(abandoned, error);
          reviewOutcome = failure.outcome;
          if (failure.outcome === 'crashed') console.error('[pre-merge review]', error);
          const reason = failure.outcome === 'crashed'
            ? `The ${failure.what} for ${result.branch}: ${failure.why}`
            : `${failure.why} for ${result.branch}; it was abandoned so the suite queue can move on`;
          // A throw here would reject the chain and stall every later Camp suite.
          try { this.holdForBoss(sender, godId, result, `${failure.what}; not merged`, reason); }
          catch (holdError) { console.error('[pre-merge review] hold failed', holdError); }
        })
        .finally(() => {
          job.finish();
          this.preMergeInFlight.delete(key); this.preMergeCloseRequested.delete(key);
          this.appendLog({ kind: 'suite-finished', branch: result.branch, target: result.target, job: 'merge-review', durationMs: Date.now() - reviewStarted, outcome: job.reason ? 'abandoned' : reviewOutcome, ...(job.reason ? { reason: job.reason } : {}), ...landed.suite?.phaseFields(), agentId: sender });
          try { this.settleReviewedLanding(result, landed.head); } catch (e) { console.error('[pre-merge review] landing settle failed', e); }
        });
      // A Camp merge stays inside the suite queue: no later suite starts, or rebases onto the target, until it lands.
      // The lane comes from the repo map: a green gate's evidence carries no kind.
      if (evidence) this.holdSuiteLaneFor(result.repo === this.ffDeps().repos?.GT, run);
      return;
    }
    this.recordAutoMergeSuccess(sender, godId, result, closing);
    break;
  }
  case 'refused': {
    if (closing) this.lastCloseRefusal = { reason: result.reason };
    if (result.configError) {
      this.appendLog({
        kind: 'auto-merge-config-error',
        ok: false,
        from: sender,
        project: result.project ?? null,
        repo: result.repo,
        branch: result.branch,
        target: result.target,
        reason: result.reason,
        id: result.cardId ?? null
      });
      const branch = result.branch || `${result.cardId ?? 'the card'}'s branch`;
      this.send({
        to: godId,
        act: 'inform',
        subject: `MERGE CONFIG ERROR for ${result.cardId ?? result.branch}: ${result.project} ${/does not exist on disk/.test(result.reason) ? 'repo missing' : 'projects.json entry'}`,
        body: `${sender}'s done is fine, but nothing can merge: ${result.reason}. Fix the ${result.project} entry in ${join(this.root() ?? '', PROJECTS_FILE)}, then merge ${branch} into ${result.target} by hand.`
      }, 'harness');
      break;
    }
    if (!closing) this.revokeSizeSkip(result.cardId, 'merge-failed');
    this.appendLog({
      kind: 'auto-merge-refuse',
      ok: false,
      from: sender,
      repo: result.repo,
      branch: result.branch,
      target: result.target,
      reason: result.reason,
      id: result.cardId ?? null
    });
    if (result.movedSinceReview) {
      const card = tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined;
      // Card lo9ji7: a released card can name nobody, so the sender of the done is who reports again.
      const assignee = card ? card.assignee || sender : undefined;
      const a = assignee ? this.registry().agents[assignee] : undefined;
      const workerAvailable = !!a && a.archived !== true && this.agentOff?.(assignee as string) !== true;
      const mail = buildMovedSinceReviewMail({ result: { ...result, movedSinceReview: result.movedSinceReview }, assignee, godId, workerAvailable });
      if (!(card && workerAvailable && this.askForFreshDone(card.id, sender, mail))) this.send({ to: mail.to, act: 'inform', subject: mail.subject, body: mail.body }, 'harness');
    } else this.send({
      to: godId,
      act: 'inform',
      bossKind: 'merge-refused',
      subject: `AUTO-MERGE REFUSED ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: ${result.target} not advanced`,
      body: `${sender}'s done picked ${result.branch}, but ${result.reason}. Merge the worker's branch by hand, or ask ${sender} to name it in a fresh done.`
    }, 'harness');
    break;
  }
  case 'skipped': {
    if (!closing && result.awaitsReview && result.cardId) this.lastAwaitsReview = result.cardId;
    const approval = result.reason === APPROVAL_PENDING;
    if (approval && !closing) this.lastApprovalHeld = true;
    // Card 1485: a conflict ends a skipped small done's merge; a later landing of its head is reviewed.
    if (!closing && !approval && result.cardId && /conflict/i.test(result.reason)) this.revokeSizeSkip(result.cardId, 'merge-conflict');
    // Already integrated is a finished close; any other skip leaves the merge undone, so the close is refused.
    if (closing && !('alreadyMerged' in result && result.alreadyMerged)) this.lastCloseRefusal = { reason: result.reason, landed: 'landedUnrecorded' in result && result.landedUnrecorded === true };
    this.appendLog({
      kind: approval ? 'auto-merge-decline' : 'auto-merge-skip',
      ok: false,
      from: sender,
      repo: result.repo,
      branch: result.branch,
      target: result.target,
      reason: result.reason,
      id: result.cardId ?? null
    });
    // Card 4946: a close on unconfirmed rules is refused; only the assignee can clear them, so the worker is told too.
    if (result.ruleHold && result.cardId) tellRuleHold(this, sender, result.cardId, result.ruleHold, result.reason);
    // Only the sender can move the commits to their own branch, so the skip goes back to them, never to the Boss.
    if (result.notOwner) this.send({ to: sender, act: 'inform', subject: `Not merged on ${result.cardId}: branch is another worker's`, body: result.reason }, 'harness');
    // A tree kept at merge time because this card was still open goes once the card closes.
    if (closing && 'alreadyMerged' in result && result.alreadyMerged && result.head) this.lastCloseMerged = { sha: result.head };
    if (closing && result.alreadyMerged && result.worktree && result.head) {
      this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, source: result.source, review: false, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
    }
    // An accepted card whose reviewed head is already on the target is finished: it closes here, so a replay at the next Camp start has nothing to reopen.
    // Card 5582: followDoneBranch cleared the accept when worker B's branch differs from the accepted A's, so the tip check
    // also reads the accept the card held before this done, when its head is the merged head or an ancestor of it.
    const heldAccept = result.cardId ? (tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined)?.reviewPassed : undefined;
    const heldCard = result.cardId ? (tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined) : undefined;
    let guardErrored = false;
    const skip: GuardSkip = (op, branch, detail) => { guardErrored = true; this.appendLog({ kind: 'accept-close-skipped-git-error', ok: false, cardId: result.cardId ?? null, op, branch, repo: result.repo, head: result.head, detail }); };
    const openStatus = ['todo', 'doing', 'blocked'].includes(heldCard?.status as string);
    const acceptCovered = !closing && openStatus && 'alreadyMerged' in result && !!result.alreadyMerged && !!heldAccept && !!result.head && acceptedHeadOnMerged(heldAccept as { repo?: string; head?: string; target?: string; branch?: string }, result.repo, result.head, result.target, skip)
      && tipOnMerged(result.repo, heldAccept.branch, result.head, skip) && tipOnMerged(result.repo, typeof heldCard?.branch === 'string' ? heldCard.branch : undefined, result.head, skip);
    // Card 919: an accept whose head was rebased away is no ancestor of the tip, but when the branch it covers is itself
    // already on the target nothing is left to merge or review: the accept closes the card instead of looping.
    const acceptOnIntegratedBranch = !acceptCovered && !closing && openStatus && 'alreadyMerged' in result && !!result.alreadyMerged && !!heldAccept && !!result.head
      && !!heldAccept.branch && heldAccept.branch === result.branch && (!heldAccept.target || heldAccept.target === result.target)
      && tipOnMerged(result.repo, result.branch, result.head);
    // A git error on an accept for another worker's branch leaves it unverifiable: drop it, so the done goes to a fresh review (the loop limit bounds it).
    if (guardErrored && result.cardId && !closing && openStatus) {
      if (heldAccept && heldAccept.branch !== result.branch) this.patchTask(result.cardId, { reviewPassed: undefined });
      this.openReviewCard(result.cardId, { head: result.head });
    }
    if (!closing && 'alreadyMerged' in result && result.alreadyMerged && result.cardId && result.head && openStatus && (acceptCovered || acceptOnIntegratedBranch || (!guardErrored && this.reviewerPassedAtTip(result.cardId)))) {
      this.replayedReviewDones.delete(result.cardId);
      this.markCardMerged(result.cardId, result.head, result.target, result.source);
      this.closeReplayedReviewDone(result.cardId, result.head, result.target, true, undefined, acceptCovered || acceptOnIntegratedBranch ? heldAccept : undefined);
    }
    if (approval) {
      const card = tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined;
      const measured = 'promptDelta' in result && typeof result.promptDelta === 'number' ? result.promptDelta : 0;
      // The merge re-derived the tokens at the head it held (card 2200): the card carries what that head costs.
      if (card && 'tokens' in result && result.tokens) this.patchTask(card.id, { tokens: result.tokens } as Partial<Omit<HiveTask, 'id'>>, { deferHandoff: true });
      if (card && card.approvalRequired !== true && (measured > 0 || declaresNetHigher(card as unknown as Record<string, unknown>))) {
        this.patchTask(card.id, { approvalRequired: true, netHigherHeld: true });
      }
      // The done is in and only Lime's look is left: a Boss review wait takes the card out of the worker's open cards, so no restart or nudge lands on it (an answer or a rework ends the wait).
      // A gate hold names no head or worktree: the Boss checks the branch tip this done was measured at. With no tree
      // known the repo stands in for the merge, and the mail names no worktree.
      const worktree = (card?.testsReady as { worktree?: string } | undefined)?.worktree ?? (card?.reviewPassed as { worktree?: string } | undefined)?.worktree
        ?? workerTreeOf(result.repo, result.branch, doneMessageText(msg)) ?? result.repo;
      const held = { repo: result.repo, worktree, branch: result.branch, target: result.target, head: result.head ?? resolveBranchTipSha(result.repo, result.branch) ?? undefined };
      const measuredText = measured > 0 ? ` Measured prompt and tool-description text delta against the merge base: +${measured} characters on every turn that carries it.` : '';
      // A cardId the harness stamped reports how it was bound, not "typed".
      const bound = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
      const binding = describeDoneBinding(bound.card && bound.via === 'typed' && msg.cardBoundBy ? { card: bound.card, via: msg.cardBoundBy } : bound);
      const note = `Auto-merge held for ${result.branch} on ${binding}: ${APPROVAL_PENDING}.${measuredText} ${approvalHoldInstruction(card ?? {})}${approvalNewCommitsNote(card, result.repo, result.target, `refs/heads/${result.branch}`)}`;
      // Before the hand-off: an approval mail sent for this done carries this line with it.
      msg.heldNote = note;
      if (card && card.status !== 'done') {
        const reason = `the done on ${card.id} needs Lime's approval before merge (${measured > 0 ? 'measured prompt growth' : declaresNetHigher(card as unknown as Record<string, unknown>) ? 'net-higher tokens' : 'the card is set to wait for Lime\'s look'})`;
        // A card already in a review wait is not routed again, but the Boss is still owed this hold.
        if (this.validReviewWait(card)) this.handApprovalToBoss(card.id, { reason, source: held, owed: true, measured });
        else this.routeReviewWait(card.id, { cause: 'net-higher-hold', source: held, measured, reason });
      }
      return note;
    }
    if ('partialHold' in result && result.partialHold) {
      const q = 'decisionQuestion' in result && typeof result.decisionQuestion === 'string' && result.decisionQuestion
        ? ` Decision needed: ${result.decisionQuestion}`
        : '';
      this.send({
        to: godId,
        act: 'inform',
        bossKind: 'merge-refused',
        subject: `AUTO-MERGE HELD ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: Boss decision needed`,
        body: `${sender}'s done on ${result.branch} was not merged into ${result.target}: ${result.reason}.${q} Decide whether to merge this slice or send the card back for the rest.`
      }, 'harness');
    } else if ('visualVerdictMissing' in result && result.visualVerdictMissing) {
      // Card 650: only the worker can capture a still and get Snivy's verdict, so the instruction goes back on its card.
      const card = result.cardId ? ((this.readLedger() ?? tasks) as HiveTask[]).find((t) => !!t && t.id === result.cardId) : undefined;
      const subject = `AUTO-MERGE HELD ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: no visual PASS at this head`;
      if (!(card && cardOwner(card) === sender && this.cardMove(card.id, `${subject}: ${result.reason}`))) {
        this.send({ to: sender, act: 'inform', subject, body: result.reason }, 'harness');
      }
    } else if ('reviewGate' in result && result.reviewGate) {
      this.send({
        to: godId,
        act: 'inform',
        subject: `AUTO-MERGE HELD ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: review pending`,
        body: `${sender}'s done on ${result.branch} was not merged into ${result.target}: ${result.reason}. Merge it after the review (ask_lime on_approve or a Boss merge).`
      }, 'harness');
    } else if (closing && !('alreadyMerged' in result && result.alreadyMerged)) {
      this.send({
        to: godId,
        act: 'inform',
        subject: `AUTO-MERGE AT CLOSE skipped ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: ${result.target} not advanced`,
        body: `Closing ${result.cardId ?? 'the card'} did not merge ${result.branch} into ${result.target}: ${result.reason}. The card is done with that work unmerged: merge it by hand, or reopen the card.`
      }, 'harness');
    }
    break;
  }
  case 'declined': {
    this.appendLog({
      kind: 'auto-merge-decline',
      ok: false,
      from: sender,
      repo: result.repo,
      branch: result.branch,
      target: result.target,
      reason: result.reason,
      id: result.cardId ?? null
    });
    // Card 734: only uncommitted edits in the main tree are in the way of an accepted head, so the card keeps its done.
    if (!closing && this.waitForCleanTree(result)) break;
    // Card 1485: a declined merge ends a skipped small done's skip; a later landing of its head is reviewed.
    if (!closing) this.revokeSizeSkip(result.cardId, /conflict/i.test(result.reason) ? 'merge-conflict' : result.cause === 'camp-suite' || result.cause === 'tests' ? 'gate-red' : 'merge-failed');
    // An accepted done declined on its test line would only be declined again: resumeReviewWaits does not replay it at this head.
    if (!closing && result.cause === 'tests' && result.cardId) {
      const accepted = (tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined)?.reviewPassed;
      if (accepted) this.patchTask(result.cardId, { replayDecline: { head: accepted.head, reason: result.reason } });
    }
    // Done means merged: a close whose merge declined reopens the card for its worker, but only for a decline the
    // worker can act on (rebase, conflict, tests on the branch). Anything else holds for the Boss with the reason.
    // An idle worker's diverged branch is rebased and the close retried once (card 1889); a worker on another card keeps the decline.
    if (closing && !rebased && result.cause === 'diverged' && result.cardId && !this.busyCardOf(sender, result.cardId, (this.readLedger() ?? tasks) as HiveTask[])) {
      const rb = rebaseIdleWorkerBranch(result.repo, result.target, result.branch, this.ffMergeDeps?.git);
      this.appendLog({ kind: 'close-rebase', id: result.cardId, agentId: sender, branch: result.branch, ok: rb.ok, ...(rb.ok ? {} : { reason: rb.reason }) });
      if (rb.ok) {
        this.lastCloseDecline = null;
        this.lastCloseRefusal = null;
        return this.autoFfMergeOnDone(sender, msg, tasksOverride, closing, evidence, true);
      }
    }
    if (!closing && evidence && (result.cause === 'camp-suite' || result.cause === 'diverged') && this.returnDeclinedToPool(result, sender)) {
      return `${declineMail(result).body}\nThe card is back in the pool with the reason recorded; ${sender} was not mailed.`;
    }
    const recorded = (result.cause === 'camp-suite' || result.cause === 'diverged') && this.recordSuiteDecline(result, sender);
    if (closing) {
      // A Boss close never reopens the card or mails its worker: the decline holds the card for the Boss with the reason (card 1962).
      this.lastCloseDecline = { id: result.cardId, reason: result.reason, cause: result.cause, outcome: result };
      this.send({
        to: godId,
        act: 'inform',
        subject: `AUTO-MERGE AT CLOSE declined ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: ${result.target} not advanced`,
        body: `Closing ${result.cardId ?? 'the card'} re-ran the merge gates on ${result.branch}, which could not be fast-forward merged into ${result.target}: ${result.reason}. ${result.cause === 'diverged' ? `Only ${sender} can resolve this: patch the card back to todo for ${sender} to rebase the branch onto ${result.target} (they were not mailed)` : result.cause === 'dirty' && resolveRepoKind((tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) ?? null) as Record<string, unknown> | null, msg.body) === 'Camp' ? `The card stays open. If a reviewer accepted this head, Camp merges it once those files are clean; ${sender} was not mailed` : `Merge it by hand; ${sender} was not mailed`}.`
      }, 'harness');
      return;
    }
    if (result.cause === 'camp-suite') {
      const detail = recorded && result.head ? suiteDeclineDetail(result.head, result.failing ?? []) : '';
      const moved = this.declineToCard(result, sender, detail);
      return recorded && moved ? `${declineMail(result).body}\nThe card is back to todo with the failing tests recorded; fix them and send a fresh done.` : declineMail(result).body;
    }
    this.declineToCard(result, sender, '');
    break;
  }
  default: {
    // A new outcome kind fails to compile here until it has a case.
    const unhandled: never = result;
    this.appendLog({ kind: 'auto-merge-unknown-outcome', ok: false, from: sender, outcome: unhandled });
  }
  }
}



/** The branch's state in the repo that judged it: its head sha, gone (the ref is deleted), or unreadable (the repo or
 *  git cannot say). Exit 1 from show-ref is the one answer that means gone; any other failure is unreadable. */
export function suiteDeclineBranchHead(this: HiveManager, repo: string, branch: string): BranchHeadRead {
  const ref = `refs/heads/${branch}`;
  const head = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8' });
  if (head.error) return { state: 'unreadable' };
  if (head.status === 0 && head.stdout.trim()) return { state: 'head', sha: head.stdout.trim() };
  const exists = spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', ref], { encoding: 'utf8' });
  return exists.status === 1 ? { state: 'gone' } : { state: 'unreadable' };
}



/** The full suite named failing tests on a branch head: keep that on the card (typed, not only a log row) and send the
 *  card back to its worker, so a mergeable-looking done never reaches the Boss. Returns whether it was recorded. */
/** Card 2478: a declined done goes back on its card (todo, the decline in the notes, a fresh session); with no card
 *  of the worker's there is no work to hand back, so the worker hears it as an inform. Not a send-back: no count. */
export function declineToCard(this: HiveManager, result: Parameters<typeof declineMail>[0] & { failing?: readonly string[]; redOnTarget?: readonly string[] }, worker: string, detail: string): boolean {
  const mail = declineMail(result);
  if (result.cardId) this.fileKnownRedFixCard(result.cardId, result.redOnTarget ?? [], result as { repo?: string; target?: string });
  const card = result.cardId ? ((this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === result.cardId) : undefined;
  if (card && this.askForFreshDone(card.id, worker, { subject: mail.subject, body: `${mail.body}${detail}`, keepRebase: true })) return true;
  this.send({ to: worker, act: 'inform', subject: mail.subject, body: `${mail.body}${detail}` }, 'harness');
  return false;
}



export function recordSuiteDecline(this: HiveManager, result: { repo: string; branch: string; reason: string; cardId?: string; head?: string; failing?: readonly string[]; cause?: string }, worker: string): boolean {
  const failing = (result.failing ?? []).filter((f) => f.length > 0);
  // A failed gate rebase names no tests; recording its head still refuses a done that resends the same tip.
  if (!result.cardId || !result.head || (failing.length === 0 && result.cause !== 'diverged')) return false;
  const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === result.cardId);
  if (!card || cardOwner(card) !== worker) return false;
  const suiteDecline = { repo: result.repo, branch: result.branch, head: result.head, failing, reason: result.reason, at: new Date().toISOString() };
  const note = failing.length ? `suite declined ${result.head.slice(0, 8)}: ${failing.join('; ')}` : `gate could not land ${result.head.slice(0, 8)}: ${result.reason}`;
  const rawNotes = (card as unknown as { notes?: unknown }).notes;
  const patch = { suiteDecline, queueDecline: queueDeclineRecord(card.queueDecline, result.branch, result.head, Date.now(), worker), notes: joinNote(rawNotes, note) ?? rawNotes };
  if (!this.patchTask(card.id, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
  this.appendLog({ kind: 'suite-decline-recorded', id: card.id, branch: result.branch, head: result.head, failing });
  return true;
}



/** Rewrites a card's merge-wait note (MERGE_WAIT_NOTE, or the older phrase) to "merged <sha> into <target>" once the
 *  harness has fast-forwarded its branch, so the card stops counting as merge backlog. */
/** Card 3961, part 1: a merge ask (approveAction with its humanQA entry) on a head whose merge review is not clean
 *  is taken out of the patch and kept as card.heldAsk, so it never reaches ASK ME before the review. True when held. */
export function holdMergeAskForReview(this: HiveManager, patch: Record<string, unknown>, before: HiveTask | undefined): boolean {
  const reviewer = this.mergeReviewer;
  const action = patch.approveAction as ApproveAction | undefined;
  if (!reviewer || !action || typeof action !== 'object' || !Array.isArray(patch.humanQA) || !patch.humanQA.length) return false;
  const state = reviewer.reviewStatus(action.repo, action.head).state;
  if (state === 'clean' || state === 'unavailable') {
    // The new ask replaces one still held, which would otherwise be released over it.
    if (before?.heldAsk) patch.heldAsk = undefined;
    return false;
  }
  const entry = patch.humanQA[patch.humanQA.length - 1] as HumanQA;
  patch.humanQA = before?.humanQA;
  patch.approveAction = before?.approveAction;
  patch.heldAsk = { entry, action, since: new Date().toISOString(), ...(before ? { sentBackMark: sendBackMark(before) } : {}) };
  if (patch.status === 'blocked' && before?.status !== 'blocked') delete patch.status;
  this.appendLog({ kind: 'merge-ask-held', id: before?.id ?? null, branch: action.branch, head: action.head, review: state });
  return true;
}



/** Moves a held merge ask on: re-pins it to the branch tip (a fix moved it), starts the tip's review when none ran,
 *  sends the card back on blocking findings, and puts the ask on ASK ME once the tip's review is clean. */
export async function driveHeldAsk(this: HiveManager, cardId: string): Promise<void> {
  const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === cardId);
  const held = card?.heldAsk;
  if (!card || !held || card.status === 'done') return;
  if (card.playerTextHold || card.writingLoadHold) return;
  if (dropDeclinedHeldAsk(this, card)) return;
  const action = held.action;
  const tip = branchTipOf(action.worktree, action.branch) || action.head;
  const dead = (mark: string | undefined): boolean => dropSentBackWork(this, 'held-ask', { cardId, head: tip, dir: action.worktree, mark });
  if (dead(held.sentBackMark)) return;
  const queuedMark = sendBackMark(card);
  // Writes onto the card's held ask as it stands now: `held` goes stale with the first write.
  const markHeld = (change: Partial<NonNullable<HiveTask['heldAsk']>>): void => {
    const now = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === cardId);
    if (now?.heldAsk) this.patchTask(cardId, { heldAsk: { ...now.heldAsk, ...change } } as Partial<Omit<HiveTask, 'id'>>);
  };
  const reviewer = this.mergeReviewer;
  const status = reviewer ? storedReview(this, cardId, reviewer, action.repo, tip) : { state: 'unavailable' as const };
  if (status.state === 'clean' || status.state === 'unavailable') { this.releaseHeldAsk(card, tip); return; }
  // The fix landed, so the round is over: an unclaimed card waits on this head's review, not on a worker.
  if (held.fixing && !card.assignee && tip !== held.blockedHead) {
    markHeld({ fixing: undefined });
  }
  const boss = this.registry().godId ?? 'god';
  const tell = (subject: string, body: string): void => { this.routeMessage(this.normalize({ to: boss, act: 'inform', subject, body, digest: true }, 'harness')); };
  if (status.state === 'blocking') {
    if (held.blockedHead === tip) return;
    const worker = cardOwner(card);
    // The send-back below makes a reviewed card's ask wait for an accept too (awaitsAccept).
    const sentBack = { ...card, sendBacks: (card.sendBacks ?? 0) + 1, sentBackHead: { head: tip, noCodeChange: status.noCodeChange } } as HiveTask;
    const accept = this.reviewFlowOn() && !smallCardSkipsReview(sentBack);
    const goesUp = accept ? 'once a reviewer accepts the fixed head and its merge review is clean' : "once the fixed head's review is clean";
    const body = `The merge ask for ${action.branch} is held off ASK ME: the merge review of ${tip.slice(0, 8)} found blocking issue(s). Fix them on the branch; the ask goes to Lime, pinned to the fixed head, ${goesUp}:\n${status.blocking.join('\n')}`;
    const mailed = card.bossExceptions?.length ?? 0;
    const out = this.applyRework('harness', { id: 'merge-review', from: 'harness', to: worker, act: 'request', subject: `Rework ${card.id}: blocking merge review findings`, body, rework: card.id, reworkHead: tip, escalate: false, ...(status.noCodeChange ? { noCodeChange: true } : {}), timestamp: new Date().toISOString() } as unknown as HiveMessage);
    markHeld({ blockedHead: tip });
    this.appendLog({ kind: 'merge-ask-held-blocked', id: cardId, branch: action.branch, head: tip, findings: status.blocking.length, reworked: out.ok });
    if (out.ok) tell(`Merge ask held: ${cardId}`, `Your merge ask for ${action.branch} is held off ASK ME: the merge review of ${tip.slice(0, 8)} has ${status.blocking.length} blocking finding(s), and the card went back to ${worker || 'the pool'}. It goes up by itself ${goesUp}.`);
    else this.mailRefusedSendBack(cardId, mailed, tip, status.blocking, out.reason);
    return;
  }
  // A failed run is retried once per head; a second failure sends the ask to Lime unreviewed.
  if (status.state === 'failed') {
    if (held.failedHead === tip) {
      if (!this.heldAskRuns.has(cardId)) this.releaseHeldAsk(card, tip);
      return;
    }
    markHeld({ failedHead: tip });
    tell(`Merge ask held: ${cardId}`, `Your merge ask for ${action.branch} is held: the merge review of ${tip.slice(0, 8)} failed to run. It is retried once, then the ask goes to Lime.`);
  }
  if (!reviewer || this.heldAskRuns.has(cardId) || this.heldOff(card)) return;
  this.heldAskRuns.add(cardId);
  try {
    const rev = await reviewer.reviewBranch({ repo: action.repo, branch: action.branch, head: tip, base: action.target, card: reviewCardBrief(card, visualApprovalCovers(card as unknown as Record<string, unknown> | undefined, action.repo, action.target, tip)), cardId, writing: writingReviewInput(card) });
    // Card 827: wording the card did not ask for gets its own ask; the merge ask stays held until Lime keeps or cuts it.
    if (this.holdPlayerText(cardOwner(card), this.registry().godId ?? 'god', undefined, { branch: action.branch, cardId }, tip, rev)) return;
  } catch { /* the status read below decides */ } finally {
    this.heldAskRuns.delete(cardId);
  }
  if (dead(queuedMark)) return;
  const after = reviewer.reviewStatus(action.repo, tip).state;
  // An infra result is no verdict and would run again at once, without end; the next sweep retries it.
  if (after !== 'none' && after !== 'pending' && after !== 'infra') await this.driveHeldAsk(cardId);
}



/** The Boss asks to merge the very head the card was sent back at: there is no newer head to wait for, and Camp can
 *  refuse the done that would end the wait, so the ask takes the card from the worker. */
function bossAsksSentBackHead(hive: HiveManager, card: HiveTask, tip: string): boolean {
  const held = card.heldAsk!;
  return hive.isBossLaneActor(held.entry.askedBy) && tip.toLowerCase().startsWith(held.action.head.toLowerCase())
    && coversSentBack(hive, card, tip, held.action.worktree);
}

/** The held ask goes on ASK ME, pinned to `tip`: the reply line names the head Lime approves. */
export function releaseHeldAsk(this: HiveManager, card: HiveTask, tip: string): void {
  const held = card.heldAsk;
  if (!held) return;
  // The ask would count as the card's hand-off and take it from the worker on it; their done releases it at the new head.
  if (card.assignee && (holdsWorker(card) || poolClaimsOf([card]).size) && !bossAsksSentBackHead(this, card, tip)) return;
  if (!bossAsksSentBackHead(this, card, tip) && awaitsAccept(this, card, tip)) return;
  let q = held.entry.q;
  const action = { ...held.action };
  if (!tip.toLowerCase().startsWith(action.head.toLowerCase())) {
    q = q.split(approveReplyLineFor(action)).join(approveReplyLineFor({ ...action, head: tip }));
    action.head = tip;
  }
  if (settleHeldAsk(this, card, { ...action, q })) return;
  const now = new Date().toISOString();
  const entry = { ...held.entry, q, askedAt: now };
  const prior = Array.isArray(card.humanQA) ? card.humanQA : [];
  this.patchTask(card.id, { humanQA: [...prior, entry], approveAction: { ...action, q, askedAt: now, infraHold: undefined }, heldAsk: undefined } as Partial<Omit<HiveTask, 'id'>>);
  this.appendLog({ kind: 'merge-ask-released', id: card.id, branch: action.branch, head: tip, heldSince: held.since });
}



/** Router backstop: held asks move on when their branch moved or a review ended while nothing was waiting. */
export async function sweepHeldAsks(this: HiveManager, minGapMs = HELD_ASK_SWEEP_MS): Promise<void> {
  const now = Date.now();
  if (now - this.heldAskSweptAt < minGapMs) return;
  this.heldAskSweptAt = now;
  const ids = ((this.readLedger() ?? []) as HiveTask[]).filter((t) => t?.heldAsk && t.status !== 'done').map((t) => t.id);
  for (const id of ids) void this.driveHeldAsk(id).catch(() => undefined);
}



/** Card 3961: a merge that landed a later head than the one Lime approved went in on her carried approval; the
 *  merge log and the card say so, so nobody reads the missing second ask as a skipped one. */
export function noteCarriedApproval(this: HiveManager, cardId: string, head: string, branch: string, target: string): void {
  const card = ((this.tasks() as { tasks?: HiveTask[] }).tasks ?? []).find((t) => t?.id === cardId);
  const a = (card as { limeApproval?: { head?: unknown } } | undefined)?.limeApproval;
  const approved = typeof a?.head === 'string' ? a.head : '';
  if (!approved || head.toLowerCase().startsWith(approved.toLowerCase())) return;
  this.appendLog({ kind: 'lime-approval-carried', id: cardId, approvedHead: approved, head, branch, target });
  const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: this.readLedger() ?? [], now: new Date().toISOString(), body: { id: cardId, notesAppend: `merged ${head.slice(0, 8)} on Lime's approval of ${approved.slice(0, 8)}, carried to the later head (card 3961: no new ask)` } });
  if (plan.ok && plan.kind === 'patch') this.patchTask(cardId, plan.patch as Partial<Omit<HiveTask, 'id'>>);
}



export function markCardMerged(this: HiveManager, cardId: string, head: string, target: string, source?: string): void {
  const card = ((this.tasks() as { tasks?: HiveTask[] }).tasks ?? []).find((t) => t?.id === cardId) as (HiveTask & { notes?: unknown }) | undefined;
  // Any status: a card whose latest note still says it waits on the Boss must not keep that note once its branch is in the target.
  if (!card) return;
  this.clearSuiteRuns(cardId);
  this.replayConcluded(cardId);
  // The open review records the merge, so a merged card waiting for its close is not merge backlog; a fresh done replaces it.
  if (inReview(card)) this.patchTask(cardId, { review: { ...card.review!, merged: { head, target, ...(source ? { source } : {}) } } });
  const isList = Array.isArray(card.notes);
  const prior = typeof card.notes === 'string' ? card.notes : isList ? (card.notes as string[]).join('\n') : '';
  const waiting = MERGE_WAIT_LINE;
  if (!waiting.test(prior)) return;
  const merged = `merged ${head.slice(0, 8)} into ${target}`;
  // A send-back-cap hold line records a hold, not a wait for this merge: it never reads "merged" while the card waits for the Boss.
  const lines = prior.split('\n').map((line) => (waiting.test(line) && !HELD_AFTER_SEND_BACKS.test(line) ? line.replace(waiting, merged) : line));
  if (lines.every((line, i) => line === prior.split('\n')[i])) return;
  // A list of notes stays a list: one entry per line it had (an entry with embedded newlines is split, content kept).
  const notes = isList ? lines : lines.join('\n');
  this.patchTask(cardId, { notes } as Partial<Omit<HiveTask, 'id'>>);
}



/** Uncommitted and untracked files in the worktrees a worker's card lives in: its repo clone
 *  and the testsReady worktree. Ignored files do not count; unreadable folders count as clean. */
export function dirtyCardFiles(this: HiveManager, sender: string, card: Record<string, unknown>): string[] {
  const dirs = new Set<string>();
  const ready = card.testsReady as { worktree?: unknown } | undefined;
  if (typeof ready?.worktree === 'string' && ready.worktree) dirs.add(ready.worktree);
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  const root = this.root();
  if (project && typeof card.id === 'string' && root) {
    const r = cardRepoEntry(root, project, card.fence);
    if (r.ok && r.entry.repo) dirs.add(join(hiveScratchRoot(), sender, cloneFolder(r.entry.repo, card.id)));
  }
  const out: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const g = spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' });
    if (g.status !== 0) continue;
    for (const line of g.stdout.split('\n').filter(Boolean)) out.push(line.slice(3));
  }
  return out;
}



/** Card 2762: the base check runner and its deadline; tests inject both. */
export function setRedOnBaseDeps(this: HiveManager, deps: Partial<{ run: (worktree: string, head: string, cardId?: string) => Promise<RedOnBaseResult | null>; deadlineMs: number }>): void {
  this.redOnBaseDeps = { ...this.redOnBaseDeps, ...deps };
}



/** Card 2033: a worker's testsReady runs the branch's new tests against the merge base off the patch path. Green reopens the tests step with the reason; red or an unrunnable check changes nothing. */
export function checkRedOnBase(this: HiveManager, sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>): void {
  this.redOnBasePending.set(cardId, sender);
  this.patchTask(cardId, { baseCheck: baseCheckWait(sender, new Date().toISOString()) });
  // A done already held on this card is replayed by the check itself, so its worker is finished and needs no notice.
  if (!this.pieceHeldDones.has(cardId) && !this.heldDones.has(cardId)) {
    this.send({ to: sender, act: 'inform', subject: `Base check running on ${cardId}; a fresh session follows`, body: baseCheckNotice(cardId) }, 'harness');
  }
  // Card 2762: a check that never settles ends at a deadline as an unrunnable check, and the worker is told.
  const deadlineMs = this.redOnBaseDeps.deadlineMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), deadlineMs); timer.unref?.(); });
  const check = Promise.race([this.redOnBaseDeps.run(ready.worktree, ready.head, cardId, ready.kind), deadline]).finally(() => clearTimeout(timer));
  const run = check.then(async (outcome) => {
    const timedOut = outcome === 'timeout';
    const verdict = timedOut ? null : outcome;
    if (timedOut) {
      this.appendLog({ kind: 'red-on-base-timeout', id: cardId, from: sender, head: ready.head, deadlineMs });
      this.send({ to: sender, act: 'inform', subject: `testsReady base check timed out on ${cardId}`, body: `The base check for head ${ready.head.slice(0, 9)} did not finish within ${Math.round(deadlineMs / 60000)} min, so it was ended and changes nothing: your testsReady stands and the card goes on. Send your done again if it was held.` }, 'harness');
    }
    this.endBaseCheck(cardId);
    const held = this.takeHeldDones(cardId);
    const ledger = this.readLedger();
    if (!ledger) { this.replayHeldDones(held, cardId, null, ready.head); return; }
    const card = (ledger as HiveTask[]).find((t) => t?.id === cardId);
    const reopen = card ? redOnBaseReopen(card, ready.head, verdict, campToolEngine(this.registry().agents[sender]?.provider)) : null;
    if (reopen) {
      // A green verdict refused this testsReady: its held dones are dropped whether or not the reopen lands.
      const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: reopen.body });
      if (plan.ok && plan.kind === 'patch' && this.patchTask(plan.id, plan.patch as Partial<Omit<HiveTask, 'id'>>)) {
        this.send({ to: sender, act: 'inform', subject: reopen.subject, body: reopen.reason }, 'harness');
        // The testsReady sender just heard; any other held sender (the new owner after a reassignment) hears its done was dropped.
        this.dropHeldDones(held.filter((h) => h.from !== sender), cardId, reopen.dropReason);
      } else {
        this.dropHeldDones(held, cardId, reopen.dropReason);
      }
      return;
    }
    // The checkpoint (fresh implement session) starts only on a testsReady that survived the base check and is still the card's.
    const live = card?.status !== 'done' && (card?.testsReady as { head?: unknown } | undefined)?.head === ready.head;
    // Card task-20261228191334-819: a confirmed test-fix has no implement step, so it settles here (only this run knows the verdict) with no restart.
    if (live && card && card.assignee === sender && testFixConfirmed(card, ready.head, verdict)) {
      this.settleTestsCheckpoint(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} is a confirmed test-fix (the old test fails on the merge base, only tests changed); no implement session. The card goes to review on the worker's done.`, 'test-fix', ready.head);
      this.appendLog({ kind: 'tests-checkpoint', phase: 'test-fix', agentId: sender, cardId, branch: ready.branch, head: ready.head });
      // A held done means the worker already finished: replaying it is the whole answer.
      if (!held.some((h) => h.from === sender)) this.send({ to: sender, act: 'inform', subject: `${cardId}: no restart, continue the card`, body: TEST_FIX_CONTINUE, requires_reply: false }, 'harness');
      this.replayHeldDones(held, cardId, card, ready.head);
      return;
    }
    // Card 2476: a checkpoint that restarted the worker to implement leaves no done to review; replaying one would put the card in review mid-restart.
    if (live && await this.notifyTestsReady(sender, cardId, ready)) {
      for (const h of held) this.appendLog({ kind: 'held-done-dropped-for-implement', id: cardId, from: h.from, file: h.archived });
      return;
    }
    this.replayHeldDones(held, cardId, card, ready.head);
  }).catch(async (e) => {
    this.endBaseCheck(cardId);
    const held = this.takeHeldDones(cardId);
    console.error('[red-on-base] check failed:', e);
    const ledger = this.readLedger();
    const card = ledger ? (ledger as HiveTask[]).find((t) => t?.id === cardId) : null;
    // Unrunnable, like a null verdict: start the checkpoint, or a done at the tests head waits on a settle that never comes.
    // Card 2476: as on the verdict path, a checkpoint that restarted the worker to implement drops the held dones.
    if (card && card.status !== 'done' && (card.testsReady as { head?: unknown } | undefined)?.head === ready.head && await this.notifyTestsReady(sender, cardId, ready)) {
      for (const h of held) this.appendLog({ kind: 'held-done-dropped-for-implement', id: cardId, from: h.from, file: h.archived });
      return;
    }
    this.replayHeldDones(held, cardId, card, ready.head);
  });
  this.redOnBaseRuns.add(run);
  // Only a testsReady that asks for an implement session has a session to keep for the checkpoint.
  const session = ready.then === 'implement' ? { agentId: sender } : null;
  if (session) this.baseCheckSessions.add(session);
  void run.finally(() => {
    this.redOnBaseRuns.delete(run);
    if (session) this.baseCheckSessions.delete(session);
  });
}
