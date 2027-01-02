// HiveManager: done gates (review passed, refuseDone*, piece-held and held dones).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { bossHeld } from '../shared/liveApproval';
import { campToolCall, campToolEngine } from '../shared/campToolCall';
import { type ApproveAction, type CleanupResult, branchChangedFiles, cleanupMergedWorktree, handoffWorktreeOf } from './approvedMerge';
import { OPEN_STATUSES } from './worktreeCloseout';
import { CLEANUP_RETRY_EVERY_MS, addPendingCleanup, canRetryCleanup, retryPendingCleanups } from './cleanupRetry';
import { GitReadPending, type GitReadResult } from './asyncGitReads';
import { type ReviewPassed, type ReviewPassedAttempt, attemptReviewPassedMerge } from './reviewPassedMerge';
import { type StepsCard, cardSteps, isCoverageCard, isTestsStep } from '../shared/cardSteps';
import { pruneDoneCardBranches } from './mergedBranchPrune';
import { cardReviewPassedAtTip, deriveDoneTokens, resolveRepoKind, targetBranch, warmDoneRenders } from './harnessFfMerge';
import { mergeRoster } from './harnessFfMergeRepo';
import { cardWithId, cardsAssignedTo, resolveDoneCardCached, resolveHeldDoneCard } from './doneCard';
import { coverageText, tokensReviewText } from '../shared/closeFields';
import { checkpointSettledFor, coversNoStep, declaredRun, finishedAfterCheckpoint, fixShownAt, noRedSeenHelp, onlyTestFiles, settledOnRedDeclaredRun } from './testsCheckpoint';
import { doneTestsReadyRefusal, landedClaim } from './doneTestsReady';
import { doneTokensRefusal } from './doneTokens';
import { noRepoCard } from './noRepoCard';
import { isClaudeConfigFence } from './claudeConfigFence';import { fileHandledInbox } from './inboxFiling';
import { gateResolutionsOf } from './gateResolution';
import { holdGateLane, mergeLandingFor, releaseRepo } from './hiveMerge';
import { hiveScratchRoot } from './workspacePaths';
import { isBossMailTarget } from './bossMail';
import { answerHeldReceipt, clearHeldReceipt, symptomHoldSweep, heldTodoSweep, symptomPieceLanded, heldReadSince, inTodo, sendBackCount } from './symptomHold';
import { holdDoneForTypecheckRun, typecheckPieceLanded } from './typecheckHold';
import { isTestsOnlyRole } from '../shared/agentRole';
import { claudeChangeShapeError, type ClaudeChangeArg } from './claudeProposal';
import { join } from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { landNote } from './mergeLandPush';
import { messageNamesCard } from './redOnBase';
import { requeuedCardOfDone, sentBackDone } from './deadDone';
import { NO_CODE_CHANGE_ASK } from '../shared/reworkEscalate';
import { precheckKey, type PrecheckJob } from './donePrecheck';
import { precheckLane } from './donePrecheckVerdict';
import { planTaskMessage, sentBackWorkHead } from './taskPatch';
import { spawnSync } from './childProcess';
import { rulePieceLanded } from './ruleHold';
import { GIT_NO_DIR_STATUS, PIECE_HOLD_NOTE, PIECE_LABEL, type HeldDone, type HiveMessage, type HiveTask, type PieceHeldDone, type ReviewHeldDone } from './hiveTypes';
import type { HiveManager } from './hive';



export interface MergedWork { repo: string; worktree: string; branch: string; target: string; head: string; before?: string; review?: boolean; workerId: string; picked?: boolean; /** The reviewed head this merge was made from. */ source?: string; /** The caller runs a kept closeout again itself, so it is not stored for retryInUseCleanups too. */ callerRetries?: boolean }

/** Records a landed merge now and removes its worktree once the pass has answered every edit (afterPass): a big tree
 *  takes many seconds, longer than the tool that closed the card waits. */
export function postMergeCloseout(this: HiveManager, o: MergedWork, kind: string, id: string | null): void {
  recordMerged.call(this, o, id);
  this.afterPass(() => { removeMergedTrees.call(this, o, kind, id); });
}

/** postMergeCloseout for a caller that acts on the cleanup's result. It blocks for the whole removal, so never call it while applying a card edit. */
export function closeoutNow(this: HiveManager, o: MergedWork, kind: string, id: string | null): CleanupResult {
  recordMerged.call(this, o, id);
  return removeMergedTrees.call(this, o, kind, id);
}

function recordMerged(this: HiveManager, o: MergedWork, id: string | null): void {
  // `review: false`: the merge was already handed to the listener when it happened (a closing re-run of an earlier merge).
  if (o.review !== false) {
    try { this.mergeReviewListener?.({ repo: o.repo, branch: o.branch, target: o.target, head: o.head, ...(o.before ? { before: o.before } : {}) }); } catch { /* a listener never blocks a merge */ }
  }
  if (id) this.recordCardMerge(id, { sha: o.head, repo: o.repo, target: o.target, source: o.source });
}

function removeMergedTrees(this: HiveManager, o: MergedWork, kind: string, id: string | null): CleanupResult {
  const ledger = this.ledgerBatch?.tasks ?? (this.tasks() as { tasks?: unknown[] })?.tasks ?? [];
  const agents = Object.entries(this.registry().agents ?? {}).map(([aid, a]) => ({ id: aid, cwd: a.cwd }));
  const cleanup = cleanupMergedWorktree({
    ...o, enabled: this.approvedMergeDeps.cleanup?.() === true,
    scratchRoot: this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot(), tasks: ledger, agents, hiveRoot: this.root(), mainCopies: this.mainCopies
  });
  this.appendLog({ kind, id, worktree: o.worktree, removed: cleanup.removed, reason: cleanup.reason, ...(canRetryCleanup(cleanup) ? { retry: true } : {}) });
  const root = this.root();
  if (canRetryCleanup(cleanup) && !o.callerRetries && root) {
    try { addPendingCleanup(root, { id, repo: o.repo, worktree: o.worktree, branch: o.branch, target: o.target, head: o.head, workerId: o.workerId, ...(o.picked ? { picked: true } : {}), ...(o.source ? { source: o.source } : {}) }, Date.now()); } catch { /* a failed store leaves the tree, as before */ }
  }
  // The card's tests-first handoff tree was copied onto this branch, never merged itself.
  const card = id ? ledger.find((t) => (t as { id?: unknown } | null)?.id === id) : undefined;
  const scratchRoot = this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot();
  const handoff = cleanup.disabled ? null : handoffWorktreeOf(card, o.worktree, scratchRoot);
  if (handoff) {
    const h = cleanupMergedWorktree({
      repo: o.repo, worktree: handoff.worktree, branch: handoff.branch, target: o.target, head: o.head, source: o.source, workerId: handoff.workerId,
      enabled: true, handoff: true, scratchRoot, tasks: ledger, agents, hiveRoot: this.root(), mainCopies: this.mainCopies
    });
    this.appendLog({ kind: 'handoff-closeout', id, worktree: handoff.worktree, removed: h.removed, reason: h.reason, ...(h.comparing ? { retry: true } : {}) });
    if (h.comparing && root) {
      try { addPendingCleanup(root, { id, repo: o.repo, worktree: handoff.worktree, branch: handoff.branch, target: o.target, head: o.head, workerId: handoff.workerId, handoff: true, ...(o.source ? { source: o.source } : {}) }, Date.now()); } catch { /* a failed store leaves the tree */ }
    }
  }
  // A card closed before its tree was removed still holds the branch; with the tree gone the merged branch can go.
  if (id && cleanup.removed) pruneDoneCardBranches(this.cardRecord(id) as unknown as Record<string, unknown> | null, { bases: this.ffRepoDeps().bases, log: (e) => this.appendLog(e) });
  return cleanup;
}



/** Runs again the closeouts kept because their worktree was in use or still being compared, at most once per CLEANUP_RETRY_EVERY_MS. */
export function retryInUseCleanups(this: HiveManager, nowMs: number): void {
  if (nowMs - this.cleanupRetryAt < CLEANUP_RETRY_EVERY_MS) return;
  this.cleanupRetryAt = nowMs;
  const root = this.root();
  if (!root) return;
  const enabled = this.approvedMergeDeps.cleanup?.() === true;
  const scratchRoot = this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot();
  const tasks = this.readLedger() ?? [];
  const agents = Object.entries(this.registry().agents ?? {}).map(([aid, a]) => ({ id: aid, cwd: a.cwd }));
  for (const o of retryPendingCleanups(root, nowMs, (p) => {
    // A reopened card voids the closeout decided for it: nothing is removed until it closes again.
    if (p.id && tasks.some((t) => { const c = t as Partial<HiveTask> | null; return c?.id === p.id && OPEN_STATUSES.has(String(c?.status)); })) return { removed: false, reason: `card ${p.id} is open`, inUse: true };
    return cleanupMergedWorktree({ ...p, enabled, scratchRoot, tasks, agents, hiveRoot: this.root(), mainCopies: this.mainCopies });
  })) {
    this.appendLog({ kind: 'merge-cleanup-retry', id: o.entry.id, worktree: o.entry.worktree, removed: o.result?.removed ?? false, reason: o.gaveUp ? 'gave up: still in use or being compared after the retry window' : o.result?.reason ?? '', ...(o.result && canRetryCleanup(o.result) ? { retry: true } : {}) });
    if (o.entry.id && o.result?.removed) pruneDoneCardBranches(this.cardRecord(o.entry.id) as unknown as Record<string, unknown> | null, { bases: this.ffRepoDeps().bases, log: (e) => this.appendLog(e) });
  }
}



/** The worker's done for a requested rebase still waits: held for its review or base check, or unrouted in the
 *  outbox, which covers the review before the queue, the Camp suite and a restart during either (card 551). */
export function rebaseDoneWaiting(this: HiveManager, card: HiveTask, requestedAt: string): boolean {
  // The request cleared the card's review, so a stamp or an open review card since then came from a done.
  if (card.review !== undefined || this.openReviewCardsOf(card.id).length) return true;
  if (this.reviewHeldDones.has(card.id) || this.heldDones.has(card.id)) return true;
  // A typecheck re-run is Camp's to finish. The other piece holds wait on the worker, and started a new wait.
  this.loadPieceHeldDones();
  if (this.pieceHeldDones.get(card.id)?.piece === 'typecheckRun') return true;
  const root = this.root();
  if (!root) return false;
  const dir = join(root, 'agents', cardOwner(card), 'outbox');
  const since = Date.parse(requestedAt);
  const ledger = this.readLedger() ?? [];
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json')).some((f) => {
      try {
        const file = join(dir, f);
        const msg = JSON.parse(readFileSync(file, 'utf8')) as HiveMessage;
        // A done written before the request is the one the request answered.
        return msg.act === 'done' && statSync(file).mtimeMs >= since && !!resolveHeldDoneCard(msg, ledger, [card]);
      } catch { return false; }
    });
  } catch { return false; }
}

/** Card 551: a done a gate held or refused was still sent, so a rebase it owes gets a new wait. */
export function renewRebaseWaitOnRefusal(this: HiveManager, msg: HiveMessage): void {
  if (msg.act !== 'done') return;
  const held = ((this.readLedger() ?? []) as HiveTask[]).filter((t) =>
    !!t && typeof t === 'object' && cardOwner(t) === msg.from && t.status !== 'done' && !!t.approveAction?.pendingRebase);
  const card = resolveHeldDoneCard(msg, this.readLedger() ?? [], held);
  if (card) this.renewRebaseWait(card.id);
}

/** A worker's done after the harness asked it to rebase an approved branch: retry the
 *  held merge for the card the done names (or the worker's only held card). */
export function retryApprovedMergeOnDone(this: HiveManager, sender: string, msg: HiveMessage): void {
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod) return;
  this.openLedgerBatch();
  const ledger = this.ledgerBatch?.tasks ?? [];
  const held = ledger.filter((t): t is HiveTask =>
    !!t && typeof t === 'object' && cardOwner(t as HiveTask) === sender && (t as HiveTask).status !== 'done' && !!(t as HiveTask).approveAction?.pendingRebase);
  const card = resolveHeldDoneCard(msg, ledger, held);
  const action = card?.approveAction;
  // A done the gate just declined asked for a fresh one: the rebase is still owed, so there is nothing to retry.
  if (!card || !action?.pendingRebase || this.freshDoneAsked === card.id) return;
  // Stamped before the merge runs: a restart during its tests or review must find an approved merge, not an owed rebase.
  const rebased: ApproveAction = { ...action, pendingRebase: { ...action.pendingRebase, doneAt: new Date().toISOString() } };
  this.clearRebaseTimeout(card.id);
  this.patchTask(card.id, { approveAction: rebased });
  this.mergeApprovedCard({ ...card, approveAction: rebased }, rebased, action.pendingRebase.answer);
}



/** A worker's done on a card whose review the Boss already passed: when the rebased branch
 *  carries the same changes (patch ids) and the done quotes a green suite, merge and close it
 *  with the Boss's Tokens/Coverage lines, log a row and tell the Boss in one line. Anything
 *  else stays for a normal Boss review. */
export function mergeReviewPassedOnDone(this: HiveManager, sender: string, msg: HiveMessage): void {
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return;
  const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
  const held = ledger.filter((t): t is HiveTask =>
    !!t && typeof t === 'object' && cardOwner(t as HiveTask) === sender && (t as HiveTask).status === 'blocked' && !!(t as HiveTask).reviewPassed);
  const card = resolveHeldDoneCard(msg, ledger, held);
  const rp = card?.reviewPassed;
  if (!card || !rp) return;
  const busy = this.approvedRuns.get(rp.repo);
  if (busy) {
    this.appendLog({ kind: 'review-passed-fallback', id: card.id, branch: rp.branch, reviewedHead: rp.head, reason: `${rp.target} is busy with the scoped tests for ${busy.cardId}` });
    return;
  }
  const text = `${msg.subject ?? ''}\n${msg.body ?? ''}`;
  const attempt = attemptReviewPassedMerge(rp, text, cardSteps(card), gateResolutionsOf(card), () => bossHeld(this.cardRecord(card.id)), mergeLandingFor(this, rp, card.id));
  if (attempt.kind === 'fallback') {
    this.appendLog({ kind: 'review-passed-fallback', id: card.id, branch: rp.branch, reviewedHead: rp.head, reason: attempt.reason });
    return;
  }
  if (attempt.kind === 'tests-pending') {
    this.holdReviewPassedRun(card.id, rp, sender, attempt.done);
    holdGateLane(this, rp.repo);
    return;
  }
  this.finishReviewPassed(card.id, rp, sender, attempt);
}



/** A cherry-picked passed review: the repo is held while its tests run off the main thread; the outcome closes the card. */
export function holdReviewPassedRun(this: HiveManager, cardId: string, rp: ReviewPassed, sender: string, done: Promise<ReviewPassedAttempt>): void {
  const fallback = (reason: string): void => this.appendLog({ kind: 'review-passed-fallback', id: cardId, branch: rp.branch, reviewedHead: rp.head, reason });
  const settled: Promise<void> = done
    .catch((e): ReviewPassedAttempt => ({ kind: 'fallback', reason: `the scoped test run could not finish: ${e instanceof Error ? e.message : String(e)}` }))
    .then((attempt) => releaseRepo(this, rp.repo, settled, () => {
      try {
        if (attempt.kind === 'merged') this.finishReviewPassed(cardId, rp, sender, attempt);
        else if (attempt.kind === 'fallback') fallback(attempt.reason);
      } catch (e) {
        fallback(`settling the test run threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    }));
  this.approvedRuns.set(rp.repo, { cardId, settled });
}



/** A passed review's merge landed (at once, or after its cherry-picked tests): close the card and tell the Boss. */
export function finishReviewPassed(this: HiveManager, cardId: string, rp: ReviewPassed, sender: string, attempt: Extract<ReviewPassedAttempt, { kind: 'merged' }>): void {
  this.notifyMerged({ repo: rp.repo, branch: rp.branch, target: rp.target, head: attempt.head, before: attempt.before });
  const reg = this.registry();
  const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
  const card = ledger.find((t) => (t as HiveTask | null)?.id === cardId) as HiveTask | undefined;
  if (!card) return;
  const godId = reg.godId ?? 'god';
  const sha = attempt.head.slice(0, 8);
  const landed = this.landPush('review-passed', rp.repo, rp.target, attempt.head, cardId, true);
  const how = attempt.mode === 'cherry-pick' ? `cherry-picked ${rp.branch} onto ${rp.target} (now ${sha}), scoped tests green`
    : attempt.mode === 'merge' ? `merged ${rp.branch} into ${rp.target} (now ${sha}), checks green`
    : attempt.mode === 'already-merged' ? `found ${rp.branch} already in ${rp.target} (${sha})` : `fast-forwarded ${rp.target} to ${sha} from ${rp.branch}`;
  const note = `Review passed at ${rp.head.slice(0, 8)}; the branch carries only the reviewed changes (same patch ids), so the harness ${how}. ${landNote(landed, rp.target)}`;
  const result = [note, tokensReviewText(rp.tokens), ...(rp.coverage ?? []).map((c) => `Coverage ${c.step}: ${coverageText(c)}`)].filter((l): l is string => !!l && l.trim().length > 0).join('\n');
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: card.id, status: 'done', result, notesAppend: note, ...(rp.tokens ? { tokens: rp.tokens } : {}), ...(rp.coverage ? { coverage: rp.coverage } : {}) } });
  const outcome = p.ok && p.kind === 'patch' ? this.closeTask(card.id, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), reviewPassed: undefined }) : 'refused';
  this.flushDeferredAsks();
  if (outcome === 'refused') {
    this.recordCardMerge(card.id, { sha: attempt.head, repo: rp.repo, target: rp.target, source: rp.head });
    this.appendLog({ kind: 'review-passed-fallback', id: card.id, branch: rp.branch, reviewedHead: rp.head, reason: `merged to ${sha}, but the ledger refused to close the card${p.ok ? '' : `: ${p.reason}`}` });
    this.send({ to: godId, act: 'inform', subject: `${card.id} merged to ${sha} but not closed`, body: `The harness ${how} on the passed review, but the ledger refused to close ${card.id}; close it yourself.` }, 'harness');
    return;
  }
  this.appendLog({ kind: outcome === 'held' ? 'review-passed-merge-held' : 'review-passed-merge', id: card.id, branch: rp.branch, target: rp.target, head: attempt.head, reviewedHead: rp.head, mode: attempt.mode });
  this.postMergeCloseout({ repo: rp.repo, worktree: rp.worktree, branch: rp.branch, target: rp.target, head: attempt.head, source: attempt.tip ?? rp.head, before: attempt.before, workerId: sender, picked: attempt.mode === 'cherry-pick' }, 'review-passed-cleanup', card.id);
  if (landed.state === 'push-failed') this.send({ to: godId, act: 'inform', subject: `${card.id} auto-merged: rebase-only after your passed review`, body: `${card.id}: ${rp.branch} @ ${sha} merged into ${rp.target} (review passed at ${rp.head.slice(0, 8)}, patch ids unchanged, suite green); ${outcome === 'held' ? 'card waits on your ask' : 'card closed'}.` }, 'harness');
}



/** File the inbox mail `sender` just answered into inbox/.done. */
export function fileRepliedInbox(this: HiveManager, sender: string, partial: Partial<HiveMessage>, to: string, atMs: number): void {
  const godId = this.registry().godId ?? 'god';
  const target = isBossMailTarget(to, godId) ? godId : to;
  const moved = fileHandledInbox(this.agentDir(sender), { in_reply_to: partial.in_reply_to, conversation: partial.conversation, to: target, atMs });
  if (moved.length) this.appendLog({ kind: 'inbox-auto-filed', agentId: sender, files: moved });
}


export function writtenAtOf(this: HiveManager, msg: HiveMessage): number {
  const known = this.doneWrittenAtMs.get(msg);
  if (known !== undefined) return known;
  // A done that reached routing without an intake time: fall back to the message's own created_at (once, then remembered).
  const created = typeof msg.created_at === 'string' ? Date.parse(msg.created_at) : NaN;
  const at = Number.isFinite(created) ? created : Date.now();
  this.appendLog({ kind: 'done-written-at-fallback', from: msg.from ?? null, to: msg.to ?? null, createdAt: msg.created_at ?? null, usedNow: !Number.isFinite(created) });
  this.doneWrittenAtMs.set(msg, at);
  return at;
}


export function wakeCardsForDone(this: HiveManager, sender: string, msg: HiveMessage, writtenAtMs: number): readonly string[] {
  const known = this.doneWakeCards.get(msg);
  if (known) return known;
  const cards = [...(this.wakeCardsOf?.(sender, writtenAtMs) ?? [])];
  const started = this.sessionCardIds.get(sender);
  if (!cards.length && started && this.isOpenCard(started)) cards.push(started);
  this.doneWakeCards.set(msg, cards);
  return cards;
}



/** git -C cwd ...args: through gitReads inside a router step's scope, else in place (callers off the router). */
export function gitRead(this: HiveManager, cwd: string, args: string[]): GitReadResult {
  // git -C on a missing directory only fails: answer that without a child.
  if (!this.store.exists(cwd)) return { status: GIT_NO_DIR_STATUS, stdout: '', stderr: `no such directory: ${cwd}` };
  const scope = this.gitScope;
  if (scope && !this.ffEvalInPlace()) {
    try {
      return this.gitReads.read(cwd, args, scope.notBefore, scope.wake);
    } catch (e) {
      if (!(e instanceof GitReadPending) || scope.onMiss === 'pend') throw e;
    }
  }
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}



export function withGitScope<T>(this: HiveManager, scope: NonNullable<HiveManager['gitScope']>, fn: () => T): T {
  const prior = this.gitScope;
  this.gitScope = scope;
  try { return fn(); } finally { this.gitScope = prior; }
}



/** Runs a router step whose git reads must be no older than notBefore. True when a read is still in flight: the
 *  step did nothing and its done waits for the pass the read's answer starts. */
export function gitPends(this: HiveManager, notBefore: number, fn: () => void, wake = true): boolean {
  try {
    this.withGitScope({ notBefore, onMiss: 'pend', wake }, fn);
    return false;
  } catch (e) {
    if (e instanceof GitReadPending) return true;
    throw e;
  }
}



/** A router step after gitPends warmed its reads: answered from them, or read in place if they were dropped. */
export function withGitReads<T>(this: HiveManager, notBefore: number, fn: () => T): T {
  return this.withGitScope({ notBefore, onMiss: 'sync', wake: false }, fn);
}



export function isOpenCard(this: HiveManager, cardId: string): boolean {
  const card = cardWithId(this.ledgerBatch?.tasks ?? this.readLedger() ?? [], cardId);
  return card?.status === 'todo' || card?.status === 'doing';
}



/** The card a worker's done to the Boss resolves to is stamped on the delivered message as its typed cardId. */
export function stampDoneCard(this: HiveManager, msg: HiveMessage, writtenAtMs: number): void {
  const sender = msg.from;
  const reg = this.registry();
  if (msg.cardId || sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return;
  if (typeof msg.to !== 'string' || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return;
  this.openLedgerBatch();
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], this.ledgerBatch?.tasks ?? [], this.wakeCardsForDone(sender, msg, writtenAtMs));
  if (!r.card) return;
  msg.cardId = String(r.card.id);
  if (r.via !== 'typed') msg.cardBoundBy = r.via;
}



/** A worker's done on a PokeCamp card with no valid typed tokens is refused back to the worker at once: the
 *  done is not routed to the Boss, the card is not parked, nothing merges. True when it refused the done. */
export function refuseDoneWithoutTokens(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
  const sender = msg.from;
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod) return false;
  this.openLedgerBatch();
  const godId = reg.godId ?? 'god';
  const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
  const wakeCards = this.wakeCardsForDone(sender, msg, writtenAtMs);
  const tasks = this.ledgerBatch?.tasks ?? [];
  const refusal = doneTokensRefusal(sender, msg, tasks, isBossTarget, wakeCards, campToolEngine(reg.agents[sender]?.provider));
  if (!refusal) return false;
  // The harness prices the diff itself (card 2183); only wake, mail or nudge code, or an unmeasurable branch, needs the worker.
  const roster = mergeRoster(reg.agents);
  // A render the harness has not done yet runs in a child off the main thread; the done stays in the outbox until it is cached.
  const warming = warmDoneRenders(sender, msg, tasks, this.ffRepoDeps(), roster, wakeCards);
  if (warming) { void warming.catch(() => undefined); return 'pending'; }
  const derived = deriveDoneTokens(sender, msg, tasks, this.ffRepoDeps(), roster, wakeCards);
  if (derived) {
    const higher = derived.net === 'higher';
    this.patchTask(refusal.id, { tokens: derived, ...(higher ? { approvalRequired: true, netHigherHeld: true } : {}) } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'done-tokens-derived', from: sender, id: refusal.id, net: derived.net });
    return false;
  }
  // A no-repo done, or one handing the Boss commits from another repo, has no project diff to price. A branch with commits in the project repo still needs tokens.
  const card = cardWithId(tasks, refusal.id) as unknown as HiveTask | undefined;
  if (card && noRepoCard(card) && ((partial as { noRepo?: unknown }).noRepo === true || msg.needsBossDecision)) {
    let unmerged = false as boolean;
    if (this.gitPends(writtenAtMs, () => { unmerged = !!this.reviewMergeInfo(card, msg).branch; })) return 'pending';
    if (!unmerged) return false;
  }
  this.appendLog({ kind: 'done-refused-tokens', from: sender, id: refusal.id, reason: refusal.reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason: refusal.reason });
  this.send({ to: sender, act: 'inform', subject: `Done held on ${refusal.id}: send the typed tokens`, body: `${refusal.reason}\n${PIECE_HOLD_NOTE}` }, 'harness');
  this.holdDoneForPiece(refusal.id, 'tokens', { from: sender, full, archived });
  this.store.rename(full, archived);
  return true;
}



/** A newer done replaced an earlier held one: say so on the card, so a reader sees which done the replay used. A note that cannot be written never blocks the hold. */
export function noteSupersededHeldDone(this: HiveManager, cardId: string, from: string, why: string): void {
  try {
    this.appendCardNote(cardId, `A newer done from ${from} replaced an earlier held done (${why}); only the newer one is replayed.`);
  } catch (e) {
    console.error(`[held-done] could not note the superseded done on ${cardId}:`, e);
  }
}



/** The done is held for `cardId`'s missing piece; a newer done for the card replaces the one held. */
export function holdDoneForPiece(this: HiveManager, cardId: string, piece: PieceHeldDone['piece'], done: HeldDone, head?: string): void {
  this.loadPieceHeldDones();
  const prior = this.pieceHeldDones.get(cardId);
  if (prior) this.appendLog({ kind: 'held-done-superseded', id: cardId, from: prior.from, file: prior.archived });
  if (prior) this.noteSupersededHeldDone(cardId, prior.from, `waiting on ${prior.piece}`);
  const card = this.cardRecord(cardId) as HiveTask | null;
  // A done sent on a todo card is newer than whatever put the card there: only a later send-back drops it.
  this.pieceHeldDones.set(cardId, { ...done, piece, head, ...(card ? { sendBacks: sendBackCount(card), ...(inTodo(card) ? { todoSendBacks: sendBackCount(card) } : {}) } : {}) });
  this.suiteHeldReleases.delete(done.full);
  // A held done is an accepted one (the worker is told not to resend it): the Stop gate counts it as this agent's exit.
  this.recordExit(done.from, cardId, 'done');
  this.savePieceHeldDones();
  // A resent done on the same piece replaces the held one: the card already says it waits, so it is noted once.
  if (prior?.piece !== piece) try { this.appendCardNote(cardId, `done held: waiting on ${PIECE_LABEL[piece]} from ${done.from}; replays itself when it lands`); } catch { /* the hold stands; the worker mail says it */ }
}



/** The worker was told not to resend a held done, so the holds outlive a Camp restart. */
export function pieceHeldFile(this: HiveManager): string | null {
  const root = this.root();
  return root ? join(root, 'held-dones.json') : null;
}



export function loadPieceHeldDones(this: HiveManager): void {
  if (this.pieceHeldLoaded) return;
  this.pieceHeldLoaded = true;
  const file = this.pieceHeldFile();
  if (!file || !this.store.exists(file)) return;
  try {
    const saved = JSON.parse(this.store.readText(file)) as Record<string, PieceHeldDone>;
    for (const [cardId, held] of Object.entries(saved)) if (!this.pieceHeldDones.has(cardId)) this.pieceHeldDones.set(cardId, held);
  } catch (e) {
    this.appendLog({ kind: 'held-done-load-failed', file, reason: String(e) });
  }
}



export function savePieceHeldDones(this: HiveManager): void {
  const file = this.pieceHeldFile();
  if (file) this.atomicWriteJson(file, Object.fromEntries(this.pieceHeldDones));
}



/** The live head of the work a card's done reports (shared with the status send-back in taskPatch). */
export function cardWorkHead(this: HiveManager, card: HiveTask): string | undefined {
  return sentBackWorkHead(card as unknown as Record<string, unknown>, (w, b) => this.worktreeHead(w, b)) ?? this.reviewMergeInfo(card).head;
}



/** Whether `head` is `sent` or an ancestor of it in the repo at `worktree`. */
export function headAtOrBefore(this: HiveManager, worktree: string, head: string, sent: string): boolean {
  if (head === sent) return true;
  return this.gitRead(worktree, ['merge-base', '--is-ancestor', head, sent]).status === 0;
}



/** Card 2450: a worker's done at a head the Boss or reviewer already sent back (or an ancestor of it) cites no new
 *  commits, so it is refused, not merged, with one mail naming the send-back. True when it refused the done. */
export function refuseDoneAtSentBackWorkHead(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean {
  const sender = msg.from;
  const dead = sentBackDone(this, msg, writtenAtMs);
  if (!dead) return false;
  const { card, sent, head } = dead;
  const id = String(card.id);
  const reason = `card ${id}: this head was sent back at ${sent.at}; send a done with the fixes. This done cites no commit past ${sent.head.slice(0, 9)}${card.claudeChange ? ' and no new ~/.claude files' : ''}, so nothing was merged and the Boss was not told. ${NO_CODE_CHANGE_ASK}`;
  this.appendLog({ kind: 'done-refused-sent-back', from: sender, id, head, sentBackHead: sent.head, sentBackAt: sent.at, reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
  this.send({ to: sender, act: 'inform', subject: `Done refused on ${id}: head was sent back`, body: reason }, 'harness');
  this.store.rename(full, archived);
  return true;
}



/**
 * A done at the testsReady head while the tests-to-implement checkpoint has not settled: the card is still on its
 * tests step, so no review opens on a red-by-design head. The done is held ('held') until the checkpoint settles: an
 * implement restart refuses it, a settle with no restart (all steps uncovered, the head holds the fix) routes it.
 * A done held HELD_DONE_MAX_MS with the checkpoint still unsettled is refused, so it is never held forever.
 */
const HELD_DONE_MAX_MS = 30 * 60_000;
/** Whether the testsReady branch changes a non-test file. An unreadable branch counts as no: the done stays held. */
function carriesSource(ready: { worktree?: string; branch?: string; head?: string }): boolean {
  try {
    return !!ready.worktree && !!ready.branch && !!ready.head && !onlyTestFiles(branchChangedFiles(ready.worktree, ready.branch, ready.head));
  } catch { return false; }
}

/** Held dones (outbox paths) that already re-armed the checkpoint, so a hold re-arms once per done. */
const heldRearmed = new WeakMap<HiveManager, Set<string>>();

export function refuseDoneAtTestsStep(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'held' {
  const sender = msg.from;
  const reg = this.registry();
  const agent = reg.agents[sender];
  if (sender === reg.godId || agent?.isGod || isTestsOnlyRole(agent?.role) || msg.act !== 'done') return false;
  if (!this.ledgerBatch) {
    const ledger = this.readLedger();
    if (ledger) this.ledgerBatch = { tasks: structuredClone(ledger), dirty: false, source: ledger };
  }
  const godId = reg.godId ?? 'god';
  if (typeof msg.to !== 'string' || !isBossMailTarget(msg.to, godId)) return false;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], this.ledgerBatch?.tasks ?? [], this.wakeCardsForDone(sender, msg, writtenAtMs));
  const card = r.card as unknown as HiveTask | undefined;
  const ready = card?.testsReady;
  if (!card || !ready || card.status === 'done' || card.merge === false) return false;
  if (ready.then !== 'implement' || card.assignee !== sender) return false;
  // Card 839: a Boss patch tests:false (or steps without a tests step) leaves testsReady stored; the gate must not read it.
  if (!cardSteps(card as unknown as StepsCard).some(isTestsStep)) return false;
  if (isCoverageCard(card as unknown as StepsCard) || coversNoStep(card as unknown as StepsCard, ready)) return false;
  // Card 1183: a checkpoint settled for an earlier assignee is unsettled for this one.
  const cp = checkpointSettledFor(card, sender) ? card.testsCheckpoint : undefined;
  // A settle with no restart (the head holds the fix) routes the done; so does a legacy settle with no outcome.
  // A no-restart settle on a card whose declared run is red (stubs head, red tests) has no fix to route: it stays on the tests step.
  if (cp?.state === 'done' && cp.outcome !== 'restart' && !settledOnRedDeclaredRun(card)) return false;
  // The work of a card fenced to ~/.claude is the files its done names, committed in the copy or not, so no branch head shows it.
  const claudeFiles = (partial as { claudeChange?: { paths?: unknown } }).claudeChange?.paths;
  if (cp?.state === 'done' && isClaudeConfigFence((card as { fence?: unknown }).fence) && Array.isArray(claudeFiles) && claudeFiles.length && !onlyTestFiles(claudeFiles.map(String))) return false;
  // Card 797: the review/replay judgment (testsStepHeadHeld): implement commits past the tests head route the done;
  // the tests head, a rebased or amended tests-only head, or a tip that does not resolve hold it.
  let heldWhy: string | undefined;
  let head: string;
  try {
    // A takeover drops testsReady.branch: the head judged is then the one this done's review opens at, else the recorded
    // worktree's HEAD (judgeTestsStepHead).
    const review = ready.branch ? undefined : this.reviewMergeInfo(card, msg);
    // The done's ~/.claude change is not on the card yet (claudeChangeStep runs after this gate and refuses a bad one).
    const { claudeChange } = partial as { claudeChange?: unknown };
    // Only the done's own patch counts here: none or a malformed one is an empty patch, never the card's stored one.
    const patch = claudeChangeShapeError(claudeChange) ? [] : (claudeChange as ClaudeChangeArg).paths;
    heldWhy = this.testsStepHeadHeld(card.id, ready, review?.head, [review?.repo, ready.worktree], patch);
    // The fix sat in the tests commit (or a later merge/test-only commit when Camp did not see red): a done after the checkpoint goes to review, whatever its text quotes, when the branch
    // changes non-test files (or, for a fix inside the tests, it declares a green run). A tests-only head stays refused.
    if (!heldWhy || ((heldWhy === 'tests-head' || (heldWhy === 'tests-only-past-head' && !!cp?.fixInHead)) && finishedAfterCheckpoint(card as never, sender, writtenAtMs)
      && (declaredRun(msg.body) === 'green' || carriesSource(ready)))) return false;
    head = review?.head ?? this.worktreeHead(ready.worktree, ready.branch) ?? ready.head ?? '';
  } catch (e) {
    if (e instanceof GitReadPending) throw e;
    // Fail open: a throwing git read must not hold a worker's done; the done routes as before.
    this.appendLog({ kind: 'done-tests-step-check-failed', from: sender, id: card.id, error: String((e as Error)?.message ?? e) });
    return false;
  }
  // The harness did not see the tests fail, and the card now shows the fix at this head (fixShownAt): the done goes to review.
  if (cp?.state === 'done' && fixShownAt(card, head)) {
    this.appendLog({ kind: 'done-tests-step-fix-shown', from: sender, id: card.id, head });
    return false;
  }
  // Card task-20261213-done-gate-tests-step: judge by how the checkpoint settles, not by file names (a Rust tests
  // commit adds stubs and wiring). Unsettled: the done waits in the outbox; settleTestsCheckpoint re-routes it.
  const stale = Date.now() - writtenAtMs > HELD_DONE_MAX_MS;
  const id = card.id;
  if (cp?.state !== 'done' && !stale) {
    // Card 1183: a signal lost to pool churn never re-fires, so the first hold of each done re-arms the checkpoint.
    let seen = heldRearmed.get(this);
    if (!seen) heldRearmed.set(this, (seen = new Set()));
    if (!seen.has(full)) {
      seen.add(full);
      if (card.status === 'todo' || card.status === 'doing' || card.status === 'blocked') {
        try { this.notifyTestsReady(sender, id, ready); } catch (e) { this.appendLog({ kind: 'tests-step-rearm-failed', from: sender, id, error: String((e as Error)?.message ?? e) }); }
      }
    }
    return 'held';
  }
  heldRearmed.get(this)?.delete(full);
  const testFixHint = ' If your tests commit is the whole fix (the bug is in the test itself), mail the Boss to turn the tests step off.';
  const reason = (cp?.state === 'done' && cp.fixInHead === 'unknown'
    ? `card ${id}: this done is refused at the testsReady head. ${noRedSeenHelp(head, campToolEngine(agent?.provider))}`
    : cp?.state === 'done'
    ? `card ${id}: this done is refused because it cites the testsReady head ${head.slice(0, 8)} and the checkpoint restarted you for the implement step, so it would open a review on the failing tests. You are still on the tests step's head: implement, commit, then send your done.`
    : `card ${id}: this done is refused because the card is still on its tests step (testsReady head ${head.slice(0, 8)}, checkpoint not settled), so no review opens on the failing tests. The checkpoint restarts you for the implement step; if it settles with no restart, send your done again.`) + testFixHint;
  this.appendLog({ kind: 'done-refused-tests-step', from: sender, id, head, reason: heldWhy });
  // Card 1183: a signal lost to pool churn never re-fires, so a refusal on a still-unsettled checkpoint (held past HELD_DONE_MAX_MS) re-arms it; onSignal restarts a live assignee.
  if (cp?.state !== 'done' && (card.status === 'todo' || card.status === 'doing' || card.status === 'blocked')) {
    // A throwing re-arm must not leave the done unanswered: the refusal receipt below still goes out.
    try { this.notifyTestsReady(sender, id, ready); } catch (e) { this.appendLog({ kind: 'tests-step-rearm-failed', from: sender, id, error: String((e as Error)?.message ?? e) }); }
  }
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
  const replayed = this.pieceReplayedFiles.delete(full);
  if (!replayed) this.send({ to: sender, act: 'inform', subject: `Done refused on ${id}: still on the tests step`, body: reason }, 'harness');
  this.store.rename(full, archived);
  return true;
}



export function worktreeHead(this: HiveManager, worktree: string, branch?: string): string | undefined {
  const r = this.gitRead(worktree, ['rev-parse', branch ? 'refs/heads/' + branch : 'HEAD']);
  return r.status === 0 ? r.stdout.trim() : undefined;
}



/** The fields of a held done's own file that decide whether it owes a testsReady; none when the file cannot be read.
 *  `subject` and `body` may name its branch. */
function heldDoneChange(held: PieceHeldDone): { claudeChange?: unknown; subject?: string; body?: string } {
  try {
    const { claudeChange, subject, body } = JSON.parse(readFileSync(held.archived, 'utf8'));
    return { claudeChange, subject, body };
  } catch { return {}; }
}

/** Whether the piece a held done waits for is on the card now. */
export function pieceLanded(this: HiveManager, held: PieceHeldDone, card: HiveTask, ledger: readonly unknown[]): boolean {
  const godId = this.registry().godId ?? 'god';
  const probe = { act: 'done', to: godId, subject: '', cardId: card.id };
  const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
  const engine = campToolEngine(this.registry().agents[held.from]?.provider);
  if (held.piece === 'tokens') return !doneTokensRefusal(held.from, probe, ledger, isBossTarget, [], engine);
  if (held.piece === 'testsReady') {
    const file = heldDoneChange(held);
    const repoBranch = (c: HiveTask): boolean => !!this.reviewMergeInfo(c, { ...file, from: held.from }).branch;
    return !doneTestsReadyRefusal(held.from, probe, ledger, isBossTarget, [], engine, { ...file, repoBranch });
  }
  if (held.piece === 'symptomCheck') return symptomPieceLanded.call(this, held, card);
  if (held.piece === 'ruleCheck') return rulePieceLanded.call(this, card);
  const worktree = card.testsReady?.worktree;
  if (typeof worktree !== 'string') return true;
  return typecheckPieceLanded.call(this, card.id, held, worktree, this.worktreeHead(worktree));
}



/** A job result (from its own worker) or a closing-time unpark is about to move the card to todo: that is not a send-back,
 *  so the held done stands. A failure here never blocks the move. */
export function keepPieceHoldInTodo(this: HiveManager, card: HiveTask, from?: string): void {
  try {
    this.loadPieceHeldDones();
    const held = this.pieceHeldDones.get(card.id);
    if (!held || (from !== undefined && held.from !== from)) return;
    // Sent back and not swept yet (open todo work that is not a park, or a send-back since the hold): marking it would revive the hold.
    if ((inTodo(card) && !card.workerWait) || (held.sendBacks !== undefined && held.sendBacks !== sendBackCount(card))) return;
    held.todoSendBacks = sendBackCount(card);
    this.savePieceHeldDones();
  } catch (e) {
    console.error(`[held-done] could not keep the held done on ${card.id}:`, e);
  }
}



/** finish_card as the held done's sender calls it. */
const finishCardFor = (hive: HiveManager, held: PieceHeldDone): string => campToolCall('finish_card', campToolEngine(hive.registry().agents[held.from]?.provider));

/** The harness gave up a held done on a card that is still open. The worker was told not to send it again, so it is told now. */
function tellHeldDoneGone(hive: HiveManager, card: HiveTask, held: PieceHeldDone, why: string): void {
  const next = cardOwner(card) === held.from
    ? `Send your done again with ${finishCardFor(hive, held)} once the work is ready, after any fixes the card asks for.`
    : `The card is ${card.assignee ? `with ${card.assignee}` : 'back in the pool'} now: send your done again only if it comes back to you.`;
  try {
    hive.send({ to: held.from, act: 'inform', subject: `Held done dropped on ${card.id}`, body: `card ${card.id}: your done was held for ${PIECE_LABEL[held.piece]} and is no longer held, because ${why}. It will not replay. ${next}` }, 'harness');
  } catch (e) {
    console.error(`[held-done] could not tell ${held.from} its done on ${card.id} was dropped:`, e);
  }
}



/** A run hold replays with no action from its worker, so a send-back or a new owner since the done drops it. */
function runHoldSweep(held: PieceHeldDone, card: HiveTask): 'drop' | 'reassigned' | boolean {
  const owner = cardOwner(card);
  if (owner && owner !== held.from) return 'reassigned';
  if (held.sendBacks !== undefined && held.sendBacks !== sendBackCount(card)) return 'drop';
  return heldTodoSweep(held, card);
}

/** Card 2186: put back every held done whose piece has landed, as if the worker had just sent it. Returns how many. */
export function replayPieceHeldDones(this: HiveManager): number {
  this.loadPieceHeldDones();
  if (!this.pieceHeldDones.size) return 0;
  let ledger = this.readLedger();
  if (!ledger) return 0;
  let replayed = 0;
  const before = this.pieceHeldDones.size;
  for (const [cardId, held] of [...this.pieceHeldDones]) {
    let card = cardWithId(ledger, cardId) as HiveTask | undefined;
    const swept = !card ? false
      : held.piece === 'symptomCheck' ? symptomHoldSweep.call(this, cardId, held, card)
        : held.piece === 'typecheckRun' ? runHoldSweep(held, card) : false;
    if (swept === true) this.savePieceHeldDones();
    if (!card || card.status === 'done' || card.merge === false || swept === 'drop' || swept === 'reassigned') {
      answerHeldReceipt(this, held, `your done on card ${cardId} is no longer held, because the card moved on. It will not replay.`);
      this.pieceHeldDones.delete(cardId);
      this.appendLog({ kind: 'held-done-piece-dropped', id: cardId, from: held.from, file: held.archived });
      const why = swept === 'drop' ? 'the card was sent back' : swept === 'reassigned' ? 'the card changed hands' : 'the card is now set to close without a merge';
      if (card && card.status !== 'done') tellHeldDoneGone(this, card, held, why);
      continue;
    }
    // A done binds to its sender's cards (doneCard ledgerIndex): on a card released with no author on it, the piece would
    // read as landed and the replay would match no card. A send-back that took the card from this worker keeps it.
    if (!cardOwner(card) && card.requeuedFrom !== held.from) {
      const author = cardAuthor(card);
      // releasedBy is how another worker's restart park takes its job result (isOwnRestartPark): never overwrite it.
      if (author && author !== held.from) continue;
      if (!author && this.patchTask(cardId, { releasedBy: held.from })) {
        ledger = this.readLedger() ?? ledger;
        card = (cardWithId(ledger, cardId) as HiveTask | undefined) ?? card;
      }
    }
    // The head read runs as a child; an unchanged answer starts no extra pass (the interval's next pass reads it).
    let landed = false as boolean;
    const judged = { card, ledger };
    if (this.gitPends(heldReadSince(this, held, card), () => { landed = this.pieceLanded(held, judged.card, judged.ledger); }, false)) continue;
    delete held.readSince;
    if (!landed) continue;
    this.pieceHeldDones.delete(cardId);
    try {
      this.store.rename(held.archived, held.full);
    } catch (e) {
      this.appendLog({ kind: 'held-done-replay-failed', id: cardId, from: held.from, file: held.archived, reason: String(e) });
      answerHeldReceipt(this, held, `your done on card ${cardId} could not be put back in your outbox, so it will not replay. Send it again with ${finishCardFor(this, held)}.`);
      tellHeldDoneGone(this, card, held, 'the harness could not put its file back in your outbox');
      continue;
    }
    // After the rename: a waiting finish_card then sees its done in the outbox again, never a taken file with no receipt.
    clearHeldReceipt(this, held);
    this.pieceReplayedFiles.add(held.full);
    this.appendLog({ kind: 'held-done-piece-replayed', id: cardId, from: held.from, piece: held.piece });
    try { this.appendCardNote(cardId, `held done replayed: ${PIECE_LABEL[held.piece]} landed`); } catch { /* the replayed done carries on */ }
    replayed++;
  }
  if (this.pieceHeldDones.size !== before) this.savePieceHeldDones();
  return replayed;
}



/** A worker's done to the Boss that matches none of its cards (no typed cardId, no card id in its subject, no wake card),
 *  or points to two different cards (its branch or card number against the card it would bind, card 2398), is refused
 *  back to the worker at once, naming the fix: the done is not routed, the card is not parked, nothing merges.
 *  A sender with no open card has nothing to match, so its done is routed as before. True when it refused the done. */
/** A done from the worker a send-back took a pool card from (card 2409) is refused: the card went back to the pool
 *  and its fixes are the next holder's. True when it refused the done. */
export function refuseDoneOnRequeuedCard(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, full: string, archived: string): boolean {
  const sender = msg.from;
  const tasks = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = requeuedCardOfDone(tasks, sender, msg);
  if (!card) return false;
  const holder = card.assignee ? `${card.assignee} holds it now` : 'no worker has claimed it yet';
  const reason = `card ${card.id} went back to the pool on a send-back and is no longer yours (${holder}); the fixes are in its brief for whoever holds it, so drop this done`;
  this.appendLog({ kind: 'done-refused-requeued', from: sender, id: card.id, reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
  this.send({ to: sender, act: 'inform', subject: `Done refused on ${card.id}: the card went back to the pool`, body: reason }, 'harness');
  this.store.rename(full, archived);
  return true;
}



/** A done from a session that has not read the card's latest send-back (card 795): the work cannot answer it, so it is
 *  refused and the worker told to end its turn; the fresh start follows (restartForUnreadReworks). True when refused. */
export function refuseDoneWithReworkUnread(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, full: string, archived: string): boolean {
  const sender = msg.from;
  if (msg.act !== 'done' || !msg.cardId) return false;
  const unread = (cardWithId(this.ledgerBatch?.tasks ?? this.readLedger() ?? [], msg.cardId) as HiveTask | undefined)?.reworkUnread;
  if (unread?.for !== sender) return false;
  const id = String(msg.cardId);
  const reason = `card ${id}: ${unread.by} sent it back after this session started, so this done does not answer that. Commit your work and end your turn; Camp restarts you fresh on the card with the rework.`;
  this.appendLog({ kind: 'done-refused-rework-unread', from: sender, id, by: unread.by, reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
  this.send({ to: sender, act: 'inform', subject: `Done refused on ${id}: it was sent back`, body: reason }, 'harness');
  this.store.rename(full, archived);
  return true;
}



export function refuseDoneWithoutCard(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean {
  const sender = msg.from;
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return false;
  this.openLedgerBatch();
  const godId = reg.godId ?? 'god';
  const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
  if (typeof msg.to !== 'string' || !isBossTarget(msg.to)) return false;
  const tasks = this.ledgerBatch?.tasks ?? [];
  if (!cardsAssignedTo(tasks, sender).some((t) => t.status === 'todo' || t.status === 'doing')) return false;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, this.wakeCardsForDone(sender, msg, writtenAtMs));
  if (r.card) return false;
  const conflict = 'conflict' in r && r.conflict === true;
  this.appendLog({ kind: 'done-refused-no-card', from: sender, reason: r.reason, ...(conflict ? { conflict } : {}) });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason: r.reason });
  this.send({ to: sender, act: 'inform', subject: conflict ? 'Done refused: it points to two different cards' : 'Done refused: it names no card', body: r.reason }, 'harness');
  this.store.rename(full, archived);
  return true;
}



/** Card 2345: a worker's done saying "landed at <sha>", where <sha> is on the card's target branch, closes the card as landed:
 *  the card gets merge: false, which every later done check (tests-first, typecheck, tokens, merge) already skips, so the done
 *  reaches the Boss instead of being held behind a testsReady the base check refused. An unverifiable claim changes nothing. */
export function markLandedDone(this: HiveManager, msg: HiveMessage, writtenAtMs: number): void {
  const sha = msg.act === 'done' ? landedClaim(msg) : undefined;
  if (!sha) return;
  const reg = this.registry();
  if (msg.from === reg.godId || reg.agents[msg.from]?.isGod || typeof msg.to !== 'string' || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return;
  const tasks = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
  const card = resolveDoneCardCached(msg.from, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, this.wakeCardsForDone(msg.from, msg, writtenAtMs)).card as unknown as HiveTask | undefined;
  if (!card || card.status === 'done' || card.merge === false) return;
  const deps = this.ffRepoDeps();
  const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos);
  const repo = kind ? deps?.repos?.[kind] : undefined;
  const target = kind ? targetBranch(kind, deps?.bases) : '';
  if (!kind || !repo || !target) return;
  const r = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', sha, `refs/heads/${target}`], { encoding: 'utf8' });
  if (r.status !== 0) return;
  // The claimed commit must name this card: a sha that is merely on the base closes nothing.
  const body = spawnSync('git', ['-C', repo, 'log', '-1', '--format=%B', sha], { encoding: 'utf8' });
  if (body.status !== 0 || !messageNamesCard(body.stdout, card.id)) return;
  this.patchTask(card.id, { merge: false } as Partial<Omit<HiveTask, 'id'>>);
  this.appendLog({ kind: 'done-landed', id: card.id, from: msg.from, sha });
}



/** A worker's done while its testsReady is still being run against the merge base is held; the harness delivers it when the check settles (card 2050). */
export function refuseDoneDuringBaseCheck(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, full: string, archived: string): boolean {
  // Card 2762: only the card the done names is held; a check hung on one card must not hold the worker's other cards.
  const cardId = msg.cardId;
  const hold = cardId ? this.baseCheckHold(msg.from, cardId) : null;
  if (!hold || !cardId) return false;
  const before = this.heldDones.get(cardId) ?? [];
  const repeat = before.some((h) => h.from === msg.from);
  this.heldDones.set(cardId, [...before, { from: msg.from, full, archived }]);
  this.saveHeldState();
  const body = `Your done on ${cardId} is held, not lost: its testsReady is still being run against the merge base. The harness delivers this done itself when the check settles red on an open card, so send nothing more for it. If the tests pass on the base you get "testsReady refused on ${cardId}" and the done is dropped.`;
  this.appendLog({ kind: 'done-held-base-check', from: msg.from, id: cardId, ...(repeat ? { repeat } : {}) });
  this.writeEditReceipt(msg.from, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: true, id: cardId, note: body });
  const replayed = this.pieceReplayedFiles.delete(full);
  if (!replayed && !repeat) this.send({ to: msg.from, act: 'inform', subject: `Done held on ${cardId}: testsReady is being checked against the merge base`, body }, 'harness');
  this.store.rename(full, archived);
  return true;
}



/** A worker's done on a card with a tests step and no testsReady is refused back to the worker at once: the done is
 *  not routed to the Boss, the card is not parked, nothing merges. True when it refused the done. */
export function refuseDoneWithoutTestsReady(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
  const sender = msg.from;
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod) return false;
  this.openLedgerBatch();
  const godId = reg.godId ?? 'god';
  const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
  // Only the ~/.claude excuse reads git, so no other done waits on a read here.
  let pending = false;
  const repoBranch = (card: HiveTask): boolean => {
    let held = true;
    pending = this.gitPends(writtenAtMs, () => { held = !!this.reviewMergeInfo(card, msg).branch; });
    return held;
  };
  const refusal = doneTestsReadyRefusal(sender, msg, this.ledgerBatch?.tasks ?? [], isBossTarget, this.wakeCardsForDone(sender, msg, writtenAtMs), campToolEngine(reg.agents[sender]?.provider), { ...(partial as { claudeChange?: unknown }), repoBranch });
  if (pending) return 'pending';
  if (!refusal) return false;
  this.appendLog({ kind: 'done-refused-tests-ready', from: sender, id: refusal.id, reason: refusal.reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason: refusal.reason });
  this.send({ to: sender, act: 'inform', subject: `Done held on ${refusal.id}: send testsReady`, body: `${refusal.reason}\n${PIECE_HOLD_NOTE}` }, 'harness');
  this.holdDoneForPiece(refusal.id, 'testsReady', { from: sender, full, archived });
  this.store.rename(full, archived);
  return true;
}



/** A worker's done on a card whose declared worktree does not typecheck is refused back to the worker at once, with the
 *  tsc output: the done is not routed to the Boss, the card is not parked, nothing merges. A check that was killed or never
 *  started holds the done for a re-run instead (typecheckHold.ts). True when it refused or held the done. */
export function refuseDoneOnTypeError(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
  const sender = msg.from;
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return false;
  this.openLedgerBatch();
  const godId = reg.godId ?? 'god';
  const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
  if (typeof msg.to !== 'string' || !isBossTarget(msg.to)) return false;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], this.ledgerBatch?.tasks ?? [], this.wakeCardsForDone(sender, msg, writtenAtMs));
  if (!r.card || r.card.merge === false || r.card.status === 'done') return false;
  const worktree = (r.card.testsReady as { worktree?: unknown } | undefined)?.worktree;
  if (typeof worktree !== 'string') return false;
  const head = this.worktreeHead(worktree);
  const id = String(r.card.id);
  this.loadPieceHeldDones();
  // take() answers a missing folder as a pass, so a done resent over a run hold with an unreadable head never reaches it.
  const unreadableResend = !head && this.pieceHeldDones.get(id)?.piece === 'typecheckRun';
  const verdict = unreadableResend ? undefined : this.doneTypechecks.take(worktree, head ?? '');
  if (verdict?.pending) { this.typecheckWaits.set(full, { worktree, head: head ?? '' }); return 'pending'; }
  this.typecheckWaits.delete(full);
  if (verdict?.outcome === 'passed') return false;
  if (!verdict || verdict.outcome === 'no-verdict') {
    const note = `card ${id}: your done is held, not lost: its typecheck was killed or never started, which says nothing about your code. The harness runs it again on this head and then delivers the done itself, so send nothing more for it.`;
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: true, id, note });
    holdDoneForTypecheckRun.call(this, id, { from: sender, full, archived }, head, verdict);
    this.store.rename(full, archived);
    return true;
  }
  const reason = `card ${id}: this done is refused because the worktree ${worktree} does not typecheck, so nothing was merged or parked and the Boss was not told. Fix the type errors and commit.\n${verdict.detail}\n${PIECE_HOLD_NOTE}`;
  this.appendLog({ kind: 'done-refused-typecheck', from: sender, id, reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
  this.send({ to: sender, act: 'inform', subject: `Done held on ${id}: typecheck fails`, body: reason }, 'harness');
  this.holdDoneForPiece(id, 'typecheck', { from: sender, full, archived }, head);
  this.store.rename(full, archived);
  return true;
}



/** A worker's done is checked against the current target before it parks or queues: the branch is rebased onto the target
 *  in a throwaway worktree (a conflict refuses the done), and on the Camp lane the test files the branch changed run there
 *  (red refuses it). Cached per (branch head, target head), run in the background like the typecheck. A green result is
 *  logged as done-precheck-passed. True when it refused the done. */
export function refuseDoneOnPrecheck(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
  // A wait is only kept while this done's own run is pending: a closed or reassigned card, or a settled run, drops it.
  const result = precheckGate.call(this, msg, partial, writtenAtMs, full, archived);
  if (result !== 'pending') this.precheckWaits.delete(full);
  return result;
}

/** The target tip from the router's async reads, no older than notBefore: a verdict is only acted on with a target read taken
 *  after that verdict settled, so a run against an older target never decides. Off the router path it reads in place. */
function targetHeadSince(this: HiveManager, repo: string, target: string, notBefore: number): string | undefined {
  const scope = this.gitScope;
  if (!scope) return this.resolveBranchHead(repo, target);
  return this.withGitScope({ ...scope, notBefore: Math.max(scope.notBefore, notBefore) }, () => this.resolveBranchHead(repo, target));
}

function precheckGate(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
  const sender = msg.from;
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return false;
  this.openLedgerBatch();
  const godId = reg.godId ?? 'god';
  const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
  if (typeof msg.to !== 'string' || !isBossTarget(msg.to)) return false;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], this.ledgerBatch?.tasks ?? [], this.wakeCardsForDone(sender, msg, writtenAtMs));
  if (!r.card || r.card.merge === false || r.card.status === 'done') return false;
  if (r.card.assignee && r.card.assignee !== sender) return false;
  const kind = resolveRepoKind(r.card as unknown as Record<string, unknown>, '', null, this.ffRepoDeps()?.repos);
  const lane = precheckLane(kind);
  if (!lane) return false;
  const info = this.reviewMergeInfo(r.card as unknown as HiveTask, msg);
  if (!info.repo || !info.branch || !info.head || !info.target) return false;
  // A done carrying a settled Camp suite result already ran the whole suite on the rebased tree, whose landing moved the target.
  if (!this.store.exists(full) || this.campSuiteOutbox.get(full)) return false;
  let targetHead = targetHeadSince.call(this, info.repo, info.target, 0);
  let job: PrecheckJob, key: string, taken: ReturnType<HiveManager['donePrechecks']['take']>;
  // A settled verdict is re-checked against the target read since it settled; a moved target starts a fresh run.
  for (let tries = 0; ; tries++) {
    if (!targetHead || targetHead === info.head) return false;
    job = { repo: info.repo, branch: info.branch, head: info.head, target: info.target, targetHead, lane };
    key = precheckKey(job);
    taken = this.donePrechecks.take(job);
    if (taken.pending) { this.precheckWaits.set(full, key); return 'pending'; }
    const now = targetHeadSince.call(this, info.repo, info.target, this.donePrechecks.settledAt(key) ?? 0);
    if (now === targetHead || tries >= 2) break;
    targetHead = now;
  }
  const id = String(r.card.id);
  const { refusal, evidence, missingStatic, unjudgedStatic } = taken.verdict;
  const first = this.donePrechecks.firstReport(key);
  if (first && missingStatic) this.appendLog({ kind: 'done-precheck-static-missing', id, branch: info.branch, head: info.head, files: missingStatic });
  if (first && unjudgedStatic) this.appendLog({ kind: 'done-precheck-static-base-unknown', id, branch: info.branch, head: info.head, targetHead, files: unjudgedStatic });
  if (!refusal) {
    if (first) this.appendLog({ kind: 'done-precheck-passed', from: sender, id, branch: info.branch, head: info.head, target: info.target, targetHead, evidence });
    return false;
  }
  const reason = `card ${id}: this done is refused because ${refusal}\nNothing was merged or parked and the Boss was not told.`;
  this.appendLog({ kind: 'done-refused-precheck', from: sender, id, branch: info.branch, head: info.head, targetHead, reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
  const subject = `Done refused on ${id}: precheck against ${info.target} fails`;
  // A replayed accept, or a card nobody holds, needs the card back to be answered. A first done still holds it, and an
  // open review's accept or send-back is what hands a released card back.
  const askBack = msg.replay || (!r.card.assignee && !this.openReviewCardsOf(id).length);
  if (!(askBack && this.askForFreshDone(id, sender, { subject, body: reason, keepRebase: true }))) this.send({ to: sender, act: 'inform', subject, body: reason }, 'harness');
  this.store.rename(full, archived);
  return true;
}



/** The base check settled: the card loses its harness-check wait before the checkpoint reads it. */
export function endBaseCheck(this: HiveManager, cardId: string): void {
  this.redOnBasePending.delete(cardId);
  this.patchTask(cardId, { baseCheck: undefined });
}



/** Card 3427: base-check and review holds outlive a Camp restart (the worker was told to send nothing more). */
export function heldStateFile(this: HiveManager): string | null {
  const root = this.root();
  return root ? join(root, 'held-base-review.json') : null;
}

export function saveHeldState(this: HiveManager): void {
  const file = this.heldStateFile();
  if (!file) return;
  try {
    this.atomicWriteJson(file, { base: Object.fromEntries(this.heldDones), review: Object.fromEntries(this.reviewHeldDones) });
  } catch (e) {
    this.appendLog({ kind: 'held-state-save-failed', file, reason: String(e) });
  }
}

/** At a Camp start: review holds are restored (their replay still needs reviewPassed at the tip); a base-check hold is not replayed,
 *  since the check died with the old process, so each sender is mailed once to resend. */
export function restoreHeldState(this: HiveManager): void {
  const file = this.heldStateFile();
  if (!file || !this.store.exists(file)) return;
  let saved: { base?: Record<string, HeldDone[]>; review?: Record<string, ReviewHeldDone> };
  try {
    saved = JSON.parse(this.store.readText(file));
  } catch (e) {
    this.appendLog({ kind: 'held-state-load-failed', file, reason: String(e) });
    return;
  }
  for (const [cardId, held] of Object.entries(saved.review ?? {})) if (!this.reviewHeldDones.has(cardId)) this.reviewHeldDones.set(cardId, held);
  const mailed = new Set<string>();
  for (const [cardId, list] of Object.entries(saved.base ?? {})) {
    // Card 551: the resend it is mailed for needs time, however old the rebase request is.
    this.renewRebaseWait(cardId);
    for (const h of list) {
      const key = `${h.from}|${cardId}`;
      if (mailed.has(key)) continue;
      mailed.add(key);
      this.send({ to: h.from, act: 'inform', subject: `Resend done on ${cardId}: Camp restarted while it was held`, body: `Your done for ${cardId} was held for a base check, and Camp restarted before the check settled, so the harness no longer holds it. Send done for ${cardId} again.` }, 'harness');
    }
    this.appendLog({ kind: 'held-done-restart-resend', id: cardId, from: list.map((h) => h.from) });
  }
  this.saveHeldState();
}

/** At a Camp start no base check is running, so a baseCheck left by the last run would hold its card forever. */
export function clearStaleBaseChecks(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const stale = ledger.filter((t) => t?.baseCheck && !this.redOnBasePending.has(t.id)).map((t) => t.id);
  if (!stale.length) return [];
  const ids = new Set(stale);
  if (!this.writeTasks(ledger.map((t) => (ids.has(t?.id) ? { ...t, baseCheck: undefined } : t)))) return [];
  this.appendLog({ kind: 'base-check-cleared', cards: stale });
  return stale;
}



/** Card 2182: the Boss's reviewPassed names the tip of a card whose done is held awaiting that review: the done goes through the
 *  merge path again as if the worker had resent it, so the Boss and the worker send nothing more. A reviewPassed at another head leaves it held. */
export function replayReviewHeldDone(this: HiveManager, cardId: string): void {
  const held = this.reviewHeldDones.get(cardId);
  if (!held) return;
  const card = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []).find((t) => (t as HiveTask | null)?.id === cardId) as HiveTask | undefined;
  if (!card || card.status === 'done' || !cardReviewPassedAtTip(card as unknown as Record<string, unknown>, this.ffRepoDeps())) return;
  this.reviewHeldDones.delete(cardId);
  this.saveHeldState();
  try {
    this.store.rename(held.archived, held.full);
  } catch (e) {
    this.appendLog({ kind: 'review-held-done-replay-failed', id: cardId, from: held.from, file: held.archived, reason: String(e) });
    return;
  }
  this.replayedReviewDones.add(cardId);
  this.appendLog({ kind: 'review-held-done-replayed', id: cardId, from: held.from });
  setTimeout(() => this.routeOnce(), 0);
}



/** Card 2090 / held-done-autoaccept: the done held for a card is taken off the hold. */
export function takeHeldDones(this: HiveManager, cardId: string): HeldDone[] {
  const held = this.heldDones.get(cardId) ?? [];
  this.heldDones.delete(cardId);
  this.saveHeldState();
  return held;
}



/** Card held-done-autoaccept: a done held during a base check is replayed as if it had just arrived when the check settles on a card still open at the same testsReady head. Only the newest held done for the card is replayed; the others stay archived. Otherwise it is dropped and its sender is mailed why. A green verdict that refused the testsReady drops them (see checkRedOnBase). `card` is undefined when the card is not on the board and null when the ledger could not be read. */
export function replayHeldDones(this: HiveManager, held: HeldDone[], cardId: string, card: HiveTask | undefined | null, head: string): void {
  if (held.length === 0) return;
  const headChanged = (card?.testsReady as { head?: unknown } | undefined)?.head !== head;
  if (card && card.status !== 'done' && !headChanged) {
    // Card 3523: a hand-off clears the assignee but keeps its author on handedOff.by; a card that is no longer the
    // sender's (reassigned, or reclaimed to the pool with no hand-off) makes a held done stale.
    const stale = held.filter((h) => cardOwner(card) !== h.from);
    if (stale.length > 0) {
      this.dropHeldDones(stale, cardId, 'the card was reassigned while the check ran');
      held = held.filter((h) => !stale.includes(h));
      if (held.length === 0) return;
    }
    // Newest first: a rename that fails falls through to the next older done.
    for (let i = held.length - 1; i >= 0; i--) {
      const cand = held[i];
      try {
        this.store.rename(cand.archived, cand.full);
      } catch (e) {
        this.appendLog({ kind: 'held-done-replay-failed', id: cardId, from: cand.from, file: cand.archived, reason: String(e) });
        console.error(`[held-done] could not replay the done for ${cardId} from ${cand.archived}:`, e);
        continue;
      }
      for (const older of held.slice(0, i)) {
        this.appendLog({ kind: 'held-done-superseded', id: cardId, from: older.from, file: older.archived });
        this.noteSupersededHeldDone(cardId, older.from, 'held during a base check');
      }
      this.routeOnce();
      return;
    }
    this.dropHeldDones(held, cardId, 'the held done could not be restored');
    return;
  }
  const why = card === null ? 'the ledger could not be read' : !card ? 'the card is not on the board' : card.status === 'done' ? 'the card is done' : 'its testsReady changed while the check ran';
  this.dropHeldDones(held, cardId, why);
}



/** Card held-done-autoaccept: the held dones of a card are dropped and each sender is mailed the reason once. */
export function dropHeldDones(this: HiveManager, held: HeldDone[], cardId: string, why: string): void {
  for (const from of new Set(held.map((h) => h.from))) {
    this.send({ to: from, act: 'inform', subject: `held done dropped on ${cardId}: ${why}`, body: `Your done for ${cardId} was held while its testsReady was checked against the merge base, and the harness did not apply it: ${why}. Send done for ${cardId} again only if the card still needs it.` }, 'harness');
  }
}
