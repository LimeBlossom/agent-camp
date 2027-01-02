// HiveManager: reviewer routing and close-out review.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { ROUTE_PENDING } from '../shared/reviewWait';
import { type LandOutcome, landNote } from './mergeLandPush';
import { campCardBarError, harmFieldsOf } from '../shared/campCardBar';
import { answeredParker, cardOwner, replayAuthor } from '../shared/settleHandoff';
import { staleReplayOf } from './deadDone';
import { resolvedVerdict } from './mergeReview';
import { claudeAnswer, claudeAnsweredSendBack, claudeMovedSinceSendBack, coversSentBack, dropSentBackWork, sendBackMark, sentBackFindings } from './sentBackWork';
import { evidenceSupplied } from './limeFailedAsk';
import { acceptMergesByAsk, resendOwner } from './reviewWaitRoute';
import { bossHeldSinceApproval, liveMergeApproval } from '../shared/liveApproval';
import { PIN_LANE, isPinLeftover, isSmallCard } from '../shared/smallLane';
import { REVIEW_VERDICTS_ACT, judgedFindingIds, owedFindingsOf, owedVerdictFindings, ownedFindingLines, realFindingIds, reviewVerdictsRequest, sameCommit, scorecardFindingIds, unsettledRealFindings, withVerdicts, writeReviewVerdicts } from './reviewVerdicts';
import { askedHere, parseOwedQuestion } from '../shared/owedQuestion';
import { recordOwedQuestion } from './owedAsk';
import { campToolEngine } from '../shared/campToolCall';
import { type ReviewLeftover, type ReviewReport, hasReviewerSeat, isReviewerRole, parseReviewReport, pickReviewer, reviewFromBody, reviewReportShape, reviewerSeatIdOf, reviewerSeatIdsOf } from '../shared/reviewReport';
import { mergeAskOwed, askNeedsMedia, approvalSourceOf } from './bossHoldRouting';
import { type VisualCarry, cardNeedsVisualVerdict, mergeAskLook, noVisualVerdictInstruction } from './visualVerdict';
import { INTEGRATION_BRANCH, approvalAnswersHold, approvalHoldInstruction, cardReviewPassedAtTip, declaresNetHigher, defaultGit, findWorktree, needsLimeApproval, patchKeyOf, resolveRepoKind, targetBranch } from './harnessFfMerge';
import { cardMergeBranch, landableBranch, mergeRoster } from './harnessFfMergeRepo';
import { isCleanRebaseOf } from './cleanRebase';
import { cardSteps, currentStep, isTestsStep } from '../shared/cardSteps';
import { doneAutoBlockPatch } from './doneAutoBlock';
import { PROJECTS_FILE, projectEntries, projectEntry } from './projects';
import { mergeProjects, normProjectName, projectForKind } from './workspacePaths';
import { branchInWorkerNamespace, cardWithId, doneBranchClaims, resolveDoneCardCached, senderWorkerName } from './doneCard';
import { inheritedPriority } from '../shared/taskPriority';
import { isBossMailTarget } from './bossMail';
import { isCardBlocked } from './autoUnblockDependents';
import { join } from 'node:path';
import { joinNote, planTaskMessage, reviewVerdictsCloseError } from './taskPatch';
import { reviewVerdictOf, keepApproval, tokensReviewText } from '../shared/closeFields';
import { classifyBossHold, holdWaiter } from '../shared/bossHold';
import { acceptHoldsClose, unlandedAcceptLine } from './acceptLanded';
import { isClaudeConfigFence } from './claudeConfigFence';
import { spawnSync } from './childProcess';
import { finishedAfterCheckpoint, settledOnRedDeclaredRun } from './testsCheckpoint';
import { REVIEW_LOOP_LIMIT, REVIEW_LOOP_WINDOW_MS, REVIEW_SEND_BACK_BOSS_AT, STALE_REPLAY_SUFFIX, noCodeDoneKey, sha256Hex, stamp, heldWork, type HiveMessage, type HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';
import { NO_CODE_CHANGE_ASK } from '../shared/reworkEscalate';
import { closeIfLanded } from './landedClose';
import { claudeAccept, claudeCurrentPaths, claudeReviewNote } from './hiveClaudeChange';
import { acceptStandsAt, claudeHeadOf, claudeOpen, limeChangeOpen, smallCardSkipsReview } from './claudeCardState';
import { askLime } from './claudeConfigApply';
import { landedIn } from './stalePassedReview';
import { isBossMailKind } from '../shared/bossLane';
import { cardOwnsBranch } from './cardClone';
import { judgeTestsStepHead, type TestsStepGit, type TestsStepHoldReason } from './testsStepJudge';
import { heldAfterSendBacks } from './mergeNote';
import { answerOwedVerdictsDone, requestOwedVerdicts, sweepOwedVerdicts } from './owedVerdicts';



// ---- Card 2441: the reviewer agent owns close-out review; the harness acts on its typed verdict. ----

/** The live reviewer agent (registry role Code Reviewer) for a card of `project`, or undefined. */
export function reviewerId(this: HiveManager, project?: string): string | undefined {
  if (this.routeDepth > 0) {
    const ledger = this.ledgerBatch?.tasks ?? this.readLedger();
    const registry = this.registry();
    if (!this.reviewerMemo || this.reviewerMemo.ledger !== ledger || this.reviewerMemo.registry !== registry) {
      this.reviewerMemo = { ledger, registry, byProject: new Map() };
    }
    const key = project ?? '';
    if (this.reviewerMemo.byProject.has(key)) return this.reviewerMemo.byProject.get(key);
    const id = this.pickReviewerNow(project);
    this.reviewerMemo.byProject.set(key, id);
    return id;
  }
  return this.pickReviewerNow(project);
}



export function pickReviewerNow(this: HiveManager, project?: string): string | undefined {
  return pickReviewer(this.registry().agents as never, { load: (id) => this.reviewerLoad(id), off: (id) => this.agentOff?.(id) === true, project });
}



/** Whether the agent holds the Code Reviewer role (live or not): the reviewer guard and mail rules bind every one. */
export function isReviewerAgent(this: HiveManager, id: string): boolean {
  return isReviewerRole(this.registry().agents[id]?.role);
}



export function reviewerLive(this: HiveManager, id: string | undefined): boolean {
  const a = id ? this.registry().agents[id] : undefined;
  return !!a && isReviewerRole(a.role) && a.archived !== true && this.agentOff?.(id as string) !== true;
}



/** Review cards a reviewer holds open (not done): the load a new review card is balanced on. */
export function reviewerLoad(this: HiveManager, id: string): number {
  const cards = this.reviewLedger();
  let loads = this.reviewLoads.get(cards);
  if (!loads) {
    loads = new Map();
    for (const t of cards) if ((t.reviewOf || t.owedVerdictsFor) && t.status !== 'done' && typeof t.assignee === 'string') loads.set(t.assignee, (loads.get(t.assignee) ?? 0) + 1);
    this.reviewLoads.set(cards, loads);
  }
  return loads.get(id) ?? 0;
}



/** How index.ts runs the merge-review credits job: its cost-ledger row is the owning reviewer's (Camp's with none). */
export function mergeReviewRunOptions(this: HiveManager, cardId?: string): { kind: 'merge-review'; agentId: string; cardId?: string } {
  const owner = cardId ? this.reviewLedger().find((t) => t.id === cardId)?.review?.by : undefined;
  const agentId = (this.reviewerLive(owner) ? owner : undefined) ?? this.reviewerId() ?? 'camp';
  return { kind: 'merge-review', agentId, ...(cardId ? { cardId } : {}) };
}



/** A reviewer that went archived or OFF hands its todo review cards to the remaining reviewers. With none left
 *  the cards stay put and wait for one. Returns the review cards moved. */
export function requeueReviewCards(this: HiveManager): string[] {
  const moved: string[] = [];
  try {
    const agents = this.registry().agents;
    for (const rc of this.reviewLedger()) {
      if ((!rc.reviewOf && !rc.owedVerdictsFor) || rc.status !== 'todo' || !rc.assignee) continue;
      if (!isReviewerRole(agents[rc.assignee]?.role) || this.reviewerLive(rc.assignee)) continue;
      const src = this.reviewLedger().find((t) => t.id === rc.reviewOf?.card);
      const to = this.reviewerId(rc.reviewOf ? src?.project : rc.project);
      if (!to) continue;
      this.patchTask(rc.id, { assignee: to });
      if (src?.review?.reviewCard === rc.id) this.patchTask(src.id, { review: { ...src.review, by: to, ...(src.review.stage === 'no-reviewer' ? { stage: 'reviewer' as const } : {}) } });
      this.appendLog({ kind: 'review-requeue', reviewCard: rc.id, from: rc.assignee, to });
      moved.push(rc.id);
    }
  } catch { /* best-effort: a lifecycle handler must not crash */ }
  return moved;
}



/** A floor with a reviewer seat (live or archived) sends worker dones to it instead of to the Boss. */
export function reviewFlowOn(this: HiveManager): boolean {
  return hasReviewerSeat(this.registry().agents as never);
}



export function reviewLedger(this: HiveManager): HiveTask[] {
  const src = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as Array<HiveTask | null>;
  let cards = this.reviewLedgers.get(src);
  if (!cards) { cards = src.filter((t): t is HiveTask => !!t); this.reviewLedgers.set(src, cards); }
  return cards;
}



export function openReviewCardsOf(this: HiveManager, cardId: string): HiveTask[] {
  return this.reviewLedger().filter((t) => t.reviewOf?.card === cardId && t.status !== 'done');
}



/** The card a worker's done goes to the reviewer for, or undefined when the done keeps today's path (no reviewer seat,
 *  the Boss or the reviewer sending, a small-lane card not sent back, a partial or needsBossDecision done). */
export function reviewRoutedCard(this: HiveManager, msg: HiveMessage, smallLaneToo = false): HiveTask | undefined {
  if (msg.act !== 'done' || !this.reviewFlowOn()) return undefined;
  const reg = this.registry();
  const godId = reg.godId ?? 'god';
  if (msg.from === godId || reg.agents[msg.from]?.isGod || isReviewerRole(reg.agents[msg.from]?.role)) return undefined;
  if (!isBossMailTarget(msg.to, godId)) return undefined;
  const m = msg as HiveMessage & { partial?: unknown; needsBossDecision?: unknown };
  if (m.partial === true || (m.needsBossDecision && typeof m.needsBossDecision === 'object')) return undefined;
  const tasks = this.reviewLedger();
  const card = resolveDoneCardCached(msg.from, msg, tasks, this.wakeCardsForDone(msg.from, msg, this.writtenAtOf(msg))).card as unknown as HiveTask | undefined;
  if (!card || card.status === 'done' || card.reviewOf) return undefined;
  if (!smallLaneToo && smallCardSkipsReview(card)) return undefined;
  return card;
}



/** Card camp-done-at-tests-head: the merge holds a done at the testsReady head for a review. When that done is finished work
 *  but no review was routed (a small-lane card), this is the card to review. Read after autoBlockOnDone, which unassigns it. */
export function finishedTestsHeadCard(this: HiveManager, cardId: string, msg: HiveMessage, writtenAtMs: number): HiveTask | undefined {
  const card = this.reviewRoutedCard(msg, true);
  return card?.id === cardId && finishedAfterCheckpoint(card as never, msg.from, writtenAtMs) ? card : undefined;
}

/** A done held for a review that nobody was asked for, on a card nobody holds, mails the Boss once per head. */
export function reportUnreviewedHold(this: HiveManager, cardId: string, from: string): void {
  const card = this.reviewLedger().find((t) => t.id === cardId);
  if (!card || card.status === 'done' || card.assignee || card.reviewPassed || this.openReviewCardsOf(cardId).length) return;
  // Another typed wait already has someone on it; an unsettled checkpoint replays the done itself.
  if ((card.review && card.review.cause !== 'done-auto-block') || (card.testsCheckpoint && card.testsCheckpoint.state !== 'done')) return;
  const head = card.testsReady?.head ?? 'unknown';
  this.bossException(cardId, 'done-held', `done-held:${head}`, `Done on ${cardId} has no reviewer`,
    `${from}'s done for ${cardId} is held: the merge waits on a review of head ${head.slice(0, 8)}, no review card opened and nobody holds the card. Seat a reviewer or review and merge it yourself.`);
}

/** At a Camp start: a card left done-auto-blocked on a finished done at its testsReady head gets its review. */
export function recoverStuckTestsHeadDones(this: HiveManager): void {
  if (!this.reviewFlowOn()) return;
  for (const card of this.reviewLedger()) {
    const wait = card.review;
    const done = wait?.done;
    const ready = card.testsReady;
    if (card.status === 'done' || card.assignee || wait?.by !== ROUTE_PENDING || wait.cause !== 'done-auto-block' || !done || !ready?.head || !ready.branch) continue;
    if (!finishedAfterCheckpoint(card as never, done.from, Date.parse(wait.requestedAt)) || this.openReviewCardsOf(card.id).length) continue;
    try {
      const info = this.reviewMergeInfo(card, done as never);
      if (info.head !== ready.head) continue;
      this.openReviewCard(card.id, { ...info, done });
    } catch (e) {
      this.appendLog({ kind: 'tests-head-recovery-failed', id: card.id, error: String((e as Error)?.message ?? e) });
    }
  }
}



/** The done text kept on the card so an accept can replay it (bounded: the merge gates read its test line). */
export function storedDone(this: HiveManager, msg: HiveMessage): { from: string; subject: string; body: string } {
  return { from: msg.from, subject: String(msg.subject ?? '').slice(0, 300), body: String(msg.body ?? '').slice(0, 6000) };
}



/** One Boss mail per card and key, recorded on the card so a replayed report or a restart never mails twice. */
export function bossException(this: HiveManager, cardId: string, kind: string, key: string, subject: string, body: string): void {
  const card = this.reviewLedger().find((t) => t.id === cardId);
  const seen = Array.isArray(card?.bossExceptions) ? card.bossExceptions : [];
  if (seen.some((e) => e.key === key)) return;
  if (card) this.patchTask(cardId, { bossExceptions: [...seen, { kind, key, at: new Date().toISOString() }] });
  this.appendLog({ kind: 'review-boss-exception', id: cardId, exception: kind, key });
  this.send({ to: this.bossId(), act: 'inform', subject, body, ...(isBossMailKind(kind) ? { bossKind: kind } : {}) }, 'harness');
}



export function harnessCardId(this: HiveManager, suffix: string): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `task-${stamp}-${suffix}${Math.random().toString(36).slice(2, 6)}`;
}



/** The card's unjudged merge-review findings on the work at `info.head` that the caller did not pass: recorded at that
 *  head, or at a rebase of it (the gate reviews its own rebased candidate, the review card names the worker's tip). */
function carriedFindings(hive: HiveManager, src: HiveTask, info: { repo?: string; head?: string; target?: string; findings?: ReadonlyArray<{ id?: string }> }, done?: { from: string; subject: string; body: string }): Array<{ id: string; text: string }> {
  const { head } = info;
  if (!head || !owedFindingsOf(src).length) return [];
  try {
    const given = new Set((info.findings ?? []).map((f) => f.id));
    const owed = owedVerdictFindings(src, judgedFindingIds(hive.root() ?? undefined, hive.store)).filter((f) => !given.has(f.id));
    if (!owed.length) return [];
    const git = hive.ffMergeDeps?.git ?? defaultGit;
    const { repo, target } = info.repo && info.target ? info : hive.reviewMergeInfo(src, done);
    const key = repo && target ? patchKeyOf(repo, head, target, git) : undefined;
    const sameWork = (at: string): boolean => sameCommit(at, head) || (!!repo && !!target
      && ((!!key && key === patchKeyOf(repo, at, target, git)) || isCleanRebaseOf(repo, head, at, target, git) || isCleanRebaseOf(repo, at, head, target, git)));
    const seen = new Map<string, boolean>();
    return owed.filter((f) => {
      const at = f.id.split('#')[0];
      if (!seen.has(at)) seen.set(at, sameWork(at));
      return seen.get(at);
    });
  } catch (e) {
    hive.appendLog({ kind: 'review-findings-carry-failed', id: src.id, head, error: String((e as Error)?.message ?? e) });
    return [];
  }
}

/** The findings a review of `src` called real that `given` (a report's verdicts) leaves unsettled, each with its text. */
function standingRealFindings(hive: HiveManager, src: HiveTask, given: unknown): Array<{ id: string; text: string }> {
  const ledger = hive.reviewLedger();
  const ids = unsettledRealFindings(src, given, (id) => id !== src.id && (ledger.some((t) => t.id === id) || !!hive.archivedCard(id)));
  if (!ids.length) return [];
  const listed = ledger.filter((t) => t.reviewOf?.card === src.id).flatMap((t) => t.reviewOf?.findings ?? []);
  return ids.map((id) => ({ id, text: [...owedFindingsOf(src), ...listed].find((f) => f.id === id)?.text ?? 'read it on the merge-review scorecard' }));
}

const findingLines = (findings: ReadonlyArray<{ id?: string; text: string }>): string[] => findings.map((f) => `- ${f.id ? `${f.id}: ` : ''}${f.text}`);

/** Opens a review card for the reviewer on a worker's done (an open one for the same card on a live reviewer is kept and moved to the newer done), or, with
 *  the reviewer archived, leaves the card in a typed review wait and mails the Boss once per Camp run (`bossKnows`: not
 *  for this call, whose caller mails the Boss about the card itself). */
export function openReviewCard(this: HiveManager, cardId: string, info: { bossKnows?: boolean; requestedBy?: 'boss' | 'send-back'; repo?: string; branch?: string; head?: string; worktree?: string; target?: string; findings?: ReadonlyArray<{ id?: string; text: string }>; note?: string; done?: { from: string; subject: string; body: string } }): string | undefined {
  const tasks = this.reviewLedger();
  const src = tasks.find((t) => t.id === cardId);
  if (!src || src.status === 'done') return undefined;
  if (!info.branch) info = { ...info, ...heldWork(src.review, info.head) };
  // Card 417: a branch already on the target closes as merged (or holds for an owed question), not reviewed.
  if (closeIfLanded.call(this, cardId, info) !== 'not-landed') return undefined;
  // No review opens on failing tests: a tests-step card's next move is the implement step (refuseDoneAtTestsStep).
  // Card 868/797: a caller with no head (untyped done) is judged by the testsReady branch tip.
  const openHeld = atTestsStep.call(this, src, info.head, [info.repo, info.worktree]);
  if (openHeld) { this.appendLog({ kind: 'review-open-refused-tests-step', id: cardId, head: info.head ?? null, reason: openHeld }); return undefined; }
  const now = new Date().toISOString();
  const done = info.done ?? src.review?.done;
  // Card 1167: a review of a card with commits on its branch always opens at the branch head, whatever path the done took.
  if (!info.head && typeof this.reviewMergeInfo === 'function') {
    const found = this.reviewMergeInfo(src as HiveTask, done);
    if (found.head) info = { ...found, ...info, head: found.head, ...(info.branch ? {} : { branch: found.branch }) };
    else if (!info.branch) info = { ...info, ...unmergedCardBranch(this, src, done) };
  }
  if (dropSentBackWork(this, 'review-open', { cardId, head: info.head, dir: info.worktree ?? info.repo })) return undefined;
  const open = this.openReviewCardsOf(cardId);
  const claudeHead = claudeHeadOf(src);
  // A review card that read another ~/.claude commit is replaced: a verdict on its way must not cover the new one.
  const current = open.filter((t) => t.reviewOf?.claudeHead === claudeHead);
  // Once a review accepts a head, Camp never opens another review of that same head unless the Boss or a send-back asked.
  if (info.head && info.requestedBy !== 'boss' && info.requestedBy !== 'send-back' && acceptStandsAt(src, info.head)) {
    this.appendLog({ kind: 'review-open-refused-already-accepted', id: cardId, head: info.head });
    return undefined;
  }
  // Card 1451: the same no-code done after an accept at no code (the close did not stick) is not reviewed again.
  // A card the unmerged-branch backstop held (card 1240) reviews the same done again: its config may be fixed now.
  // Only a hold newer than the latest review round counts: an accept recorded after the hold means the held done was fixed and accepted since.
  const lastRound = Array.isArray(src.reviewHistory) ? src.reviewHistory.reduce((m, h) => (h.at > m ? h.at : m), '') : '';
  const heldUnmerged = Array.isArray(src.bossExceptions) && src.bossExceptions.some((e) => e.kind === 'unmerged' && (!lastRound || e.at >= lastRound));
  if (!info.head && info.done && !open.length && !heldUnmerged && !claudeOpen(src) && Array.isArray(src.reviewHistory) && src.reviewHistory.some((h) => !h.head && h.verdict === 'accept' && h.doneKey === noCodeDoneKey(info.done as { subject: string; body: string }))) {
    this.appendLog({ kind: 'review-skipped', id: cardId, reason: 'same no-code done already accepted' });
    return undefined;
  }
  const kept = current.find((t) => typeof t.assignee === 'string' && this.reviewerLive(t.assignee));
  // Card 1452: the one open, unjudged review card on a dead (archived/OFF) reviewer is re-pointed, not superseded.
  const reuse = !kept && open.length === 1 && current.length === 1 && (open[0].status === 'todo' || open[0].status === 'doing') ? open[0] : undefined;
  // Card 5582: the same card at the same head (no head counts as one head) cannot open reviews without end. The count is the ledger's own review cards, so it survives a restart.
  if (!kept && !reuse) {
    const since = Date.now() - REVIEW_LOOP_WINDOW_MS;
    const inWindow = (t: HiveTask): boolean => Date.parse(String((t as { createdAt?: unknown }).createdAt ?? '')) >= since;
    // New ~/.claude files at an unmoved head are new work, not a loop.
    const loopKey = (head?: string, claude?: string): string => `${head ?? ''}${claude ? `+${claude}` : ''}`;
    const headOf = (t: HiveTask): string => loopKey(t.reviewOf?.head, t.reviewOf?.claudeHead);
    const reviews = this.reviewLedger().filter((t) => (t.kind as string) === 'review' && t.reviewOf?.card === cardId && inWindow(t));
    const headKey = loopKey(info.head, claudeHead);
    const same = reviews.filter((t) => headOf(t) === headKey);
    // A quiet window clears the card's mark for a head with no review left in it, so a later loop mails again.
    const stale = (Array.isArray(src.bossExceptions) ? src.bossExceptions : []).filter((e) => e.kind === 'review_loop' && e.key.startsWith(`review_loop:${cardId}:`) && !reviews.some((t) => e.key === `review_loop:${cardId}:${headOf(t)}`));
    if (stale.length) this.patchTask(cardId, { bossExceptions: (src.bossExceptions ?? []).filter((e) => !stale.includes(e)) });
    if (same.length >= REVIEW_LOOP_LIMIT) {
      this.appendLog({ kind: 'review-loop-stopped', id: cardId, head: headKey, opens: same.length });
      try {
        this.bossException(cardId, 'review_loop', `review_loop:${cardId}:${headKey}`, `${cardId}: review loop stopped`, `${cardId} opened ${same.length} reviews at ${headKey ? headKey.slice(0, 7) : 'no head'} within an hour; no more open at this head. Look at why the accept does not close the card (the merge result, card.branch, reviewPassed), then close or rework it.`);
      } catch (e) {
        this.appendLog({ kind: 'review-loop-mail-failed', id: cardId, error: String((e as Error)?.message ?? e) });
      }
      return undefined;
    }
  }
  for (const old of open) {
    if (old === kept || old === reuse) continue;
    this.verdictInFlight = cardId; // the new review follows; a dead record is not settled against the card it replaces
    try { this.patchTask(old.id, { status: 'done', merge: false, result: `superseded: a newer done on ${cardId} opened another review` }); } finally { this.verdictInFlight = null; }
    this.appendLog({ kind: 'review-stale', id: cardId, reviewCard: old.id });
  }
  const staged = src.review?.stage === 'merge-review' ? src.review.by : undefined;
  const reviewer = (kept?.assignee as string | undefined) ?? (this.reviewerLive(staged) ? staged : undefined) ?? this.reviewerId(src.project);
  // What every wait written here carries to the next re-open.
  const carried = {
    ...(info.head ? { head: info.head } : {}),
    ...(info.branch ? { work: { repo: info.repo, branch: info.branch, target: info.target, worktree: info.worktree } } : {}),
    ...(done ? { done } : {})
  };
  const stageNoReviewer = (reviewCard?: string): void => {
    const seat = reviewerSeatIdOf(this.registry().agents as never) ?? 'reviewer';
    this.patchTask(cardId, { review: { by: seat, requestedAt: now, stage: 'no-reviewer', ...(reviewCard ? { reviewCard } : {}), ...carried } });
    if (!this.noReviewerMailed && !info.bossKnows) {
      this.noReviewerMailed = true;
      this.send({ to: this.bossId(), act: 'inform', bossKind: 'review-unavailable', subject: `${cardId}: no live reviewer, done waits for review`, body: `The reviewer seat (${seat}) is archived, so ${cardId}'s done waits in a review wait and nothing merges. Restore the reviewer; its review cards open then. Further dones wait the same way without another mail this run.` }, 'harness');
    }
  };
  if (!reviewer && !reuse) { stageNoReviewer(); return undefined; }
  const round = (Array.isArray(src.reviewHistory) ? src.reviewHistory.length : 0) + 1;
  const id = kept?.id ?? reuse?.id ?? this.harnessCardId('rv');
  const sha = info.head ? info.head.slice(0, 7) : 'commit not recorded';
  const unjudged = sentBackFindings(this, src as HiveTask, info.repo, info.head);
  const given = [...(info.findings ?? []), ...carriedFindings(this, src, info, done)];
  const earlier = standingRealFindings(this, src, undefined).filter((e) => !given.some((f) => f.id === e.id));
  // Each id is listed once; one that is also an earlier real finding stays in that list.
  const fresh = [...given.filter((f) => !unjudged.some((u) => u.id === f.id)), ...unjudged.filter((u) => !earlier.some((e) => e.id === u.id))]
    .map((f) => ({ ...(f.id ? { id: f.id } : {}), text: f.text }));
  const findings = [...fresh, ...earlier];
  const description = [
    `Review ${cardId} (${src.title ?? ''}) at ${sha}, round ${round}. Read-only.`,
    reviewReportShape(id, cardId, cardSteps(src as never), campToolEngine(this.registry().agents[String(reviewer ?? reuse?.assignee)]?.provider)),
    info.branch ? `Repo ${info.repo ?? '?'}; branch ${info.branch} @ ${info.head ?? '?'} into ${info.target ?? '?'}; worktree ${info.worktree ?? '?'}.` : 'No branch to merge: review the done and its evidence.',
    ...(fresh.length ? ['Merge-review findings to judge (reviewVerdicts):', ...findingLines(fresh)] : []),
    ...(earlier.length ? ['Earlier rounds called these real. An accept must settle each at this head ("fixed", "false", or real with card and outOfScope):', ...findingLines(earlier)] : []),
    ...(unjudged.length ? [`This head was sent back with no code change. An accept needs a resolving verdict (false, fixed, or real with a card and outOfScope) on ${unjudged.map((u) => u.id).join(', ')}; else send_back.`] : []),
    ...(info.note ? [info.note] : []),
    ...claudeReviewNote(src, this.claudeConfigDir),
    ...(done ? ['Worker done:', `${done.subject}`, done.body.slice(0, 3000)] : [])
  ].join('\n');
  // The title names the work being reviewed; the card id and short sha sit in the description and reviewOf.
  const parentTitle = (src.title ?? '').trim() || cardId;
  const title = `Review: ${parentTitle} (round ${round})`;
  const reviewOf = { card: cardId, ...(info.repo ? { repo: info.repo } : {}), ...(info.branch ? { branch: info.branch } : {}), ...(info.head ? { head: info.head } : {}), ...(info.worktree ? { worktree: info.worktree } : {}), ...(info.target ? { target: info.target } : {}), ...(claudeHead ? { claudeHead } : {}), round, findings, sentBackMark: sendBackMark(src as HiveTask) };
  if (kept) {
    // The open review card keeps its id, reviewer and place in the queue; only what it reviews moves to the newer done.
    const headMoved = kept.reviewOf?.head !== info.head;
    const moved = headMoved || kept.reviewOf?.sentBackMark !== reviewOf.sentBackMark || (kept as unknown as { description?: string }).description !== description;
    if (moved) this.patchTask(kept.id, { title, description, reviewOf } as unknown as Partial<Omit<HiveTask, 'id'>>);
    if (headMoved && kept.status === 'doing') {
      this.send({ to: reviewer, act: 'inform', subject: `${kept.id}: ${cardId} moved to ${sha}`, body: `The worker sent a newer done on ${cardId}. ${kept.id} now reviews ${info.head ?? 'the done with no commit recorded'}; a report naming the old head is refused. Its description holds the newer done.` }, 'harness');
    }
    this.patchTask(cardId, { review: { by: reviewer as string, requestedAt: src.review?.reviewCard === kept.id && src.review.requestedAt ? src.review.requestedAt : now, stage: 'reviewer', round, reviewCard: id, ...carried } });
    this.appendLog({ kind: 'review-kept', id: cardId, reviewCard: id, reviewer, head: info.head ?? null, round, moved });
    return id;
  }
  if (reuse) {
    // Keeps the id and round; the new assignee (if any) starts it fresh at todo, so no moved-to mail and no old brief/result.
    const from = reuse.assignee as string | undefined;
    const to = reviewer ?? from;
    const r0 = reuse as unknown as { title?: string; description?: string; brief?: unknown; handoff?: unknown; result?: unknown };
    const moved = reuse.reviewOf?.head !== info.head || r0.description !== description || to !== from || reuse.status !== 'todo' || r0.title !== title || !!r0.brief || !!r0.handoff || !!r0.result;
    if (moved) this.patchTask(id, { ...(to ? { assignee: to } : {}), status: 'todo', title, description, reviewOf, brief: undefined, handoff: undefined, result: undefined } as unknown as Partial<Omit<HiveTask, 'id'>>);
    if (!reviewer) stageNoReviewer(id);
    else this.patchTask(cardId, { review: { by: reviewer, requestedAt: src.review?.reviewCard === id && src.review.requestedAt ? src.review.requestedAt : now, stage: 'reviewer', round, reviewCard: id, ...carried } });
    if (moved) this.appendLog({ kind: 'review-kept', id: cardId, reviewCard: id, reviewer: to ?? null, head: info.head ?? null, round, moved: true, requeuedFrom: from ?? null });
    return reviewer ? id : undefined;
  }
  const card = {
    id, title, assignee: reviewer, status: 'todo', project: src.project, priority: inheritedPriority(src.priority),
    kind: 'review', steps: [{ title: 'review', kind: 'code' }], merge: false, related: [cardId], dependsOn: [], createdAt: now, description, reviewOf
  } as unknown as HiveTask;
  this.writeTasks([...this.reviewLedger(), card]);
  this.patchTask(cardId, { review: { by: reviewer as string, requestedAt: now, stage: 'reviewer', round, reviewCard: id, ...carried } });
  this.appendLog({ kind: 'review-open', id: cardId, reviewCard: id, reviewer, head: info.head ?? null, round });
  return id;
}



/** True when the card's reviewPassed is still the reviewer's latest word. Which head it covers is the caller's check. */
export function reviewerAcceptStands(this: HiveManager, card: HiveTask | undefined): boolean {
  if (!card?.reviewPassed) return false;
  // Card 506: the send-back cap hold has no live accept; other holds (no base, stale branch) clear on a fresh one.
  if (heldAfterSendBacks(card)) return false;
  // A later Boss rework or send-back of the accepted head (same, abbreviated or rebased) voids the accept.
  const sent = card.sentBackHead;
  if (sent?.head && !claudeAnsweredSendBack(card)) {
    const acc = card.reviewPassed.head;
    const worktree = card.testsReady?.worktree;
    const same = acc === sent.head || acc.startsWith(sent.head) || sent.head.startsWith(acc);
    if (same || (typeof worktree === 'string' && this.headAtOrBefore(worktree, acc, sent.head))) return false;
  }
  // A review round still open (unjudged) means the accept is not the latest word.
  return this.openReviewCardsOf(card.id).length === 0;
}



/** True when the reviewer accepted the card at its branch's current tip: the merge path merges without asking again. */
export function reviewerPassedAtTip(this: HiveManager, cardId: string | undefined): boolean {
  if (!cardId) return false;
  const card = this.reviewLedger().find((t) => t.id === cardId);
  return !!card && reviewerAcceptStands.call(this, card) && cardReviewPassedAtTip(card as unknown as Record<string, unknown>, this.ffRepoDeps());
}



/** A reviewer's mail that names its open review card (or the card under review) but is not a typed done: refused back with the
 *  report shape and the findings to judge, never delivered to the Boss. True when handled here. */
export function refuseReviewerInform(this: HiveManager, msg: HiveMessage, full: string, archived: string): boolean {
  if (msg.act === 'done' || !msg.cardId || !isReviewerRole(this.registry().agents[msg.from]?.role)) return false;
  const cards = this.reviewLedger();
  const named = cards.find((t) => t.id === msg.cardId);
  const rc = named?.reviewOf ? named : this.openReviewCardsOf(msg.cardId).find((t) => !t.assignee || t.assignee === msg.from);
  if (!rc?.reviewOf || rc.status === 'done' || (typeof rc.assignee === 'string' && rc.assignee !== msg.from)) return false;
  const src = cards.find((t) => t.id === rc.reviewOf?.card);
  try { this.store.rename(full, archived); } catch { /* already archived */ }
  const owed = src ? owedVerdictFindings(src, judgedFindingIds(this.root() ?? undefined, this.store)) : [];
  const fromReview = (rc.reviewOf.findings ?? []).filter((f) => f.id && !owed.some((o) => o.id === f.id)).map((f) => ({ id: f.id as string, text: f.text }));
  const judge = [...owed, ...fromReview];
  const why = [
    `Your ${msg.act} on ${rc.id} was not a report, so nothing was recorded and the Boss was not told. Report with act "done", cardId "${rc.id}" and a review field:`,
    reviewReportShape(rc.id, rc.reviewOf.card, src ? cardSteps(src as never) : [], campToolEngine(this.registry().agents[msg.from]?.provider)),
    ...(judge.length ? [`Findings to judge in review.reviewVerdicts:`, ownedFindingLines(judge)] : [])
  ].join('\n');
  this.appendLog({ kind: 'review-inform-refused', id: rc.reviewOf.card, reviewCard: rc.id, from: msg.from, act: msg.act });
  this.send({ to: msg.from, act: 'inform', subject: `review ${rc.id} not acted on`, body: why }, 'harness');
  return true;
}

/** A reviewer's typed report on one of its review cards; true when it was handled here (it never goes to the Boss). */
export function handleReviewerDone(this: HiveManager, msg: HiveMessage, partial: Record<string, unknown>, full: string, archived: string): boolean {
  if (msg.act !== 'done' || !isReviewerRole(this.registry().agents[msg.from]?.role)) return false;
  // Card 3393: a report may ride only in the body (REVIEW_JSON line, {review}, {cardId, review}); the review card then
  // comes from its cardId or the one open review card of the card it names.
  const bodyReport = partial.review === undefined ? reviewFromBody(msg.body) : undefined;
  const reviewField = partial.review ?? bodyReport?.review;
  const aboutCard = reviewField && typeof reviewField === 'object' ? (reviewField as { card?: unknown }).card : undefined;
  const named = typeof partial.cardId === 'string' ? partial.cardId : bodyReport?.cardId;
  const reviewCards = this.reviewLedger();
  const viaCard = bodyReport && typeof aboutCard === 'string' ? this.openReviewCardsOf(aboutCard) : [];
  const typed = named && reviewCards.find((t) => t.id === named)?.reviewOf ? named : (viaCard.length === 1 ? viaCard[0].id : named);
  const rc = typed ? reviewCards.find((t) => t.id === typed) : undefined;
  if (rc?.owedVerdictsFor) {
    try { this.store.rename(full, archived); } catch { /* already archived */ }
    answerOwedVerdictsDone.call(this, msg.from, rc);
    return true;
  }
  if (!rc?.reviewOf) {
    // A done on the reviewer's own (non-review) card takes the normal path; a typed review it carries never does.
    if (reviewField === undefined) return false;
    try { this.store.rename(full, archived); } catch { /* already archived */ }
    const about = partial.review && typeof partial.review === 'object' ? (partial.review as { card?: unknown }).card : undefined;
    const open = typeof about === 'string' ? this.openReviewCardsOf(about).map((t) => t.id) : [];
    const why = `a typed review needs cardId set to its open review card${open.length ? ` (${open.join(', ')})` : ''}; ${typed ? `${typed} is not one` : 'none was given'}, so nothing was changed.`;
    this.appendLog({ kind: 'review-report', id: typeof about === 'string' ? about : null, reviewCard: typed ?? null, ok: false, from: msg.from, reason: why });
    this.send({ to: msg.from, act: 'inform', subject: 'review not acted on: no review card', body: why }, 'harness');
    return true;
  }
  try { this.store.rename(full, archived); } catch { /* already archived */ }
  const refuse = (why: string): true => {
    this.appendLog({ kind: 'review-report', id: rc.reviewOf?.card ?? null, reviewCard: rc.id, ok: false, from: msg.from, reason: why });
    this.send({ to: msg.from, act: 'inform', subject: `review ${rc.id} not acted on`, body: why }, 'harness');
    return true;
  };
  if (rc.status === 'done') return refuse(`review card ${rc.id} is closed (${String(rc.result ?? 'superseded or dropped')}); nothing was changed.`);
  const src = this.reviewLedger().find((t) => t.id === rc.reviewOf?.card);
  if (!src || src.status === 'done') {
    this.patchTask(rc.id, { status: 'done', merge: false, result: 'the reviewed card is closed' });
    return refuse(`${rc.reviewOf.card} is closed, so the review is moot; nothing merged.`);
  }
  if (typeof rc.assignee === 'string' && msg.from !== rc.assignee) return refuse(`${rc.id} is now ${rc.assignee}'s review; a report from ${msg.from} changes nothing.`);
  const srcSteps = cardSteps(src as never);
  const parsed = parseReviewReport({ review: reviewField, body: msg.body }, { steps: srcSteps.length, titles: srcSteps.map(s => s.title) });
  if (!parsed.ok) return refuse(`${parsed.error}. The review card stays open: send a corrected typed review on ${rc.id}.`);
  const r = parsed.report;
  if (r.card !== src.id) return refuse(`review.card is ${r.card}, but ${rc.id} reviews ${src.id}.`);
  const head = rc.reviewOf.head;
  // A change for Lime never shares a card with a branch: its accept says so and ends the change (askLime).
  if (!head && !limeChangeOpen(src as HiveTask) && typeof this.reviewMergeInfo === 'function') {
    // Card 1167: a head-less review of a card whose branch has commits judged nothing; re-point it at the branch head.
    const found = this.reviewMergeInfo(src as HiveTask, src.review?.done);
    if (found.head) {
      this.patchTask(rc.id, { reviewOf: { ...rc.reviewOf, ...found } } as unknown as Partial<Omit<HiveTask, 'id'>>);
      return refuse(`${rc.id} was opened with no head, but ${src.id}'s branch ${found.branch} has commits (head ${found.head}). Nothing was accepted: review ${found.head.slice(0, 7)} and report again naming that full SHA.`);
    }
  }
  if (head && r.head !== head && rc.reviewOf.repo && /^[0-9a-f]{40}$/i.test(r.head) && this.gitAncestor(rc.reviewOf.repo, head, r.head) === true && (() => { const tip = rc.reviewOf.branch ? this.resolveBranchHead(rc.reviewOf.repo, rc.reviewOf.branch) : undefined; return !!tip && (tip === r.head || this.gitAncestor(rc.reviewOf.repo, r.head, tip) === true); })()) {
    // Card 950: a report naming a strict descendant of the review head re-points the review, then is refused: no verdict carries over.
    this.patchTask(rc.id, { reviewOf: { ...rc.reviewOf, head: r.head } } as unknown as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'review-repointed', id: src.id, reviewCard: rc.id, from: head, to: r.head });
    return refuse(`${rc.id} reviewed ${src.id} at ${head}, but the branch has moved to ${r.head}. Nothing was accepted: review ${r.head.slice(0, 7)} and report again naming that full SHA.`);
  }
  if (head && r.head !== head) return refuse(`${rc.id} reviews ${src.id} at ${head}; your report names ${r.head}. review.head must be that full SHA: review ${head.slice(0, 7)} and report again.`);
  const verdicts = this.reportVerdicts(src, rc, r);
  if (!verdicts.ok) return refuse(`review.reviewVerdicts: ${verdicts.error}. The review card stays open: send a corrected typed review on ${rc.id}.`);
  const unsettled = r.verdict === 'accept' && !r.needs_boss ? standingRealFindings(this, src, verdicts.verdicts) : [];
  if (unsettled.length) {
    return refuse([
      `The accept leaves ${unsettled.length} real finding(s) unsettled, so nothing was accepted:`,
      ...findingLines(unsettled),
      `Judge each at ${head ? head.slice(0, 7) : 'the reviewed work'} in review.reviewVerdicts: "fixed", "false", or {"verdict": "real", "card": "<id of an existing follow-up card>", "outOfScope": "<why it is outside this card>"}. missed:true only scores the review and settles nothing. If one is still in the code and inside this card's scope, report send_back.`,
      `The review card stays open: send a corrected typed review on ${rc.id}.`
    ].join('\n'));
  }
  if (r.verdict === 'accept' && !r.needs_boss) {
    const open = sentBackFindings(this, src, rc.reviewOf.repo, head).filter((f) => !resolvedVerdict(reviewVerdictOf(verdicts.verdicts?.[f.id])));
    if (open.length) return refuse(`${src.id} was sent back with no code change, and this accept leaves its blocking finding(s) open: ${open.map((f) => `${f.id} ${f.text}`).join('; ')}. Give each a resolving verdict in review.reviewVerdicts (false, fixed, or real with a card and outOfScope), or send_back.`);
  }
  const now = new Date().toISOString();
  const leftoverCards = this.fileReviewLeftovers(src, r.leftovers);
  const entry = { round: rc.reviewOf.round, ...(head ? { head } : {}), verdict: r.needs_boss ? 'needs_boss' : r.verdict, by: msg.from, at: now, ...(rc.reviewOf.repo ? { repo: rc.reviewOf.repo } : {}), ...(rc.reviewOf.branch ? { branch: rc.reviewOf.branch } : {}), ...(rc.reviewOf.target ? { target: rc.reviewOf.target } : {}), ...(!head && src.review?.done && !limeChangeOpen(src as HiveTask) ? { doneKey: noCodeDoneKey(src.review.done) } : {}), leftoverCards };
  this.patchTask(src.id, { reviewReport: { ...r, by: msg.from, round: rc.reviewOf.round, at: now } as unknown as Record<string, unknown>, reviewHistory: [...(Array.isArray(src.reviewHistory) ? src.reviewHistory : []), entry] });
  this.verdictInFlight = src.id;
  try { this.patchTask(rc.id, { status: 'done', merge: false, result: `${entry.verdict} at ${head ? head.slice(0, 7) : 'commit not recorded'}` }); } finally { this.verdictInFlight = null; }
  this.appendLog({ kind: 'review-report', id: src.id, reviewCard: rc.id, ok: true, verdict: entry.verdict, by: msg.from, head: head ?? null });
  // An accept of a head already sent back settles nothing: the card keeps its findings with its fix list.
  const stale = r.verdict === 'accept' && dropSentBackWork(this, 'review-accept', { cardId: src.id, head, dir: rc.reviewOf.worktree ?? rc.reviewOf.repo, mark: rc.reviewOf.sentBackMark });
  if (verdicts.verdicts && !stale) this.recordReviewerVerdicts(src, verdicts.verdicts, msg.from);
  // Before every exit below: needs_boss leaves the close to the Boss, so it must already owe the question. The reviewer
  // only fills a gap, as rewording the worker's question must not undo an ask or a settle. A send-back's new done asks.
  const owed = parseOwedQuestion(r.owedQuestion);
  if (owed && !src.owedQuestion && (r.needs_boss || r.verdict !== 'send_back')) recordOwedQuestion.call(this, src, owed);
  if (r.needs_boss) {
    if (dropSentBackWork(this, 'review-boss-ask', { cardId: src.id, head, dir: rc.reviewOf.worktree ?? rc.reviewOf.repo, mark: rc.reviewOf.sentBackMark })) return true;
    const held = classifyBossHold({ bossTriage: { reason: r.needs_boss.reason } });
    // Routing ends the hold, and an approved merge would then land the head the reviewer held: that one stays the Boss's.
    const approved = liveMergeApproval(src) !== undefined;
    if (!approved && held !== 'boss' && held !== 'approval' && this.routeBossHold(src.id, held, { reason: r.needs_boss.reason })) return true;
    this.patchTask(src.id, { review: undefined, bossTriage: { at: new Date().toISOString(), reason: r.needs_boss.reason, waitingOn: 'boss' } });
    this.bossException(src.id, 'needs_boss', `needs_boss:${rc.id}`, `${src.id}: the reviewer needs your decision`, `The reviewer (${msg.from}) held ${src.id} at ${head ? head.slice(0, 7) : 'commit not recorded'} for you: ${r.needs_boss.reason}\nIts verdict was ${r.verdict}; nothing merged. Decide, then close, rework or re-open the card.${approved ? ' Lime approved this merge: it lands once you lift the hold (a note or triageResolved), so rework the card to stop it.' : ''}`);
    return true;
  }
  if (r.verdict === 'send_back') { this.reviewSendBack(src, r, msg.from, head, rc.reviewOf.sentBackMark); return true; }
  this.reviewAccept(src, rc, r, msg.from);
  return true;
}



/** A report's reviewVerdicts checked as the review-verdicts act checks them, against the scorecard and the findings the
 *  card and its review card list. Absent or empty: none to record. */
export function reportVerdicts(this: HiveManager, src: HiveTask, rc: HiveTask, r: ReviewReport): { ok: true; verdicts?: Record<string, unknown> } | { ok: false; error: string } {
  const given: unknown = r.reviewVerdicts;
  if (given === undefined || (given && typeof given === 'object' && !Array.isArray(given) && Object.keys(given).length === 0)) return { ok: true };
  const ids = new Set([
    ...scorecardFindingIds(this.root() ?? undefined, this.store),
    ...owedFindingsOf(src).map((f) => f.id),
    ...realFindingIds(src),
    ...(rc.reviewOf?.findings ?? []).flatMap((f) => (f.id ? [f.id] : []))
  ]);
  const check = reviewVerdictsRequest({ verdicts: given }, [...ids]);
  return check.ok ? { ok: true, verdicts: check.verdicts } : check;
}



/** The reviewer's verdicts: on the card for the close gate (merged with its earlier rounds) and in
 *  merge-review-verdicts.json, so the scorecard counts them judged and no verdict line stays owed. */
export function recordReviewerVerdicts(this: HiveManager, src: HiveTask, verdicts: Record<string, unknown>, by: string): void {
  const prior = (src as { reviewVerdicts?: unknown }).reviewVerdicts;
  const kept = reviewerSeatIdsOf(this.registry().agents as never).includes(String(src.reviewVerdictsBy)) && prior && typeof prior === 'object' && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
  this.patchTask(src.id, { reviewVerdicts: withVerdicts(kept, verdicts), reviewVerdictsBy: by } as Partial<HiveTask>);
  const root = this.root();
  if (!root) return;
  let reason: string | undefined;
  try { writeReviewVerdicts(root, verdicts, this.store); } catch (e) { reason = (e as Error).message; }
  this.appendLog({ kind: REVIEW_VERDICTS_ACT, from: by, cardId: src.id, ok: !reason, ...(reason ? { reason } : {}) });
}



/** Leftovers that get no card go onto the reviewed card's notes; one already noted there is not repeated. */
function noteLeftovers(hive: HiveManager, src: HiveTask, why: string, leftovers: readonly ReviewLeftover[]): void {
  const prior = (hive.reviewLedger().find((c) => c.id === src.id) as { notes?: unknown } | undefined)?.notes ?? (src as { notes?: unknown }).notes;
  const had = Array.isArray(prior) ? prior.join('\n') : String(prior ?? '');
  const fresh = leftovers.map((l) => `${l.title} (${l.scenario})`).filter((l) => !had.includes(l));
  if (!fresh.length) return;
  hive.patchTask(src.id, { notes: joinNote(prior, `review leftovers not filed (${why}): ${fresh.join('; ')}`) ?? prior } as Partial<Omit<HiveTask, 'id'>>);
}

/** Process claims (test/process-claims-review.test.cjs): what fileReviewLeftovers does with a report's leftovers. */
export const LEFTOVERS_CLAIM = 'leftovers become low-priority pool cards';
export const LEFTOVER_NOTES_CLAIM = 'a leftover card\'s own leftovers, and a PokeCamp code leftover with no stated harm, go in the reviewed card\'s notes instead';

/** Each leftover becomes its own pool card related to the reviewed card; a title already filed for it is not filed again.
 *  One below the bar for a Camp card (shared/campCardBar) goes onto the reviewed card's notes instead. */
export function fileReviewLeftovers(this: HiveManager, src: HiveTask, leftovers: readonly ReviewLeftover[]): string[] {
  const ids: string[] = [];
  if (src.leftoverOf) {
    // A leftover card's own review files nothing: the titles go onto its notes.
    noteLeftovers(this, src, 'a leftover card spawns none', leftovers);
    return ids;
  }
  const belowBar = (l: ReviewLeftover): boolean => campCardBarError({ project: src.project, kind: 'code', harm: l.harm, harmEvidence: l.harmEvidence }) !== undefined;
  noteLeftovers(this, src, 'below the bar for a Camp card', leftovers.filter(belowBar));
  for (const { title, scenario, ...stated } of leftovers.filter((l) => !belowBar(l))) {
    const t = title.trim();
    const existing = this.reviewLedger().find((c) => c.title === t && Array.isArray(c.related) && c.related.includes(src.id));
    if (existing) { ids.push(existing.id); continue; }
    const id = this.harnessCardId('lo');
    const card = {
      id, title: t, status: 'todo', assignment: 'pool', project: src.project, priority: 'low', kind: 'code', leftoverOf: src.id, ...harmFieldsOf(stated), ...(isPinLeftover(t, scenario) ? { lane: PIN_LANE } : {}),
      related: [src.id], dependsOn: [], createdAt: new Date().toISOString(),
      description: `Leftover from the review of ${src.id} (${src.title ?? ''}): ${t}\n\nScenario: ${scenario.trim()}`
    } as unknown as HiveTask;
    this.writeTasks([...this.reviewLedger(), card]);
    this.appendLog({ kind: 'review-leftover', id: src.id, card: id, title: t });
    ids.push(id);
  }
  return ids;
}



/** A dropped report sends nothing back a second time, but its fixes may not be the ones already sent: they join the
 *  card's notes, which every later start packet carries. Not sendBackHistory, whose entries each count as a send-back. */
function keepDroppedFixes(hive: HiveManager, cardId: string, fixList: string, head: string | undefined): void {
  const card = hive.cardRecord(cardId) as (HiveTask & { notes?: unknown }) | null;
  if (!card || !fixList) return;
  const note = `Reviewer fixes${head ? ` at ${head.slice(0, 7)}` : ''}, reported after the card had been sent back:\n${fixList}`;
  if (String(card.notes ?? '').includes(note)) return;
  const notes = joinNote(card.notes, note);
  if (notes !== undefined) hive.patchTask(cardId, { notes } as Partial<Omit<HiveTask, 'id'>>);
}

/** A send_back goes through the rework path a Boss rework takes: the fix list, the reviewer's escalate; a pool card returns to the pool. */
export function reviewSendBack(this: HiveManager, src: HiveTask, r: ReviewReport, by: string, head: string | undefined, mark?: string): void {
  // Card 417: a branch already on the target closes as merged (or holds for an owed question), not sent back.
  if (closeIfLanded.call(this, src.id, { head }) !== 'not-landed') return;
  const fixList = r.fixes.map((f, i) => `${i + 1}. ${f.where}: ${f.scenario}; expected: ${f.expected}`).join('\n');
  if (dropSentBackWork(this, 'review-send-back', { cardId: src.id, head, mark })) { keepDroppedFixes(this, src.id, fixList, head); return; }
  const assignee = cardOwner(src);
  const n = (typeof src.reviewSendBacks === 'number' ? src.reviewSendBacks : 0) + 1;
  this.patchTask(src.id, { reviewSendBacks: n });
  if (!assignee) {
    // No worker to send it to: the review wait ends and the Boss decides who takes the fix list.
    const reason = 'the reviewer sent it back, but the card has no assignee to take the fixes';
    this.patchTask(src.id, { review: undefined, bossTriage: { at: new Date().toISOString(), reason, waitingOn: 'boss' } });
    this.bossException(src.id, 'send-back', `send-back-unassigned:${n}`, `${src.id}: reviewer send-back with no assignee`, `The reviewer (${by}) sent ${src.id}${head ? ` @ ${head.slice(0, 7)}` : ''} back, but the card has no assignee, so nothing was sent. Assign it or rework it to a worker with this fix list:\n${fixList}`);
    return;
  }
  const msg = this.normalize({
    to: assignee, act: 'request', subject: `Rework ${src.id}: review send-back ${n}`,
    body: `The reviewer sent back ${src.branch ?? src.id}${head ? ` @ ${head.slice(0, 7)}` : ''}. ${r.noCodeChange ? 'Settle each and send a new done' : 'Fix each, commit, and send a new done'}:\n${fixList}`,
    rework: src.id, escalate: r.escalate, ...(r.noCodeChange ? { noCodeChange: true } : {})
  } as Partial<HiveMessage>, by);
  msg.reworkHead = head;
  const out = this.applyRework(by, msg); // card 2478: the fix list goes on the card, nothing is mailed
  if (!out.ok) return;
  if (n >= REVIEW_SEND_BACK_BOSS_AT) {
    this.bossException(src.id, 'send-back', `send-back:${n}`, `${src.id}: send-back ${n} from the reviewer`, `The reviewer sent ${src.id} back for the ${n === 3 ? 'third' : `${n}th`} time (${assignee}). Fix list:\n${fixList}\nIf the approach keeps failing, rethink the card rather than its edges.`);
  }
}



/** Still on its tests step: tests committed (testsReady then "implement"), checkpoint unsettled. Same test as refuseDoneAtTestsStep. */
function atTestsStep(this: HiveManager, card: HiveTask, head: string | undefined, repos: ReadonlyArray<string | undefined>): TestsStepHoldReason | undefined {
  const ready = (card as { testsReady?: { then?: unknown; head?: string; branch?: string; worktree?: string } }).testsReady;
  if (ready?.then !== 'implement' || (card.testsCheckpoint !== undefined && !settledOnRedDeclaredRun(card))) return undefined;
  // Card 839: a card whose tests step was turned off (tests:false, or steps with none) is not on a tests step.
  if (!cardSteps(card as unknown as Parameters<typeof cardSteps>[0]).some(isTestsStep)) return undefined;
  // Card 797: held unless the head carries implement commits past the tests head; an unresolvable head stays held.
  return this.testsStepHeadHeld(card.id, ready, head, [...repos, ready.worktree]);
}

/** Card 797: why the tests step still holds at this head (judgeTestsStepHead); undefined when the head carries implement work. */
export function testsStepHeadHeld(this: HiveManager, cardId: string, ready: { head?: string; branch?: string; formerBranch?: string; worktree?: string }, head: string | undefined, repos: ReadonlyArray<string | undefined>, claudePaths?: readonly string[]): TestsStepHoldReason | undefined {
  const git: TestsStepGit = this.ffMergeDeps?.git ? (d, a) => this.ffMergeDeps!.git!(d, a) : (d, a) => this.gitRead(d, a);
  const ledger = this.reviewLedger();
  const deps = this.ffRepoDeps();
  const card = cardWithId(ledger, cardId);
  const kind = card ? resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos) : null;
  const targets = kind ? [targetBranch(kind, deps?.bases)] : [];
  // The patch counts only when Camp has a claude-config folder to apply it to. A done names its own; later callers read the card's,
  // unless a send-back has made it an earlier cycle's.
  const claude = this.claudeConfigDir ? claudePaths ?? claudeCurrentPaths(card as HiveTask | undefined) : undefined;
  return judgeTestsStepHead(git, ready, head, repos, cardOwnsBranch(cardId, (id) => !!cardWithId(ledger, id)), targets, claude).held;
}

/** An accept that judged another head than the card's unmerged branch: nothing closes or merges, and a review opens at that branch. */
function reviewAtWork(hive: HiveManager, cardId: string, work: BranchWork, r: ReviewReport, by: string, done?: { from: string; subject: string; body: string }): void {
  hive.appendLog({ kind: 'review-accept-other-head', id: cardId, by, accepted: r.head ?? null, branch: work.branch, head: work.head });
  hive.openReviewCard(cardId, { ...work, ...(done ? { done } : {}) });
}

/** Card 1240: an accept that would leave a named branch unmerged holds the card for the Boss, naming each branch and why. */
function holdUnmerged(hive: HiveManager, cardId: string, reviewId: string, by: string, project: string, lacks: ReadonlyArray<{ branch: string; head?: string; reason: string }>, done?: { from: string; subject: string; body: string }): void {
  const failing = [...lacks].sort((a, b) => a.branch.localeCompare(b.branch));
  const key = `unmerged:${reviewId}:${failing.map((f) => `${f.branch}@${f.head ?? `missing:${f.reason}`}`).join(',')}`;
  const reason = `the done names ${failing.length === 1 ? 'a branch' : 'branches'} not on the ${project} base`;
  hive.patchTask(cardId, { review: undefined, bossTriage: { at: new Date().toISOString(), reason, waitingOn: 'boss', ...(done ? { done } : {}) } });
  hive.appendLog({ kind: 'review-held-unmerged', id: cardId, project, branches: failing.map((f) => f.branch) });
  hive.bossException(cardId, 'unmerged', key, `${cardId}: reviewer accepted, branch not merged`, `The reviewer (${by}) accepted ${cardId} (${project}), but nothing merged and the card stays open:\n${failing.map((f) => `- ${f.reason.startsWith(f.branch) ? f.reason : `${f.branch}: ${f.reason}`}`).join('\n')}\nFix the branch or the ${project} entry in projects.json, then have the worker send a new done; or close the card yourself.`);
}

/** Process claim (test/process-claims.test.cjs): what an accept does. */
export const ACCEPT_CLAIM = 'on its accept the harness merges the reviewed head and closes the card with the reviewer\'s coverage, tokens and merge-review verdicts';

/** Card 658: Lime said yes to "send it to a reviewer? ... an accept merges", which carries no approve action, so nothing was
 *  recorded then. The accept records it for the accepted head. An ask that owes an image keeps its own merge ask. */
function recordAskedAccept(hive: HiveManager, cardId: string): void {
  const card = hive.reviewLedger().find((t) => t.id === cardId);
  if (!card?.reviewPassed || card.limeApproval) return;
  const raw = card as unknown as Record<string, unknown>;
  const said = acceptMergesByAsk(card);
  const action = said && approvalSourceOf(raw);
  if (!said || !action || mergeAskLook(raw, action, hive.root() ?? '').needsMedia) return;
  hive.recordApprovalFromAnswer(card, said.a, { ...action, q: said.q, tokensAtAsk: card.tokens ?? null });
}

/** An accept: Lime's gates hold it with one Boss mail; otherwise the worker's done is replayed through the merge path,
 *  which merges the accepted head and closes the card (closeReplayedReviewDone). A head the branch has moved past merges nothing. */
export function reviewAccept(this: HiveManager, src: HiveTask, rc: HiveTask, r: ReviewReport, by: string): void {
  const given = rc.reviewOf!;
  if (dropSentBackWork(this, 'review-accept', { cardId: src.id, head: given.head, dir: given.worktree ?? given.repo, mark: given.sentBackMark })) return;
  // A review that names no branch takes the card's unmerged one: the accept covers it at the reported head and no other.
  const live = this.reviewLedger().find((t) => t.id === src.id) ?? src;
  const keptDone = live.review?.done ?? rc.review?.done ?? live.bossTriage?.done;
  const work = given.branch ? undefined : unmergedCardBranch(this, live, keptDone);
  const covered = !!work && work.head === r.head;
  const of = covered ? { ...given, ...work } : given;
  if (covered && dropSentBackWork(this, 'review-accept', { cardId: src.id, head: of.head, dir: of.worktree ?? of.repo })) return;
  const tip = of.repo && of.branch ? this.resolveBranchHead(of.repo, of.branch) : undefined;
  if (of.branch && of.head && tip && tip !== of.head) {
    // Card 3523: ask first, while the review wait still names the author (the ask ends the wait itself).
      const ask = `${src.id}: send a done at ${tip.slice(0, 7)}. The reviewer accepted ${of.head.slice(0, 7)}, but ${of.branch} has moved to ${tip.slice(0, 7)} since, so nothing merged. Send a done for ${tip.slice(0, 7)} so the reviewer sees what merges.`;
      const moved = this.askForFreshDone(src.id, replayAuthor(src as never), { subject: `Send a done at ${tip.slice(0, 7)} for ${src.id}`, body: ask, note: ask });
    if (!moved) this.patchTask(src.id, { review: undefined });
    return;
  }
  const claude = claudeAccept(this.reviewLedger().find((t) => t.id === src.id) ?? src, of.claudeHead);
  if (!claude) {
    // The done that brought the newer commit opens its own review.
    this.appendLog({ kind: 'review-accept-refused-claude-moved', id: src.id, by, reviewed: of.claudeHead ?? null });
    this.patchTask(src.id, { review: undefined });
    return;
  }
  // A card still on its tests step has nothing to merge yet: closing it ("nothing to merge") or merging the tests head
  // ships failing tests (card 1247). The accept only clears the review; the worker goes on to the implement step.
  // Card 868: an untyped review names no head, so judge by the branch tip (the tip of the testsReady branch when the review names none).
  // Card 797: no head on the review resolves the testsReady branch tip (the review's own branch tip first).
  const acceptHeld = atTestsStep.call(this, src, of.head ?? work?.head ?? tip, [of.repo ?? work?.repo]);
  if (acceptHeld) {
    this.appendLog({ kind: 'review-accept-refused-tests-step', id: src.id, by, head: of.head ?? null, reason: acceptHeld });
      const ask = `${src.id}: the reviewer accepted, but the card is still on its tests step (checkpoint not settled), so nothing closed or merged. Implement the tests, then send your done.`;
      const moved = this.askForFreshDone(src.id, replayAuthor(src as never), { subject: `Implement the tests, then send your done for ${src.id}`, body: ask, note: ask });
    if (!moved) this.patchTask(src.id, { review: undefined });
    return;
  }
  // A ~/.claude change for Lime: the accept posts the ask, and only the answer applies it and closes the card.
  const forLime = this.reviewLedger().find((t) => t.id === src.id) ?? src;
  if (of.claudeHead && limeChangeOpen(forLime)) {
    askLime(this, src.id, sendBackMark(forLime), { coverage: r.coverage as HiveTask['coverage'], ...claudeAnswer(src), ...(r.tokens !== undefined ? { tokens: keepApproval(r.tokens, src.tokens) as HiveTask['tokens'] } : {}) });
    return;
  }
  if (work && !covered) { reviewAtWork(this, src.id, work, r, by, keptDone); return; }
  const left = of.branch ? leftByAccept(this, live, of.head ?? tip ?? r.head ?? '', keptDone) : [];
  if (left.length) {
    const lacks = left.map((w) => ({ branch: w.branch, head: w.head, reason: `${w.branch} @ ${w.head.slice(0, 7)} is not merged into ${w.target} and the accepted ${of.branch} does not contain it` }));
    holdUnmerged(this, src.id, rc.id, by, String(live.project || 'project'), lacks, keptDone);
    return;
  }
  // parseReviewReport refused invalid tokens back to the reviewer, so a present value is a valid one.
  const tokens = r.tokens !== undefined ? keepApproval(r.tokens, src.tokens) : undefined;
  const patch: Partial<HiveTask> = {
    coverage: r.coverage as HiveTask['coverage'],
    ...claude,
    ...claudeAnswer(src),
    ...(tokens ? { tokens: tokens as HiveTask['tokens'] } : {}),
    // Card 1167: a review opened at the branch the done named (no typed card.branch) types it, so the replay matches reviewPassed.
    ...((!src.branch || covered) && of.branch && of.head && of.repo ? { branch: of.branch } : {}),
    ...(of.branch && of.head && of.repo ? { reviewPassed: { repo: of.repo, worktree: of.worktree ?? '', branch: of.branch, target: of.target ?? '', head: of.head, step: currentStep(src as never).number, ...(tokens ? { tokens: tokens as never } : {}), coverage: r.coverage as never } } : {})
  };
  const before = this.reviewLedger().find((t) => t.id === src.id);
  if (!before || before.status === 'done') return;
  // This accept is newer than the send-back at its head (dropSentBackWork passed it). Left on, the mark refuses the replayed
  // done and its merge. One that answers with new ~/.claude files keeps the mark: claudeAccepted on it says so.
  if (of.head && !patch.sentBackHead && before.sentBackHead?.head === of.head) patch.sentBackHead = undefined;
  this.patchTask(src.id, patch);
  recordAskedAccept(this, src.id);
  const card = this.reviewLedger().find((t) => t.id === src.id);
  if (!card) return;
  const raw = card as unknown as Record<string, unknown>;
  // Card 650: a visual card with a branch to merge cannot advance to Lime or merge without a valid Snivy PASS at the resolved tip.
  const reviewSrc = { repo: of.repo, worktree: of.worktree, branch: of.branch, target: of.target, head: of.head };
  if (of.branch && cardNeedsVisualVerdict(raw, reviewSrc)) {
    const { tip: resolvedTip, pass } = this.visualPassAtHead(card, reviewSrc);
    if (!pass.ok) {
      const fresh = this.reviewLedger().find((t) => t.id === src.id) ?? card;
      const note = noVisualVerdictInstruction(src.id, resolvedTip, pass.reason);
      // The accept stays on the card, so the ask names its author: the pool claims no card with an accept, and the sweep drops it (card 627).
      const moved = this.askForFreshDone(src.id, replayAuthor(fresh as never), { subject: `No visual PASS at the reviewed head: ${src.id}`, body: note, note });
      if (!moved) this.patchTask(src.id, { review: undefined, bossTriage: undefined });
      this.appendLog({ kind: 'review-accept-refused-visual-verdict', id: src.id, by, head: resolvedTip ?? null, reason: pass.reason });
      return;
    }
  }
  // Lime's yes may have landed before the accept: it covers this head, so the accept's replay merges.
  const look = of.repo && of.branch ? { repo: of.repo, target: of.target ?? '', head: of.head || `refs/heads/${of.branch}` } : undefined;
  const answered = approvalAnswersHold(raw, of);
  if (answered) {
    const lift = card.bossTriage && holdWaiter(card.bossTriage) === 'lime' ? { bossTriage: undefined } : {};
    if (answered.humanQA || 'bossTriage' in lift) this.patchTask(src.id, { ...answered, ...lift });
  }
  // Card 467: a card with no branch or merge to approve (a review-only gate) never asks Lime for a merge approval.
  const hasMerge = mergeAskOwed(raw, { repo: of.repo, worktree: of.worktree, branch: of.branch, target: of.target, head: of.head });
  // Card 795: the owed ask already on a card with nothing to merge is Lime's pick, not a merge approval.
  const owedAskOnly = !!card.owedQuestion && askedHere(raw) && !of.branch && !needsLimeApproval({ ...raw, humanQA: [] }) && !this.doneNamesUnmergedBranch(src, rc);
  if (!answered && (declaresNetHigher(raw) || (needsLimeApproval(raw, look) && hasMerge && !owedAskOnly))) {
    const reason = declaresNetHigher(raw) ? 'tokens.net is higher, so the merge needs Lime\'s approval' : 'the card needs Lime\'s approval';
    if (this.routeBossHold(src.id, 'approval', { reason, source: { repo: of.repo, worktree: of.worktree, branch: of.branch, target: of.target, head: of.head } })) return;
    // A review-only art gate (no branch to merge) is the Boss's to rule on, never Lime's merge ask.
    const reviewOnly = askNeedsMedia(raw) && raw.bugFix !== true && !approvalSourceOf(raw, { repo: of.repo, worktree: of.worktree, branch: of.branch, target: of.target, head: of.head });
    this.patchTask(src.id, { review: undefined, bossTriage: { at: new Date().toISOString(), reason, waitingOn: reviewOnly ? 'boss' : 'lime' }, ...(declaresNetHigher(raw) ? { approvalRequired: true } : {}) });
    const accepted = `The reviewer (${by}) accepted ${src.id}${of.head ? ` at ${of.head.slice(0, 7)}` : ''}; ${reason}. Nothing merged.`;
    if (reviewOnly) this.bossException(src.id, 'needs_boss', `needs_boss:${of.head ?? rc.id}`, `${src.id}: review-only gate accepted, no branch to merge`, `${accepted} It has no branch, so there is no merge to approve; rule on the gate yourself.`);
    else this.bossException(src.id, 'lime', `lime:${of.head ?? rc.id}`, `${src.id}: reviewer accepted, ${reason}`, `${accepted} ${approvalHoldInstruction(card as never)}`);
    return;
  }
  const claimed = of.branch ? undefined : this.doneNamesUnmergedBranch(src, rc);
  // Card 1240: a code card whose done names a branch that is not on its base never closes "nothing to merge". A lone
  // claim the merge path can replay merges; anything else holds for the Boss, naming each branch and why. A legacy
  // GT/HoHo/Camp card with a replayable claim replays it as before, whatever else its done names.
  const backstop = of.branch ? undefined : this.unmergedDoneClaims(src, rc);
  if (backstop?.failing.length && !(claimed && (backstop.legacy || backstop.claims.length === 1))) {
    holdUnmerged(this, src.id, rc.id, by, backstop.project, backstop.failing, card.review?.done ?? rc.review?.done ?? card.bossTriage?.done);
    return;
  }
  if (!of.branch && !claimed) {
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: this.reviewLedger(), now: new Date().toISOString(), body: { id: src.id, status: 'done', result: `The reviewer (${by}) accepted; nothing to merge.`, ...(tokens ? { tokens } : {}), coverage: r.coverage } });
    const outcome = p.ok && p.kind === 'patch' ? this.closeTask(src.id, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined }) : 'refused';
    if (outcome === 'closed' || outcome === 'held') {
      this.appendLog({ kind: outcome === 'held' ? 'review-close-held' : 'review-closed', id: src.id, by });
      return;
    }
    this.bossException(src.id, 'close', `close:${rc.id}`, `${src.id}: reviewer accepted, close refused`, `The reviewer (${by}) accepted ${src.id}, but the close was refused: ${p.ok ? 'the ledger changed' : p.reason}`);
    return;
  }
  if (claimed && claimed.head !== r.head) { reviewAtWork(this, src.id, claimed, r, by, keptDone); return; }
  if (claimed) {
    // The typed branch was never set: the branch the done named is the accepted work, so the replay merges it (no second review).
    const worktree = findWorktree(claimed.repo, claimed.branch);
    this.patchTask(src.id, { branch: claimed.branch, reviewPassed: { repo: claimed.repo, worktree: worktree ?? '', branch: claimed.branch, target: claimed.target, head: claimed.head, step: currentStep(src as never).number, ...(tokens ? { tokens: tokens as never } : {}), coverage: r.coverage as never } });
  }
  this.replayReviewedDone(src.id);
}



/** Builds before 69553452f wrote a replay per Camp start as review-accepted-<card>-<ms>.json; each copy queued its own
 *  Camp suite. Move them to .sent so the single review-accepted-<card>.json is the card's one queued done. */
/** A harness copy of an accepted done (card 3093). It is bound to the card it names, never re-bound to the session's card.
 *  It leaves the outbox either way: a closed card's copy is dropped as moot, and a card that is no longer the sender's is
 *  archived as superseded. Returns true when the copy goes on to be routed (marked msg.replay). */
export function settleReviewReplay(this: HiveManager, sender: string, msg: HiveMessage, outbox: string, file: string, full: string): boolean {
  const cardId = msg.cardId as string;
  this.openLedgerBatch();
  // An unreadable ledger says nothing about the card: keep the copy in the outbox and settle it on a later pass.
  if (!this.ledgerBatch) return false;
  const card = (this.ledgerBatch.tasks as HiveTask[]).find((t) => t?.id === cardId);
  const archiveAs = (prefix: string, kind: 'review-replay-moot' | 'review-replay-superseded'): false => {
    try { this.store.rename(full, join(outbox, '.sent', `${prefix}${file}`)); } catch { /* noop */ }
    this.appendLog({ kind, from: sender, id: cardId, file });
    return false;
  };
  const stale = staleReplayOf(card, sender);
  if (stale) return archiveAs(stale === 'review-replay-moot' ? 'moot-' : 'superseded-', stale);
  msg.replay = true;
  return true;
}

export function archiveStaleReplays(this: HiveManager, outbox: string, cardId: string): void {
  const prefix = `review-accepted-${cardId}-`;
  const stale = this.store.readdir(outbox).filter((f) => f.startsWith(prefix) && STALE_REPLAY_SUFFIX.test(f.slice(prefix.length)));
  if (!stale.length) return;
  this.store.mkdirp(join(outbox, '.sent'));
  for (const f of stale) {
    const full = join(outbox, f);
    try { this.store.rename(full, join(outbox, '.sent', `superseded-${f}`)); } catch { continue; }
    this.campSuiteOutbox.delete(full);
    this.campSuiteRetries.delete(full);
  }
  this.appendLog({ kind: 'review-replay-leftovers-archived', id: cardId, count: stale.length });
}



/** A card whose work is code: a code step, or (with no step list) kind code. */
function isCodeCard(card: HiveTask): boolean {
  return Array.isArray(card.steps) ? cardSteps(card as never).some((s) => s.kind === 'code') : card.kind === 'code';
}



const LEGACY_KINDS: ReadonlySet<string> = new Set(['GT', 'HoHo', 'Camp']);

/** Card 1240: the branches a code card's kept done names that are not on its project's base, each with why, read from the
 *  LIVE projects.json (never a pinned map). Undefined when the backstop does not apply: no done, not a code card, a
 *  claude-config fence, a project with no repo entry, or no branch claims. */
export function unmergedDoneClaims(this: HiveManager, src: HiveTask, rc: HiveTask): { claims: string[]; failing: Array<{ branch: string; head?: string; reason: string }>; project: string; legacy: boolean } | undefined {
  const card = this.reviewLedger().find((t) => t.id === src.id) ?? src;
  // A held card keeps the done it was held on, so the same accept again (or after a restart) re-checks it.
  const done = card.review?.done ?? rc.review?.done ?? card.bossTriage?.done;
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  if (!done || !project || isClaudeConfigFence((card as { fence?: unknown }).fence)) return undefined;
  if (!isCodeCard(card)) return undefined;
  const root = this.root();
  const entry = (root ? projectEntries(root) : []).find((e) => normProjectName(e.name) === normProjectName(project));
  if (!entry && root) {
    // Card 862: projectEntries drops a refused entry (relative/~ repo, no repo key) silently; hold the accept instead.
    const strict = projectEntry(root, project);
    if (!strict.ok && /"repo"/.test(strict.error)) {
      const claims = [...new Set(doneBranchClaims(done as never))];
      if (!claims.length) return undefined;
      const reason = `the ${project} entry in ${join(root, PROJECTS_FILE)} is refused: ${strict.error}`;
      return { claims, project, legacy: false, failing: claims.map((branch) => ({ branch, reason })) };
    }
  }
  if (!entry || !entry.repo) return undefined;
  const live = mergeProjects(root);
  const kind = Object.keys(live.repos).find((k) => !!live.repos[k] && normProjectName(projectForKind(k)) === normProjectName(entry.name));
  const repo = kind ? live.repos[kind] : undefined;
  const target = kind ? targetBranch(kind, live.bases) : (entry.base ?? '');
  const claims = [...new Set(doneBranchClaims(done as never))].filter((b) => b !== target);
  if (!claims.length) return undefined;
  const file = join(root ?? '', PROJECTS_FILE);
  const legacy = !!kind && LEGACY_KINDS.has(kind);
  const whole = (reason: string) => ({ claims, project: entry.name, legacy, failing: claims.map((branch) => ({ branch, reason })) });
  if (!kind || !repo) return whole(`the ${entry.name} entry in ${file} is refused: ${live.problems.find((p) => p.includes(entry.name)) ?? 'it is not a merge repo'}`);
  if (!this.store.exists(repo)) return whole(`the ${entry.name} repo ${repo} named in ${file} does not exist on disk`);
  if (!target) return whole(`the ${entry.name} entry in ${file} has no base: add a "base" branch to it so its cards can merge`);
  const failing: Array<{ branch: string; head?: string; reason: string }> = [];
  // Card 856: "branch all ..." in prose reads as a claim of "all". A worker branch is <worker>/<card>, so a slashless
  // claim that names no branch in the repo is a word, not a claim.
  const real = claims.filter((b) => b.includes('/') || !!this.resolveBranchHead(repo, b));
  if (!real.length) return undefined;
  for (const branch of real) {
    const head = this.resolveBranchHead(repo, branch);
    // A legacy GT/HoHo/Camp card keeps its old behaviour: a branch merged then deleted closes as nothing to merge.
    if (!head) { if (!LEGACY_KINDS.has(kind)) failing.push({ branch, reason: `${branch} not found in ${repo}` }); continue; }
    const x = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', head, target], { encoding: 'utf8' });
    if (x.status === 0) continue;
    if (x.status === 1) failing.push({ branch, head, reason: `${branch} @ ${head.slice(0, 7)} is not merged into ${target}` });
    else failing.push({ branch, head, reason: `git merge-base --is-ancestor ${branch} ${target} failed in ${repo}: ${(x.stderr || x.stdout || `exit ${x.status}`).trim()}` });
  }
  return { claims: real, project: entry.name, legacy, failing };
}



/** True when the card's kept done names a branch that exists in the card's repo and is not yet on the target: an accept
 *  must replay that done through the merge path, never close the card over it as "nothing to merge". */
export function doneNamesUnmergedBranch(this: HiveManager, src: HiveTask, rc: HiveTask): { repo: string; branch: string; head: string; target: string } | undefined {
  const card = this.reviewLedger().find((t) => t.id === src.id) ?? src;
  const done = card.review?.done ?? rc.review?.done ?? card.bossTriage?.done;
  const deps = this.ffRepoDeps();
  const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos);
  const repo = kind ? deps?.repos?.[kind] : undefined;
  if (!done || !kind || !repo) return undefined;
  // A projects.json-derived project (card 1240) replays a claimed branch for code cards only; GT/HoHo/Camp keep today's rule.
  if (!Object.prototype.hasOwnProperty.call(INTEGRATION_BRANCH, kind) && !isCodeCard(card)) return undefined;
  const target = targetBranch(kind, deps?.bases);
  if (!target) return undefined;
  const git = (args: string[]) => this.ffMergeDeps?.git ? this.ffMergeDeps.git(repo, args) : (() => { const x = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); return { status: x.status ?? 1, stdout: x.stdout ?? '' }; })();
  for (const b of doneBranchClaims(done as never)) {
    if (b === target) continue;
    const head = this.resolveBranchHead(repo, b);
    // Only exit 1 means "not an ancestor"; any other failure (128: a bad ref) proves nothing.
    if (head && git(['merge-base', '--is-ancestor', head, target]).status === 1) return { repo, branch: b, head, target };
  }
  return undefined;
}



interface BranchWork { repo: string; branch: string; head: string; target: string; worktree?: string }

/** The card's unmerged branch when no typed field names it, as on a card handed from one worker to another. In order: a
 *  `<worker>/<card id>` branch the done names, whoever created it; the done sender's own branch it names (its only claim,
 *  or a GT/HoHo/Camp card); with no branch named, the newest `<worker>/<card id>` branch in the repo (code cards).
 *  Not reviewMergeInfo's to answer: the router sends a done with a branch there down the merge path, which skips a
 *  branch that is not the sender's. */
function unmergedCardBranch(hive: HiveManager, card: HiveTask, done?: { from?: string; subject?: string; body?: string }): BranchWork | undefined {
  const at = cardBranches(hive, card);
  if (!at) return undefined;
  const { repo, target, legacy, code, git, work, ofCard } = at;
  const first = (branches: readonly string[]): BranchWork | undefined => {
    for (const b of branches) { const w = work(b); if (w) return w; }
    return undefined;
  };
  // A slashless claim that names no branch is a word of prose ("branch all ..."), not a claim (card 856).
  const claims = done ? doneBranchClaims(done).filter((b) => b !== target && (b.includes('/') || !!hive.resolveBranchHead(repo, b))) : [];
  const named = first(claims.filter(ofCard));
  if (named) return named;
  const from = done?.from;
  if (from && (legacy || claims.length === 1)) {
    const own = first(claims.filter((b) => branchInWorkerNamespace(b, from, hive.registry().agents[from]?.name)));
    if (own) return own;
  }
  if (claims.length || !code) return undefined;
  const refs = git(repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:strip=2)', `--no-merged=refs/heads/${target}`, `refs/heads/*/${card.id}`]);
  return refs.status === 0 ? first(refs.stdout.split('\n').map((l) => l.trim()).filter(ofCard)) : undefined;
}

/** The branch in the card's project repo that holds commits its base lacks, or undefined. */
export function cardRepoBranch(this: HiveManager, card: HiveTask, done?: { from?: string; subject?: string; body?: string }): string | undefined {
  return (unmergedCardBranch(this, card, done) ?? unmergedCardBranch(this, card))?.branch ?? this.reviewMergeInfo(card, done).branch;
}

/** The card's other `<worker>/<card id>` branches the done names that hold unmerged commits the accepted head lacks:
 *  one accept covers one head, so merging it would close the card over them. */
function leftByAccept(hive: HiveManager, card: HiveTask, accepted: string, done?: { subject?: string; body?: string }): BranchWork[] {
  const at = done ? cardBranches(hive, card) : undefined;
  if (!done || !at) return [];
  const held = (head: string): boolean => {
    if (hive.gitAncestor(at.repo, head, accepted) === true) return true;
    // A rebased copy of the accepted commits is not left behind either.
    try { return landedIn(at.git, at.repo, head, accepted); } catch { return false; }
  };
  return [...new Set(doneBranchClaims(done).filter(at.ofCard))].flatMap((b) => at.work(b) ?? []).filter((w) => !held(w.head));
}

/** Where the card's branches live, and which of them still hold commits its base lacks. */
function cardBranches(hive: HiveManager, card: HiveTask) {
  if (card.merge === false) return undefined;
  const deps = hive.ffRepoDeps();
  const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps.repos);
  const repo = kind ? deps.repos?.[kind] : undefined;
  const target = kind ? targetBranch(kind, deps.bases) : '';
  if (!kind || !repo || !target) return undefined;
  const legacy = LEGACY_KINDS.has(kind);
  const code = isCodeCard(card);
  if (!legacy && !code) return undefined;
  const git = (cwd: string, args: string[]) => (hive.ffMergeDeps?.git ? hive.ffMergeDeps.git(cwd, args) : hive.gitRead(cwd, args));
  const work = (branch: string | undefined): BranchWork | undefined => {
    const head = branch ? hive.resolveBranchHead(repo, branch) : undefined;
    if (!branch || !head || hive.gitAncestor(repo, head, target) !== false) return undefined;
    // A rebased merge leaves the branch off the target by ancestry though its commits landed.
    try { if (landedIn(git, repo, head, `refs/heads/${target}`)) return undefined; } catch { /* unreadable: treat it as unmerged */ }
    const worktree = findWorktree(repo, branch, undefined, git);
    return { repo, branch, head, target, ...(worktree ? { worktree } : {}) };
  };
  const ofCard = (b: string): boolean => b.endsWith(`/${card.id}`);
  return { repo, target, legacy, code, git, work, ofCard };
}



/** Record one full Camp suite at this patch key; the third at an unchanged key logs one suite-repeat row (card 5585). */
export function suiteRan(this: HiveManager, cardId: string, branch: string, patchKey: string | undefined): void {
  if (!patchKey) return;
  const card = this.reviewLedger().find((t) => t.id === cardId);
  if (!card) return;
  const prior = card.suiteRuns;
  const runs = prior?.key === patchKey ? prior.runs + 1 : 1;
  const logged = prior?.key === patchKey && !!prior.logged;
  const log = runs >= 3 && !logged;
  this.patchTask(cardId, { suiteRuns: { key: patchKey, runs, ...(logged || log ? { logged: true } : {}) } });
  if (log) this.appendLog({ kind: 'suite-repeat', id: cardId, branch, runs, patchKey });
}

export function clearSuiteRuns(this: HiveManager, cardId: string): void {
  const card = this.reviewLedger().find((t) => t.id === cardId);
  if (card?.suiteRuns) this.patchTask(cardId, { suiteRuns: undefined });
}

/** The accept's head merged: later Camp starts skip it. Marked at the merge (markCardMerged), not at the replay or
 *  the suite end, so a restart mid-suite or mid-merge, a red suite or a rebase failure replays again. */
export function replayConcluded(this: HiveManager, cardId: string): void {
  const head = this.reviewLedger().find((t) => t.id === cardId)?.reviewPassed?.head;
  if (head) this.patchTask(cardId, { replayedHead: head });
}

/** The exact bytes of a replay file; the drain re-derives them from the ledger so a restart still recognises Camp's own file. */
export function replayDoneText(cardId: string, done: { subject?: string; body?: string }): string {
  return JSON.stringify({ to: 'boss', act: 'done', cardId, subject: done.subject || `${cardId} done`, body: done.body });
}

/** The done a replay carries: the kept copy, else the bare fallback; one derivation for the writer and the restart check. */
export function replayDoneOf(card: { id: string; assignee?: string; review?: { done?: { subject?: string; body?: string } } }): { subject?: string; body?: string } {
  return card.review?.done ?? { subject: `${card.id} done`, body: '' };
}

export const REPLAY_HASHES_FILE = 'replay-hashes.json';

/** Reads the saved hashes once per Camp start: a replay held in the outbox outlives the process that wrote it. */
export function loadReplayHashes(this: HiveManager): void {
  if (this.replayHashesLoaded) return;
  this.replayHashesLoaded = true;
  const root = this.root();
  const file = root ? join(root, REPLAY_HASHES_FILE) : null;
  if (!file || !this.store.exists(file)) return;
  try {
    for (const [path, hash] of Object.entries(JSON.parse(this.store.readText(file)) as Record<string, unknown>)) {
      if (typeof hash === 'string' && !this.replayFileHashes.has(path)) this.replayFileHashes.set(path, hash);
    }
  } catch (e) {
    this.appendLog({ kind: 'replay-hashes-load-failed', file, reason: String(e) });
  }
}

/** Records text as Camp's own content for a replay file. Rows are never dropped: a held replay sits in .sent/ and
 *  is renamed back later, and there is only one path per card and worker. */
export function recordReplayHash(this: HiveManager, full: string, text: string): void {
  this.loadReplayHashes();
  this.replayFileHashes.set(full, sha256Hex(text));
  const root = this.root();
  if (!root) return;
  const file = join(root, REPLAY_HASHES_FILE);
  // A failed save costs only the restart check, so it never stops the replay.
  try { this.atomicWriteJson(file, Object.fromEntries(this.replayFileHashes)); } catch (e) {
    this.appendLog({ kind: 'replay-hashes-save-failed', file, reason: String(e) });
  }
}

/** True when Camp wrote this replay file's content, in this process or an earlier one. The card is only the fallback:
 *  its review and reviewPassed can change while the file is held. */
export function isOwnReplayFile(this: HiveManager, full: string, file: string, raw: string): boolean {
  this.loadReplayHashes();
  return this.replayFileHashes.get(full) === sha256Hex(raw) || this.isHarnessReplayText(file, raw);
}

/** True when raw is what replayReviewedDone would write for this file's card now (no saved hash needed). */
export function isHarnessReplayText(this: HiveManager, file: string, raw: string): boolean {
  const m = /^review-accepted-(.+)\.json$/.exec(file);
  const card = m && this.reviewLedger().find((t) => t.id === m[1]);
  if (!card || card.status === 'done' || !replayAuthor(card) || !card.reviewPassed) return false;
  return replayDoneText(card.id, replayDoneOf(card)) === raw;
}

/** The accepted card's done goes through the merge path again, from the copy kept on the card (restart-safe). */
export function replayReviewedDone(this: HiveManager, cardId: string): void {
  const root = this.root();
  const card = this.reviewLedger().find((t) => t.id === cardId);
  if (!root || !card || card.status === 'done') return;
  // Card 868/797: reviewPassed cleared at app start leaves no head, so the branch tip is judged. A tip that does not
  // resolve (worktree or branch gone) stays held: only implement commits past the tests head release the replay.
  const passed = card.reviewPassed as { head?: string; repo?: string; worktree?: string } | undefined;
  const mi = this.reviewMergeInfo(card);
  const replayHeld = atTestsStep.call(this, card, passed?.head ?? mi.head, [passed?.worktree, passed?.repo, mi.worktree, mi.repo]);
  if (replayHeld) { // a reviewPassed carried from before the tests-step guard must not replay into a merge
    this.patchTask(cardId, { review: undefined, reviewPassed: undefined });
    this.appendLog({ kind: 'review-accept-refused-tests-step', id: cardId, head: card.reviewPassed?.head ?? null, reason: replayHeld });
    return;
  }
  const owner = resendOwner(this, card);
  if (!owner) {
    this.bossException(cardId, 'merge', `replay-owner:${card.reviewPassed?.head ?? ''}`, `${cardId}: reviewer accepted, no worker to replay the done from`, `The reviewer accepted ${cardId}, but the card names no worker (no assignee, hand-off author or done sender), so nothing merged. Assign it to a worker to send a fresh done, or close it yourself.`);
    return;
  }
  // The done binds to its sender's cards (doneCard ledgerIndex): a released card with no author on it would refuse the replay.
  if (!cardOwner(card) && card.releasedBy !== owner) this.patchTask(cardId, { releasedBy: owner });
  const done = replayDoneOf(card);
  const outbox = join(root, 'agents', owner, 'outbox');
  try {
    this.store.mkdirp(outbox);
    this.archiveStaleReplays(outbox, cardId);
    // One file per card: a replay at every Camp start replaces the queued one instead of piling up beside it.
    const file = join(outbox, `review-accepted-${cardId}.json`);
    const text = replayDoneText(cardId, done);
    this.recordReplayHash(file, text);
    this.store.writeText(file, text);
    this.forgetCachedParse(file); // a raw write skips writeJson's invalidation; a same-tick, same-size replay would serve the old parse
  } catch (e) {
    this.bossException(cardId, 'merge', `replay:${card.reviewPassed?.head ?? ''}`, `${cardId}: reviewer accepted, the merge could not start`, `The accepted done could not be replayed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  this.replayedReviewDones.add(cardId);
  this.appendLog({ kind: 'review-accept-replayed', id: cardId });
  setTimeout(() => this.routeOnce(), 0);
}



/** Startup sweep (Camp restart): an accepted card not yet merged replays its done; a card whose merge review was
 *  running when Camp stopped runs it again. An open review card needs nothing: its state is on the ledger. */
export async function resumeReviewWaits(this: HiveManager): Promise<void> {
  for (const card of this.reviewLedger()) {
    if (card.status === 'done' || card.reviewOf) continue;
    if (card.mergeWait || card.askHold) continue; // retryMergeWaits replays mergeWait; askHold waits for Boss close
    // Card 887: a pool card that passed review but lost its review wait, with no owner and no queued done, is unclaimable.
    // A merge Lime approved is not stranded: resumeApprovedMerges lands it, and a requeue would hand it to a worker.
    if (card.reviewPassed && !card.review?.by && card.assignment === 'pool' && !card.assignee) {
      if (liveMergeApproval(card) !== undefined) continue;
      // A card that waits, or whose wait just ended, keeps its review: the passed-review sweep owns it.
      if (isCardBlocked(card, this.reviewLedger()) || answeredParker(card as never)) continue;
      const author = resendOwner(this, card);
      const root = this.root();
      // An ownerless card with no author is left to the replay-owner exception (the Boss assigns it).
      if (!author) continue;      const queued = !!root && this.store.readdir(join(root, 'agents', author, 'outbox')).includes(`review-accepted-${card.id}.json`);
      if (!queued && this.requeuePoolCard(card.id, 'harness: review passed but no owner could send the done; back to the pool', { preferredAssignee: author })) {
        this.appendLog({ kind: 'review-passed-stranded-requeued', id: card.id, author });
      }
      continue;
    }
    if (card.reviewPassed && card.review?.by) {
      // The worker was already told what its done lacks; the same stored done would only be declined again.
      if (card.replayDecline?.head === card.reviewPassed.head) this.appendLog({ kind: 'review-accept-replay-skipped', id: card.id, reason: card.replayDecline.reason });
      else if (card.replayedHead === card.reviewPassed.head) this.appendLog({ kind: 'review-accept-replay-skipped', id: card.id, reason: 'already replayed at this head' });
      else this.replayReviewedDone(card.id);
      continue;
    }
    if (card.review?.by && card.review.stage === 'merge-review' && !this.openReviewCardsOf(card.id).length) this.replayReviewedDone(card.id);
    else if (acceptLeftUnapplied(card) && !this.openReviewCardsOf(card.id).length) this.reapplyStoredAccept(card);
  }
  // A replayed merge-review stage must run its review: the accept marker is only for accepted cards.
  for (const card of this.reviewLedger()) if (card.review?.stage === 'merge-review' && !card.reviewPassed) this.replayedReviewDones.delete(card.id);
  sweepOwedVerdicts.call(this);
}



/** The reviewer's accept is on the card (its report at the open round) but nothing came of it: no reviewPassed, the
 *  review wait still open. Builds before replayAuthor dropped such an accept silently when the card named no worker. */
function acceptLeftUnapplied(card: HiveTask): boolean {
  const report = card.reviewReport as { verdict?: unknown; round?: unknown } | undefined;
  return !card.reviewPassed && card.review?.stage === 'reviewer' && !!card.review.by && typeof card.review.round === 'number' &&
    report?.verdict === 'accept' && report.round === card.review.round && !!card.review.reviewCard;
}

/** Runs the stored accept again (merge, hold or close, as reviewAccept decides), against the review card it answered.
 *  One that leaves a real finding unsettled is not applied: a new review opens, listing the findings. */
export function reapplyStoredAccept(this: HiveManager, card: HiveTask): void {
  const entry = [...(Array.isArray(card.reviewHistory) ? card.reviewHistory : [])].reverse().find((e) => e?.round === card.review?.round && e?.verdict === 'accept');
  const report = card.reviewReport as unknown as ReviewReport & { by?: string };
  const by = typeof report.by === 'string' ? report.by : card.review!.by!;
  const unsettled = standingRealFindings(this, card, report.reviewVerdicts);
  if (unsettled.length) {
    this.appendLog({ kind: 'review-accept-refused-real-findings', id: card.id, by, findings: unsettled.map((f) => f.id) });
    const tip = this.reviewMergeInfo(card, card.review?.done);
    const head = tip.head ?? entry?.head ?? card.review?.head;
    this.openReviewCard(card.id, { ...tip, ...(head ? { head } : {}), ...(card.review?.done ? { done: card.review.done } : {}), requestedBy: 'send-back' });
    return;
  }
  const rc = { id: card.review!.reviewCard!, reviewOf: { card: card.id, round: card.review!.round!, ...(entry?.head ? { head: entry.head } : {}), ...(entry?.branch ? { branch: entry.branch } : {}), ...(entry?.repo ? { repo: entry.repo } : {}) } } as unknown as HiveTask;
  this.appendLog({ kind: 'review-accept-reapplied', id: card.id, reviewCard: rc.id, by });
  this.reviewAccept(card, rc, report, by);
}

/** True when the card's done went to the reviewer and waits on its merge review (card 2441). */
export function reviewWaitingOnMerge(this: HiveManager, cardId: string | undefined): boolean {
  if (!cardId || !this.reviewFlowOn()) return false;
  const card = this.reviewLedger().find((t) => t.id === cardId);
  // Card 858: a by naming a gone reviewer (or the in-flight route mark) does not hold the card out of a new review.
  if (!card || card.status === 'done' || !card.review?.by || card.review.by === ROUTE_PENDING) return false;
  return this.reviewerLive(card.review.by) || this.validReviewWait(card);
}



/** The review card's merge facts from a merge-path result: the worker's branch tip, not a rebased candidate. */
export function reviewInfoOf(this: HiveManager, initial: { repo: string; branch: string; head: string; target: string; worktree?: string }, done?: { from?: string; subject?: string; body?: string }): { repo: string; branch: string; head: string; target: string; worktree?: string } {
  let branch = initial.branch;
  let tip = this.resolveBranchHead(initial.repo, initial.branch) ?? initial.head;
  let worktree = initial.worktree;
  // Card 950: the branch the worker's done names beats a stale resolvedBranch whose tip is an ancestor of it.
  if (done?.from) {
    const claims = doneBranchClaims(done as { subject?: string; body?: string }).filter((c) => c !== initial.branch && branchInWorkerNamespace(c, done.from as string));
    for (const c of claims) {
      const ctip = this.resolveBranchHead(initial.repo, c);
      if (!ctip || ctip === tip) continue;
      const rel = this.gitAncestor(initial.repo, tip, ctip);
      if (rel === undefined) {
        this.appendLog({ kind: 'review-head-ancestry-unknown', branch: initial.branch, claimed: c, repo: initial.repo });
        continue;
      }
      if (rel) { branch = c; tip = ctip; worktree = undefined; break; }
    }
  }
  worktree = worktree || findWorktree(initial.repo, branch);
  return { repo: initial.repo, branch, head: tip, target: initial.target, ...(worktree ? { worktree } : {}) };
}

/** true when `a` is an ancestor of `b`, false when it is not, undefined when git could not say (status other than 0/1, or a throw). */
export function gitAncestor(this: HiveManager, repo: string, a: string, b: string): boolean | undefined {
  try {
    const args = ['merge-base', '--is-ancestor', a, b];
    const r = this.ffMergeDeps?.git ? this.ffMergeDeps.git(repo, args) : this.gitRead(repo, args);
    return r.status === 0 ? true : r.status === 1 ? false : undefined;
  } catch { return undefined; }
}



/** The merge facts of a card held before its merge path (a tests-first handoff at its testsReady head). */
export function reviewMergeInfo(this: HiveManager, card: HiveTask, done?: { from?: string; subject?: string; body?: string }): { repo?: string; branch?: string; head?: string; target?: string; worktree?: string } {
  const ready = (card.testsReady ?? {}) as { branch?: unknown; worktree?: unknown; head?: unknown };
  const deps = this.ffRepoDeps();
  let kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos);
  let repo = kind ? deps?.repos?.[kind] : undefined;
  // A card with no repo kind still reviews at the branch its done names: the first repo that holds one.
  // A card whose project has a projects.json entry (even a refused one) never borrows another project's repo.
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  const listed = !!project && (this.root() ? projectEntries(this.root() as string) : []).some((e) => normProjectName(e.name) === normProjectName(project));
  if (!repo && done?.from && !listed) {
    const named = doneBranchClaims(done as { subject?: string; body?: string }).find((c) => c.toLowerCase().startsWith(`${senderWorkerName(done.from as string)}/`));
    const repos = Object.entries(this.ffRepoDeps()?.repos ?? {}) as Array<[string, string]>;
    const hit = named ? repos.find(([, r]) => !!r && !!this.resolveBranchHead(r, named)) : undefined;
    if (hit) { kind = hit[0] as typeof kind; repo = hit[1]; }
  }
  // The review head comes from the branch the worker's done names (a taken-over card still points at the old worker's branch).
  const prefix = done?.from ? `${senderWorkerName(done.from)}/` : undefined;
  const typedField = [card.branch, ready.branch].find((b): b is string => typeof b === 'string' && b.length > 0);
  // Card 1167: with no typed branch, the worker's own `<sender>/<cardId>` branch, when it has commits, is the one that holds the commits.
  const ahead = (b: string): boolean => {
    if (!repo || !kind || !this.resolveBranchHead(repo, b)) return false;
    const r = this.ffMergeDeps?.git ? this.ffMergeDeps.git(repo, ['rev-list', '--count', `refs/heads/${targetBranch(kind, this.ffRepoDeps()?.bases)}..refs/heads/${b}`]) : this.gitRead(repo, ['rev-list', '--count', `refs/heads/${targetBranch(kind, this.ffRepoDeps()?.bases)}..refs/heads/${b}`]);
    return r.status === 0 && Number(r.stdout.trim()) > 0;
  };
  const byName = !typedField && prefix && repo && ahead(`${prefix}${card.id}`) ? `${prefix}${card.id}` : undefined;
  const typed = typedField ?? byName;
  const claimable = typedField && prefix && repo ? doneBranchClaims(done as { subject?: string; body?: string }).filter((c) => c.toLowerCase().startsWith(prefix) && this.resolveBranchHead(repo, c)) : [];
  // Card 950: a claim that strictly descends from the typed (possibly stale) branch tip wins over the claims before it.
  const typedTip = typedField && repo ? this.resolveBranchHead(repo, typedField) : undefined;
  const descending = typedTip && repo ? claimable.find((c) => {
    const ctip = this.resolveBranchHead(repo, c);
    if (!ctip || ctip === typedTip) return false;
    const rel = this.gitAncestor(repo, typedTip, ctip);
    if (rel === undefined) this.appendLog({ kind: 'review-head-ancestry-unknown', branch: typedField, claimed: c, repo });
    return rel === true;
  }) : undefined;
  const claimed = descending ?? claimable[0];
  const target = kind ? targetBranch(kind, deps?.bases) : '';
  const git = (cwd: string, args: string[]) => this.ffMergeDeps?.git ? this.ffMergeDeps.git(cwd, args) : this.gitRead(cwd, args);
  // With no claim, review the branch the merge and the visual verdict take. A done with no branch but an earlier done's
  // record is still reviewed: branchOnlyRecorded keeps it off the size skip, so this pick needs no exception of its own (627).
  const roster = mergeRoster(this.registry().agents);
  const merges = !claimed && repo && target && done?.from ? cardMergeBranch(repo, card, done, done.from, roster, target, git) : null;
  const branch = merges && (typedField || ahead(merges)) ? merges
    : repo && target ? landableBranch(repo, card, done, claimed ?? typed ?? null, target, git) : null;
  if (!branch || !kind || !repo || !target) return {};
  const head = this.resolveBranchHead(repo, branch);
  // The recorded worktree belongs to the recorded branch only; a different claimed branch gets its own.
  const worktree = typeof ready.worktree === 'string' && ready.worktree && branch === ready.branch ? ready.worktree : findWorktree(repo, branch, undefined, (cwd, args) => this.gitRead(cwd, args));
  return { repo, branch, target, ...(head ? { head } : {}), ...(worktree ? { worktree } : {}) };
}



/** Card lo9a1s: true (and logged) when the card was sent back at `head` or at a descendant of it (the merge head is `head` or an ancestor of the sent-back head) after the merge began. An explicit Boss close still merges. */
export function cancelMergeForSendBack(this: HiveManager, initial: { branch: string; cardId?: string; worktree?: string }, head: string, closing: boolean, headFrom?: string): boolean {
  if (closing || !initial.cardId) return false;
  const card = this.cardRecord(initial.cardId) as HiveTask | null;
  // Card 798: a card held for the Boss (the send-back cap, a refused rework after blocking merge findings) is never landed by the harness; only the Boss's own close merges it.
  // Card 658: so is a card the Boss held after Lime approved it, until the hold is lifted.
  if (card && (heldAfterSendBacks(card) || bossHeldSinceApproval(card))) {
    // Its replayed done ended here, so after the hold is lifted resumeApprovedMerges is what lands the merge.
    if (bossHeldSinceApproval(card)) this.replayedReviewDones.delete(card.id);
    this.appendLog({ kind: 'auto-merge-cancelled-boss-triage', id: card.id, branch: initial.branch, head, reason: card.bossTriage?.reason ?? null });
    return true;
  }
  const sent = card?.sentBackHead;
  if (!card || !sent) return false;
  const worktree = initial.worktree ?? card.testsReady?.worktree;
  // `head` may be a scratch rebase of the worker's tip: the tip it was made from is what the send-back named.
  const covers = (h: string): boolean => coversSentBack(this, card, h, worktree);
  if (!covers(head) && !(headFrom && covers(headFrom))) return false;
  this.appendLog({ kind: 'auto-merge-cancelled-sent-back', id: card.id, branch: initial.branch, head, sentBackHead: sent.head, sentBackAt: sent.at, by: sent.by });
  return true;
}



/** A worker done at a head the reviewer sent back: no new review; the worker is told. True when refused. */
export function refuseDoneAtSentBackHead(this: HiveManager, card: HiveTask): boolean {
  const last = Array.isArray(card.reviewHistory) ? card.reviewHistory[card.reviewHistory.length - 1] : undefined;
  if (!last || last.verdict !== 'send_back' || !last.head || !last.repo || !last.branch || !cardOwner(card)) return false;
  const tip = this.resolveBranchHead(last.repo, last.branch);
  if (tip !== last.head || evidenceSupplied(card, tip) || claudeMovedSinceSendBack(card)) return false;
  if (card.sentBackHead?.noCodeChange && card.sentBackHead.head === tip) return false;
  this.appendLog({ kind: 'review-done-refused', id: card.id, head: tip, reason: 'head already sent back' });
  this.send({ to: cardOwner(card), act: 'inform', subject: `${card.id}: ${tip.slice(0, 7)} was sent back by the reviewer`, body: `The reviewer sent back ${last.branch} @ ${tip.slice(0, 7)}; this done names the same head, so no new review opened. Commit the fixes from the send-back, then send a new done. ${NO_CODE_CHANGE_ASK}` }, 'harness');
  return true;
}



/** A worker's done message to the Boss parks its card in merge review (typed `review`, MERGE_WAIT_NOTE)
 *  through the same task-patch path the worker would use, flagged as the harness's done park. */
export function autoBlockOnDone(this: HiveManager, sender: string, msg: HiveMessage): void {
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod) return;
  this.openLedgerBatch();
  const tasks = this.ledgerBatch?.tasks ?? [];
  const godId = reg.godId ?? 'god';
  const body = doneAutoBlockPatch(sender, msg, tasks, (to) => isBossMailTarget(to, godId), this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
  if (!body) return;
  if ('unresolved' in body) {
    this.appendLog({ kind: 'done-auto-block-unresolved', from: sender, reason: body.unresolved });
    this.send({
      to: godId,
      act: 'inform',
      subject: `DONE FROM ${sender} names no card: no card auto-blocked`,
      body: `${sender}'s done "${msg.subject ?? ''}" was not matched to a card (${body.unresolved}). Block the right card by hand, or ask ${sender} to name it in a fresh done.`
    }, 'harness');
    return;
  }
  this.appendLog({ kind: 'done-auto-block', from: sender, id: body.id });
  this.applyTaskMessage(sender, 'task-patch', body, false, true);
  // The park keeps its done: the sweep may route this wait to a reviewer hours later, and the accept reads the branch the done names.
  const parked = this.reviewLedger().find((t) => t.id === body.id)?.review;
  if (parked?.by === ROUTE_PENDING && parked.cause === 'done-auto-block') this.patchTask(body.id, { review: { ...parked, done: this.storedDone(msg) } });
}



export function resolveBranchHead(this: HiveManager, repo: string, branch: string): string | undefined {
  const ref = `refs/heads/${branch}`;
  const r = this.ffMergeDeps?.git ? this.ffMergeDeps.git(repo, ['rev-parse', ref]) : this.gitRead(repo, ['rev-parse', ref]);
  return r.status === 0 ? r.stdout.trim() : undefined;
}



export function recordAutoMergeSuccess(this: HiveManager, sender: string, godId: string, result: Parameters<HiveManager['recordAutoMergeSuccessInner']>[2], closing = false): void {
  // Before any close path below can return: every merge reaches the merge listener (card 932).
  this.notifyMerged(result);
  try { this.recordAutoMergeSuccessInner(sender, godId, result, closing); } finally {
    // The card's own patch is done by here, so the push-failure ASK ME lands on the fresh ledger. A Boss close still
    // writes the card after this returns: applyTaskMessage flushes it after its last write, with no timer.
    if (!(closing && this.closeRouteOpen)) this.flushDeferredAsks();
  }
}



export function recordAutoMergeSuccessInner(this: HiveManager, sender: string,
  godId: string,
  result: { repo: string; branch: string; head: string; target: string; testLine: string; cardId?: string; worktree?: string; before?: string; source?: string; land?: LandOutcome; visualCarried?: VisualCarry },
  closing = false): void {
  if (result.cardId && result.visualCarried) this.recordCarriedVisualPass(result.cardId, result.visualCarried);
  this.appendLog({
    kind: 'auto-merge',
    ok: true,
    from: sender,
    repo: result.repo,
    branch: result.branch,
    head: result.head,
    target: result.target,
    testLine: result.testLine,
    id: result.cardId ?? null
  });
  if (result.cardId) this.noteCarriedApproval(result.cardId, result.head, result.branch, result.target);
  if (closing) this.lastCloseMerged = { sha: result.head };
  if (result.cardId) this.markCardMerged(result.cardId, result.head, result.target, result.source);
  // Recorded before the close below, which reads the latest merge: after a rebase, only this names what carried the accept.
  if (result.cardId) this.recordCardMerge(result.cardId, { sha: result.head, repo: result.repo, target: result.target, source: result.source });
  // The merge frees a lane held for this card's review whether or not the close below succeeds; the timeout stays the backstop.
  if (result.cardId) this.releaseReviewHold(`${result.cardId}\0${result.branch}`, 'merged');
  if (!closing && result.cardId && this.replayedReviewDones.delete(result.cardId) && this.closeReplayedReviewDone(result.cardId, result.head, result.target, false, result.land) !== 'refused') return;
  // A merge on the Boss's close path needs no notice: the Boss is closing that card now (card 1847).
  if (closing) return;
  const mergedCard = result.cardId ? (this.tasks() as { tasks?: HiveTask[] }).tasks?.find((t) => t?.id === result.cardId) : undefined;
  // A small card closes at its merge from git and the harness's own token price (card 2237); anything else falls through to the Boss's notice.
  if (mergedCard && isSmallCard(mergedCard as { lane?: unknown })) {
    if (result.worktree) this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, source: result.source, before: result.before, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
    void this.closeSmallAfterMerge(sender, godId, mergedCard, result);
    return;
  }
  // The worker's own paperwork closes a merged card (card 2231): no Boss turn unless Lime's approval is pending.
  // Card 1485: a card the size skip judged closes here only from a live skip; otherwise its merged head is reviewed.
  const gate = mergedCard ? this.sizeSkipCloseGate(sender, mergedCard, result) : 'close';
  const closeBy = mergedCard && gate === 'close' ? this.closeAfterMerge(sender, mergedCard, true, true) : 'skipped';
  if (closeBy === 'closed' || closeBy === 'held') {
    if (result.worktree) this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, source: result.source, before: result.before, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
    return;
  }
  // The done mail the Boss reads says nothing about a merge that lands a moment later; this says what landed, where.
  const card = result.cardId ? (this.tasks() as { tasks?: HiveTask[] }).tasks?.find((t) => t?.id === result.cardId) : undefined;
  // Card 2189: the notice says who closes the card; a close waiting on the worker's paperwork needs no Boss turn.
  const open = !!card && card.status !== 'done';
  const unlanded = card && open ? unlandedAcceptLine.call(this, card, result.head) : '';
  const stillBlocked = !open ? ''
    : closeBy === 'worker' ? ` Camp closes the card when ${sender} sends the paperwork it was mailed for; nothing for you to do.`
      : closeBy === 'lime' ? ' The card closes once Lime approves it.'
        : closeBy === 'boss' ? ' The card stays blocked until you close it: the harness cannot close it' + (unlanded ? '.' : ' (see what is owed below).')
          : card.status === 'blocked' || isCardBlocked(card, []) ? ' The card stays blocked until you close it.' : '';
  this.send({
    to: godId,
    act: 'inform',
    ...(open && closeBy === 'worker' ? { digest: true } : {}),
    subject: `${result.cardId ?? result.branch} auto-merged ${result.head.slice(0, 8)} into ${result.target}`,
    body: `${sender}'s done was auto-merged: ${result.branch} @ ${result.head} merged into ${result.target} (auto-merge path).${stillBlocked}${unlanded ? ` ${unlanded}` : ''}${this.owedMailBlock(card)}`
  }, 'harness');
  if (result.worktree) {
    // Logged only: a mail here would wake the worker for a turn with nothing to do.
    this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, source: result.source, before: result.before, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
  }
}



/** Card 2182: the replayed done merged on the Boss's passed review, so the review already covers the close: mark the card done (or hold it for an owed question). */
export function closeReplayedReviewDone(this: HiveManager, cardId: string, head: string, target: string, alreadyOnTarget = false, land?: LandOutcome, heldAccept?: HiveTask['reviewPassed']): 'closed' | 'held' | 'refused' {
  const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
  const card = ledger.find((t) => (t as HiveTask | null)?.id === cardId) as HiveTask | undefined;
  // Card 5582: heldAccept is the accept followDoneBranch cleared on this same done; it still covers the merged head.
  const passed = card?.reviewPassed ?? heldAccept;
  if (!card || !passed || !['todo', 'doing', 'blocked'].includes(card.status as string)) return 'refused';
  // Card 798: the harness close takes the same refusals a Boss close does: a card held for the Boss, or with merge-review verdicts owed, neither lands nor closes here.
  const heldWhy = heldAfterSendBacks(card) ? `the card is held for the Boss (${card.bossTriage?.reason ?? 'send-back cap'})` : reviewVerdictsCloseError(card as unknown as Record<string, unknown>, {}, ledger as unknown as Record<string, unknown>[], this.reviewFindingIdsOf(card), reviewerSeatIdsOf(this.registry().agents as never), (id) => !!this.archivedCard(id));
  if (heldWhy) {
    this.appendLog({ kind: 'review-held-done-close-refused', id: cardId, reason: heldWhy });
    requestOwedVerdicts.call(this, [cardId]);
    return 'refused';
  }
  // `head` is what was just merged or found on the target.
  if (acceptHoldsClose.call(this, card, head, { head, target, alreadyOnTarget, heldAccept })) return 'refused';
  const landed = land ?? this.landPush('held-done', passed.repo, target, head, cardId, true);
  const how = alreadyOnTarget ? `${passed.branch} @ ${head.slice(0, 8)} was already on ${target}` : `the harness merged ${passed.branch} @ ${head.slice(0, 8)} into ${target} from the held done`;
  const note = `Review passed at ${passed.head.slice(0, 8)}; ${how}. ${landNote(landed, target)}`;
  const tokens = (card as { tokens?: unknown }).tokens ?? passed.tokens;
  const result = [note, tokensReviewText(passed.tokens)].filter((l): l is string => !!l && l.trim().length > 0).join('\n');
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, status: 'done', result, notesAppend: note, ...(tokens ? { tokens } : {}), ...(passed.coverage ? { coverage: passed.coverage } : {}) } });
  const outcome = p.ok && p.kind === 'patch' ? this.closeTask(cardId, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), reviewPassed: undefined }) : 'refused';
  this.flushDeferredAsks();
  if (outcome === 'held') {
    if (!(this.cardRecord(cardId) as HiveTask | null)?.reviewPassed) this.patchTask(cardId, { reviewPassed: passed });
    this.appendLog({ kind: 'review-held-done-held', id: cardId, head, target });
    return 'held';
  }
  if (outcome === 'refused') {
    this.appendLog({ kind: 'review-held-done-close-refused', id: cardId, reason: p.ok ? 'the ledger changed under the close' : p.reason });
    return 'refused';
  }
  this.appendLog({ kind: 'review-held-done-closed', id: cardId, head, target });
  return 'closed';
}



