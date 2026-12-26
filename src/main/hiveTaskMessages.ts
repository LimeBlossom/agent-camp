// HiveManager: task messages (applyTaskMessage, apply*Message, patchTask, addTask).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { AGENT_CONFIG_ACT, type AgentBalancerState, type AgentModelEntry, type AgentPlacement, entryLabel, planAgentConfigMessage } from '../shared/modelBalance';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { gateOwedClose } from './owedAsk';
import { ARCHIVE_AGENT_ACT, UNARCHIVE_AGENT_ACT, openCardsFor, validateArchiveRequest, validateUnarchiveRequest } from '../shared/agentArchive';
import { type AgentProvider, inferAgentProvider } from '../shared/agentProvider';
import { BACKLOG_PROPOSAL_REFUSAL, type TaskAct, type TaskPlan, bossAdditionMail, joinNote, type PoolEditSources, checkPoolEdit, planTaskMessage, taskRefusalBody, unparkPlan } from './taskPatch';
import { BOSS_PUSH_ACT, type BossPushResult, validateBossPush } from './bossPush';
import { CAPTURE_MAX_CONCURRENT, CAPTURE_PAGE_ACT, type CapturePageRequest, validateCapturePageRequest } from '../shared/pageCapture';
import { CLEAR_PIN_ACT, type ClearPinResult, validateClearPinRequest } from '../shared/agentClearPin';
import type { CampSuiteEvidence } from './campMergeSuite';
import type { CaptureResult } from './pageCapture';
import { DEPENDS_ON_HOLD, applyDependsOnHolds, isCardBlocked, openAskSweepPlan, planAutoUnblock } from './autoUnblockDependents';
import { type EngineTurns, computeWaitingOn, releaseWorkerWaitsPlan } from '../shared/waitingOn';
import { handedOffWaitLabel } from '../shared/awaitingClose';
import { handedOffWait } from '../shared/settleHandoff';
import { INTERRUPT_AGENT_ACT, type InterruptResult, freezeOrder, validateInterruptRequest } from './agentInterrupt';
import { type JobResult, appendJobResult } from '../shared/jobResults';
import type { NudgeCard } from './todoNudge';
import { type QueuedCampSuite, approvalPendingReason, cardBranchIntegrated, closeMergeOutcome, needsLimeApproval, resolveRepoKind } from './harnessFfMerge';
import { RESTART_AGENT_ACT, validateRestartRequest } from './agentRestart';
import { RESTART_CAMP_ACT, type RestartResult, validateCampRestart } from './campRestart';
import { REVIEW_VERDICTS_ACT, findingIdsForCard, judgeableFindingIds, mayScoreReviewVerdicts, mergesOf, reviewVerdictsRequest, writeReviewVerdicts } from './reviewVerdicts';
import { RUN_CREDITS_CARD_ACT, validateCreditsCardRunRequest } from '../shared/creditsCardRun';
import { RosterStore } from './roster';
import { lastRosterRow, unarchivedRosterRow } from './rosterRestore';
import { type StepsCard, onLastStep, stepAdvanceAgent, stepChange } from '../shared/cardSteps';
import { agentStamp } from './agentTime';
import { branchesFollowHolder } from './branchTakeover';
import { cardRelationError, editCardRelations } from '../shared/cardRelations';
import { artifactNeedFor } from './artifactCard';
import { cleanupMergedWorktree } from './approvedMerge';
import { carryToReviewedHead } from './symptomHold';
import { dispatcherEditRefusal } from '../shared/bossLane';
import { hiveScratchRoot } from './workspacePaths';
import { VAULT_PASS_ACT, nextVaultPass, pendingPassFor, vaultPassBrief, vaultPassForWake, vaultPassRequest, vaultPassWakeReason } from './vaultPass';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { visualSourceForCard } from './visualSource';
import {
  VISUAL_VERDICT_ACT,
  type VisualVerdict,
  type VisualVerdictVoidCause,
  cardNeedsVisualVerdict,
  carriedPassNote,
  commitTimestampMs,
  hasValidVisualPass,
  isVisualReviewerRole,
  noVisualVerdictInstruction,
  resolveBranchTipSha,
  sha256File,
  visualVerdictOf,
  visualVerdictRequest,
  depictsObject,
  type VisualImage,
  type VisualBlindHeard,
  blindAnswersPass,
  blindHeardOf,
  blindVotes,
  verdictPatch,
  quotedAnswers,
  type VisualVerdictRequest
} from './visualVerdict';
import { isSameImage } from './sameImage';
import { runBlindNamings } from './visualBlind';
import { runHelperCommand } from './cardExploration';
import { keeperOf } from './vaultKeeper';
import { vaultPassOf } from '../shared/vaultPass';
import { isBacklogged } from '../shared/backlog';
import { isNextPriority } from '../shared/taskPriority';
import { isTier } from '../shared/modelTiers';
import { join, resolve } from 'node:path';
import { mainCheckoutOf } from './worktreeCloseout';
import { harmFieldsOf } from '../shared/campCardBar';
import { proposalCreateFields } from './proposalWhen';
import { reviewerSeatIdsOf } from '../shared/reviewReport';
import { REVIEW_CARD_TERMINAL, clearReviewerStampFor } from '../shared/reviewWait';
import { reworkEscalateError } from '../shared/reworkEscalate';
import { getValidProjects } from './campToolRegistry';
import { validateProjectFocus } from './projectFocus';
import { openCards } from '../shared/openCards';
import { tasksOf } from '../shared/dormantWake';
import { unityWaitingCardIds } from './unityBroker';
import { MAX_CAMP_SUITE_RETRIES, UNPARSEABLE, isAwaitedReceiptId, sentNotesAppend, stamp, type HiveMessage, type HiveTask, type TaskEditOutcome } from './hiveTypes';
import type { HiveManager } from './hive';
import { verdictsLanded } from './verdictsReady';
import { sentBackUnanswered } from './sentBackWork';
import { settleOwedVerdicts } from './owedVerdicts';
import { pruneDoneCardBranches } from './mergedBranchPrune';


/** Resolves once every base check started so far has settled (a test seam). */
export async function redOnBaseSettled(this: HiveManager): Promise<void> {
  await Promise.all([...this.redOnBaseRuns]);
  await this.childrenSettled();
}


/** Until no merge evaluation or router git read is in flight; each one's answer routes again as it settles. */
export async function childrenSettled(this: HiveManager): Promise<void> {
  for (;;) {
    const open = [...[...this.ffEvals.values()].filter((e) => !e.settled).map((e) => e.done), ...this.gitReads.inFlight()];
    if (!open.length) return;
    await Promise.all(open);
  }
}



/** Closes a card's open review cards, so a late accept merges nothing. */
export function closeOpenReviews(this: HiveManager, id: string, result: string, reason: string): void {
  for (const rc of this.openReviewCardsOf(id)) {
    this.patchTask(rc.id, { status: 'done', merge: false, result });
    this.appendLog({ kind: 'review-stale', id, reviewCard: rc.id, reason });
  }
}

/** A card closed without a merge: its worktree goes once it is clean and its local branch holds the tip. The branch is kept. */
export function closeDroppedWorktree(this: HiveManager, card: HiveTask): void {
  const ready = card.testsReady;
  const worktree = ready?.worktree;
  const main = typeof worktree === 'string' ? mainCheckoutOf(worktree) : null;
  if (!ready || !card.assignee || !main) return;
  const ledger = this.readLedger() ?? [];
  const agents = Object.entries(this.registry().agents ?? {}).map(([aid, a]) => ({ id: aid, cwd: a.cwd }));
  const cleanup = cleanupMergedWorktree({
    repo: main, worktree: ready.worktree, branch: ready.branch, target: '', head: '', dropped: true, workerId: card.assignee,
    enabled: this.approvedMergeDeps.cleanup?.() === true, scratchRoot: this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot(), tasks: ledger, agents
  });
  this.appendLog({ kind: 'dropped-cleanup', id: card.id, worktree: ready.worktree, removed: cleanup.removed, reason: cleanup.reason });
}



/** True when the checkpoint restarted the worker into a fresh implement session. */
export async function notifyTestsReady(this: HiveManager, sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>): Promise<boolean> {
  try { return (await this.testsReadyObserver?.(sender, cardId, ready))?.fired === true; } catch (e) { console.error('[checkpoint] observer failed:', e); return false; }
}



/** Why a worker's stepDone or done must wait: its testsReady is still being checked against the merge base. */
export function baseCheckHold(this: HiveManager, sender: string, cardId?: string): string | null {
  // Keyed by the card, not by who sent the testsReady: after a reassignment the new owner's done on the checked card waits too (card loy1a2).
  const held = cardId === undefined ? [...this.redOnBasePending.values()].includes(sender) : this.redOnBasePending.has(cardId);
  if (!held) return null;
  const card = cardId ?? [...this.redOnBasePending].find(([, who]) => who === sender)?.[0] ?? 'your card';
  const owner = cardId === undefined ? sender : this.redOnBasePending.get(cardId);
  const whose = owner === sender ? 'your testsReady' : 'the testsReady';
  return `${whose} on ${card} is still being run against the merge base; send this again once the check settles.`;
}



export function mailNetHigherHold(this: HiveManager, cardId: string, worker: string, measuredDelta = 0): void {
  this.send({
    to: this.registry().godId ?? 'boss',
    act: 'inform',
    bossKind: 'net-higher-hold',
    subject: `Net: higher token verdict holds ${cardId}`,
    body: measuredDelta > 0
      ? `${worker}'s diff on ${cardId} adds +${measuredDelta} characters of prompt or tool-description text against the merge base, whatever its Token cost says, so the harness set approvalRequired and will not auto-merge it. Needs Lime's approval on the card before merge (ask_lime on_approve).`
      : `${worker}'s Token cost on ${cardId} says net: higher, so the harness set approvalRequired and will not auto-merge it. Needs Lime's approval on the card before merge (ask_lime on_approve).`
  }, 'harness');
}



/** The Boss's agent id; the same fallback every other site in this file uses when no god is registered. */
export function bossId(this: HiveManager): string {
  return this.registry().godId ?? 'god';
}



export function isBossActor(this: HiveManager, actor: string | undefined): boolean {
  if (!actor) return false;
  const reg = this.registry();
  return actor === reg.godId || !!reg.agents[actor]?.isGod;
}

/** Pikachu or a seated Pichu: either may do the routine Boss work (assign, patch, rework). */
export function isBossLaneActor(this: HiveManager, actor: string | undefined): boolean {
  if (this.isBossActor(actor) || !actor) return !!actor;
  const a = this.registry().agents[actor];
  return !!a?.isDispatcher && !a.archived;
}



/** Card 2396: what the harness would do with this task edit, with no ledger change and no mail. The Boss's
 *  PreToolUse guard asks this before an outbox edit is written, so a refusal costs no later wake. */
export function previewTaskMessage(this: HiveManager, sender: string, act: TaskAct, body: unknown): { ok: boolean; reason?: string } {
  const { plan } = this.planTaskEdit(sender, act, body);
  return plan.ok ? { ok: true } : { ok: false, reason: plan.reason };
}



/** A task-create's fromProposal (as create_card takes it): the card gains the proposal's origin (card 2227); a backlog proposal is refused, since only Lime shelves a card. */
export function withProposalShelving(this: HiveManager, act: TaskAct, body: unknown): { body: unknown; error?: string } {
  if (act !== 'task-create' || !body || typeof body !== 'object' || Array.isArray(body)) return { body };
  const named = (body as Record<string, unknown>).fromProposal;
  const root = this.root();
  if (typeof named !== 'string' || !named.trim() || !root) return { body };
  const made = proposalCreateFields(root, named.trim());
  if (!made.ok) return { body, error: made.error };
  if (made.when === 'backlog') return { body, error: BACKLOG_PROPOSAL_REFUSAL };
  return { body: { ...(body as Record<string, unknown>), ...made.fields, ...harmFieldsOf(body) } };
}



/** What the pool check reads, for the plan and the write alike. */
export function poolEditSources(this: HiveManager): PoolEditSources {
  return { knownAgentIds: this.knownPoolWorkers(), poolOwnerSettled: this.poolOwnerSettled, bossId: this.bossId(), ownerQuotaBlocked: this.ownerQuotaBlocked, agentOff: this.agentOff, workerNeeds: this.poolWorkerNeedsSource };
}



/** Every check of a task edit that changes nothing: the plan, then the holds that can refuse it. */
export function planTaskEdit(this: HiveManager, sender: string, act: TaskAct, rawBody: unknown, doneAutoBlock = false): { plan: TaskPlan; ledger: unknown[] | null; isBoss: boolean; before: HiveTask | undefined; dependentsBefore: HiveTask[] } {
  const reg = this.registry();
  const dispatcher = !!reg.agents[sender]?.isDispatcher && !reg.agents[sender]?.archived;
  const isBoss = sender === reg.godId || !!reg.agents[sender]?.isGod || dispatcher;
  const closingTime = this.closingTimeSource?.() ?? false;
  const ledger = this.readLedger();
  const shelved = this.withProposalShelving(act, rawBody);
  const body = shelved.body;
  const dispatcherRefusal = dispatcher ? dispatcherEditRefusal(act, body) : null;
  const mark = validateProjectFocus((body as { blocksMergesOf?: unknown } | null | undefined)?.blocksMergesOf, getValidProjects(this.root() ?? undefined));
  const refusal = dispatcherRefusal ?? shelved.error ?? (mark.ok ? undefined : mark.error);
  let plan: TaskPlan = refusal ? { ok: false, reason: refusal } : ledger
    ? planTaskMessage({ act, body, sender, senderRole: reg.agents[sender]?.role, isBoss, doneAutoBlock, tasks: ledger, now: new Date().toISOString(), closingTime, ...this.poolEditSources(), poolWorkers: this.poolWorkerCountSource?.(), spawnedWorkers: this.spawnedWorkersList(), escalationTarget: (card) => this.escalationTargetFor(card.assignee), dirtyFiles: (card) => this.dirtyCardFiles(sender, card), reviewFindingIds: (card) => findingIdsForCard(this.root() ?? undefined, card), reviewerId: reviewerSeatIdsOf(reg.agents as never), branchHead: (d) => this.suiteDeclineBranchHead(d.repo, d.branch), unityInFlight: (agentId, cardId) => unityWaitingCardIds(this.root(), agentId).has(cardId), heldDoneOn: (cardId) => { this.loadPieceHeldDones(); return this.pieceHeldDones.get(cardId); } })
    : { ok: false, reason: 'tasks.json is unreadable right now; send the same message again in a minute' };
  if (plan.ok && plan.kind === 'patch' && !isBoss && plan.patch.stepsDone) {
    const hold = this.baseCheckHold(sender, plan.id);
    if (hold) plan = { ok: false, id: plan.id, reason: `stepDone waits: ${hold}` };
  }
  if (plan.ok && plan.kind === 'patch' && !isBoss && ledger) {
    const gated = this.cardPatchGate?.(sender, plan.id, plan.patch, ledger);
    if (gated) plan = { ok: false, id: plan.id, reason: gated };
  }
  const before = plan.ok && plan.kind === 'patch' && ledger ? (ledger as HiveTask[]).find((t) => t?.id === plan.id) : undefined;
  // Dependents a done could unblock: a refused close puts them back with the card (card 1987).
  const dependentsBefore: HiveTask[] = plan.ok && plan.kind === 'patch' && plan.patch.status === 'done' && ledger
    ? (ledger as HiveTask[]).filter((t) => t?.status === 'blocked' && Array.isArray(t.dependsOn) && t.dependsOn.includes(plan.id as string)).map((t) => JSON.parse(JSON.stringify(t)) as HiveTask)
    : [];
  if (plan.ok && plan.kind === 'patch' && before?.heldAnswer) {
    if (isBoss && plan.patch.status === 'todo') (plan.patch as Partial<HiveTask>).heldAnswer = undefined;
    else if (!isBoss && plan.patch.status !== undefined) plan = { ok: false, id: plan.id, reason: 'a human answer is held for this card; the Boss or the harness releases it' };
  }
  if (plan.ok && plan.kind === 'patch' && before && before.status !== 'done' && plan.patch.status === 'done'
    && (plan.patch.merge ?? before.merge) !== false) {
    const card = { ...before, ...plan.patch };
    // Card 795: the harness ran a held card's close up to the status, so its work is merged or had nothing to merge.
    const integrated = !!before.askHold || cardBranchIntegrated(card, this.ffRepoDeps());
    if (needsLimeApproval(card) && !integrated) plan = { ok: false, id: plan.id, reason: approvalPendingReason(card as unknown as Record<string, unknown>) };
    if (plan.ok && !integrated) {
      const rawCard = card as unknown as Record<string, unknown>;
      const src = visualSourceForCard(this, card);
      if (cardNeedsVisualVerdict(rawCard, src)) {
        const { tip, pass } = this.visualPassAtHead(card, src);
        // The plan's notes were joined before the carry was noted on the card, so they gain the same line.
        if (pass.ok && pass.carried && plan.patch.notes !== undefined) plan.patch.notes = joinNote(plan.patch.notes, carriedPassNote(pass.carried)) ?? plan.patch.notes;
        if (!pass.ok) plan = { ok: false, id: plan.id, reason: noVisualVerdictInstruction(card.id, tip, pass.reason) };
      }
    }
  }
  return { plan, ledger, isBoss, before, dependentsBefore };
}



/** A task-patch or task-create from `sender`'s outbox. A refusal is logged and, unless
 *  `awaited` (a camp tool is waiting on its receipt and returns the refusal itself), mailed
 *  back to the sender, since its edit did not land. */
/** Card 2478: patch_card rework is a send-back: the same card move as a rework message (fix list on the card,
 *  sendBacks, escalation, todo, fresh session). Null when the body carries no rework. */
export function reworkFromPatch(this: HiveManager, sender: string, act: TaskAct, rawBody: unknown): TaskEditOutcome | null {
  if (act !== 'task-patch') return null;
  const body = typeof rawBody === 'string' ? (() => { try { return JSON.parse(rawBody) as unknown; } catch { return null; } })() : rawBody;
  if (!body || typeof body !== 'object' || !('rework' in body)) return null;
  const { id, rework } = body as { id?: unknown; rework?: { fixes?: unknown; escalate?: unknown } | null };
  const cardId = typeof id === 'string' ? id.trim() : '';
  const fixes = typeof rework?.fixes === 'string' ? rework.fixes.trim() : '';
  const error = !cardId ? 'id is required' : !fixes ? 'rework needs fixes: the fix list the fresh session works from' : reworkEscalateError(cardId, rework?.escalate);
  if (error) return { ok: false, id: cardId, reason: error };
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const target = ledger.find((t) => !!t && t.id === cardId);
  // An unowned pool card (a gate-decline hold released it) has no owner: address the Boss-lane rework to its author, else its hint.
  const assignee = target ? (cardOwner(target) || cardAuthor(target) || (typeof target.preferredAssignee === 'string' ? target.preferredAssignee : '')) : '';
  return this.applyRework(sender, this.normalize({ to: assignee, act: 'inform', subject: `Rework ${cardId}`, body: fixes, rework: cardId, escalate: rework?.escalate } as Partial<HiveMessage>, sender));
}



export function applyTaskMessage(this: HiveManager, sender: string, act: TaskAct, rawBody: unknown, awaited = false, doneAutoBlock = false): TaskEditOutcome {
  const rework = this.reworkFromPatch(sender, act, rawBody);
  if (rework) return rework;
  const edit = this.planTaskEdit(sender, act, rawBody, doneAutoBlock);
  let plan = edit.plan;
  const { ledger, isBoss, before, dependentsBefore } = edit;
  const closingTime = this.closingTimeSource?.() ?? false;
  const body = rawBody;
  const newNetHigherHold = plan.ok && plan.kind === 'patch' && plan.patch.approvalRequired === true && before?.approvalRequired !== true && !isBoss;
  let applied = false;
  // Why the write refused; left unset when the card is simply gone from the ledger.
  let refusal: string | undefined;
  const refused = (why: string): void => { refusal = why; };
  let closeOutcome: TaskEditOutcome | null = null;
  let closeNote = '';
  const askHeld = plan.ok && plan.kind === 'patch' && this.holdMergeAskForReview(plan.patch as Record<string, unknown>, before);
  const heldQ = askHeld ? (plan.patch as { heldAsk?: { entry?: { q?: string } } }).heldAsk?.entry?.q : undefined;
  if (plan.ok) {
    applied = plan.kind === 'create'
      ? this.addTask(plan.card as unknown as HiveTask, refused)
      : this.patchTask(plan.id, plan.patch as Partial<Omit<HiveTask, 'id'>>, { ...(isBoss ? { actor: sender, note: sentNotesAppend(body) } : {}), refused });
  }
  // A Boss or Dispatcher assignment that ended a review wait ends that review too.
  if (plan.ok && plan.kind === 'patch' && applied && isBoss && before?.review && 'review' in plan.patch && plan.patch.review === undefined
    && plan.patch.assignee && plan.patch.assignee !== before.assignee) {
    closeOpenReviews.call(this, plan.id, `${plan.id} was assigned to ${plan.patch.assignee} during the review`, 'reviewed card reassigned');
  }
  // ask_lime judged the PASS outside the hive, where it cannot write the card: a PASS it carried is recorded with the ask.
  const askPatch = plan.ok && plan.kind === 'patch' && applied ? (plan.patch as Partial<HiveTask>) : undefined;
  const askAction = askHeld ? askPatch?.heldAsk?.action : askPatch?.approveAction;
  if (plan.ok && askAction && before?.visualVerdict) {
    const pass = hasValidVisualPass(before as unknown as Record<string, unknown>, askAction.head, askAction);
    if (pass.ok && pass.carried) this.recordCarriedVisualPass(String(plan.id), pass.carried);
  }
  if (plan.ok && plan.kind === 'patch' && applied) this.cardPatchedObserver?.(sender, String(plan.id));
  if (plan.ok && applied && plan.difficultyRaised) this.appendLog({ kind: 'claude-config-difficulty-raised', from: sender, cardId: String(plan.id), sent: plan.difficultyRaised.from, to: 'hard' });
  const heldKept = askHeld && applied && heldQ !== undefined ? askKeptOn(this.cardRecord(String(plan.id)), heldQ) : true;
  if (askHeld && applied && plan.ok && plan.kind === 'patch') void this.driveHeldAsk(String(plan.id));
  if (plan.ok && plan.kind === 'patch' && applied && plan.thenIgnored) this.appendLog({ kind: 'testsready-then-ignored', from: sender, cardId: String(plan.id), sent: plan.thenIgnored.sent, kept: plan.thenIgnored.kept });
  const verdictsToWrite = plan.ok && plan.kind === 'patch' ? (plan.patch.reviewVerdicts ?? (before as { reviewVerdicts?: unknown } | undefined)?.reviewVerdicts) : undefined;
  if (plan.ok && plan.kind === 'patch' && applied && isBoss && plan.patch.status === 'done' && this.root()
    && verdictsToWrite && typeof verdictsToWrite === 'object') {
    try { writeReviewVerdicts(this.root() as string, verdictsToWrite as Record<string, unknown>, this.store); } catch (e) { this.appendLog({ kind: 'review-verdicts', from: sender, cardId: String(plan.id), ok: false, reason: (e as Error).message }); }
  }
  // A worker's paperwork patch on a card whose branch already merged re-runs the close (card 2231).
  if (plan.ok && plan.kind === 'patch' && applied && !isBoss && before && before.status !== 'done' && mergesOf(before as unknown as Record<string, unknown>).length
    && ['tokens', 'coverage'].some((k) => k in plan.patch)) {
    const merged = this.cardRecord(String(plan.id)) as unknown as HiveTask | null;
    if (merged && onLastStep(merged as unknown as StepsCard)) {
      this.closeAfterMerge(sender, merged, true, true);
    }
  }
  if (newNetHigherHold && applied) this.mailNetHigherHold(String(plan.id), sender);
  if (plan.ok && plan.kind === 'patch' && applied && isBoss && plan.patch.reviewPassed) {
    this.withdrawReviewWaitAsk(String(plan.id));
    this.replayReviewHeldDone(String(plan.id));
  }
  // A body sent as a JSON string is applied as its parsed object, so the mail and the ask check read the same fields.
  const sentBody = (() => { if (typeof body !== 'string') return body; try { return JSON.parse(body) as unknown; } catch { return undefined; } })();
  if (plan.ok && plan.kind === 'patch' && applied && before) {
    // A body sent as a JSON string is applied as its parsed object, so the mail reads the same fields.
    const addition = bossAdditionMail({ ...before, ...plan.patch }, { sender, isBoss, godId: this.registry().godId ?? 'god', before }, sentBody);
    if (addition) this.send({ to: addition.to, act: 'inform', subject: addition.subject, body: addition.body }, 'harness');
  }
  let reason = plan.ok ? (applied ? undefined : refusal ?? 'the ledger changed under the edit; send it again') : plan.reason;
    // An ask the ledger did not keep is refused, never ok (card 663). A held ask is judged by heldKept, read before driveHeldAsk.
  if (!reason && plan.ok && plan.kind === 'patch' && applied) {
    const sentQ = askHeld ? heldQ : ([...(Array.isArray(plan.patch.humanQA) ? plan.patch.humanQA : [])].reverse().find((e) => e && (e as { askedBy?: string }).askedBy === sender) as { q?: string } | undefined)?.q;
    if (sentQ !== undefined && sentBody && typeof sentBody === 'object' && (sentBody as { humanQAAppend?: unknown }).humanQAAppend !== undefined && !(askHeld ? heldKept : askKeptOn(this.cardRecord(String(plan.id)), sentQ))) reason = `card ${String(plan.id)} did not keep the new ask; it was dropped or superseded, send it again`;
  }
  if (plan.ok && plan.kind === 'patch' && applied && before?.status === 'doing' && before.assignee
    && ((plan.patch.status && plan.patch.status !== 'doing') || plan.patch.review || plan.patch.humanQA || plan.patch.backloggedAt || plan.patch.parkedAt || plan.patch.unityBroker)) {
    this.releaseHeldAnswer(before.assignee);
  }
  if (plan.ok && plan.kind === 'patch' && applied && before && plan.patch.status === 'todo') {
    const assignee = (plan.patch as Partial<HiveTask>).assignee ?? before.assignee;
    const returningToTodo = before.status === 'blocked' || before.status === 'doing';
    const reassigningTodo = before.status === 'todo' && before.assignee !== assignee;
    if (assignee && sender !== assignee && (returningToTodo || reassigningTodo)) {
      const unread = returningToTodo && assignee === before.assignee ? this.unreadRework(before, assignee, sender, false) : {};
      if (unread.reworkUnread) this.patchTask(String(plan.id), unread);
      if (this.ledgerBatch) {
        (this.ledgerBatch.todoStarts ??= new Map()).set(plan.id, assignee);
      } else {
        this.startOrRequeueTodoCard(plan.id, assignee);
      }
    }
  }
  if (plan.ok && plan.kind === 'patch' && applied && plan.patch.testsReady) {
    const ready = plan.patch.testsReady as NonNullable<HiveTask['testsReady']>;
    if (isBoss) void this.notifyTestsReady(sender, plan.id, ready);
    else this.checkRedOnBase(sender, String(plan.id), ready);
  }
  if (isBoss && plan.ok && plan.kind === 'patch' && applied && before && before.status !== 'done' && plan.patch.status === 'done' && (plan.patch.merge === false || before.merge === false)) {
    this.closeDroppedWorktree({ ...before, ...(plan.patch as Partial<HiveTask>) } as HiveTask);
  }
  if (plan.ok && plan.kind === 'patch' && applied && plan.patch.stepsDone && before) {
    const change = stepChange(before, { ...before, ...(plan.patch as Partial<HiveTask>) });
    if (change) try { this.stepObserver?.(stepAdvanceAgent(sender, plan.patch as { designReview?: { bossOverride?: unknown } }, before.assignee), plan.id, change.from, change.to); } catch (e) { console.error('[step] observer failed:', e); }
  }
  if (plan.ok && plan.kind === 'patch' && applied && (plan.patch as { designReview?: { state?: unknown } }).designReview?.state === 'pending') {
    try { this.designReviewObserver?.(String(plan.id)); } catch (e) { console.error('[design-review] observer failed:', e); }
  }
  // A worker's own escalation only takes effect in a fresh session on the stronger model; without one it waits for good.
  if (!isBoss && plan.ok && plan.kind === 'patch' && applied && plan.patch.escalation && before?.assignee === sender && this.isLive(sender)) {
    this.appendLog({ kind: 'self-escalation-restart', agentId: sender, card: plan.id });
    this.startFresh(sender, String(plan.id), true);
  }
  // Card 795: a held card (askHold) has no merge left to run, as above.
  if (isBoss && plan.ok && plan.kind === 'patch' && applied && before?.status !== 'done' && plan.patch.status === 'done' && plan.patch.merge !== false && before?.merge !== false && !before?.askHold && cardAuthor(before)) {
    const openStatus = before?.status === 'doing' ? 'doing' as const : 'todo' as const;
    // The merge links this close patch adds (mergesAppend) attest where the work landed; earlier links do not.
    const priorShas = new Set(mergesOf(before as unknown as Record<string, unknown>).map((m) => m.sha));
    const closeAttestedMerges = mergesOf(plan.patch as Record<string, unknown>).filter((m) => !priorShas.has(m.sha));
    const mergedCard = { ...before, ...(plan.patch as Partial<HiveTask>), assignee: (plan.patch as Partial<HiveTask>).assignee || cardAuthor(before), status: openStatus, ...(closeAttestedMerges.length ? { closeAttestedMerges } : {}) };
    const notes = (mergedCard as { notes?: unknown }).notes;
    const bodyText = [mergedCard.brief, notes, mergedCard.result].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join('\n');
    // Card 3523: a handed-off card has no assignee; the close merges its author's work.
    const assignee = cardAuthor(before);
    const cardId = plan.id;
    const msg = this.normalize({
      to: 'boss',
      act: 'done',
      subject: `${cardId} closed by Boss`,
      body: bodyText
    }, assignee);
    this.lastCloseDecline = null;
    this.lastCloseRefusal = null;
    // A synthetic done has no outbox file: its intake time is when it is made.
    this.doneWrittenAtMs.set(msg, Date.now());
    this.closeRouteOpen = true;
    let suite: ReturnType<HiveManager['autoFfMergeOnDone']>;
    try { suite = this.autoFfMergeOnDone(assignee, msg, [mergedCard], true); } finally { this.closeRouteOpen = false; }
    const declined = this.lastCloseDecline as HiveManager['lastCloseDecline'];
    this.lastCloseDecline = null;
    const refusal = this.lastCloseRefusal as { reason: string; landed?: boolean } | null;
    this.lastCloseRefusal = null;
    // A PokeCamp close whose merge did not happen leaves the card open (done means merged); other repos keep their close.
    const campClose = resolveRepoKind(mergedCard, bodyText) === 'Camp';
    // A declined Camp close reopens the card, so the patch did not apply; elsewhere the close stands and the decline is a note.
    if (declined && campClose) closeOutcome = { ok: false, id: plan.id, reason: `the card stays open: its merge declined (${declined.cause}): ${declined.reason}` };
    else if (declined) closeNote = `closed; its merge declined (${declined.cause}): ${declined.reason}; merge by hand`;
    else if (refusal && campClose) closeOutcome = { ok: false, id: plan.id, reason: `the card stays open: ${refusal.landed ? '' : 'its merge did not happen: '}${refusal.reason}` };
    else if (suite && typeof suite !== 'string') closeNote = 'merge queued behind the Camp suite; its outcome lands on the card as closeMerge (merged, declined or refused) and a decline mails the Boss';
    if (campClose && refusal && !declined) {
      // A refused patch applies nothing: the card goes back to what it was, notes and all (card 1987).
      this.restoreCard(plan.id, before as HiveTask);
      for (const dependent of dependentsBefore) this.restoreCard(dependent.id, dependent);
    } else if (campClose && declined) {
      this.patchTask(plan.id, { status: openStatus });
      try { this.appendCardNote(plan.id, `close refused, card left open: ${declined.reason}`); } catch { /* the close answer carries the reason */ }
      // Card 858: the declined merge goes back to its worker with the reason, never to a Boss-only wait.
      // Card 734: an accepted head behind uncommitted edits in the main tree needs no worker; Camp merges it once they are gone.
      if (this.waitForCleanTree(declined.outcome, before?.review)) closeOutcome = { ok: false, id: plan.id, reason: `the card stays open: its merge waits for the main tree (${declined.reason}) and Camp merges it once those files are clean` };
      else this.routeReviewWait(plan.id, { cause: 'close-declined', reason: declined.reason });
    }
    if (suite && typeof suite !== 'string') {
      const root = this.root();
      const queueCloseSuite = (plan: QueuedCampSuite, retries: number): void => {
        this.queueCampSuite(this.clearForBossClose(plan), () => this.root() === root, (evidence) => {
          if (this.root() !== root) return;
          const card = (this.readLedger() as HiveTask[] | null)?.find((task) => task.id === cardId);
          if (card?.status !== 'done' || card.merge === false || card.assignee !== assignee) return;
          this.lastCloseRefusal = null;
          this.lastCloseDecline = null;
          this.lastCloseMerged = null;
          this.closeRouteOpen = true;
          let next: ReturnType<HiveManager['autoFfMergeOnDone']>;
          try { next = this.autoFfMergeOnDone(assignee, msg, [{ ...card, status: openStatus, ...(closeAttestedMerges.length ? { closeAttestedMerges } : {}) }], true, evidence); } finally { this.closeRouteOpen = false; }
          if (next && typeof next !== 'string' && retries < MAX_CAMP_SUITE_RETRIES) {
            queueCloseSuite(next, retries + 1);
            return;
          }
          const landed = this.lastCloseMerged as { sha: string } | null;
          this.lastCloseMerged = null;
          // The close answered before its queued merge ran: a refused or declined merge reopens the card to open, not done.
          const late = this.lastCloseRefusal as { reason: string } | null;
          let lateDecline = this.lastCloseDecline as HiveManager['lastCloseDecline'];
          this.lastCloseRefusal = null;
          this.lastCloseDecline = null;
          if (next && typeof next !== 'string' && !landed && !late && !lateDecline) {
            // The retry cap ran out with the target still moving: a recorded decline, never a silent done without a merge.
            const reason = 'The target or worker commit kept moving during the full Camp suite. Send a fresh done for the current commits.';
            lateDecline = { reason, cause: 'camp-suite' };
          }
          // The queued outcome as one typed field on the card (card 1889): the Boss reads it without the mail.
          const at = new Date().toISOString();
          const closeMerge = lateDecline ? closeMergeOutcome({ at, declined: { cause: lateDecline.cause, reason: lateDecline.reason } })
            : late ? closeMergeOutcome({ at, refused: late.reason })
            : landed ? closeMergeOutcome({ at, merged: landed })
            : closeMergeOutcome({ at, refused: 'no merge ran: the branch is missing or the merge gate returned nothing' });
          const leftOpen = campClose && (lateDecline || late);
          // A refused close applies nothing (card 2074): the card goes back to its pre-close fields, keeping only the outcome.
          if (leftOpen && late && !lateDecline) this.restoreCard(cardId, before as HiveTask);
          this.patchTask(cardId, { closeMerge } as Partial<Omit<HiveTask, 'id'>>);
          if (leftOpen) {
            this.patchTask(cardId, { status: openStatus });
            try { this.appendCardNote(cardId, `queued close merge refused, card left open: ${lateDecline?.reason ?? late?.reason ?? ''}`); } catch { /* the Boss mail says it */ }
            if (!this.waitForCleanTree(lateDecline?.outcome, before?.review)) this.routeReviewWait(cardId, { cause: lateDecline ? 'close-declined-late' : 'close-refused', reason: lateDecline?.reason ?? late?.reason ?? 'the queued close did not merge' });
          }
          this.flushDeferredAsks();
        }, () => !this.busyCardOf(assignee, cardId, (this.readLedger() ?? []) as HiveTask[]), { agentId: assignee, cardId });
      };
      queueCloseSuite(suite, 0);
    }
    // Every card write of this close is done: the push-failure ASK ME lands after them.
    this.flushDeferredAsks();
  }
  if (plan.ok && plan.kind === 'patch' && plan.parkReleased && applied) this.appendLog({ kind: 'worker-wait-released', cards: [plan.id], appStart: false, patchPath: true, until: plan.parkReleased.until });
  this.appendLog({
    kind: 'task-patch', act, from: sender, id: plan.id ?? null, ok: !reason && !closeOutcome,
    ...(plan.ok ? { fields: plan.fields } : {}), ...(reason ? { reason } : {}), ...(closingTime ? { closingTime } : {})
  });
  const engHist = plan.ok && applied
    ? (plan.kind === 'patch' ? plan.patch.engineHistory : plan.card.engineHistory)
    : undefined;
  if (Array.isArray(engHist) && engHist.length) {
    const latest = engHist[engHist.length - 1] as { old: string | null; new: string | null; who: string; quote: string };
    this.appendLog({
      kind: 'card-engine', id: plan.id, from: sender,
      old: latest.old, engine: latest.new, quote: latest.quote
    });
  }
  if (reason && closingTime && reason.startsWith('wrap-up')) console.log(`[closing-time] refused ${act} from ${sender}${plan.id ? ` for ${plan.id}` : ''}: ${reason}`);
  const outcome: TaskEditOutcome = reason
    ? { ok: false, id: plan.id, reason }
    : { ok: true, id: plan.id, ...(plan.ok && plan.kind === 'create' ? { card: plan.card } : {}), ...(plan.ok && plan.kind === 'patch' ? { applied: plan.patch } : {}) };
  if (closeOutcome) return closeOutcome;
  if (!reason && !isBoss && plan.ok && plan.kind === 'patch' && applied && before && before.status !== 'done' && handedOffWait(before as unknown as Record<string, unknown>)
    && (body && typeof body === 'object' ? (body as { status?: unknown }).status : (() => { try { return (JSON.parse(String(body)) as { status?: unknown }).status; } catch { return undefined; } })()) === 'doing') {
    // Card 3390 views: a worker's doing patch on a handed-off card lands as todo; the reply says what it waits on.
    const now = this.cardRecord(String(plan.id)) as unknown as { status?: string } | null;
    if (now?.status === 'todo') {
      const tasks = ((this.tasks() as { tasks?: unknown[] }).tasks ?? []);
      return { ...outcome, note: `stays todo: waits on ${handedOffWaitLabel(now, tasks)}` };
    }
  }
  // A Unity park keeps the card's status (taskPatch.ts): the reply names the status it has now, so the worker does not park again.
  const parkedOnUnity = !reason && plan.ok && plan.kind === 'patch' && (plan.patch as { unityBroker?: unknown }).unityBroker !== undefined;
  const parkedStatus = parkedOnUnity ? ((this.cardRecord(String(plan.id)) as unknown as { status?: string } | null)?.status ?? 'doing') : '';
  if (!reason) return closeNote ? { ...outcome, note: closeNote } : parkedOnUnity ? { ...outcome, note: `parked on your Unity run: the card stays ${parkedStatus} and no re-park is needed` } : outcome;
  const refusalMail = { subject: `${act} refused${plan.id ? ` for ${plan.id}` : ''}: ${reason}`, body: taskRefusalBody(act, body, reason) };
  if (!awaited) this.deliverTaskRefusalMail(sender, refusalMail);
  return awaited ? { ...outcome, refusalMail } : outcome;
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



/** Build the current per-agent balancer state map from RosterStore + registry.json
 *  (merged with any custom adapter supplied by main). */
export function currentAgentBalancerStates(this: HiveManager): Record<string, AgentBalancerState> {
  const reg = this.registry();
  const out: Record<string, AgentBalancerState> = {};
  const placementFor = (id: string, isGod: boolean): AgentPlacement => {
    const ws = this.workspaceOf(id);
    const sb = this.codexSandboxOf(id);
    return {
      unity: ws?.unity === true,
      extraDirs: ws?.extraDirs.length ?? 0,
      codexSandbox: sb.stored ? sb.level : undefined,
      isGod
    };
  };
  const roster = new RosterStore(() => this.getHome()).read();
  const hasRosterFile = roster !== null;
  for (const list of [roster?.agents ?? [], roster?.restorable ?? []]) {
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const a = raw as {
        id?: unknown;
        provider?: unknown;
        command?: unknown;
        model?: unknown;
        tier?: unknown;
        isGod?: unknown;
        isAssistant?: unknown;
      };
      if (typeof a.id !== 'string' || !a.id || out[a.id]) continue;
      const regEntry = reg.agents[a.id];
      const provider = inferAgentProvider(
        typeof a.command === 'string' ? a.command : undefined,
        typeof a.provider === 'string' ? (a.provider as AgentProvider) : undefined
      );
      const model =
        typeof a.model === 'string' && a.model.trim()
          ? a.model.trim()
          : undefined;
      const isGod = a.isGod === true || reg.godId === a.id || regEntry?.isGod === true;
      out[a.id] = {
        id: a.id,
        provider,
        ...(model ? { model } : {}),
        ...(isTier(a.tier) ? { tier: a.tier } : {}),
        isGod,
        isAssistant: a.isAssistant === true || regEntry?.isAssistant === true,
        archived: regEntry?.archived === true,
        onRoster: true,
        placement: placementFor(a.id, isGod)
      };
    }
  }
  for (const [id, a] of Object.entries(reg.agents)) {
    if (out[id]) continue;
    const provider = a.provider ?? 'claude';
    const isGod = a.isGod === true || reg.godId === id;
    out[id] = {
      id,
      provider,
      isGod,
      isAssistant: a.isAssistant === true,
      archived: a.archived === true,
      onRoster: isGod || (!hasRosterFile && !a.archived && !a.isAssistant),
      placement: placementFor(id, isGod)
    };
  }
  if (this.agentBalancerAdapter?.readAgents) {
    for (const [id, st] of Object.entries(this.agentBalancerAdapter.readAgents())) {
      const prev = out[id];
      const isGod = st.isGod ?? prev?.isGod ?? (reg.godId === id || reg.agents[id]?.isGod === true);
      out[id] = {
        ...prev,
        ...st,
        id,
        isGod,
        onRoster: st.onRoster ?? prev?.onRoster ?? true,
        placement: st.placement ?? prev?.placement ?? placementFor(id, isGod)
      };
    }
  }
  return out;
}



/** An `archive-agent` message from `sender`'s outbox: re-checked against the registry and
 *  ledger (and main's live-session guard), then archived; the outcome is mailed to `sender`. */
export function applyArchiveAgentMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const reg = this.registry();
  const tasks = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as Array<Record<string, unknown>>;
  const check = validateArchiveRequest(sender, body, {
    godId: reg.godId ?? null,
    known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id),
    isGod: (id) => reg.agents[id]?.isGod === true,
    isArchived: (id) => reg.agents[id]?.archived === true,
    openCards: (id) => openCardsFor(id, tasks)
  });
  const tell = (ok: boolean, subject: string, text: string): void => {
    this.writeEditReceipt(sender, receiptId, ARCHIVE_AGENT_ACT, body, ok ? { ok: true, note: subject } : { ok: false, reason: `${subject}${text ? ` (${text})` : ''}` });
    try {
      this.deliver(this.normalize({ to: sender, act: 'inform', subject, body: text, requires_reply: false }, 'harness'), sender);
    } catch { /* sender folder gone */ }
  };
  const veto = check.ok ? this.archiveAgentGuard?.(check.request.agentId, check.request.endSession === true) ?? null : null;
  if (!check.ok || veto) {
    const error = check.ok ? `${check.request.agentId}: ${veto}` : check.error;
    this.appendLog({ kind: ARCHIVE_AGENT_ACT, from: sender, ok: false, reason: error });
    tell(false, `${ARCHIVE_AGENT_ACT} refused: ${error}`, typeof body === 'string' ? body : JSON.stringify(body ?? null));
    return;
  }
  const { agentId, reason, endSession } = check.request;
  if (endSession) { try { this.archiveSessionEnder?.(agentId); } catch { /* the archive still proceeds */ } }
  this.setArchived(agentId, true, { caller: 'act:archive-agent', reason: reason || 'boss archive-agent' });
  this.appendLog({ kind: ARCHIVE_AGENT_ACT, from: sender, agentId, ok: true, ...(reason ? { reason } : {}), ...(endSession ? { endSession: true } : {}) });
  try { this.emit?.('hive:agentArchived', { id: agentId }); } catch { /* window torn down */ }
  tell(true, `${ARCHIVE_AGENT_ACT}: ${agentId} archived`, 'Kept on disk and in the registry; Lime can reopen it from the Archived list.');
}



/** An `unarchive-agent` message from the Boss: re-checked, then the agent returns dormant (a card or mail wakes it). */
export function applyUnarchiveAgentMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const reg = this.registry();
  const check = validateUnarchiveRequest(sender, body, {
    godId: reg.godId ?? null,
    known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id),
    isGod: (id) => reg.agents[id]?.isGod === true,
    isArchived: (id) => reg.agents[id]?.archived === true
  });
  const tell = (ok: boolean, subject: string, text: string): void => {
    this.writeEditReceipt(sender, receiptId, UNARCHIVE_AGENT_ACT, body, ok ? { ok: true, note: subject } : { ok: false, reason: `${subject}${text ? ` (${text})` : ''}` });
    try {
      this.deliver(this.normalize({ to: sender, act: 'inform', subject, body: text, requires_reply: false }, 'harness'), sender);
    } catch { /* sender folder gone */ }
  };
  if (!check.ok) {
    this.appendLog({ kind: UNARCHIVE_AGENT_ACT, from: sender, ok: false, reason: check.error });
    tell(false, `${UNARCHIVE_AGENT_ACT} refused: ${check.error}`, typeof body === 'string' ? body : JSON.stringify(body ?? null));
    return;
  }
  const { agentId } = check.request;
  // Card 4801: the roster must hold the agent before it goes dormant, or the next
  // roster-write sync archives it again. A row the roster already archived keeps its look.
  const roster = new RosterStore(() => this.getHome());
  const home = this.getHome();
  const archivedRow = (roster.read()?.archived ?? []).find((r) => (r as { id?: unknown })?.id === agentId) as Record<string, unknown> | undefined;
  const regAgent = reg.agents[agentId] as { name?: string; role?: string; cwd?: string; provider?: string; command?: string } | undefined;
  const entry = unarchivedRosterRow(agentId, regAgent ? { id: agentId, ...regAgent } : undefined, archivedRow ?? (home ? lastRosterRow(home, agentId) : null));
  const placed = roster.ensureRestorable(agentId, entry);
  if (!placed.ok) {
    const error = `${agentId}: the roster cannot take it (${placed.error ?? 'unknown'})`;
    this.appendLog({ kind: UNARCHIVE_AGENT_ACT, from: sender, agentId, ok: false, reason: error });
    tell(false, `${UNARCHIVE_AGENT_ACT} refused: ${error}`, '');
    return;
  }
  const unarchiveReason = (check.request as { reason?: unknown }).reason;
  const cause = { caller: 'act:unarchive-agent', reason: typeof unarchiveReason === 'string' && unarchiveReason.trim() ? unarchiveReason : 'boss unarchive-agent' };
  const changed = this.setDormancy({ dormant: [agentId], archived: [] }, cause);
  if (!changed.includes(agentId)) {
    tell(false, `${UNARCHIVE_AGENT_ACT} refused: ${agentId} stayed archived`, '');
    return;
  }
  this.holdUnarchived(agentId);
  this.appendLog({ kind: 'agent-unarchived', from: sender, agentId, ok: true });
  try { this.emit?.('hive:agentUnarchived', { id: agentId, entry }); } catch { /* window torn down */ }
  tell(true, `${UNARCHIVE_AGENT_ACT}: ${agentId} restored`, 'Dormant; an assigned card or mail wakes it.');
}



/** A `review-verdicts` outbox message from a worker's scorer: checked against the published scorecard,
 *  then written to merge-review-verdicts.json by the harness. A refusal is logged and mailed to `sender`. */
/** The hive's vault keeper when vault-inbox/KEEPER names an agent the registry knows; null otherwise. */
export function vaultKeeperId(this: HiveManager): string | null {
  const root = this.root();
  const keeper = root ? keeperOf(root) : null;
  return keeper && this.registry().agents[keeper] ? keeper : null;
}

/** The keeper's start prompt text: the closed card its pump wake named, whole. Null for any other agent or any other wake. */
export function vaultPassStartText(this: HiveManager, agentId: string, wakeReason: string | undefined): string | null {
  if (agentId !== this.vaultKeeperId()) return null;
  const head = vaultPassForWake((this.readLedger() ?? []) as unknown[], wakeReason);
  return head ? vaultPassBrief(head.card) : null;
}

/** Starts the keeper fresh on the oldest closed card that waits for its vault pass, when it has no live session. Returns the card id. */
export function pumpVaultPasses(this: HiveManager, o: { now?: number } = {}): string | null {
  const keeper = this.vaultKeeperId();
  const root = this.root();
  if (!keeper || !root || this.isClosingActive() || this.hasLivePty(keeper)) return null;
  const now = o.now ?? Date.now();
  const head = nextVaultPass((this.readLedger() ?? []) as unknown[], { now });
  if (!head) return null;
  const id = String(head.card.id);
  const attempts = (head.pass.attempts ?? 0) + 1;
  try {
    mkdirSync(join(root, 'wake-requests'), { recursive: true });
    writeFileSync(join(root, 'wake-requests', keeper + '.json'), JSON.stringify({ reason: vaultPassWakeReason(id) }), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') this.appendLog({ kind: 'vault-pass-start-failed', ok: false, id, detail: String(e) });
    return null;
  }
  this.patchTask(id, { vaultPass: { ...head.pass, sentAt: new Date(now).toISOString(), attempts } });
  this.appendLog({ kind: 'vault-pass-started', id, to: keeper, attempt: attempts });
  return id;
}

/** The keeper's verdict on a card's vault pass: it lands on the card and the keeper's session ends. The next pump starts a fresh one on the next card. */
export function applyVaultPassMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const check = vaultPassRequest(body);
  let error: string | undefined = check.ok ? undefined : check.error;
  if (check.ok && sender !== this.vaultKeeperId()) error = 'only the vault keeper records a vault pass';
  if (check.ok && !error) {
    const card = ((this.readLedger() ?? []) as Array<{ id?: unknown }>).find((c) => c?.id === check.id);
    const pass = vaultPassOf(card);
    if (!card) error = 'no live card ' + check.id;
    else if (pass?.state !== 'pending') error = 'card ' + check.id + ' has no vault pass waiting: it was reopened or already has a verdict';
    else if (!this.patchTask(check.id, { vaultPass: { ...pass, state: 'done', verdict: check.verdict, doneAt: new Date().toISOString() } })) error = 'card ' + check.id + ' could not be saved';
  }
  const id = check.ok ? check.id : undefined;
  const awaited = this.writeEditReceipt(sender, receiptId, VAULT_PASS_ACT, body, error ? { ok: false, reason: error, id } : { ok: true, id, note: 'verdict recorded' });
  this.appendLog({ kind: VAULT_PASS_ACT, from: sender, ok: !error, ...(id ? { id } : {}), ...(error ? { reason: error } : { verdict: check.ok ? check.verdict : '' }) });
  if (error && !awaited) {
    try { this.deliver(this.normalize({ to: sender, act: 'inform', subject: VAULT_PASS_ACT + ' refused: ' + error, body: error, requires_reply: false }, 'harness'), sender); } catch { /* sender folder gone */ }
  }
  if (!error) this.vaultKeeperParker?.(sender);
}

/** Clear card.visualVerdict and log a visual-verdict-voided row with cause. No-op when no verdict exists. */
export function voidVisualVerdict(this: HiveManager, cardId: string, cause: VisualVerdictVoidCause, detail?: Record<string, unknown>): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  const prior = visualVerdictOf(card);
  if (!card || !prior) return false;
  if (!this.patchTask(cardId, { visualVerdict: undefined })) return false;
  this.appendLog({ kind: 'visual-verdict-voided', id: cardId, cause, prior, ...(detail ?? {}) });
  return true;
}

/** The card and branch tip a visual verdict may be recorded on, or why not. */
function visualVerdictTarget(hive: HiveManager, check: VisualVerdictRequest): { error: string } | { card: HiveTask; tip: string; commitMs: number } {
  const ledger = (hive.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((c) => c?.id === check.id);
  if (!card) return { error: `no live card ${check.id}` };
  if (card.status === 'done') return { error: `card ${check.id} is already done` };
  const src = visualSourceForCard(hive, card);
  const repo = src?.repo ?? src?.worktree ?? '';
  const branch = src?.branch ?? '';
  const tip = repo && branch ? resolveBranchTipSha(repo, branch) : null;
  if (!tip) return { error: `could not resolve branch head for ${check.id} (${branch || 'no branch'} in ${repo || 'no repo'})` };
  if (!tip.startsWith(check.head)) return { error: `head ${check.head.slice(0, 8)} does not match current branch tip ${tip.slice(0, 8)}` };
  const commitMs = commitTimestampMs(repo, tip);
  if (commitMs === null) return { error: `could not read commit timestamp for ${tip.slice(0, 8)} in ${repo}` };
  return { card, tip, commitMs };
}

/** Hash an image the reviewer named. `notBefore` (the head commit) refuses a capture older than the code it shows. */
function visualImage(imagePath: string, tip: string, notBefore?: number): { error: string } | VisualImage {
  let mtimeMs: number;
  try {
    const st = statSync(imagePath);
    if (!st.isFile()) return { error: `imagePath ${imagePath} is not a file` };
    mtimeMs = st.mtimeMs;
  } catch {
    return { error: `imagePath ${imagePath} cannot be read` };
  }
  if (notBefore !== undefined && mtimeMs < notBefore) {
    return { error: `image predates head commit ${tip.slice(0, 8)} (image mtime ${new Date(mtimeMs).toISOString()} < commit ${new Date(notBefore).toISOString()})` };
  }
  const imageSha256 = sha256File(imagePath);
  return imageSha256 ? { imagePath, imageSha256 } : { error: `failed to hash image ${imagePath}` };
}

/** Harness-owned visual verdict recording (card 650): validates visual-reviewer role, open card, exact current
 *  branch tip, image mtime >= commit timestamp (fail-closed on git/stat error), and stores SHA-256 on the card.
 *  A PASS on art that depicts a thing also runs the blind naming (card 582), so it settles later: the returned promise. */
export function applyVisualVerdictMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): Promise<void> | void {
  const check = visualVerdictRequest(body);
  const id = check.ok ? check.id : undefined;
  const settle = (error: string | undefined, stored?: VisualVerdict): void => {
    const awaited = this.writeEditReceipt(sender, receiptId, VISUAL_VERDICT_ACT, body, error ? { ok: false, reason: error, id } : { ok: true, id, note: `visual verdict ${stored?.verdict} recorded` });
    this.appendLog({ kind: VISUAL_VERDICT_ACT, from: sender, ok: !error, ...(id ? { id } : {}), ...(error ? { reason: error } : { verdict: stored?.verdict, head: stored?.head, imageSha256: stored?.imageSha256 }) });
    if (error && !awaited) {
      try { this.deliver(this.normalize({ to: sender, act: 'inform', subject: `${VISUAL_VERDICT_ACT} refused: ${error}`, body: error, requires_reply: false }, 'harness'), sender); } catch { /* sender folder gone */ }
    }
  };
  if (!check.ok) return settle(check.error);
  if (!isVisualReviewerRole(this.registry().agents[sender]?.role)) return settle('only a visual reviewer (e.g. Snivy) may record visual verdicts');
  const target = visualVerdictTarget(this, check);
  if ('error' in target) return settle(target.error);
  const { card, tip, commitMs } = target;
  const still = visualImage(check.imagePath, tip, commitMs);
  if ('error' in still) return settle(still.error);
  const object = depictsObject(check.depicts);
  const prior = visualVerdictOf(card);
  const stored: VisualVerdict = {
    verdict: check.verdict, by: sender, head: tip, ...still, at: new Date().toISOString(), question: check.question,
    depicts: check.depicts, ...(check.comparison ? { comparison: check.comparison } : {}),
    ...earlierDepictsOf(card, check.depicts)
  };
  const save = (v: VisualVerdict): string | undefined => (this.patchTask(check.id, verdictPatch(this.readLedger() ?? [], check.id, v)) ? undefined : `card ${check.id} could not be saved`);
  if (object) {
    const reference = visualImage(check.referenceImagePath, tip);
    if ('error' in reference) return settle(reference.error);
    if (reference.imageSha256 === still.imageSha256) return settle('the reference must be a different image from the judged one: a real photo or the approved concept');
    stored.reference = reference;
  }
  if (!object || check.verdict === 'FAIL') return settle(save(stored), stored);

  const small = visualImage(check.blindImagePath, tip, commitMs);
  if ('error' in small) return settle(small.error);
  if (small.imageSha256 === still.imageSha256) return settle('the blind image must be a different image from the judged one: the judged still can carry the title and labels');
  if (small.imageSha256 === stored.reference?.imageSha256) return settle('the reference must be a different image from the blind one');
  const copy = isSameImage(still.imagePath, small.imagePath);
  if (copy === null) return settle('imagePath and blindImagePath must both be 8-bit PNG files, so the blind image can be checked against the judged one');
  if (copy) return settle('the blind image must be a different image from the judged one, not a resized, stretched or re-saved copy of it: capture the thing alone');
  return hearBlind.call(this, check.id, card, small).then((heard) => {
    const now = visualVerdictTarget(this, check);
    if ('error' in now) return settle(now.error);
    if (now.tip !== tip) return settle(`head moved to ${now.tip.slice(0, 8)} during the blind naming`);
    const depicts = heard.depicts.includes(check.depicts) ? heard.depicts : [...heard.depicts, check.depicts];
    if (depicts !== heard.depicts && !saveHeard.call(this, check.id, { ...heard, depicts })) return settle(`card ${check.id} could not be saved`);
    const match = blindAnswersPass(check.depicts, heard.answers, heard.need);
    const judged: VisualVerdict = {
      ...stored, ...earlierDepictsOf(now.card, check.depicts), verdict: match ? 'PASS' : 'FAIL',
      blind: { ...small, answers: heard.answers, need: heard.need, head: tip, at: heard.at, model: heard.model }
    };
    const unsaved = save(judged);
    if (unsaved || match) return settle(unsaved, judged);
    settle(`blind naming ${quotedAnswers(heard.answers)} does not match ${check.depicts} (${heard.need} of ${heard.answers.length} must): recorded FAIL; change the art to be asked again`);
  }).catch((e: unknown) => settle(`blind naming could not run: ${e instanceof Error ? e.message : String(e)}`));
}

function earlierDepictsOf(card: unknown, depicts: string): { earlierDepicts?: string[] } {
  const earlier = [...new Set(blindHeardOf(card).flatMap((h) => h.depicts))].filter((d) => d !== depicts);
  return earlier.length ? { earlierDepicts: earlier } : {};
}

function saveHeard(this: HiveManager, cardId: string, heard: VisualBlindHeard): boolean {
  const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t.id === cardId);
  const others = blindHeardOf(card).filter((h) => h.imageSha256 !== heard.imageSha256);
  return !!this.patchTask(cardId, { blindHeard: [...others, heard] });
}

/** The stored answers for this image, else one set of fresh sessions, shared with any request already waiting on them. */
function hearBlind(this: HiveManager, cardId: string, card: HiveTask, image: VisualImage): Promise<VisualBlindHeard> {
  const known = blindHeardOf(card).find((h) => h.imageSha256 === image.imageSha256);
  if (known) return Promise.resolve(known);
  const key = `${cardId}:${image.imageSha256}`;
  const running = this.blindInFlight.get(key);
  if (running) return running;
  const { count, need } = blindVotes(this.blindVotesConfig());
  const hearing = runBlindNamings(image.imagePath, this.blindRun ?? runHelperCommand, count).then(({ answers, model, usages }) => {
    answers.forEach((answer, i) => this.appendLog({ kind: 'visual-blind', id: cardId, answer, imageSha256: image.imageSha256, ...(usages[i] ? { usage: usages[i] } : {}) }));
    const heard: VisualBlindHeard = { ...image, answers, need, at: new Date().toISOString(), model, depicts: [] };
    if (!saveHeard.call(this, cardId, heard)) throw new Error(`card ${cardId} could not be saved`);
    return heard;
  }).finally(() => this.blindInFlight.delete(key));
  this.blindInFlight.set(key, hearing);
  return hearing;
}

export function applyReviewVerdictsMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const root = this.root() ?? null;
  const check = reviewVerdictsRequest(body, judgeableFindingIds(root ?? undefined, this.readLedger() ?? [], this.store));
  let error: string | undefined = check.ok ? undefined : check.error;
  // Card 2441: merge-review verdicts are the reviewer's to set once the floor has one.
  const seats = reviewerSeatIdsOf(this.registry().agents as never);
  if (!error && seats.length && !seats.includes(sender)) error = `only the reviewer (${seats.join(' or ')}) sets merge-review verdicts`;
  else if (!error && !seats.length && !mayScoreReviewVerdicts(sender, this.registry().godId ?? null, (this.readLedger() ?? []) as unknown[])) error = `${sender} may not record verdicts: only the Boss and agents holding an open merge review card can`;
  if (check.ok && !error) {
    if (!root) error = 'the hive root is not set';
    else {
      try { writeReviewVerdicts(root, check.verdicts, this.store); } catch (e) { error = (e as Error).message; }
      // A reviewer's verdict also lands on the card that owns the finding, so the Boss close gate counts it.
      if (!error && seats.includes(sender)) recordVerdictsOnOwningCards.call(this, root, sender, check.verdicts as Record<string, unknown>);
    }
  }
  this.writeEditReceipt(sender, receiptId, REVIEW_VERDICTS_ACT, body, error ? { ok: false, reason: error } : { ok: true, note: 'verdicts recorded' });
  this.appendLog({ kind: REVIEW_VERDICTS_ACT, from: sender, ok: !error, ...(error ? { reason: error } : {}) });
  if (error) {
    try { this.deliver(this.normalize({ to: sender, act: 'inform', subject: `${REVIEW_VERDICTS_ACT} refused: ${error}`, body: error, requires_reply: false }, 'harness'), sender); } catch { /* sender folder gone */ }
  }
}



/** Patches each card owning a verdict's finding with the reviewer's verdicts for it (merged with the ones a reviewer recorded earlier). */
export function recordVerdictsOnOwningCards(this: HiveManager, root: string, by: string, verdicts: Record<string, unknown>): void {
  const cards = ((this.tasks() as { tasks?: HiveTask[] }).tasks ?? []);
  for (const card of cards) {
    if (!card?.id) continue;
    const owned = findingIdsForCard(root, card as unknown as Record<string, unknown>, this.store).filter((id) => Object.prototype.hasOwnProperty.call(verdicts, id));
    if (!owned.length) continue;
    const prior = (card as { reviewVerdicts?: unknown }).reviewVerdicts;
    const kept = reviewerSeatIdsOf(this.registry().agents as never).includes(String(card.reviewVerdictsBy)) && prior && typeof prior === 'object' && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
    const mine = Object.fromEntries(owned.map((id) => [id, verdicts[id]]));
    this.patchTask(card.id, { reviewVerdicts: { ...kept, ...mine }, reviewVerdictsBy: by } as Partial<HiveTask>);
  }
}

/** A `clear-pin` outbox message from `sender`: re-checked against the registry, then routed
 *  through main's pin-clearing hook; every outcome is logged to log.jsonl and mailed to `sender`. */
export function applyClearPinMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const reg = this.registry();
  const check = validateClearPinRequest(sender, body, {
    godId: reg.godId ?? null,
    known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id),
    isGod: (id) => reg.agents[id]?.isGod === true
  });
  const tell = (ok: boolean, subject: string, text: string): void => {
    this.writeEditReceipt(sender, receiptId, CLEAR_PIN_ACT, body, ok ? { ok: true, note: subject } : { ok: false, reason: `${subject}${text ? ` (${text})` : ''}` });
    try {
      this.deliver(this.normalize({ to: sender, act: 'inform', subject, body: text, requires_reply: false }, 'harness'), sender);
    } catch { /* sender folder gone */ }
  };
  if (!check.ok) {
    this.appendLog({ kind: CLEAR_PIN_ACT, from: sender, ok: false, reason: check.error });
    tell(false, `${CLEAR_PIN_ACT} refused: ${check.error}`, typeof body === 'string' ? body : JSON.stringify(body ?? null));
    return;
  }
  const { agentId, reason } = check.request;
  const hook = this.clearPinHook;
  if (!hook) {
    const error = 'clear-pin is unavailable right now';
    this.appendLog({ kind: CLEAR_PIN_ACT, from: sender, agentId, ok: false, reason: error });
    tell(false, `${CLEAR_PIN_ACT} refused for ${agentId}: ${error}`, JSON.stringify(check.request));
    return;
  }
  let res: ClearPinResult;
  try {
    res = hook(sender, check.request);
  } catch (e) {
    res = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) {
    this.appendLog({ kind: CLEAR_PIN_ACT, from: sender, agentId, ok: false, reason: res.error });
    tell(false, `${CLEAR_PIN_ACT} refused for ${agentId}: ${res.error}`, res.error);
    return;
  }
  this.appendLog({
    kind: CLEAR_PIN_ACT,
    from: sender,
    agentId,
    ok: true,
    cleared: res.cleared,
    ...(reason ? { reason } : {}),
    ...(res.previousPin ? { previousPin: res.previousPin } : {})
  });
  if (res.cleared) {
    tell(true, `${CLEAR_PIN_ACT}: ${agentId} pin cleared`, `Persisted model pin cleared for ${agentId}; its next fresh start will follow its tier walk.`);
  } else {
    tell(true, `${CLEAR_PIN_ACT}: ${agentId} not pinned (no-op)`, `${agentId} has no model pin set; nothing changed.`);
  }
}



/**
 * capture-page from any agent: main renders the phone page offscreen and writes a PNG. A camp
 * tool call waits on its receipt; an outbox act without one gets the answer by mail.
 */
export function applyCapturePageMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const answer = (ok: boolean, subject: string, text: string, applied?: Record<string, unknown>): void => {
    const outcome: TaskEditOutcome = ok ? { ok: true, note: subject, ...(applied ? { applied } : {}) } : { ok: false, reason: `${subject} (${text})` };
    if (this.writeEditReceipt(sender, receiptId, CAPTURE_PAGE_ACT, body, outcome)) return;
    try {
      this.deliver(this.normalize({ to: sender, act: 'inform', subject, body: text, requires_reply: false }, 'harness'), sender);
    } catch { /* sender folder gone */ }
  };
  const check = validateCapturePageRequest(body);
  if (!check.ok) {
    this.appendLog({ kind: CAPTURE_PAGE_ACT, from: sender, ok: false, reason: check.error });
    answer(false, `${CAPTURE_PAGE_ACT} refused`, check.error);
    return;
  }
  const hook = this.capturePageHook;
  if (!hook) {
    const reason = 'page capture is unavailable in this Camp';
    this.appendLog({ kind: CAPTURE_PAGE_ACT, from: sender, ok: false, reason });
    answer(false, `${CAPTURE_PAGE_ACT} refused`, reason);
    return;
  }
  const { view, route, width, height } = check.request;
  void this.runCaptureQueued(hook, check.request).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) })).then((res) => {
    if (!res.ok) {
      this.appendLog({ kind: CAPTURE_PAGE_ACT, from: sender, view, route, width, height, ok: false, reason: res.error });
      answer(false, `${CAPTURE_PAGE_ACT} failed`, res.error);
      return;
    }
    this.appendLog({ kind: CAPTURE_PAGE_ACT, from: sender, view, route, width, height, ok: true, path: res.path });
    answer(true, `${CAPTURE_PAGE_ACT}: ${res.path}`, `${view} ${route} ${res.width}x${res.height} PNG (${res.bytes} bytes): ${res.path}`, { path: res.path, width: res.width, height: res.height, bytes: res.bytes });
  });
}


/** Runs a page capture once fewer than CAPTURE_MAX_CONCURRENT are open; the rest queue in order. */
export async function runCaptureQueued(this: HiveManager, hook: (request: CapturePageRequest) => Promise<CaptureResult>, request: CapturePageRequest): Promise<CaptureResult> {
  if (this.captureRunning >= CAPTURE_MAX_CONCURRENT) await new Promise<void>((resolve) => this.captureWaiting.push(resolve));
  else this.captureRunning++;
  try {
    return await hook(request);
  } finally {
    const next = this.captureWaiting.shift();
    if (next) next();
    else this.captureRunning--;
  }
}



export function applyRunCreditsCardMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const reg = this.registry();
  const tell = (ok: boolean, subject: string, text: string): void => {
    this.writeEditReceipt(sender, receiptId, RUN_CREDITS_CARD_ACT, body, ok ? { ok: true, note: subject } : { ok: false, reason: `${subject}${text ? ` (${text})` : ''}` });
    try {
      this.deliver(this.normalize({ to: sender, act: 'inform', subject, body: text, requires_reply: false }, 'harness'), sender);
    } catch { /* sender folder gone */ }
  };
  const isBoss = sender === reg.godId || reg.agents[sender]?.isGod === true;
  if (!isBoss) {
    const reason = 'only the Boss may trigger run-credits-card';
    this.appendLog({ kind: RUN_CREDITS_CARD_ACT, from: sender, ok: false, reason });
    tell(false, `${RUN_CREDITS_CARD_ACT} refused`, reason);
    return;
  }
  const check = validateCreditsCardRunRequest(body);
  if (!check.ok) {
    this.appendLog({ kind: RUN_CREDITS_CARD_ACT, from: sender, ok: false, reason: check.error });
    tell(false, `${RUN_CREDITS_CARD_ACT} refused: ${check.error}`, typeof body === 'string' ? body : JSON.stringify(body ?? null));
    return;
  }
  const hook = this.creditsCardHook;
  if (!hook) {
    const reason = 'credits card runner is unavailable right now';
    this.appendLog({ kind: RUN_CREDITS_CARD_ACT, from: sender, cardId: check.request.cardId, ok: false, reason });
    tell(false, `${RUN_CREDITS_CARD_ACT} refused for ${check.request.cardId}`, reason);
    return;
  }
  // The receipt is written at launch: the hook resolves only when the run ends, so waiting for it would delay the Boss's receipt by the whole run.
  let launched = false;
  const started = () => {
    launched = true;
    this.writeEditReceipt(sender, receiptId, RUN_CREDITS_CARD_ACT, body, { ok: true, note: `${RUN_CREDITS_CARD_ACT}: ${check.request.cardId} run started; the result arrives by mail when it finishes` });
  };
  void hook(sender, check.request, started).then((res) => {
    // A failure before launch (refused, or set-up failed) is reported here; after launch the run reports by mail.
    if (!res.ok && !launched) {
      this.appendLog({ kind: RUN_CREDITS_CARD_ACT, from: sender, cardId: check.request.cardId, ok: false, reason: res.error });
      tell(false, `${RUN_CREDITS_CARD_ACT} refused for ${check.request.cardId}`, res.error);
    }
  }).catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    this.appendLog({ kind: RUN_CREDITS_CARD_ACT, from: sender, cardId: check.request.cardId, ok: false, reason: msg });
    tell(false, `${RUN_CREDITS_CARD_ACT} failed for ${check.request.cardId}`, msg);
  });
}



export function applyBossPushMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const check = validateBossPush(sender, this.registry().godId, body);
  // The merge tool lands in its own process: its push request is how the listener hears, whatever the push does.
  if (check.ok && check.request.merged) this.notifyMerged({ repo: check.request.repo, branch: check.request.branch, target: check.request.branch, head: check.request.merged });
  let result: BossPushResult;
  if (!check.ok) result = check;
  else {
    try { result = this.bossPushHook?.(check.request) ?? { ok: false, error: 'Camp push is unavailable.' }; }
    catch (error) { result = { ok: false, error: String(error) }; }
  }
  this.appendLog({ kind: BOSS_PUSH_ACT, from: sender, ...(check.ok ? check.request : {}), ...(result.ok ? { ok: true, push: result.push } : { ok: false, error: result.error }) });
  this.writeEditReceipt(sender, receiptId, BOSS_PUSH_ACT, body, result.ok ? { ok: true, note: `push-branch: ${result.push}` } : { ok: false, reason: result.error });
  if (!result.ok) {
    this.send({ to: sender, act: 'inform', subject: 'Camp push refused or failed', body: result.error, digest: true }, 'harness');
    // A push tied to a card also reaches Lime's ASK ME; one without a card has none to hang it on.
    if (check.ok && check.request.card) this.landDeps().ask(`Camp could not push ${check.request.branch} for the Boss (card ${check.request.card}): ${result.error}`, check.request.card);
  }
}



export function applyRestartCampMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const check = validateCampRestart(sender, this.registry().godId, body);
  const report = (result: RestartResult): void => {
    this.appendLog({ kind: RESTART_CAMP_ACT, from: sender, ...result });
    this.writeEditReceipt(sender, receiptId, RESTART_CAMP_ACT, body, result.ok ? { ok: true, note: result.joined ? 'joined the camp restart already pending' : 'camp restart accepted' } : { ok: false, reason: result.error });
    if (!result.ok) this.send({ to: sender, act: 'inform', subject: 'Camp restart refused', body: result.error, digest: true }, 'harness');
  };
  if (!check.ok) { report(check); return; }
  try {
    const result = this.restartCampHook?.(sender, check.request) ?? { ok: false as const, error: 'Camp restart is unavailable.' };
    if (result instanceof Promise) void result.then(report, (error) => report({ ok: false, error: String(error) }));
    else report(result);
  } catch (error) { report({ ok: false, error: String(error) }); }
}



/** The sender is the owning outbox folder. Main restarts the agent after Boss authorization. */
export function applyRestartAgentMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const reg = this.registry();
  const check = validateRestartRequest(sender, body, {
    godId: reg.godId ?? null,
    known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id),
    isGod: (id) => reg.agents[id]?.isGod === true,
    isDispatcher: (id) => reg.agents[id]?.isDispatcher === true
  });
  // A success is an FYI (card 2396): none when the restart_agent tool already read it from its receipt, else a digest line.
  const tell = (ok: boolean, subject: string, text: string): void => {
    this.writeEditReceipt(sender, receiptId, RESTART_AGENT_ACT, body, ok ? { ok: true, note: subject } : { ok: false, reason: `${subject}${text ? ` (${text})` : ''}` });
    if (ok && isAwaitedReceiptId(receiptId)) return;
    try {
      const msg = this.normalize({ to: sender, act: 'inform', subject, body: text, requires_reply: false }, 'harness');
      if (ok && this.isGod(sender)) this.fileBossDigest(msg, sender);
      else this.deliver(msg, sender);
    } catch { /* sender folder gone */ }
  };
  if (!check.ok) {
    this.appendLog({ kind: RESTART_AGENT_ACT, from: sender, ok: false, reason: check.error });
    tell(false, `${RESTART_AGENT_ACT} refused: ${check.error}`, typeof body === 'string' ? body : JSON.stringify(body ?? null));
    return;
  }
  const { agentId } = check.request;
  const hook = this.restartAgentHook;
  if (!hook) {
    tell(false, `${RESTART_AGENT_ACT} refused for ${agentId}: the app cannot restart sessions right now`, JSON.stringify(check.request));
    return;
  }
  void (async () => {
    let res: { ok: boolean; error?: string; warnings?: string[] };
    try { res = await hook(sender, check.request as unknown as Record<string, unknown>); } catch (e) { res = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    if (!res.ok) this.appendLog({ kind: RESTART_AGENT_ACT, from: sender, agentId, ok: false, reason: res.error });
    tell(
      !!res.ok,
      res.ok ? `${RESTART_AGENT_ACT}: ${agentId} restarted` : `${RESTART_AGENT_ACT} refused for ${agentId}: ${res.error ?? 'failed'}`,
      res.ok ? `Fresh session started on its card.${res.warnings?.length ? ` Warnings: ${res.warnings.join('; ')}` : ''}` : (res.error ?? 'failed')
    );
  })();
}



/** An `interrupt-agent` message: Boss-only, re-checked here, then main stops the agent's turn and
 *  types the message. The receipt carries what actually happened (interrupted, nothing running, dormant). */
export function applyInterruptAgentMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): void {
  const reg = this.registry();
  const check = validateInterruptRequest(sender, body, {
    godId: reg.godId ?? null,
    known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id) && reg.agents[id]?.archived !== true,
    isGod: (id) => reg.agents[id]?.isGod === true,
    isDispatcher: (id) => reg.agents[id]?.isDispatcher === true
  });
  const answer = (outcome: TaskEditOutcome): void => {
    if (this.writeEditReceipt(sender, receiptId, INTERRUPT_AGENT_ACT, body, outcome)) return;
    const subject = outcome.ok ? `${INTERRUPT_AGENT_ACT}: ${outcome.note ?? 'done'}` : `${INTERRUPT_AGENT_ACT} refused: ${outcome.reason ?? 'failed'}`;
    try {
      this.deliver(this.normalize({ to: sender, act: 'inform', subject, body: JSON.stringify(outcome.ok ? outcome.applied ?? {} : body ?? null), requires_reply: false }, 'harness'), sender);
    } catch { /* sender folder gone */ }
  };
  if (!check.ok) {
    this.appendLog({ kind: 'agent-interrupt', who: sender, ok: false, reason: check.error });
    answer({ ok: false, reason: check.error });
    return;
  }
  const hook = this.interruptAgentHook;
  if (!hook) {
    answer({ ok: false, reason: `the app cannot interrupt sessions right now; ${check.request.agentId} was not interrupted` });
    return;
  }
  void (async () => {
    let res: InterruptResult;
    try { res = await hook(sender, check.request as unknown as Record<string, unknown>); } catch (e) { res = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    answer(res.ok
      ? { ok: true, applied: { outcome: res.outcome, delivered: res.delivered, killedPids: res.killedPids ?? [] }, ...(res.detail ? { note: res.detail } : {}) }
      : { ok: false, reason: res.error ?? 'failed' });
  })();
}



/** An `agent-config` message from `sender`'s outbox. Boss-only: updates one or more
 *  agents' balancer ladders (and/or primary provider/model) on the same store the UI
 *  uses, refreshes fleet.json immediately, and mails a refusal with the reason back
 *  to `sender` on any bad input or non-Boss sender. */
export function applyAgentConfigMessage(this: HiveManager, sender: string, body: unknown): void {
  const root = this.root();
  const reg = this.registry();
  const isBoss = sender === reg.godId || !!reg.agents[sender]?.isGod;
  const closingTime = this.closingTimeSource?.() ?? false;
  const agents = this.currentAgentBalancerStates();
  const tiers = this.modelTiersSource?.();
  const plan = planAgentConfigMessage({ body, sender, isBoss, godId: reg.godId, agents, closingTime, ...(tiers ? { tiers } : {}) });
  let reason = plan.ok ? undefined : plan.reason;

  if (plan.ok) {
    if (this.agentBalancerAdapter) {
      const res = this.agentBalancerAdapter.apply(plan.patches);
      if (!res.ok) reason = res.reason ?? 'could not persist balancer update';
    } else {
      new RosterStore(() => this.getHome()).patchAgents(
        plan.patches.map((p) => ({
          id: p.id,
          patch: {
            ...(p.tier ? { tier: p.tier } : {}),
            ...(p.engineChanged ? { provider: p.provider, model: p.model, command: p.command } : {})
          }
        }))
      );
    }
  }

  if (plan.ok && !reason && root) {
    // Keep registry.json provider in step when the base engine changed.
    let regDirty = false;
    for (const p of plan.patches) {
      const entry = reg.agents[p.id];
      if (entry && p.engineChanged && entry.provider !== p.provider) {
        entry.provider = p.provider;
        regDirty = true;
      }
    }
    if (regDirty) this.atomicWriteJson(join(root, 'registry.json'), reg);

    // Patch fleet.json immediately so Boss reads the new ladder without waiting for the 8s tick.
    const fleetPath = join(root, 'fleet.json');
    if (this.snapshots.latest(fleetPath) !== undefined || this.store.exists(fleetPath)) {
      try {
        const fleet = this.readFleet<{
          agents?: Array<{ id?: string; model?: string; ladder?: AgentModelEntry[]; tier?: string }>;
        }>(root);
        if (Array.isArray(fleet.agents)) {
          const byId = new Map(plan.patches.map((p) => [p.id, p]));
          let changed = false;
          for (const row of fleet.agents) {
            const p = row.id ? byId.get(row.id) : undefined;
            if (!p) continue;
            row.ladder = p.effectiveLadder;
            if (p.tier) row.tier = p.tier;
            if (p.engineChanged) row.model = entryLabel({ provider: p.provider, model: p.model });
            changed = true;
          }
          if (changed) this.writeFleetSnapshot(fleet);
        }
      } catch { /* fleet.json is a best-effort cache */ }
    }

    this.emit?.('hive:agentConfigChanged', { patches: plan.patches });
  }

  const targetIds = plan.ok ? plan.patches.map((p) => p.id) : (plan.id ? [plan.id] : []);
  this.appendLog({
    kind: AGENT_CONFIG_ACT,
    from: sender,
    id: targetIds.length === 1 ? targetIds[0] : null,
    ...(targetIds.length > 1 ? { ids: targetIds } : {}),
    ok: !reason,
    ...(plan.ok && !reason
      ? {
          patches: plan.patches.map((p) => ({
            id: p.id,
            provider: p.provider,
            model: p.model,
            ...(p.tier ? { tier: p.tier } : {}),
            ladder: p.effectiveLadder
          }))
        }
      : {}),
    ...(reason ? { reason } : {}),
    ...(closingTime ? { closingTime } : {})
  });

  if (!reason) return;
  const refusedFor = targetIds.length ? ` for ${targetIds.join(', ')}` : '';
  this.deliver(this.normalize({
    to: sender,
    act: 'inform',
    subject: `${AGENT_CONFIG_ACT} refused${refusedFor}: ${reason}`,
    body: typeof body === 'string' ? body : JSON.stringify(body ?? null),
    requires_reply: false
  }, 'harness'), sender);
}



/** The ledger's cards, or null when tasks.json exists but does not parse: a write
 *  merged against that would replace every card with the few being written. */
export function readLedger(this: HiveManager): unknown[] | null {
  if (this.ledgerBatch) return this.ledgerBatch.tasks;
  const root = this.root();
  if (!root) return null;
  const path = join(root, 'tasks.json');
  if (!this.store.exists(path)) return [];
  const v = this.readJsonCached<unknown>(path, UNPARSEABLE);
  if (v === UNPARSEABLE) return null;
  if (!v || typeof v !== 'object') return tasksOf(v);
  let list = this.ledgerLists.get(v);
  if (!list) {
    list = tasksOf(v);
    for (const card of list) if (card && typeof card === 'object') this.jsonCleanCards.add(card);
    if (this.freezeCachedReads) Object.freeze(list);
    this.ledgerLists.set(v, list);
  }
  return list;
}



export const LEDGER_WRITE_FAILED = 'tasks.json could not be written; send it again in a minute';



/** Append one card against the latest on-disk ledger. Renderer callers must
 *  use this instead of re-writing a collection they read before another
 *  source (webhook, Slack, god, voice) added work. Idempotent by task id. */
export function addTask(this: HiveManager, task: HiveTask, refused?: (why: string) => void): boolean {
  const refuse = (why: string): false => { refused?.(why); return false; };
  if (task.assignment !== undefined || task.preferredAssignee !== undefined) {
    task = { ...task };
    const poolError = checkPoolEdit({}, task as unknown as Record<string, unknown>, this.poolEditSources(), false);
    if (poolError) return refuse(poolError);
  }
  const artifactNeeds = artifactNeedFor(task);
  if (artifactNeeds) task = { ...task, needs: artifactNeeds as HiveTask['needs'] };
  if (this.archiveHold) { const queued = task; this.archiveHold.push(() => { this.addTask(queued, refused); }); return true; }
  const ledger = this.tasks() as { tasks?: HiveTask[] };
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  if (tasks.some((current) => current?.id === task.id)) return refuse(`a card with id ${task.id} already exists`);
  // An id taken in the archive is taken (card 5368).
  if (this.doneArchiveIndex()?.has(task.id)) return refuse(`id ${task.id} belongs to an archived card`);
  const next = [...tasks, task];
  if (task.related === undefined && task.supersededBy === undefined) return this.writeTasks(next) || refuse(LEDGER_WRITE_FAILED);
  const relationError = cardRelationError(tasks, task.id, task.related, task.supersededBy);
  if (relationError) return refuse(relationError);
  return this.writeTasks(editCardRelations(next, { ...task }, undefined, new Date().toISOString()) as HiveTask[]) || refuse(LEDGER_WRITE_FAILED);
}



/** One card as the ledger holds it, or null (the Unity broker reads a worker's blocked card here). */
export function cardRecord(this: HiveManager, id: string): Record<string, unknown> | null {
  const ledger = this.tasks() as { tasks?: unknown[] } | null;
  const found = (Array.isArray(ledger?.tasks) ? ledger.tasks : []).find((t) => (t as { id?: unknown } | null)?.id === id);
  return found && typeof found === 'object' ? found as Record<string, unknown> : null;
}



/** The one card assigned to this agent that is doing or derived-blocked; undefined when it has none or several. */
export function activeCardsOf(this: HiveManager, agentId: string): string[] {
  const ledger = this.tasks() as { tasks?: unknown[] } | null;
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  const active = tasks.filter((t) => {
    const c = t as { assignee?: unknown; status?: unknown } | null;
    return c?.assignee === agentId && (c.status === 'doing' || c.status === 'blocked' || isCardBlocked(c, tasks));
  }) as Array<{ id?: unknown }>;
  return active.flatMap((c) => (typeof c.id === 'string' ? [c.id] : []));
}



/** Card 2493: a long job of the assignee's now holds this card, so the worker can end its turn. True when marked. */
export function markJobWaiting(this: HiveManager, cardId: string, agentId: string, note: string): boolean {
  return this.blockCardWithNote(cardId, `${agentStamp(new Date())} ${note}`, { assignee: agentId, statuses: ['todo', 'doing'] });
}



/** Card 564: a card the worker restart-parked: no assignee, releasedBy names the worker, the park is a restart. */
function isOwnRestartPark(card: HiveTask, agentId: string): boolean {
  return !card.assignee && (card as { releasedBy?: unknown }).releasedBy === agentId && (card as { workerWait?: { kind?: string } }).workerWait?.kind === 'restart';
}

/** Card 564: ends the worker's own restart park like a release: the park goes, and the write gives the card back
 *  (returnAnsweredParks). */
export function releaseOwnRestartPark(this: HiveManager, cardId: string, agentId: string, note: string): boolean {
  const card = this.cardRecord(cardId) as (HiveTask & { notes?: unknown }) | null;
  if (!card || !isOwnRestartPark(card, agentId)) return false;
  return this.patchTask(cardId, { workerWait: undefined, notes: joinNote(card.notes, `${agentStamp(new Date())} ${note}`) ?? card.notes } as Partial<Omit<HiveTask, 'id'>>);
}

/** Whether something besides the ended run still holds a restart-parked card. `after` is the card with its park and
 *  Unity wait gone; a stored 'blocked' with no Unity wait of its own to explain it counts as another reason. */
function heldBesidesItsRun(card: HiveTask, after: HiveTask, ledger: readonly unknown[]): boolean {
  if (card.supersededBy || card.parkedFrom !== undefined || computeWaitingOn(after, ledger).length > 0) return true;
  if (card.status !== 'blocked') return false;
  const { unityBroker, openBrokerRequest, blockedReason } = card as { unityBroker?: unknown; openBrokerRequest?: unknown; blockedReason?: unknown };
  return !(unityBroker || openBrokerRequest === true) || (blockedReason !== undefined && blockedReason !== DEPENDS_ON_HOLD);
}

/** Card 2493: a long job's result lands on its card. With move, the job's wait ends and the card moves to todo (a
 *  fresh session starts from it, 2478), unless a restart-parked card has another reason to wait or closing time parked
 *  the card: then the result is recorded and that hold stays. Without move the entry is only recorded (another job still
 *  holds the card). A card that is done, someone else's, or already holds this result is not touched. */
export function recordJobResult(this: HiveManager, o: { agentId: string; cardId: string; entry: JobResult; move: boolean }): 'moved' | 'recorded' | 'not-applied' {
  const card = this.cardRecord(o.cardId) as (HiveTask & { notes?: unknown }) | null;
  if (!card || card.status === 'done') return 'not-applied';
  // Card 564: the worker's own restart park holds the card with assignee '' while its run is in flight; the result ends the park.
  const parked = isOwnRestartPark(card, o.agentId);
  if (card.assignee !== o.agentId && !parked) return 'not-applied';
  const jobResults = appendJobResult(card.jobResults, o.entry);
  if (!jobResults) return 'not-applied';
  if (o.move) this.keepPieceHoldInTodo(card, o.agentId);
  if (!o.move) return this.patchTask(o.cardId, { jobResults } as Partial<Omit<HiveTask, 'id'>>) ? 'recorded' : 'not-applied';
  const line = `${o.entry.kind} ${o.entry.id} ${o.entry.ok ? 'passed' : 'failed'}: the result is on the card (jobResults)`;
  const waitEnded = { jobResults, unityBroker: undefined, openBrokerRequest: undefined };
  // A note after closing time's park line reads as an edit, and unpark would then not restore the card.
  const noted = (text: string): { notes?: unknown } => card.parkedFrom !== undefined ? {} : { notes: joinNote(card.notes, `${agentStamp(new Date())} ${text}`) ?? card.notes };
  if (parked) {
    // The write that ends the park gives the card back to the parker and starts it (returnAnsweredParks).
    const parkEnded = { ...waitEnded, workerWait: undefined };
    const stays = heldBesidesItsRun(card, { ...card, ...parkEnded }, this.readLedger() ?? []);
    const patch = stays
      ? { ...parkEnded, ...noted(`park released: ${line}. The card still waits on something else.`) }
      : { ...parkEnded, status: 'todo', ...noted(line) };
    if (this.patchTask(o.cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return stays ? 'recorded' : 'moved';
    this.releaseOwnRestartPark(o.cardId, o.agentId, 'park released: its Unity run ended and the card could not take the result.');
    return 'not-applied';
  }
  if (card.parkedFrom !== undefined) return this.patchTask(o.cardId, waitEnded as Partial<Omit<HiveTask, 'id'>>) ? 'recorded' : 'not-applied';
  return this.cardMove(o.cardId, line, { jobResults, unityBroker: undefined }) ? 'moved' : 'not-applied';
}



/** Records a Unity wait on a card, keeping its notes and status. */
export function recordUnityWait(this: HiveManager, id: string): boolean {
  return this.patchTask(id, { unityBroker: { at: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
}



/** A worker's session has started on a card: the card it was woken for (cardId, an SDK wake's lead card),
 *  or else its first open card (a PTY fresh start names that card). A todo card assigned to the agent moves
 *  to doing, so the Doing column counts the agents that run a card. Blocked, done and dependency-held cards
 *  are never moved, and a named card that is not startable moves nothing. Returns the id moved, or null. */
export function startedSessionOn(this: HiveManager, agentId: string, cardId?: string): string | null {
  const next = this.offerCards(agentId, openCards(agentId, this.ledgerTasks() as NudgeCard[])).cards.find((c) => cardId === undefined || c.id === cardId);
  if (!next || next.status !== 'todo' || typeof next.id !== 'string') return null;
  return this.patchTask(next.id, { status: 'doing' }) ? next.id : null;
}



/** Mark a card waiting on the Unity broker and append one note line, reading the notes from the ledger at write time so a concurrent notes write is kept. */
export function blockCardWithNote(this: HiveManager, id: string, note: string, expected?: { assignee?: string; statuses?: string[] }): boolean {
  const card = this.cardRecord(id) as (HiveTask & { notes?: string | string[] }) | null;
  if (!card) return false;
  if (expected?.assignee !== undefined && card.assignee !== expected.assignee) return false;
  if (expected?.statuses && !expected.statuses.includes(card.status)) return false;
  const prior = card.notes as unknown;
  return this.patchTask(id, { unityBroker: { at: new Date().toISOString() }, notes: joinNote(prior, note) ?? prior } as Partial<Omit<HiveTask, 'id'>>);
}



/** Patch one card against the latest on-disk ledger, preserving unrelated
 *  cards and fields (notably webhook.tokenHash and Slack thread metadata). */
/** `opts.actor` names who made a deliberate edit (the Boss, Lime): a doing card it freezes interrupts the assignee. */
export function patchTask(this: HiveManager, id: string, patch: Partial<Omit<HiveTask, 'id'>>, opts: { actor?: string; note?: string; refused?: (why: string) => void } = {}): boolean {
  const refuse = (why: string): false => { opts.refused?.(why); return false; };
  // A migration holds the ledger: the patch lands after it, on whatever ledger it leaves (card 5368).
  if (this.archiveHold) { this.archiveHold.push(() => { this.patchTask(id, patch, opts); }); return true; }
  const ledger = this.tasks() as { tasks?: HiveTask[] };
  let tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  let index = tasks.findIndex((task) => task?.id === id);
  const fromArchive = index < 0;
  if (fromArchive) {
    // A patch on an archived card restores it (restoredAt stamped, doneAt untouched), then patches it, in one write.
    const restored = this.restoredFromArchive(id, new Date().toISOString());
    if (!restored) return false;
    this.appendLog({ kind: 'ledger-archive-restore', id });
    tasks = [...tasks, restored];
    index = tasks.length - 1;
  }
  const before = tasks[index];
  if (isNextPriority(patch.priority) && opts.actor !== 'lime' && !this.isBossActor(opts.actor)) return refuse('only Lime or the Boss may set next priority');
  if (before.supersededBy && (patch.humanQA || patch.merge === true || (patch.status && patch.status !== 'done'))) return refuse(`card ${id} is superseded by ${before.supersededBy}; it takes no new ask, merge or status other than done`);
  if (before.assignment === 'pool' || patch.assignment !== undefined || patch.preferredAssignee !== undefined) {
    patch = { ...patch };
    const poolError = checkPoolEdit({ ...before }, patch, this.poolEditSources(), this.isBossLaneActor(opts.actor));
    if (poolError) return refuse(poolError);
  }
  const owed = gateOwedClose.call(this, before, patch, tasks, opts);
  if (owed) return owed === true || refuse(owed);
  // Reopening or closing ends the hold.
  if (before.askHold && patch.status && patch.status !== before.status) patch = { ...patch, askHold: undefined };
  // Card 658: closing cancels a yes that has not landed, so a reopen (Lime's kanban writes straight here) ends it.
  if (before.status === 'done' && before.limeApproval && before.approveAction && patch.status && patch.status !== 'done') patch = { ...patch, approveAction: undefined };
  const next = tasks.slice();
  let card: HiveTask = { ...before, ...patch, id };
  // Every harness close lands here; only Lime or the Boss closes a card whose send-back nothing newer has answered.
  if (card.status === 'done' && before.status !== 'done' && card.merge !== false && opts.actor !== 'lime' && !this.isBossLaneActor(opts.actor) && sentBackUnanswered(this, before, card)) {
    this.appendLog({ kind: 'close-refused-sent-back', id, sentBackHead: before.sentBackHead!.head, sentBackAt: before.sentBackHead!.at });
    return refuse(`card ${id} was sent back at ${before.sentBackHead!.head.slice(0, 8)} and nothing newer has been merged or accepted`);
  }
  // Card 798: a decline streak ends with the card: closed or done, a reopened card starts uncapped.
  if (((card.status as string) === 'closed' || card.status === 'done') && card.queueDecline) card.queueDecline = undefined;
  // Card 5585: the replay marker belongs to one accept; the suite count belongs to one run of the card.
  if (patch.replayedHead === undefined && (!card.reviewPassed || card.reviewPassed.head !== before.reviewPassed?.head)) card.replayedHead = undefined;
  if (patch.suiteRuns === undefined && (card.status === 'done' && before.status !== 'done' || card.status === 'todo' && before.status !== 'todo' || card.assignee !== before.assignee)) card.suiteRuns = undefined;
  // writeTasks drops a former worker's branches by comparing with the stored card; an archived card is not stored there.
  if (fromArchive) card = branchesFollowHolder(this, before, card);
  // Every patch that sets the approval hold stamps when it was set, so a recorded limeApproval lifts only older holds (card 2190).
  if (patch.approvalRequired === true) card.approvalHeldAt = new Date().toISOString();
  if (card.status === 'doing' && isBacklogged(card)) {
    card.status = 'todo';
  }
  const now = new Date().toISOString();
  if (before.status !== 'doing' && card.status === 'doing' && !card.startedAt) {
    card.startedAt = now;
  }
  if (card.status === 'done' && before.status !== 'done') {
    if (!card.doneAt) card.doneAt = now;
    // Harness closes (review cards, superseded) skip planTaskMessage; a closed card waits on nothing.
    if (card.workerWait !== undefined) card.workerWait = undefined;
  } else if (before.status === 'done' && card.status !== 'done') {
    card.doneAt = undefined;
  }
  // The keeper stage: a reopened card leaves the keeper's queue, and a card that merged work joins it when it closes.
  if (card.status !== 'done' && card.vaultPass?.state === 'pending') card.vaultPass = undefined;
  const queuedPass = patch.vaultPass === undefined ? pendingPassFor(before, card, now) : null;
  if (queuedPass && this.vaultKeeperId()) card.vaultPass = queuedPass;
  // Card 711: a review head or a verified head that is a same-patch rebase of the checked commit carries the check.
  const carried = patch.reviewPassed || patch.symptomCheckVerified ? carryToReviewedHead(this, card) : undefined;
  next[index] = card;
  const editsRelations = patch.related !== undefined || patch.supersededBy !== undefined;
  const relationError = editsRelations ? cardRelationError(tasks, id, patch.related, patch.supersededBy) : undefined;
  if (relationError) return refuse(relationError);
  const saved = editsRelations ? editCardRelations(next, { ...card }, { ...before }, now) as HiveTask[] : next;
  const ok = this.writeTasks(saved);
  if (!ok) opts.refused?.(LEDGER_WRITE_FAILED);
  if (ok && carried) this.appendCardNote(id, carried);
  if (ok && queuedPass && saved[index].vaultPass === queuedPass) this.appendLog({ kind: 'vault-pass-queued', id, sha: queuedPass.sha });
  // Card 869: a review card that ends clears the reviewer stamp it left on its parent (only if the stamp is its own).
  const closedReviewOf = ok && before.reviewOf?.card && !REVIEW_CARD_TERMINAL.has(String(before.status)) && REVIEW_CARD_TERMINAL.has(String(saved[index].status)) ? before.reviewOf.card : undefined;
  if (closedReviewOf) {
    // Card 453: a stored verdict is applied, or the review reissued, instead of dropping the record.
    // It falls through either way: the close tail below (dependents, spawned cards, branches) still runs.
    if (this.settleDeadReview(closedReviewOf, 'close', id) === 'none') {
      const cleared = clearReviewerStampFor(saved, closedReviewOf, id);
      if (cleared !== saved && this.writeTasks(cleared)) this.appendLog({ kind: 'review-stamp-cleared', cleared: [closedReviewOf], reviewCard: id, via: 'close' });
    }
  }
  if (ok && before.status !== 'done' && saved[index].status === 'done') {
    this.autoUnblockDependents();
    this.archiveSpawnedOnClose(id, saved);
    pruneDoneCardBranches(saved[index] as unknown as Record<string, unknown>, { bases: this.ffRepoDeps().bases, log: (e) => this.appendLog(e) });
    // Card 2441: a card closed or dropped mid-review closes its open review card, so a late accept merges nothing.
    if (!before.reviewOf) {
      closeOpenReviews.call(this, id, `${id} closed during the review`, 'reviewed card closed');
    }
  }
  if (ok && patch.humanQA && before.status !== 'done' && !patch.supersededBy) this.mailDismissedAsks(before, card);
  // Card 799: the last owed merge-review verdict landing closes the card in the harness or tells the Boss once.
  if (ok && (patch as Record<string, unknown>).reviewVerdicts !== undefined) verdictsLanded.call(this, id);
  if (ok && ((patch as Record<string, unknown>).reviewVerdicts !== undefined || (before.status !== 'done' && saved[index].status === 'done'))) settleOwedVerdicts.call(this, id);
  if (ok && opts.actor && this.freezeInterruptHook) {
    const reg = this.registry();
    const canFreeze = opts.actor === 'lime' || opts.actor === reg.godId || !!reg.agents[opts.actor]?.isGod;
    const order = canFreeze ? freezeOrder(before, saved[index], saved, opts) : null;
    if (order) {
      try { this.freezeInterruptHook(order); } catch (e) { console.error('[freeze] interrupt hook failed:', e); }
    }
  }
  return ok;
}



/** Put a card back to a snapshot: every field the card holds now but the snapshot lacks is cleared. */
export function restoreCard(this: HiveManager, id: string, snapshot: HiveTask): void {
  const ledger = this.tasks() as { tasks?: HiveTask[] };
  const now = (Array.isArray(ledger?.tasks) ? ledger.tasks : []).find((t) => t?.id === id);
  if (!now) return;
  const patch: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(now), ...Object.keys(snapshot)])) if (key !== 'id') patch[key] = (snapshot as unknown as Record<string, unknown>)[key];
  this.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>);
}



/** One timestamped line appended to a card's notes. Throws when the card is missing or the ledger cannot be written. */
export function appendCardNote(this: HiveManager, id: string, note: string): void {
  const ledger = this.tasks() as { tasks?: HiveTask[] };
  const card = (Array.isArray(ledger?.tasks) ? ledger.tasks : []).find((t) => t?.id === id) as (HiveTask & { notes?: string | string[] }) | undefined;
  if (!card) throw new Error(`no card ${id}`);
  const stamp = agentStamp(new Date());
  const joined = joinNote(card.notes, `${stamp} ${note}`);
  if (joined === undefined) throw new Error(`card ${id} notes are not text or a list`);
  if (!this.patchTask(id, { notes: joined } as Partial<Omit<HiveTask, 'id'>>)) throw new Error(`card ${id} not written`);
}



/** Closing time parks a worker that cannot answer: its open cards go blocked with
 *  parkedFrom, so a cancel puts them back. Returns the parked card ids. */
export function parkAgentCards(this: HiveManager, agentId: string, note: string): string[] {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger()) as HiveTask[] | null;
  if (!ledger) return [];
  const nowIso = new Date().toISOString();
  const stamp = agentStamp(nowIso);
  const parked: string[] = [];
  const next = ledger.map((t) => {
    if (!t || t.assignee !== agentId || (t.status !== 'doing' && t.status !== 'todo') || isBacklogged(t)) return t;
    parked.push(t.id);
    const raw = (t as HiveTask & { notes?: unknown }).notes;
    return { ...t, parkedFrom: t.status, parkedAt: nowIso, notes: joinNote(raw, `${stamp} ${note}`) ?? raw } as HiveTask;
  });
  if (!parked.length || !this.writeTasks(next)) return [];
  this.appendLog({ kind: 'closing-park', agentId, cards: parked });
  return parked;
}



/** Put the cards closing time parked back to todo; returns the restored ids. */
export function unparkClosingTimeCards(this: HiveManager): string[] {
  const ledger = this.readLedger();
  if (!ledger) return [];
  const plan = unparkPlan(ledger);
  if (!plan.length) return [];
  const byId = new Map(plan.map((p) => [p.id, p.patch]));
  for (const t of ledger as HiveTask[]) if (byId.get(t?.id)?.status === 'todo') this.keepPieceHoldInTodo(t);
  const next = (ledger as HiveTask[]).map((t) => (byId.has(t?.id) ? { ...t, ...byId.get(t.id) } as HiveTask : t));
  if (!this.writeTasks(next)) return [];
  const restored = plan.filter((p) => p.restored).map((p) => p.id);
  this.appendLog({ kind: 'unpark', restored, kept: plan.filter((p) => !p.restored).map((p) => p.id) });
  return restored;
}



/** Card 564: the restart parks whose worker still has a Unity run or job in flight for that card. */
function runHeldParks(root: string | null, ledger: readonly HiveTask[]): Set<string> {
  return new Set(ledger
    .filter((c) => !!c?.id && typeof c.releasedBy === 'string' && !!c.releasedBy && c.workerWait?.kind === 'restart' && unityWaitingCardIds(root, c.releasedBy).has(c.id))
    .map((c) => c.id));
}

/** Lifts the worker waits that ended (card 2400): restart waits at a Camp start (appStart), a date wait once
 *  `now` reaches it, a card wait once that card is done, an engine wait once that engine's turn is read after the park.
 *  A restart park with a run in flight stays until the run's result (card 564). That check reads the same ledger the
 *  release does, so a park is never released unchecked: one in a ledger that cannot be read stays parked.
 *  Each card gets a note saying what changed; returns the ids. */
export function releaseWorkerWaits(this: HiveManager, opts: { now: string; appStart?: boolean; engineTurns?: EngineTurns; runHeld?: ReadonlySet<string> }): string[] {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger()) as HiveTask[] | null;
  if (!ledger) return [];
  const plan = releaseWorkerWaitsPlan(ledger, { ...opts, runHeld: opts.runHeld ?? (opts.appStart ? runHeldParks(this.root(), ledger) : undefined) });
  if (!plan.length) return [];
  const notes = new Map(plan.map((p) => [p.id, p.note]));
  const stamp = agentStamp(opts.now);
  const next = ledger.map((t) => {
    const note = t ? notes.get(t.id) : undefined;
    if (!note) return t;
    const raw = (t as HiveTask & { notes?: unknown }).notes;
    return { ...t, workerWait: undefined, notes: joinNote(raw, `${stamp} ${note}`) ?? raw } as HiveTask;
  });
  if (!this.writeTasks(next)) return [];
  const released = plan.map((p) => p.id);
  this.appendLog({ kind: 'worker-wait-released', cards: released, appStart: opts.appStart === true });
  return released;
}



/** Re-derives the stored status of open cards that hold an unanswered Lime ask: todo or doing becomes
 *  blocked, so no worker is woken for a card waiting on Lime (card 2192). Idempotent; returns the ids. */
export function sweepOpenAskCards(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const plan = openAskSweepPlan(ledger);
  if (!plan.length) return [];
  const ids = new Set(plan.map((p) => p.id));
  const next = ledger.map((t) => (ids.has(t?.id) ? { ...t, status: 'blocked' } as HiveTask : t));
  if (!this.writeTasks(next)) return [];
  this.appendLog({ kind: 'open-ask-sweep', cards: plan });
  return plan.map((p) => p.id);
}



/** Holds cards that wait on unfinished dependsOn cards (applyDependsOnHolds), then moves
 *  blocked cards whose dependsOn dependencies are all done, and which are not held by humanQA,
 *  awaiting merge, or a Lime ask, to todo. Run at startup, this also holds cards stored before
 *  the hold existed. Returns the ids of unblocked cards. */
export function autoUnblockDependents(this: HiveManager): string[] {
  const ledger = (this.ledgerBatch ? this.ledgerBatch.tasks : this.readLedger()) as HiveTask[] | null;
  if (!ledger) return [];
  const held = applyDependsOnHolds(ledger) as HiveTask[];
  const plan = planAutoUnblock(held);
  const byId = new Map(plan.map((p) => [p.id, p.patch]));
  const next = held.map((t) => {
    if (!byId.has(t?.id)) return t;
    const released = (t as { blockedReason?: unknown }).blockedReason === DEPENDS_ON_HOLD
      ? (({ blockedReason: _hold, ...rest }) => rest)(t as HiveTask & { blockedReason?: unknown }) as HiveTask
      : t;
    return { ...released, ...byId.get(t.id) } as HiveTask;
  });
  if (next.every((t, i) => t === ledger[i])) return [];
  if (!this.writeTasks(next)) return [];
  for (const item of plan) {
    this.appendLog({
      kind: 'auto-unblock',
      id: item.id,
      assignee: item.assignee ?? null,
      dependsOn: item.dependsOn
    });
  }
  return plan.map((p) => p.id);
}

function askKeptOn(card: unknown, q: string): boolean {
  const c = card as { humanQA?: { q?: string; dismissedAt?: string }[]; heldAsk?: { entry?: { q?: string } } } | null;
  return c?.heldAsk?.entry?.q === q || !!c?.humanQA?.some((e) => e?.q === q && !e.dismissedAt);
}
