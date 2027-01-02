// HiveManager: human answers, rework and send-back patches.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { askRecorded } from '../shared/owedQuestion';
import { holdsWorker } from '../shared/settleHandoff';
import { hedgesApprovingPick, isQuestionAnswer, picksOtherLabel } from '../shared/askAnswerClass';
import { AMBIGUOUS_NOTE, QUESTION_NOTE, TOKENS_MOVED_NOTE, bossExceptionNote, classifyAskAnswer } from './approvedMerge';
import { APPROVAL_ANSWER, endMergeAsk, endHarnessHeadAsks, joinNote, planTaskMessage } from './taskPatch';
import { type CardResult, isCardResult, quoteResult } from '../shared/resultsFeed';
import { DEFAULT_PRIORITY } from '../shared/taskPriority';
import { type LooseEnds, dismissMailBody, looseEnds, newlyDismissedAsks } from './dismissAsk';
import { type StepsCard, currentStep } from '../shared/cardSteps';
import { type TaskLike, isBlockedByDeps } from '../shared/taskDeps';
import { answerNeedsBoss, assigneeAnswerBody, bossAnswerNote, heldAnswerEntry } from './answerRoute';
import { approveAsked, askedApproveAction } from '../shared/approveAsked';
import { doneAwaitsBoss } from '../shared/poolCard';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { escalationLine } from '../shared/modelTiers';
import { humanAnswerBody } from '../shared/dormantWake';
import { inReview } from './mergeNote';
import { isBacklogged } from '../shared/backlog';
import { isCardBlocked } from './autoUnblockDependents';
import { landedTestsStep } from './reworkResume';
import { singleCardChangeRequestRelease } from '../shared/spawnedWorkers';
import { tokensMovedSinceAsk } from '../shared/closeFields';
import { fixRoundMark, lastMergedHead, sendBackMark } from './sentBackWork';
import { noteHeldAskSentBack, sendBackDropsHeldAsk } from './heldAsk';
import { REVIEW_SEND_BACK_CAP, REWORK_NOTE_MAX, reviewEscalation, type HiveMessage, type HiveTask, type TaskEditOutcome } from './hiveTypes';
import { bossAskedOptions, oneLine, pickedOfferedOption } from './hiveDocs';
import type { HiveManager } from './hive';
import { mergeOnlyHolds } from '../shared/mergeOnly';
import { workerWaitOf } from '../shared/waitingOn';
import { NO_CODE_CHANGE_NOTE } from '../shared/reworkEscalate';
import { workerFitsCard } from './poolAssignment';
import type { PoolCard } from '../shared/poolCard';
import { isVisualOrMergeAsk, isVisualReviewerRole, visualVerdictOf, visualVerdictsOf } from './visualVerdict';
import { withdrawSentBackImageAsks } from './sentBackAsk';
import { closeLeftoverAsk, failMergeAsk, unspentLimeEscalation } from './limeFailedAsk';
import { higherTier } from '../shared/modelTiers';
import { declineDismissed, routeConfigAnswer } from './claudeConfigApply';

const HEDGED_PICK_NOTE = 'Lime picked an approving option and said more, so nothing merged and any visual PASS stands: record the approval with answer_ask recorded:true, or send the card back.';

/** Route a human answer already recorded on card `taskId`: a blocked worker card goes
 *  to todo and its assignee gets the answer. The Boss is mailed only when the answer
 *  reads like a scope or model change, is an approval (the Boss merges), or when the
 *  harness cannot route it (no live worker assignee, or the ledger refused the unblock).
 *  A card whose open question carries an approve action (ask_lime on_approve) is merged
 *  by the harness itself on a bare approve; see approvedMerge.ts. Returns who was mailed. */
export function routeHumanAnswer(this: HiveManager, taskId: string, q: string, a: string): { assignee: string | null; boss: boolean } {
  let ledger = this.readLedger() ?? [];
  const findTask = (): HiveTask | undefined => ledger.find((t) => !!t && typeof t === 'object' && (t as { id?: unknown }).id === taskId) as HiveTask | undefined;
  let task = findTask();
  const reg = this.registry();
  const godId = reg.godId ?? 'god';
  const qaEntry = task?.humanQA?.find((e) => e.q === q && !e.a) ?? task?.humanQA?.find((e) => e.q === q);
  // Lime picked an approving option and said more: the Boss reads it, and Snivy judged the pictures, so the PASS stands.
  const hedged = task?.status !== 'done' && hedgesApprovingPick(qaEntry, a);
  // routed: the harness already acted on the answer (held, re-queued, released), so the Boss reads it as a digest line.
  const toBoss = (extra?: string, workerMailed = !!extra, routed = false): { assignee: string | null; boss: boolean } => {
    this.mailBossAnswer(task ?? { id: taskId }, q, a, hedged ? [HEDGED_PICK_NOTE, extra].filter(Boolean).join(' ') : extra, routed);
    return { assignee: workerMailed ? (task?.assignee ?? null) : null, boss: true };
  };
  // Card 650: a claude-config ask is applied or declined by the harness; its mails never carry the diff.
  const config = routeConfigAnswer(this, taskId, q, a);
  if (config) return config;
  // Card 596: a question or "junk" on an ask whose card is already back with its worker closes the ask; the Boss reads the reply.
  if (task && closeLeftoverAsk(this, task, q, a)) return toBoss(undefined, false);
  // Words already recorded as the ask's answer (the Boss's answer_ask) are an answer, however they read.
  const recorded = !!task?.humanQA?.some((e) => e.q === q && e.a === a && !e.dismissedAt)
    && !task?.humanQA?.some((e) => e.q === q && !e.a && !e.dismissedAt);
  // Card 650: a non-approval Lime answer (rejection, change request or ambiguous) on a visual or merge-approval ask voids
  // the card's visual PASS. Approvals, questions (card 656) and unrelated asks keep it.
  if (task && task.status !== 'done' && !hedged && visualVerdictOf(task) && isVisualOrMergeAsk(task as unknown as Record<string, unknown>, q)) {
    if (classifyAskAnswer(qaEntry, a) !== 'approve' && (recorded || !isQuestionAnswer(qaEntry, a))) {
      this.voidVisualVerdict(task.id, 'lime-non-approval', { answer: a.slice(0, 120) });
    }
  }
  // Card 596: before any route, so every path below (the Boss-only ones too) leaves the failed head marked.
  const failed = task ? failMergeAsk(this, task, q, a) : undefined;
  if (failed) { ledger = this.readLedger() ?? ledger; task = findTask(); }
  // Card 656: a question is not an answer. Every intake left the ask open and unanswered; it is noted on the card and the Boss answers it.
  if (!failed && !recorded && isQuestionAnswer(task?.humanQA?.find((e) => e.q === q && !e.a) ?? task?.humanQA?.find((e) => e.q === q), a)) {
    const notes = task ? joinNote((task as { notes?: unknown }).notes, `Lime asked on the ask "${oneLine(q, 120)}": ${a}`) : undefined;
    if (task && notes !== undefined) this.patchTask(task.id, { notes } as Partial<Omit<HiveTask, 'id'>>);
    return toBoss(QUESTION_NOTE, false);
  }
  // Card 642: a Yes on an ask a send-back retired acts on a head that no longer ships; it routes nothing. Any other reply reaches the Boss.
  const retired = task?.humanQA?.find((e) => e.q === q);
  if (retired && retired.dismissedAt && (retired as { supersededBy?: unknown }).supersededBy && !task?.humanQA?.some((e) => e.q === q && !e.dismissedAt)) {
    if (classifyAskAnswer(retired, a) === 'approve') return { assignee: null, boss: false };
    return toBoss(undefined, false);
  }
  // Lime's approve is recorded on the card before any route, including the Boss-only ones below.
  const askedAction = askedApproveAction(task, q);
  const askedEntry = task?.humanQA?.find((e) => e.q === q);
  if (task && approveAsked(task, q) && classifyAskAnswer(askedEntry, a) === 'approve' && task.status !== 'done') {
    // Lime approves the tokens he was shown: a card whose tokens moved since the ask is not approved, the Boss hears.
    if (askedAction && tokensMovedSinceAsk(askedAction.tokensAtAsk, (task as { tokens?: unknown }).tokens)) return toBoss(TOKENS_MOVED_NOTE, false);
    this.recordApprovalFromAnswer(task, a, askedAction);
  }
  // Card 734: a merge that waits for a clean main tree goes on only after a yes. Any other answer ends the accept here,
  // before the routes below, and the Boss places the work.
  if (task?.mergeWait && classifyAskAnswer(askedEntry, a) !== 'approve') {
    const spentAction = task.approveAction ? { approveAction: undefined, spentApproveAction: task.approveAction } : {};
    this.patchTask(task.id, { ...failed, ...spentAction, review: undefined, reviewPassed: undefined, bossTriage: { at: new Date().toISOString(), reason: `Lime answered "${oneLine(a, 120)}" while its merge waited for the main tree`, waitingOn: 'boss' } } as Partial<Omit<HiveTask, 'id'>>);
    return toBoss(undefined, false);
  }
  // Card 795: a card held for its owed question is finished work: the Boss reads the answer and closes it.
  if (task?.askHold && task.status !== 'done' && !task.approveAction) return toBoss(askRecorded({ ...task }, ledger) ? `${taskId} is finished and was held for this question: close it.` : undefined, false);
  // Card 3523: a handed-off card has no assignee; its author (handedOff.by) is the worker the answer is about.
  const assignee = task ? cardOwner(task) : '';
  const agent = assignee ? reg.agents[assignee] : undefined;
  if (!task || !agent || agent.isGod || assignee === godId || isBacklogged(task)) return toBoss();
  // An archived worker still has its approved merge run: a rebase it cannot do moves the card to a free worker (settleApprovedMerge).
  if (agent.archived && !(task.approveAction && task.approveAction.q === q && !task.approveAction.pendingRebase && classifyAskAnswer(askedEntry, a) === 'approve')) return toBoss();
  // The Boss's pick between options names a winner the assignee may not be; the Boss dispatches it.
  if (bossAskedOptions(task, q, a, godId)) return toBoss(`The harness did not mail ${assignee} or move the card: this answer picks between options you offered. Dispatch the chosen option yourself.`, false);
  // Card 656: on a yes/no ask an instruction is the Boss's to answer, never a worker's (a question returned above).
  if (askedEntry?.answers === 'yes_no' && !task.approveAction) {
    const kind = classifyAskAnswer(askedEntry, a);
    if (failed || kind === 'change' || kind === 'question') return toBoss(undefined, false);
  }
  const action = task.approveAction && task.approveAction.q === q && !task.approveAction.pendingRebase ? task.approveAction : undefined;
  // A hedged approval ("B, but fix the title first") on an ask that names its approving options is the Boss's to read. A pick of
  // another label ("Don't publish") is a plain answer, however negative it reads, and takes the normal route.
  if (!action && Array.isArray(askedEntry?.approves) && !picksOtherLabel(askedEntry, a) && classifyAskAnswer(askedEntry, a) === 'ambiguous') return toBoss(undefined, false);
  if (action) {
    const kind = classifyAskAnswer(askedEntry, a);
    if (kind === 'ambiguous') {
      // Card 596: a flat no is Lime's verdict, so no wait is opened that would ask it again: the card is held for the Boss, who places the rework.
      if (failed) this.patchTask(task.id, { review: undefined, reviewPassed: undefined, bossTriage: { at: new Date().toISOString(), reason: `Lime answered "${a.slice(0, 120)}" to the merge ask`, waitingOn: 'boss' } } as Partial<Omit<HiveTask, 'id'>>);
      else if (!this.validReviewWait(task)) this.routeReviewWait(task.id, { cause: 'ambiguous-approve', reason: `your answer "${a.slice(0, 120)}" was not a plain yes or no on the merge`, told: true });
      return toBoss(AMBIGUOUS_NOTE, false);
    }
    if (kind === 'approve') {
      if (task.status === 'done' || isBacklogged(task)) return toBoss(bossExceptionNote(action, `the card is ${isBacklogged(task) ? 'backlogged' : task.status}, not open`), false);
      return this.mergeApprovedCard(task, action, a);
    }
  }
  // A card in merge review (typed review) without on_approve stays with the Boss and notifies the Boss only.
  if (APPROVAL_ANSWER.test(a) || (!action && !failed && inReview(task))) {
    if (!this.validReviewWait(task)) this.routeReviewWait(task.id, { cause: 'approval-no-action', reason: `Lime answered "${a.slice(0, 120)}" with no merge action on the card`, told: true, bossKnows: true });
    return toBoss();
  }
  const spent: Partial<HiveTask> = { ...(action ? { approveAction: undefined, spentApproveAction: action } : {}), ...failed };
  // A change request on a merge ask for a single-card spawned worker's card releases the card to the pool
  // and retires that worker, so the request is never mailed to a worker spawned for this card alone (card 2009).
  const release = action ? singleCardChangeRequestRelease({ ...task, assignee }, this.spawnedWorkersList()) : undefined;
  if (release) {
    const line = `Change request from Lime, answered on a single-card worker's card: "${a}". Released to the pool; ${release.archive} archived.`;
    const notes = joinNote((task as { notes?: unknown }).notes, line) ?? (task as { notes?: unknown }).notes;
    const next = (ledger as HiveTask[]).map((t) => t?.id === taskId ? { ...t, ...release.patch, ...spent, notes, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined } as HiveTask : t);
    if (this.writeTasks(next)) {
      this.setArchived(release.archive, true, { caller: 'done-release', reason: `change request on ${taskId} released the card` });
      return toBoss(`The change request on ${taskId} released the card to the pool and archived ${release.archive}; the next pool worker takes it with the answer in its notes.`, false, true);
    }
    return toBoss();
  }
  // Card 3523: a released card is no worker's. While its done still awaits the Boss it stays out of the pool (the Boss
  // hears); otherwise it goes back to the pool with the answer in its notes and its author as the preferred claimant.
  if (!task.assignee && task.status !== 'done') {
    if (doneAwaitsBoss({ ...task, ...spent })) {
      if (Object.keys(spent).length) this.patchTask(taskId, spent as Partial<Omit<HiveTask, 'id'>>);
      return toBoss();
    }
    const qaNote = `Human answered the ASK (re-queued to pool; released by ${assignee}): Q: ${oneLine(q, 300)} | A: ${oneLine(a, 800)}`;
    if (this.requeuePoolCard(taskId, qaNote, { ...spent, ...(task.preferredAssignee ? {} : { preferredAssignee: assignee }) })) {
      this.appendLog({ kind: 'pool-requeue', id: taskId, from: assignee, source: 'human-answer' });
      return toBoss(`Human answered ${taskId}; the card was released by ${assignee}, so the harness re-queued it to the pool with the Q&A in its notes.`, false, true);
    }
    return toBoss();
  }
  const busyOn = task.status !== 'done' && !isBacklogged(task) ? this.busyCardOf(assignee, taskId, ledger as HiveTask[]) : null;
  const unavailable = task.status !== 'done' && !isBacklogged(task) && this.isAgentUnavailable(assignee) && !this.isPoolOwnerRestarting(assignee);
  // A card whose done still awaits the Boss after the answer is spent stays on its worker (card 2428).
  if (task.assignment === 'pool' && task.status !== 'done' && !isBacklogged(task) && !doneAwaitsBoss({ ...task, ...spent })
    && (busyOn || unavailable) && !isBlockedByDeps(task as TaskLike, ledger as TaskLike[])) {
    const why = busyOn ? `busy on ${busyOn}` : 'unavailable';
    const qaNote = `Human answered the ASK (re-queued to pool; ${assignee} ${why}): Q: ${oneLine(q, 300)} | A: ${oneLine(a, 800)}`;
    if (this.requeuePoolCard(taskId, qaNote, spent)) {
      this.appendLog({ kind: 'pool-requeue', id: taskId, from: assignee, source: 'human-answer', ...(busyOn ? { busyOn } : {}) });
      return toBoss(`Human answered ${taskId}; ${assignee} is ${why}, so the harness re-queued the pool card to the pool with the Q&A in its notes.`, false, true);
    }
    return toBoss();
  }
  if (busyOn) {
    const now = new Date().toISOString();
    const note = `answer held: ${assignee} busy on ${busyOn}`;
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: taskId, notesAppend: note } });
    if (plan.ok && plan.kind === 'patch' && this.patchTask(taskId, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), ...spent, heldAnswer: { for: assignee, since: now } })) {
      this.appendLog({ kind: 'human-answer-held', id: taskId, assignee, busyOn });
      return toBoss(`${note}; the harness delivers it to a fresh session when ${assignee} is free (task-patch status todo releases it early).`, false, true);
    }
    return toBoss();
  }
  let unblocked = false;
  if (task.status === 'done') return toBoss();
  const now = new Date().toISOString();
  const stillBlocked = isCardBlocked(task, ledger);
  if (!stillBlocked) {
    const plan = planTaskMessage({
      act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now,
      closingTime: this.closingTimeSource?.() ?? false,
      body: {
        id: taskId,
        ...(task.status === 'blocked' ? { status: 'todo' } : {}),
        notesAppend: `Human answered the ASK; harness unblocked and mailed ${assignee}`
      }
    });
    if (!plan.ok || plan.kind !== 'patch' || !this.patchTask(taskId, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), ...spent })) return toBoss();
    unblocked = true;
  } else {
    const plan = planTaskMessage({
      act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now,
      closingTime: this.closingTimeSource?.() ?? false,
      body: { id: taskId, notesAppend: `Human answered the ASK; dependencies incomplete; mailed ${assignee}` }
    });
    if (!plan.ok || plan.kind !== 'patch') return toBoss();
    const patch = { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), ...spent };
    if (!this.patchTask(taskId, patch)) return toBoss();
  }
  this.send({ to: assignee, act: 'inform', subject: `HUMAN ANSWER on ${taskId}`, body: assigneeAnswerBody(task, q, a, unblocked) }, 'human');
  // A change request phrased as a question always reaches the Boss too, with or without its question mark.
  const boss = !pickedOfferedOption(task, q, a) && (a.includes('?') || /\b(?:can|could)(?:n?['\u2019]t)?\s+(?:we|you|i|it|this|that|they|these|those|the)\b/i.test(a) || answerNeedsBoss(a));
  this.appendLog({ kind: 'human-answer-routed', id: taskId, assignee, unblocked, boss });
  if (unblocked && this.isLive(assignee)) this.startFresh(assignee, taskId);
  if (boss) return toBoss(bossAnswerNote(task, unblocked));
  return { assignee, boss: false };
}



export function isLive(this: HiveManager, agentId: string): boolean {
  return !!this.liveAgentSource?.().includes(agentId);
}



/** Card 734: work handed back on a parked card ends the park in the same write. Left on, settleHandoff rule e strips the
 *  new holder and the pool cannot claim the card, so nobody could act on it. */
function endPark(card: HiveTask, patch: Partial<HiveTask>): void {
  const park = workerWaitOf(card);
  if (!park) return;
  patch.workerWait = undefined;
  const notes = (patch as { notes?: unknown }).notes ?? (card as { notes?: unknown }).notes;
  (patch as { notes?: unknown }).notes = joinNote(notes, `This ended the card's park (${park.kind}).`) ?? notes;
}



/** Card 2478: harness work for a worker is a card move, never mail into a live session. The card goes to todo with the
 *  instructions in its notes, its review and gate waits end, and a fresh session (or the pool) takes it from there. */
export function cardMove(this: HiveManager, cardId: string, instructions: string, extra: Partial<HiveTask> = {}): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  // Card 3523: a handed-off card has no assignee; its author (handedOff.by) is the one it is sent back to.
  const author = card ? cardOwner(card) : '';
  if (!card || card.status === 'done' || !author) return false;
  // Card 3523: an unassigned card goes back to the pool; its author is a hint for the claim, never a hold.
  // A rebase request (a new approveAction) keeps the open merge ask, which only its author can answer: it goes back to them.
  const rebaseAsk = extra.approveAction !== undefined && !card.assignee && !extra.assignee;
  const assignee = rebaseAsk ? author : extra.assignee;
  // The plan names the assignee too: a card with an accept is refused as ownerless pool work (card 627).
  const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, status: 'todo', notesAppend: oneLine(instructions, REWORK_NOTE_MAX), ...(typeof assignee === 'string' ? { assignee } : {}) } });
  if (!plan.ok || plan.kind !== 'patch') return false;
  const patch: Partial<HiveTask> = { ...(plan.patch as Partial<HiveTask>), ...extra };
  endPark(card, patch);
  if (card.review !== undefined) patch.review = undefined;
  if (card.verifying !== undefined) patch.verifying = undefined;
  if (!rebaseAsk && !card.assignee && !extra.assignee && !card.preferredAssignee) patch.preferredAssignee = author;
  // Card 3390: and the merge ask, unless the move sets a new one (a rebase request keeps the same ask, its question open).
  if (extra.approveAction === undefined) endMergeAsk(card as unknown as Record<string, unknown>, patch as Record<string, unknown>, new Date().toISOString());
  else if (extra.humanQA === undefined) delete patch.humanQA;
  if (!this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
  const owner = typeof extra.assignee === 'string' && extra.assignee ? extra.assignee : author;
  this.appendLog({ kind: 'card-move', id: cardId, assignee: owner, ...(owner !== author ? { from: author } : {}), note: oneLine(instructions, 160) });
  if (card.assignee || extra.assignee || rebaseAsk) this.startOrRequeueTodoCard(cardId, owner);
  return true;
}



/** The ask on a card whose sender is archived: back to the pool with the ask in its notes, for any worker to claim. */
function requeueWithAsk(hive: HiveManager, card: HiveTask, worker: string, note: string): boolean {
  // Who sent the done is a hint for the claim, as in cardMove.
  const patch: Partial<HiveTask> = { verifying: undefined, bossTriage: undefined, ...(card.preferredAssignee ? {} : { preferredAssignee: worker }) };
  endMergeAsk(card as unknown as Record<string, unknown>, patch as Record<string, unknown>, new Date().toISOString());
  endPark(card, patch);
  if (!hive.requeuePoolCard(card.id, oneLine(note, REWORK_NOTE_MAX), patch)) return false;
  hive.appendLog({ kind: 'pool-requeue', id: card.id, source: 'fresh-done-ask' });
  return true;
}



/** Every ask for a rebuild or a fresh done goes through here (test/review-accept-no-owner.test.cjs fails on a new
 *  cardMove). A done releases the card (card 3523), so the write that records the ask gives it back to the worker who
 *  sent the done, or that worker cannot report again. That is a card move while the card or its hand-off stamp names
 *  them, and a mail once nothing does. A card another worker holds stays theirs and they are mailed. False, with
 *  nothing written, when there is no open card or nobody to hand the work to: the caller mails. */
export function askForFreshDone(this: HiveManager, cardId: string, worker: string, ask: { subject: string; body: string; note?: string; keepRebase?: boolean }): boolean {
  const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === cardId);
  if (!card || card.status === 'done') return false;
  const holder = card.assignee || '';
  const note = ask.note ?? `${ask.subject}: ${ask.body}`;
  const mail = (to: string) => this.send({ to, act: 'inform', subject: ask.subject, body: ask.body }, 'harness');
  if (holder && holder !== worker) {
    this.appendCardNote(cardId, oneLine(note, REWORK_NOTE_MAX));
    mail(holder);
  } else {
    const agent = this.registry().agents[worker];
    const canHold = !!agent && !agent.isGod && !agent.archived;
    // While the card or its hand-off stamp still names the worker, this is the usual card move (note and fresh session,
    // never mail into a live session), naming them. An archived worker's card moves unnamed, to the pool.
    // 'manual': the pool takes a todo card off a busy worker, and a batch card still pooled here would be lost that way.
    const back: Partial<HiveTask> = canHold ? { assignee: worker, assignment: 'manual', releasedBy: undefined, preferredUntil: undefined } : {};
    // Card 551: a declined rebased head is a new wait for the rebase, so Lime's approval stays on the card.
    const action = card.approveAction;
    const held = ask.keepRebase && canHold && action?.pendingRebase ? { ...action.pendingRebase, requestedAt: new Date().toISOString(), waitFrom: undefined, doneAt: undefined } : undefined;
    const keep: Partial<HiveTask> = action && held ? { approveAction: { ...action, infraHold: undefined, pendingRebase: held } } : {};
    const moved = (!canHold || cardOwner(card) === worker) && this.cardMove(cardId, note, { ...back, ...keep, bossTriage: undefined });
    if (moved && held) this.armRebaseTimeout(cardId, held.requestedAt);
    if (!moved) {
      // Card 734: a card with an accept is no unnamed card move (cardMove's plan refuses it); the re-queue drops the accept.
      if (!canHold) return requeueWithAsk(this, card, worker, note);
      const patch: Record<string, unknown> = {
        ...back, status: 'todo',
        review: undefined, verifying: undefined, bossTriage: undefined,
        notes: joinNote((card as { notes?: unknown }).notes, oneLine(note, REWORK_NOTE_MAX))
      };
      endPark(card, patch as Partial<HiveTask>);
      endMergeAsk(card as unknown as Record<string, unknown>, patch, new Date().toISOString());
      if (!this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
      this.appendLog({ kind: 'fresh-done-asked', id: cardId, assignee: worker });
      mail(worker);
    }
  }
  this.freshDoneAsked = cardId;
  return true;
}



/** With the pool config wired, only a configured worker whose projects, kinds and needs fit the card may take it. */
export function workerFitsPoolCard(this: HiveManager, id: string, card: HiveTask): boolean {
  if (!this.poolWorkerConfigSource) return true;
  const cfg = this.poolWorkerConfigSource(id);
  return !!cfg && workerFitsCard(cfg as never, card as unknown as PoolCard);
}

/** A worker that can take over a card whose own worker is unavailable: not the Boss or an assistant, switched on, and on no doing card. */
export function freeWorkerFor(this: HiveManager, ledger: HiveTask[], card: HiveTask): { id: string; live: boolean } | undefined {
  const exceptId = card.id;
  const live = new Set(this.liveAgentSource?.() ?? []);
  const free = [...this.knownPoolWorkers()].filter((id) => workerFitsPoolCard.call(this, id, card) && !this.isAgentUnavailableOrOff(id)
    && !ledger.some((t) => !!t && t.assignee === id && holdsWorker(t) && t.id !== exceptId));
  const id = free.find((x) => live.has(x)) ?? free[0];
  return id ? { id, live: live.has(id) } : undefined;
}



export function startFresh(this: HiveManager, agentId: string, cardId: string, repick?: boolean): void {
  if (this.mergeOnlySource?.()) {
    const card = (this.readLedger() as HiveTask[] | null)?.find((t) => t?.id === cardId);
    if (card && mergeOnlyHolds(true, card)) { this.noteMergeOnlySkip(cardId, 'fresh-start'); return; }
  }
  if (this.heldOffId(cardId)) return;
  try { this.freshStartHook?.(agentId, cardId, repick); } catch (e) { console.error('[answer-hold] fresh start failed:', e); }
}



/** Restart a live worker fresh on a newly assigned or returned card if it is free. */
export function startFreshIfFree(this: HiveManager, agentId: string, cardId: string, repick?: boolean): void {
  if (!this.isLive(agentId)) return;
  // A doing card only holds a session that is mid-turn: a session that ended its turn is not working on it.
  const busyOn = this.busyCardOf(agentId, cardId, (this.readLedger() ?? []) as HiveTask[]);
  if (busyOn && this.agentIdleSource?.(agentId) !== true) {
    this.appendLog({ kind: 'fresh-start-deferred', agentId, card: cardId, busyOn });
    return;
  }
  this.startFresh(agentId, cardId, repick);
}



/** The mark a send-back leaves for a session that is running now, or one a restart in flight may have started before it.
 *  A send-back appends to the card; only a session spawned afterwards is sure to have it (card 795: the queued restart
 *  timed out mid-turn and the old session sent done). A dormant worker's wake is fresh, so it owes nothing. */
export function unreadRework(this: HiveManager, card: HiveTask, assignee: string, by: string, repick: boolean): Pick<HiveTask, 'reworkUnread'> {
  if (!this.isLive(assignee) && !this.isPoolOwnerRestarting(assignee)) return {};
  return { reworkUnread: { for: assignee, by, ...(repick || card.reworkUnread?.repick ? { repick: true } : {}) } };
}



/** A fresh session of `agentId` is starting: whatever was sent back to it, it reads from the card. */
export function markReworksRead(this: HiveManager, agentId: string): void {
  for (const card of (this.readLedger() ?? []) as HiveTask[]) {
    if (card?.reworkUnread?.for === agentId) this.patchTask(card.id, { reworkUnread: undefined });
  }
}



/** Ask again for the fresh start an unread send-back still owes. The first ask is dropped when the session stays busy
 *  past the switch hold, so each pass asks once it is between turns. */
export function restartForUnreadReworks(this: HiveManager): void {
  if (!this.freshStartHook || this.closingTimeSource?.()) return;
  const tasks = (this.readLedger() ?? []) as HiveTask[];
  for (const card of tasks) {
    const unread = card?.reworkUnread;
    if (!unread || unread.for !== card.assignee || (card.status !== 'todo' && card.status !== 'doing') || workerWaitOf(card)) continue;
    if (!this.isLive(unread.for) || this.agentAtRestSource?.(unread.for) !== true) continue;
    if (this.busyCardOf(unread.for, card.id, tasks) || isBlockedByDeps(card, tasks)) continue;
    this.startFresh(unread.for, card.id, unread.repick === true);
  }
}



/** Start a worker fresh on a todo card, or re-queue a pool card when its assignee isn't free
 *  (never one whose done awaits the Boss, card 2428). */
export function startOrRequeueTodoCard(this: HiveManager, cardId: string, assignee: string): void {
  const tasks = (this.readLedger() ?? []) as HiveTask[];
  const card = tasks.find((task) => task?.id === cardId);
  if (!card || card.status !== 'todo' || card.assignee !== assignee || isBlockedByDeps(card, tasks)) return;
  if (card.assignment === 'pool' && !doneAwaitsBoss(card) && this.isPoolCardOffItsWorker(card, tasks)) {
    if (this.requeuePoolCard(cardId, `re-queued to pool: ${assignee} not free`)) {
      this.appendLog({ kind: 'pool-requeue', id: cardId, from: assignee, source: 'todo-patch' });
    }
    return;
  }
  this.startFreshIfFree(assignee, cardId);
}



/** The one plan of a rework: ownership check, reopen of a blocked card, notesAppend, send-back counters and
 *  escalation. The send pre-check and applyRework both use it, so the check judges exactly the patch applied.
 *  No side effects. */
export function buildReworkPatch(this: HiveManager, sender: string, msg: HiveMessage, ledger: HiveTask[]): | { ok: false; id: string; reason: string }
  | { ok: true; id: string; card: HiveTask; assignee: string; reopen: boolean; poolRequeue: boolean; escalated: boolean; target: ReturnType<HiveManager['escalationTargetFor']> | undefined; patch: Partial<HiveTask> } {
  const cardId = msg.rework as string;
  const card = ledger.find((t) => !!t && t.id === cardId);
  // Card 3523: a hand-off released the assignee, so the owner is the author on handedOff.by.
  // A pool card nobody holds has no owner: the Boss's rework goes back to the pool, addressed to the preferred worker.
  // Card 776: so does Camp's own, whatever its recipient, and with no worker to prefer any free one takes it.
  const unowned = !!card && card.assignment === 'pool' && !cardOwner(card) && (sender === 'harness' || this.isBossLaneActor(sender));
  const anyWorker = unowned && sender === 'harness';
  const hint = typeof card?.preferredAssignee === 'string' ? card.preferredAssignee : '';
  const assignee = card ? (cardOwner(card) || (anyWorker ? cardAuthor(card) || hint : unowned ? msg.to : '')) : '';
  if (!card || (!anyWorker && (!assignee || assignee !== msg.to)) || sender === assignee || card.status === 'done') {
    return { ok: false, id: cardId, reason: !card ? 'no such card' : card.status === 'done' ? 'card is done' : !assignee && !msg.to ? 'no recipient: the card has no owner, author or preferred worker' : 'card is not the recipient\'s' };
  }
  // A boss-triage hold waits on a decision, so only Pikachu's rework lifts it.
  if (card.bossTriage !== undefined && !this.isBossActor(sender) && this.isBossLaneActor(sender)) {
    return { ok: false, id: cardId, reason: `the card is held for Pikachu's decision (${card.bossTriage.reason ?? 'boss-triage'}); escalate it to Pikachu with send to "boss"` };
  }
  const now = new Date().toISOString();
  const depsBlocked = isBlockedByDeps(card as TaskLike, ledger as TaskLike[]);
  // A send-back returns a pool card to the pool, busy worker or free: the fixes are on the card, so the next free
  // eligible worker can take it from the brief and branch (Lime 12-08, card 2409). When the previous worker has
  // uncommitted or unmerged work for the card and is available, the re-queue first holds it for them, for at most
  // PARK_RETURN_RESERVE_MS (unfinishedWorkHold). A directly assigned card keeps its assignee.
  // Card 3991: not while the live assignee is still mid-work on it (doing, no review or Boss-owed done): the card
  // keeps its assignee and the fresh start waits for it to be free, so its finish_card is not refused as not its card.
  const midFix = !!card.assignee && this.isLive(card.assignee) && card.status === 'doing' && card.review === undefined
    && card.verifying === undefined && !doneAwaitsBoss(card as never);
  const poolRequeue = (card.assignment === 'pool' && !midFix) || !card.assignee;
  // Card 2478: a send-back always leaves doing, so the session that had the card ends and a fresh one starts from it.
  const reopen = (card.status === 'blocked' && !card.heldAnswer && !depsBlocked) || card.status === 'doing';
  // Card 3437: a design send-back is counted on designReview.round, never escalates and never counts toward a later
  // merge-review escalation: the model is not failing there, the design target moved.
  const design = (msg as { designRound?: boolean }).designRound === true;
  const priorSendBacks = typeof card.sendBacks === 'number' ? card.sendBacks : 0;
  const sendBacks = design ? priorSendBacks : priorSendBacks + 1;
  // Camp's only send-backs are its merge-review ones: they count apart, and their findings go into the brief the
  // worker's fresh session is seeded from (card 2409).
  const review = sender === 'harness' && !design;
  const reviewSendBacks = (typeof card.reviewSendBacks === 'number' ? card.reviewSendBacks : 0) + (review ? 1 : 0);
  const escalate = design ? undefined : msg.escalate || reviewEscalation(sender, reviewSendBacks);
  const target = escalate ? this.escalationTargetFor(assignee) : undefined;
  // The whole fix list goes on the card: it is the new session's only copy (nothing is mailed).
  const body = msg.noCodeChange ? [msg.body, NO_CODE_CHANGE_NOTE].filter(Boolean).join('\n') : msg.body;
  const reworkText = [oneLine(msg.subject, 200), oneLine(body, REWORK_NOTE_MAX)].filter(Boolean).join(': ');
  const planOn = (tasks: HiveTask[]): ReturnType<typeof planTaskMessage> => planTaskMessage({
    act: 'task-patch', sender: 'harness', isBoss: true, tasks, now,
    closingTime: this.closingTimeSource?.() ?? false,
    poolWorkers: this.poolWorkerCountSource?.(),
    body: { id: cardId, ...(reopen ? { status: 'todo' } : {}), ...(body ? { briefAppend: review ? `Review send-back ${reviewSendBacks}: ${msg.subject}\n${body}` : `Send-back ${sendBacks} from ${sender}: ${msg.subject}\n${body}` } : {}), notesAppend: `rework from ${sender}: ${reworkText}${escalate ? `\n${target ? escalationLine(sender, oneLine(escalate.reason, 200), target, true) : `escalated to top by ${sender} on send-back: ${oneLine(escalate.reason, 200)}`}` : ''}` }
  });
  // Card 596: the rework ends the merge ask and the passed review itself, so neither may refuse it at the pool check.
  let plan = planOn(ledger);
  if (!plan.ok && (card.approveAction || card.reviewPassed)) plan = planOn(ledger.map((t) => (t === card ? { ...t, approveAction: undefined, reviewPassed: undefined } : t)));
  if (!plan.ok || plan.kind !== 'patch') return { ok: false, id: cardId, reason: String(plan.ok ? 'not a patch' : plan.reason) };
  const answer = [oneLine(msg.subject, 200), oneLine(msg.body, 600)].filter(Boolean).join(': ');
  const patch: Partial<HiveTask> = {
    ...(plan.patch as Partial<HiveTask>),
    ...(design ? {} : { sendBacks }),
    ...(review ? { reviewSendBacks } : {}),
    sendBackHistory: [...(Array.isArray(card.sendBackHistory) ? card.sendBackHistory : []), { answer, when: now }]
  };
  // A branchless card names no work head of its own; unrecorded, work queued for the rejected head goes on.
  const rejected = this.cardWorkHead(card) ?? msg.reworkHead ?? this.openReviewCardsOf(cardId).map((t) => t.reviewOf?.head).find(Boolean) ?? (card.review as { head?: string } | undefined)?.head ?? lastMergedHead(card)
    // With no head to read, the recorded one is stamped again, so noCodeChange always follows the latest send-back.
    ?? (msg.noCodeChange || card.sentBackHead?.noCodeChange ? card.sentBackHead?.head : undefined);
  if (rejected) patch.sentBackHead = { head: rejected, at: now, by: sender, ...(msg.noCodeChange ? { noCodeChange: true as const } : {}) };
  // No code change is asked, so the card's ~/.claude files may come back as they are (hiveClaudeChange.ts sentBackAsIs).
  if (msg.noCodeChange && card.claudeChange?.proposed !== undefined) patch.claudeChange = { ...card.claudeChange, proposed: sendBackMark({ ...card, ...patch }) };
  const landed = landedTestsStep(card as unknown as StepsCard & Record<string, unknown>, sender, now);
  if (landed) patch.stepsDone = [...(Array.isArray(card.stepsDone) ? card.stepsDone : []), landed] as HiveTask['stepsDone'];
  // The rework ends the done's Boss review and Camp gate waits, as a Boss todo/doing patch does (taskPatch).
  // The Boss's rework also lifts a send-back-cap hold: a card left in boss-triage would never wake (card 790). Any
  // send-back lifts a hold that keeps the done, which would leave the card handed off (doneAwaitsBoss).
  if (card.bossTriage !== undefined && (this.isBossActor(sender) || card.bossTriage.done)) patch.bossTriage = undefined;
  // A send-back makes a card held for its owed question work again.
  if (card.askHold !== undefined) patch.askHold = undefined;
  if (this.isBossActor(sender) && card.queueDecline) patch.declineCapBase = card.queueDecline.count;
  if (card.review !== undefined) patch.review = undefined;
  if (card.verifying !== undefined) patch.verifying = undefined;
  // Card 3390: and the merge ask, so the reworked card is not left waiting on the Boss (and flipped out of doing).
  // Head asks first: they stamp supersededBy and the note; endMergeAsk then only clears approveAction (card 642).
  endHarnessHeadAsks(card as unknown as Record<string, unknown>, patch as Record<string, unknown>, now, true);
  endMergeAsk(card as unknown as Record<string, unknown>, patch as Record<string, unknown>, now);
  // An escalation lasts one round: a send-back without escalate ends the one on the card.
  // Card 596: except Lime's, until a session has run on it.
  const lime = unspentLimeEscalation(card);
  if (!escalate && card.escalation && !lime) patch.escalation = null;
  if (escalate) {
    const reason = escalate.reason.trim();
    patch.escalation = { reason, by: sender, at: now, source: 'send-back', step: currentStep(card).number, ...(target ? { tier: target.tier, ...(target.from ? { from: target.from } : {}) } : {}) };
    if (lime?.tier) patch.escalation = { ...patch.escalation, tier: target ? higherTier(target.tier, lime.tier) : 'top', floor: lime.floor };
    patch.escalationHistory = [...(Array.isArray(card.escalationHistory) ? card.escalationHistory : []), { who: sender, when: now, reason }];
  }
  if (sendBackDropsHeldAsk(card, sender, msg.id)) patch.heldAsk = undefined;
  else if (card.heldAsk) patch.heldAsk = { ...card.heldAsk, sentBackMark: fixRoundMark(sendBacks), fixing: true };
  return { ok: true, id: cardId, card, assignee, reopen, poolRequeue, escalated: !!escalate, target, patch };
}



/** The Boss's note when Camp's own send-back moved a card up a model (reviewEscalation). */
export function reviewEscalatedNote(this: HiveManager, cardId: string | undefined): string {
  const card = cardId ? ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === cardId) : undefined;
  return card?.escalation?.by === 'harness' && card.escalation.source === 'send-back'
    ? `\nThis is review send-back ${card.reviewSendBacks ?? card.sendBacks}: Camp moved the card up one model. If the approach keeps failing, rethink the card rather than its edges.`
    : '';
}



/** Refuse a rework send before delivery: receipt written, log kept, the sender told by the quarantine mail. */
/** The work head a rework of `msg.rework` records (see buildReworkPatch), read so gitPends can warm it. */
export function reworkWorkHead(this: HiveManager, msg: HiveMessage): void {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === msg.rework);
  if (card) this.cardWorkHead(card);
}



export function refuseRework(this: HiveManager, sender: string, partial: Partial<HiveMessage>, msg: HiveMessage): void {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const built = this.buildReworkPatch(sender, msg, ledger);
  if (built.ok) return;
  this.appendLog({ kind: 'rework-ignored', from: sender, to: msg.to, id: msg.rework, reason: built.reason });
  this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'rework', { rework: msg.rework, to: msg.to, subject: msg.subject }, { ok: false, id: msg.rework, reason: built.reason });
  throw new Error(`rework refused, nothing delivered: ${built.reason}`);
}



/** A message carrying "rework":"<card-id>" sends that card of its recipient back for another
 *  round: record it on the card (the fresh session is seeded from the card), move a blocked
 *  card to todo, and restart the live worker fresh. The send is validated by the same
 *  buildReworkPatch before delivery, so a refused rework delivers nothing; a re-queue or
 *  write refused after that check answers here with its own reason. */
/** Process claim (test/process-claims-review.test.cjs): where a reviewer's send_back leaves the card. */
export const SEND_BACK_POOL_CLAIM = 'a send_back returns the card to the pool, last worker preferred; a directly assigned card the pool cannot claim stays with its worker';

export function applyRework(this: HiveManager, sender: string, msg: HiveMessage): TaskEditOutcome {
  // A send-back on an archived card restores it first (card 5368).
  const reworkId = (msg as { rework?: unknown }).rework;
  if (typeof reworkId === 'string' && reworkId) this.restoreArchived(reworkId);
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const built = this.buildReworkPatch(sender, msg, ledger);
  if (!built.ok) {
    this.appendLog({ kind: 'rework-ignored', from: sender, to: msg.to, id: built.id, reason: built.reason });
    return { ok: false, id: built.id, reason: built.reason };
  }
  // A rework its sender marked noCodeChange keeps a PASS recorded at the head it sent back.
  const keepsPass = msg.noCodeChange === true
    && visualVerdictOf(built.card)?.head === built.patch.sentBackHead?.head;
  const capped = this.sendBackCapHold(sender, msg, built.card, built.patch, keepsPass);
  if (capped) return capped;
  if (this.isBossActor(sender) && typeof built.patch.sendBacks === 'number') built.patch.sendBackCapBase = built.patch.sendBacks;
  const heldDesign = (built.card as { designReview?: unknown }).designReview;
  if (this.isBossActor(sender) && heldDesign && typeof heldDesign === 'object' && (heldDesign as { held?: unknown }).held === true) {
    (built.patch as Record<string, unknown>).designReview = { ...(heldDesign as Record<string, unknown>), held: undefined };
  }
  // escalated, not msg.escalate: Camp's own review send-back escalates with escalate:false on the message (card 2409).
  const { id: cardId, assignee, reopen, poolRequeue, escalated, target, patch } = built;
  endPark(built.card, patch);
  const escalateLog = { escalate: escalated, ...(target ? { escalateTo: target.to, escalateTier: target.tier, ...(target.from ? { escalateFrom: target.from } : {}) } : {}) };
  const voidCause = this.isBossActor(sender) ? 'boss-rework' : 'reviewer-send-back';
  const voidsPass = !keepsPass && sendBackVoidsPass.call(this, sender);
  let refused: string | undefined;
  const refusal = { to: (w: string) => { refused = w; } };
  if (poolRequeue) {
    // The approve action and passed review were for the old head: left on, the pool would refuse the card (2400).
    if (this.requeuePoolCard(cardId, '', { ...patch, ...(assignee ? { requeuedFrom: assignee, ...(built.card.preferredAssignee ? {} : { preferredAssignee: assignee }), ...this.unreadRework(built.card, assignee, sender, escalated) } : {}), approveAction: undefined, reviewPassed: undefined }, refusal.to)) {
      if (voidsPass) this.voidVisualVerdict(cardId, voidCause, { from: sender, requeued: true });
      this.appendLog({ kind: 'rework', from: sender, id: cardId, assignee, reopened: true, requeued: true, ...escalateLog });
      if (sendBackDropsHeldAsk(built.card, sender, msg.id)) noteHeldAskSentBack(this, built.card);
      return { ok: true, id: cardId, applied: patch, requeued: true };
    }
    // Card 3523: a released card the pool would never claim (poolWorkError) goes back to its author, as requeuePoolCard's
    // callers keep such a card with its worker.
    if (built.card.assignee || !assignee) return { ok: false, id: cardId, reason: refused ?? 'the ledger changed under the rework; send it again' };
    patch.assignee = assignee;
  }
  Object.assign(patch, this.unreadRework(built.card, assignee, sender, escalated));
  if (!this.patchTask(cardId, { ...patch, reviewPassed: undefined } as Partial<Omit<HiveTask, 'id'>>, { refused: refusal.to })) return { ok: false, id: cardId, reason: refused ?? 'the ledger changed under the rework; send it again' };
  if (voidsPass) this.voidVisualVerdict(cardId, voidCause, { from: sender });
  this.appendLog({ kind: 'rework', from: sender, id: cardId, assignee, reopened: reopen, ...escalateLog });
  if (sendBackDropsHeldAsk(built.card, sender, msg.id)) noteHeldAskSentBack(this, built.card);
  this.startFreshIfFree(assignee, cardId, escalated);
  return { ok: true, id: cardId, applied: patch };
}



/** Card 776: one Boss mail per head when Camp's merge-review send-back is refused. `mailed` is the card's
 *  bossExceptions count from before the send-back: a refusal that already mailed the Boss (the cap) adds no second. */
export function mailRefusedSendBack(this: HiveManager, cardId: string, mailed: number, head: string, findings: readonly string[], reason: string | undefined): void {
  if (((this.cardRecord(cardId) as HiveTask | null)?.bossExceptions?.length ?? 0) > mailed) return;
  this.bossException(cardId, 'send-back-refused', `send-back-refused:${head}`, `${cardId}: blocking merge review findings, send-back refused`, [
    `The merge review of ${head.slice(0, 8)} on ${cardId} found blocking issue(s), and Camp could not send the card back: ${reason}. Nobody is working on them.`,
    ...findings.map((f) => `- ${f}`)
  ].join('\n'));
}

/** Only the Boss's lane and a visual reviewer say the picture is wrong by sending a card back. Any other send-back (the code
 *  reviewer, Camp's merge review) keeps the PASS: the check at the new head carries it or names the drawn file (carryRefusal). */
export function sendBackVoidsPass(this: HiveManager, sender: string): boolean {
  return this.isBossLaneActor(sender) || isVisualReviewerRole(this.registry().agents[sender]?.role);
}

/** Past REVIEW_SEND_BACK_CAP send-backs since the Boss's last rework, a send-back from anyone else starts no new
 *  round: the card waits in boss-triage and the Boss gets one mail asking why it keeps failing. Design rounds do not count. */
export function sendBackCapHold(this: HiveManager, sender: string, msg: HiveMessage, card: HiveTask, patch: Partial<HiveTask>, keepsPass = false): TaskEditOutcome | undefined {
  if (this.isBossActor(sender) || typeof patch.sendBacks !== 'number' || patch.sendBacks === card.sendBacks) return undefined;
  const base = typeof card.sendBackCapBase === 'number' ? card.sendBackCapBase : 0;
  const since = patch.sendBacks - base;
  if (since <= REVIEW_SEND_BACK_CAP) return undefined;
  const reason = `held after ${REVIEW_SEND_BACK_CAP} send-backs: ${sender} sent it back again`;
  const judged = visualVerdictOf(card);
  const priorVerdict = judged && !keepsPass && sendBackVoidsPass.call(this, sender) ? judged : undefined;
  // It adds no sendBackHistory, so it ends the approval hand-off itself: the rejected head is not mailed for a yes.
  this.patchTask(card.id, { review: undefined, verifying: undefined, reviewPassed: undefined, approvalHandoff: { cycle: (card.approvalHandoff?.cycle ?? 0) + 1 }, ...(priorVerdict ? { visualVerdict: undefined } : {}), bossTriage: { at: new Date().toISOString(), reason, waitingOn: 'boss' } });
  if (priorVerdict) this.appendLog({ kind: 'visual-verdict-voided', id: card.id, cause: 'reviewer-send-back', prior: priorVerdict, from: sender, capped: true });
  withdrawSentBackImageAsks.call(this, card.id, visualVerdictsOf(card), sender);
  this.appendLog({ kind: 'rework-capped', from: sender, id: card.id, sendBacks: card.sendBacks ?? 0, cap: REVIEW_SEND_BACK_CAP });
  const earlier = (Array.isArray(card.sendBackHistory) ? card.sendBackHistory : []).slice(-REVIEW_SEND_BACK_CAP)
    .map((h) => `- ${oneLine(String((h as { answer?: unknown }).answer ?? ''), 600)}`);
  const now = [oneLine(msg.subject, 200), oneLine(msg.body, 1500)].filter(Boolean).join(': ');
  this.bossException(card.id, 'send-back-cap', `send-back-cap:${patch.sendBacks}`, `${card.id}: held after ${REVIEW_SEND_BACK_CAP} send-backs, decide what happens`, [
    `${card.id} (${card.title ?? ''}) was sent back ${REVIEW_SEND_BACK_CAP} times and ${sender} sent it back again, so Camp held it instead of starting another round.`,
    'Work out why it keeps failing (too big, an unclear or wrong objective, findings outside its scope, a bar the worker cannot meet, flaky tests), then decide: rework it yourself with patch_card rework (that allows two more rounds), rescope or split it, accept it with the rest as follow-up cards, or close it with merge: false.',
    ...(earlier.length ? ['Earlier send-backs:', ...earlier] : []),
    `This send-back (${sender}): ${now}`
  ].join('\n'));
  return { ok: false, id: card.id, reason: `${card.id} ${reason}; it waits for the Boss` };
}

/** The id of another card of `agentId` in doing while its session is live, else null. */
export function busyCardOf(this: HiveManager, agentId: string, exceptId: string, ledger: HiveTask[]): string | null {
  if (!this.isLive(agentId)) return null;
  return ledger.find((t) => !!t && t.id !== exceptId && t.assignee === agentId && t.status === 'doing' && !isCardBlocked(t, ledger) && !this.heldOff(t))?.id ?? null;
}



/** Deliver the oldest answer held for `agentId` if it is free now: card to todo, answer mailed, and a live idle session handed to the fresh-start hook. */
export function releaseHeldAnswer(this: HiveManager, agentId: string): boolean {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const held = ledger
    .filter((t) => !!t && t.heldAnswer?.for === agentId && t.status !== 'done')
    .sort((x, y) => String(x.heldAnswer?.since).localeCompare(String(y.heldAnswer?.since)))[0];
  if (!held || this.busyCardOf(agentId, held.id, ledger)) return false;
  const latest = heldAnswerEntry(held);
  // Card 650: another open ask, or any other wait, keeps the card where it is; its owner still gets the answer.
  const stillBlocked = isCardBlocked(held, ledger);
  const plan = planTaskMessage({
    act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(),
    closingTime: this.closingTimeSource?.() ?? false,
    body: { id: held.id, ...(stillBlocked ? {} : { status: 'todo' }), notesAppend: `Held answer released: ${agentId} is free; harness mailed it` }
  });
  if (!plan.ok || plan.kind !== 'patch' || !this.patchTask(held.id, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), heldAnswer: undefined })) return false;
  this.send({ to: agentId, act: 'inform', subject: `HUMAN ANSWER on ${held.id}`, body: assigneeAnswerBody(held, latest?.q ?? '', latest?.a ?? '', !stillBlocked) }, 'human');
  this.appendLog({ kind: 'human-answer-released', id: held.id, assignee: agentId });
  if (!stillBlocked && this.isLive(agentId)) this.startFresh(agentId, held.id);
  return true;
}



/** Every desktop and phone dismissal lands in patchTask, so the Boss mail lives here. */
export function mailDismissedAsks(this: HiveManager, before: HiveTask, after: HiveTask): void {
  for (const ask of newlyDismissedAsks(before, after)) {
    // Lime closing the question about a card's own ~/.claude change is a no: its worker hears it, not the Boss.
    if ((ask as { configChange?: { head?: string } }).configChange?.head) { declineDismissed(this, after.id); continue; }
    let ends: LooseEnds = { branches: [], worktrees: [], folders: [] };
    try { ends = looseEnds(after, { repos: this.ffMergeDeps?.repos, bases: this.ffMergeDeps?.bases, git: this.ffMergeDeps?.git, hiveRoot: this.root() }); } catch { /* the mail still goes, without the list */ }
    this.send({ to: 'god', act: 'inform', bossKind: 'ask-dismissed', subject: `ASK DISMISSED on card ${after.id}: "${after.title ?? after.id}"`, body: dismissMailBody(after, ask, ends) }, 'human');
  }
}



/** The card `cardId` and its result stamped `resultAt`, from the on-disk ledger. */
export function findResult(this: HiveManager, cardId: string, resultAt: string): { task: HiveTask; result: CardResult } | null {
  const task = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as { id?: unknown }).id === cardId) as HiveTask | undefined;
  const result = Array.isArray(task?.results) ? task.results.find((r) => isCardResult(r) && r.at === resultAt) : undefined;
  return task && result ? { task, result } : null;
}



/** Lime's reply to a result: mailed to the card's worker (when it has one and the card is not done) and the Boss with the
 *  result quoted, and recorded in the card notes. The card's status is left alone. */
export function replyToResult(this: HiveManager, cardId: string, resultAt: string, reply: string): { ok: boolean; assignee: string | null; boss: boolean; error?: string } {
  const text = reply.trim();
  if (!text) return { ok: false, assignee: null, boss: false, error: 'empty reply' };
  const found = this.findResult(cardId, resultAt);
  if (!found) return { ok: false, assignee: null, boss: false, error: `no result ${resultAt} on card ${cardId}` };
  const { task, result } = found;
  const reg = this.registry();
  const godId = reg.godId ?? 'god';
  const assignee = typeof task.assignee === 'string' ? task.assignee : '';
  const agent = assignee ? reg.agents[assignee] : undefined;
  const worker = task.status !== 'done' && agent && !agent.archived && !agent.isGod && assignee !== godId ? assignee : null;
  const body = `Lime replied to a result on ${cardId} ("${task.title ?? cardId}").\n\nResult (${result.at}):\n${quoteResult(result.text)}\n\nLime's reply:\n${text}`;
  const subject = `LIME REPLY to result on ${cardId}`;
  this.appendCardNote(cardId, `Lime replied to result ${result.at}: ${text.replace(/\s+/g, ' ')}`);
  this.patchTask(cardId, { limeFeedbackAt: new Date().toISOString() });
  if (worker) this.send({ to: worker, act: 'inform', subject, body }, 'human');
  this.send({ to: godId, act: 'inform', subject, body: worker ? `${body}\n\n(also mailed ${worker})` : body }, 'human');
  this.appendLog({ kind: 'result-reply', id: cardId, at: result.at, assignee: worker });
  return { ok: true, assignee: worker, boss: true };
}



/** Lime reopens the card behind a result: a done card goes back to todo with Lime's reason (optional) in the notes
 *  and send-back history, its merged record is dropped so the next clone starts fresh from base, and a free assignee
 *  is mailed and started. Any other status is refused. */
export function reopenResultCard(this: HiveManager, cardId: string, resultAt: string, reason: string): { ok: boolean; assignee?: string | null; error?: string } {
  const found = this.findResult(cardId, resultAt);
  if (!found) return { ok: false, error: `no result ${resultAt} on card ${cardId}` };
  const { task } = found;
  if (task.status !== 'done') return { ok: false, error: `${cardId} is ${task.status ?? 'not done'}, only a done card reopens` };
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const why = reason.trim();
  const depsOpen = isBlockedByDeps(task as TaskLike, ledger as TaskLike[]);
  const plan = planTaskMessage({
    act: 'task-patch', sender: 'human', isBoss: true, tasks: ledger, now: new Date().toISOString(),
    closingTime: this.closingTimeSource?.() ?? false,
    body: { id: cardId, status: 'todo', notesAppend: why ? `Lime reopened this card: ${why.replace(/\s+/g, ' ')}` : 'Lime reopened this card' }
  });
  if (!plan.ok || plan.kind !== 'patch') return { ok: false, error: plan.ok ? 'reopen refused' : String((plan as { reason?: unknown }).reason ?? 'reopen refused') };
  const patch = { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), replayedHead: undefined, ...(task.review ? { review: undefined } : {}) };
  let refused: string | undefined;
  if (!this.patchTask(cardId, patch, { refused: (w) => { refused = w; } })) return { ok: false, error: refused ?? 'the ledger changed under the reopen; try again' };
  const reg = this.registry();
  const assignee = typeof task.assignee === 'string' ? task.assignee : '';
  const agent = assignee ? reg.agents[assignee] : undefined;
  const worker = agent && !agent.archived && !agent.isGod && assignee !== (reg.godId ?? 'god') ? assignee : null;
  if (worker) {
    this.send({ to: worker, act: 'inform', subject: `Lime reopened ${cardId}`, body: [`Lime reopened ${cardId} ("${task.title ?? cardId}") from its result.`, why ? `Why: ${why}` : '', `Result (${found.result.at}):\n${quoteResult(found.result.text)}`].filter(Boolean).join('\n\n') }, 'human');
    if (!depsOpen && !this.busyCardOf(worker, cardId, ledger) && this.isLive(worker)) this.startFresh(worker, cardId);
  }
  this.appendLog({ kind: 'result-reopen', id: cardId, at: resultAt, assignee: worker });
  return { ok: true, assignee: worker };
}



/** File a todo card for the Boss to route, linked to `cardId` by followUpOf: Lime's note first, then the
 *  result quoted. A follow-up without a note is refused, since the result alone does not say what he wants. */
export function followUpFromResult(this: HiveManager, cardId: string, resultAt: string, note: string): { ok: boolean; cardId?: string; error?: string } {
  const lime = note.trim();
  if (!lime) return { ok: false, error: 'a follow-up needs a note saying what you want' };
  const found = this.findResult(cardId, resultAt);
  if (!found) return { ok: false, error: `no result ${resultAt} on card ${cardId}` };
  const { task, result } = found;
  const godId = this.registry().godId ?? 'god';
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  // A follow-up nobody has routed yet is still Lime's open question: a later round extends it.
  const open = ledger.find((t) => t?.followUpOf === cardId && t.status === 'todo' && t.assignee === godId);
  if (open) {
    const added = `Lime (${new Date().toISOString()}): ${lime}`;
    const sameResult = String(open.description ?? '').includes(`its result of ${result.at}`);
    const extra = sameResult ? added : [added, `From the result of ${result.at}:`, quoteResult(result.text)].join('\n\n');
    if (!this.patchTask(open.id, { description: `${open.description ?? ''}\n\n${extra}` } as Partial<Omit<HiveTask, 'id'>>)) return { ok: false, error: `could not extend card ${open.id}` };
    this.appendCardNote(cardId, `Lime added to follow-up ${open.id} from result ${result.at}`);
    this.send({ to: godId, act: 'inform', subject: `Follow-up ${open.id} extended`, body: [added, `Lime added this to ${open.id}, which is still unrouted. No new card was filed.`].join('\n\n') }, 'human');
    this.appendLog({ kind: 'result-follow-up', id: open.id, from: cardId, extended: true });
    return { ok: true, cardId: open.id };
  }
  const taken = new Set(ledger.map((t) => t?.id));
  let id = `followup-${cardId}`;
  for (let n = 2; taken.has(id); n++) id = `followup-${cardId}-${n}`;
  const title = `Follow-up to ${task.title ?? cardId}`;
  const noteLine = `Lime: ${lime}`;
  const source = [`Follow-up to ${cardId}, filed by Lime from its result of ${result.at}.`, quoteResult(result.text)];
  const description = [noteLine, ...source].join('\n\n');
  const card = {
    id, title, description, followUpOf: cardId,
    assignee: godId,
    project: task.project,
    status: 'todo',
    dependsOn: [],
    priority: DEFAULT_PRIORITY,
    createdAt: new Date().toISOString()
  } as HiveTask;
  if (!this.addTask(card)) return { ok: false, error: `could not add card ${id} to tasks.json` };
  this.appendCardNote(cardId, `Lime filed follow-up ${id} from result ${result.at}`);
  this.send({ to: godId, act: 'inform', subject: `Follow-up filed as ${id}: ${title}`, body: [noteLine, `Lime filed ${id} from a result on ${cardId}. It is yours for now: set its assignee and priority, then route it.`, ...source].join('\n\n') }, 'human');
  this.appendLog({ kind: 'result-follow-up', id, from: cardId });
  return { ok: true, cardId: id };
}



/** Card 3437: file the design review's findings outside a card's scope as one todo card for the Boss to route,
 *  linked by followUpOf, so they leave the design loop without being lost. */
export function followUpFromDesignReview(this: HiveManager, cardId: string, findings: string[]): { ok: boolean; cardId?: string; reason?: string } {
  const task = (this.readLedger() ?? []).find((t) => !!t && (t as HiveTask).id === cardId) as HiveTask | undefined;
  if (!task) return { ok: false, reason: `no card ${cardId}` };
  const godId = this.registry().godId ?? 'god';
  // A design follow-up that is still open takes later rounds' new findings instead of a new card.
  const open = (this.readLedger() ?? []).find((t) => {
    const h = t as HiveTask | undefined;
    return h?.followUpOf === cardId && h.status !== 'done' && String(h.title ?? '').startsWith('Design follow-up to ');
  }) as HiveTask | undefined;
  if (open) {
    const description = String(open.description ?? '');
    const numbered = description.split('\n').map((l) => /^(\d+)\. (.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m);
    const have = new Set(numbered.map((m) => m[2]));
    const fresh = [...new Set(findings)].filter((f) => !have.has(f));
    if (fresh.length === 0) return { ok: true, cardId: open.id };
    const last = numbered.reduce((max, m) => Math.max(max, Number(m[1])), 0);
    const lines = fresh.map((f, i) => `${last + i + 1}. ${f}`);
    if (!this.patchTask(open.id, { description: [description.replace(/\s+$/, ''), ...lines].join('\n') } as Partial<Omit<HiveTask, 'id'>>)) return { ok: false, reason: `could not extend card ${open.id}` };
    this.appendCardNote(cardId, `design review added ${fresh.length} finding${fresh.length === 1 ? '' : 's'} to follow-up ${open.id}`);
    this.send({ to: godId, act: 'inform', subject: `Design follow-up ${open.id} extended`, body: `${open.id} gained ${fresh.length} design-review finding(s) from ${cardId}. It is still open, so no new card was filed.`, digest: true } as Partial<HiveMessage>, 'design-review');
    this.appendLog({ kind: 'design-review-follow-up', id: open.id, from: cardId, findings: fresh.length, extended: true });
    return { ok: true, cardId: open.id };
  }
  const taken = new Set((this.readLedger() ?? []).map((t) => (t as { id?: unknown })?.id));
  let id = `followup-${cardId}`;
  for (let n = 2; taken.has(id); n++) id = `followup-${cardId}-${n}`;
  const title = `Design follow-up to ${task.title ?? cardId}`;
  const description = [`Camp's design review of ${cardId} found these gaps outside its fix's scope (or new after round 2), so they did not send the design back:`, ...findings.map((f, i) => `${i + 1}. ${f}`)].join('\n');
  const card = { id, title, description, followUpOf: cardId, assignment: 'pool', project: task.project, status: 'todo', dependsOn: [], priority: DEFAULT_PRIORITY, createdAt: new Date().toISOString() } as HiveTask;
  if (!this.addTask(card)) return { ok: false, reason: `could not add card ${id} to tasks.json` };
  this.appendCardNote(cardId, `design review filed follow-up ${id} (${findings.length} finding${findings.length === 1 ? '' : 's'} outside this card's scope)`);
  this.send({ to: godId, act: 'inform', subject: `Design follow-up filed as ${id}`, body: `${id} holds ${findings.length} design-review finding(s) from ${cardId}; it is in the pool for the next free worker.`, digest: true } as Partial<HiveMessage>, 'design-review');
  this.appendLog({ kind: 'design-review-follow-up', id, from: cardId, findings: findings.length });
  return { ok: true, cardId: id };
}



export function mailBossAnswer(this: HiveManager, card: { id: string; title?: string; assignee?: string }, q: string, a: string, extra?: string, routed = false, needsBoss = false): void {
  const answeredAt = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === card.id)?.humanQA?.filter((e) => e.q === q && e.answeredAt).pop()?.answeredAt;
  // A mail that hands the Boss work (the merge failed, or the ledger refused the close) always goes.
  if (answeredAt && !needsBoss) {
    const key = `${card.id}|${answeredAt}`;
    if (this.bossMailedAnswers.has(key)) return;
    this.bossMailedAnswers.add(key);
  }
  const body = humanAnswerBody(card, q, a);
  // A routed answer is a digest line, which keeps only the body's start: what the harness did leads it.
  const full = !extra ? body : routed ? `${extra}\n${body}` : `${body}\n${extra}`;
  this.send({ to: 'god', act: 'inform', bossKind: 'human-answer', subject: `HUMAN ANSWER on task "${card.title ?? card.id}"`, body: full, ...(routed ? { digest: true } : {}) }, 'human');
}
