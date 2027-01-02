/**
 * Card edits that agents send through their outbox instead of writing tasks.json.
 *
 * An outbox message with act "task-patch" (or "task-create", Boss only) carries the
 * edit in its body; the router applies it with HiveManager.patchTask/addTask, so the
 * harness is the only writer of the ledger. planTaskMessage decides what to write
 * and never touches disk, so the rules are unit-testable.
 */

import { campToolCall, type CampToolEngine } from '../shared/campToolCall';
import { stepsFor } from './taskPatchGates';
import { TESTS_READY_CLAIM, onlyTestFiles } from './testsCheckpoint';
import { FINISH_CARD_CLAIM } from './finishCardClaim';
import { EXPLORATION_MARKER } from '../shared/explorationBlock';
import { STEP_CLAIM } from './stepBoundary';
import { ONE_TIER_UP_CLAIM } from '../shared/modelTiers';
import { testsReadyThen } from '../shared/agentRole';
import { singleCardAssignmentRefusal, singleCardWakeRefusal } from '../shared/spawnedWorkers';
import { claudeConfigHardCard, claudeConfigRaiseEntry, type DifficultyRaised } from './claudeConfigFence';
import { cardEngineRefusal } from './cardEngineGate';
import { artCodeKindError, artDifficultyError, artKindHintError, artOutputFiles, isArtCard } from '../shared/workKind';
import { campCardBarError, harmShapeError } from '../shared/campCardBar';
import { cardSteps, currentStep, type StepsCard } from '../shared/cardSteps';
import { isBacklogged } from '../shared/backlog';
import { hasOpenAsk } from '../shared/openAsk';
import { holdWaiter } from '../shared/bossHold';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { approvalAnswersHold, questionStillHolding } from './harnessFfMerge';
import { validateDependencies, canStartTask, getUnmetDependencies, type TaskLike } from '../shared/taskDeps';
import { NEXT_PRIORITY_REFUSAL, isNextPriority } from '../shared/taskPriority';
import { headOnBranch, branchChangedFiles } from './approvedMerge';
import { validateReviewPassed } from './reviewPassedMerge';
import { applyLoadAccept } from './writingSkillUse';
import { cardRelationError } from '../shared/cardRelations';
import { undefinedSubjectError } from '../shared/askSubject';
import { ambiguousCardRefReason, resolveCardRef, resolveCardRefList } from '../shared/cardRef';
import { doneAwaitsBoss } from '../shared/poolCard';
import { ownParkedCard, PLAYER_TEXT_HOLD_SUBJECT } from '../shared/settleHandoff';
import { mayPatchHeldPiece } from '../shared/heldPiece';
import { computeWaitingOn, planWorkerWait, workerWaitOf } from '../shared/waitingOn';
import { coverageError, keepApproval, reviewVerdictsError, tokensError, tokensHasApproval, tokensNetHigher } from '../shared/closeFields';
import { branchTestTitles } from './designReview';
import { cardEditOpportunityError } from './opportunityGate';
import { TaskAct, Raw, WORKER_PATCH, BOSS_PATCH, BOSS_CREATE, TaskPlan, TaskMessageInput, isRaw, text, joinNote, PENDING_GATE_RE, gateRound, type PendingGate } from './taskPatchShared';
import { OWED_SETTLED_SHAPE } from '../shared/owedQuestion';
import { confirmsReleasedHold, planRuleCheck } from './ruleCheck';
import { lastMergedHead } from './sentBackWork';
import { reviewVerdictsCloseError, CLOSE_CLAIM, NET_HIGHER_CLAIM, CLOSING_REFUSAL, DONE_REFUSAL, SUITE_DECLINE_REFUSAL, GATE_REBASE_REFUSAL, SUITE_DECLINE_UNREADABLE_REFUSAL, openSuiteDecline, CLOSED_REFUSAL, DIRTY_REFUSAL, BRIEF_REFUSAL, withPatchSteps, sentBackWorkHead, screenshotCloseError, limeYesOnCard, limeAnswerQuoted, tokensCloseError, netHigherVerdict, netHigherApproved, tokenApprovalAskOpen, fixCloseError, fileOnDisk, followUpError, uncoveredRefusal, BACKLOG_QUOTE_REFUSAL, BACKLOG_REFUSAL } from './taskPatchGates';
import { parseBody, WAITING_ON_UNITY, BLOCKED_STATUS_REFUSAL, badField, planStepDone, planDesignRows, designTestsError } from './taskPatchFields';
import { BossNote, BOSS_NOTES_KEEP, withAppends } from './taskPatchAppends';
import { planWithdrawAsk } from './withdrawAsk';
import { NO_POOL_WORKERS_REFUSAL, switchedOffRefusal, checkPoolEdit, endMergeAsk, endHarnessHeadAsks, dismissMootMergeAsk, planPark, assigneeDropRefusal, filesBetweenCommits } from './taskPatchPool';

export { mediaPathInProse } from './taskPatchFields';
export { joinNote, TASK_ACTS, APPROVAL_ANSWER, TASK_STATUSES, isTaskAct, BOSS_PATCH_FIELDS } from './taskPatchShared';
export type { TaskAct, TaskPlan, TaskMessageInput, BranchHeadRead } from './taskPatchShared';
export { reviewVerdictsCloseError, sentBackWorkHead, limeYesOnCard, closeFieldsReason, autoCloseVerdict, derivedCoverage, netHigherVerdict, netHigherApproved, tokenApprovalAskOpen, BACKLOG_PROPOSAL_REFUSAL } from './taskPatchGates';
export type { AutoCloseCtx, AutoCloseVerdict } from './taskPatchGates';
export { TESTS_READY_THEN, isQAAnswers } from './taskPatchFields';
export { BOSS_NOTES_KEEP } from './taskPatchAppends';
export type { BossNote } from './taskPatchAppends';
export { switchedOffRefusal, normalizePoolEdit, checkPoolEdit, endMergeAsk, endHarnessHeadAsks, passedTests, notCatchingBugReason, redOnBaseReopen, testFixConfirmed } from './taskPatchPool';
export type { PoolEditSources, PoolOwnerCheck, RedOnBaseReopen } from './taskPatchPool';

export function planTaskMessage(m: TaskMessageInput): TaskPlan {
  const derivedThen = testsReadyThen(m.senderRole);
  let b = parseBody(m.body);
  if (!b) return { ok: false, reason: 'body must be a JSON object' };
  let id = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : undefined;
  // Harness writes pass isBoss too; the Dispatcher's asks are refused before this (bossLane).
  const bossWrote = m.isBoss && m.sender !== 'harness';
  if (m.act === 'task-create' && !m.isBoss) return { ok: false, id, reason: 'only the Boss creates cards; ask the Boss for one' };
  // Card 2053: a bare number or a wrong-timestamp id names the one card with that suffix; dependsOn and related too.
  const refIds = m.tasks.filter(isRaw).map((c) => c.id).filter((x): x is string => typeof x === 'string');
  if (m.act !== 'task-create' && id) {
    const r = resolveCardRef(id, refIds);
    if (r.kind === 'ambiguous') return { ok: false, id, reason: ambiguousCardRefReason(id, r) };
    if (r.kind === 'resolved') { id = r.id; b = { ...b, id: r.id }; }
  }
  for (const field of ['dependsOn', 'related'] as const) {
    const list = b[field];
    if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) continue;
    const r = resolveCardRefList(list as string[], refIds);
    if (!r.ok) return { ok: false, id, reason: r.reason };
    b = { ...b, [field]: r.refs };
  }
  // A task-create's fromProposal is the create_card field, already checked (an old backlog proposal is refused); it never shelves: only backlogQuote below does.
  if (m.act === 'task-create' && 'fromProposal' in b) {
    if (typeof b.fromProposal !== 'string' || !b.fromProposal.trim()) return { ok: false, id, reason: 'fromProposal must name a card proposal file' };
    b = { ...b };
    delete b.fromProposal;
  }
  // The Boss sets next when Lime asks for it; a worker and the harness never do.
  if (isNextPriority(b.priority) && !(m.isBoss && m.sender !== 'harness')) return { ok: false, id, reason: NEXT_PRIORITY_REFUSAL };
  if (!m.isBoss && (b.effort !== undefined || (Array.isArray(b.steps) && b.steps.some((s) => isRaw(s) && s.effort !== undefined)))) {
    return { ok: false, id, reason: 'only the Boss and Lime set effort, on a card or a step' };
  }
  if (!m.isBoss && (b.humanQAAppend as { configChange?: unknown } | undefined)?.configChange !== undefined) return { ok: false, id, reason: 'only the Boss puts a config change on a card' };
  const allowed = m.act === 'task-create' ? BOSS_CREATE : m.isBoss ? BOSS_PATCH : WORKER_PATCH;
  const extra = Object.keys(b).filter((k) => !allowed.has(k));
  if (extra.length) return { ok: false, id, reason: `field${extra.length > 1 ? 's' : ''} not allowed: ${extra.join(', ')} (allowed: ${[...allowed].join(', ')})` };
  // Card 2286: waitUntil is the Boss's short form of a date park. On a patch it becomes waitingOn {kind:'date'}
  // (null lifts it); on a create the card is born holding that date wait.
  let createWait: Raw | undefined;
  if ('waitUntil' in b) {
    const { waitUntil, ...others } = b;
    if (waitUntil !== null && typeof waitUntil !== 'string') return { ok: false, id, reason: 'waitUntil must be an ISO time with a zone, or null to lift the park' };
    if (b.waitingOn !== undefined) return { ok: false, id, reason: 'send waitUntil or waitingOn, not both' };
    b = others;
    if (m.act === 'task-create') {
      if (waitUntil !== null) {
        if (b.supersededBy !== undefined || b.status === 'done') return { ok: false, id, reason: 'waitUntil cannot park a card that is created done (status done or supersededBy): a done card waits on nothing' };
        const wait = planWorkerWait({ kind: 'date', until: waitUntil }, id ?? '', m.tasks, m.now);
        if (typeof wait === 'string') return { ok: false, id, reason: wait };
        createWait = wait as unknown as Raw;
      }
    } else {
      b = { ...b, waitingOn: waitUntil === null ? null : { kind: 'date', until: waitUntil } };
    }
  }
  // limeApproval is inexpressible as input: the harness writes it when Lime approves the ask. Every sender's
  // tokens loses it; the card's own recorded approval is kept while the net is unchanged.
  if (isRaw(b.tokens)) {
    const onCard = m.tasks.filter(isRaw).find((c) => c.id === id);
    let tokens = keepApproval(b.tokens, onCard?.tokens);
    // A Yes Lime already gave to a yes_no ask on this card (asked before the tokensAsk flag) approves a net higher close.
    const yes = m.isBoss && onCard ? limeYesOnCard(onCard) : undefined;
    if (yes && tokensNetHigher(tokens) && !tokensHasApproval(tokens) && !tokensError(tokens)) {
      tokens = { ...(tokens as Raw), limeApproval: yes };
      // The same write ends the net-higher hold, so the close is not refused for an approval Lime gave (card 2181).
      if (onCard?.netHigherHeld === true && onCard.approvalRequired === true && b.approvalRequired === undefined) b = { ...b, approvalRequired: false };
    }
    b = { ...b, tokens };
  }
  const allowBlocked = m.act === 'task-patch' && !m.isBoss && b.status === 'blocked' && !!id && !!m.unityInFlight?.(m.sender, id);
  if (m.act === 'task-patch' && !m.isBoss && b.status === 'blocked' && !allowBlocked) return { ok: false, id, reason: BLOCKED_STATUS_REFUSAL };
  const bad = badField(b, allowBlocked);
  if (bad) return { ok: false, id, reason: bad };
  // A blind card starts with no findings: a patch that sets blind true must leave no findings block on the brief.
  if (b.blind === true) {
    const briefNow = typeof b.brief === 'string' ? b.brief : m.tasks.filter(isRaw).find((c) => c.id === id)?.brief;
    if (typeof briefNow === 'string' && briefNow.includes(EXPLORATION_MARKER)) return { ok: false, id, reason: `card ${id}: blind true needs a brief with no exploration findings; send the brief without them (brief replaces the whole field)` };
  }
  // The harness's own asks are about merges and pushes; the names they quote are not applications.
  const untracked = m.sender === 'harness' || m.sender === 'human' ? null : cardEditOpportunityError(b, m.findOpportunity);
  if (untracked) return { ok: false, id, reason: untracked };
  if (b.effort !== undefined && m.sender !== 'harness' && m.sender !== 'human' && !text(b.effortReason)) {
    return { ok: false, id, reason: 'setting effort requires effortReason: say why in a few words' };
  }
  // The harness and Lime get no refusal they could act on, so only an agent's question is checked.
  const unnamed = m.sender === 'harness' || m.sender === 'human' || !isRaw(b.humanQAAppend) ? null : undefinedSubjectError(b.humanQAAppend.q);
  if (unnamed) return { ok: false, id, reason: `humanQAAppend: ${unnamed}` };
  if (b.engine !== undefined && b.engine !== null && m.sender !== 'harness' && m.sender !== 'human' && !text(b.engineQuote)) {
    return { ok: false, id, reason: 'setting engine requires engineQuote: quote Lime\'s own words requesting that model' };
  }
  if (text(b.backloggedAt) && m.sender !== 'harness' && m.sender !== 'human') {
    const target = m.act === 'task-create' ? undefined : m.tasks.filter(isRaw).find((c) => c.id === id);
    if (!target || !limeAnswerQuoted(target, b.backlogQuote)) return { ok: false, id, reason: BACKLOG_QUOTE_REFUSAL };
  }
  if (b.testsReady === null && !m.isBoss) return { ok: false, id, reason: 'only the Boss clears testsReady' };
  const fields = Object.keys(b).filter((k) => k !== 'id');
  const cards = m.tasks.filter(isRaw);

  if (m.act === 'task-create') {
    if (m.closingTime && text(b.assignee)) return { ok: false, id, reason: CLOSING_REFUSAL };
    if (!text(b.title)) return { ok: false, id, reason: 'a new card needs a title' };
    const artKindErr = artCodeKindError({ project: b.project, title: b.title, description: b.description, kind: b.kind, kindReason: b.kindReason, steps: b.steps });
    if (artKindErr) return { ok: false, id, reason: artKindErr };
    const artHintErr = artKindHintError(b);
    if (artHintErr) return { ok: false, id, reason: artHintErr };
    const artDiffErr = artDifficultyError({ ...b, difficulty: b.difficulty });
    if (artDiffErr) return { ok: false, id, reason: artDiffErr };
    const newId = id ?? `task-${m.now.replace(/[^0-9]/g, '').slice(0, 14)}-${cards.length + 1}`;
    if (cards.some((c) => c.id === newId)) return { ok: false, id: newId, reason: `card ${newId} already exists; send task-patch to change it` };
    const relationErr = cardRelationError(cards, newId, b.related, b.supersededBy);
    if (relationErr) return { ok: false, id: newId, reason: relationErr };
    if (b.dependsOn !== undefined) {
      const depVal = validateDependencies(newId, b.dependsOn as string[], cards as TaskLike[]);
      if (!depVal.valid) return { ok: false, id: newId, reason: depVal.reason ?? 'invalid dependencies' };
    }
    const barErr = m.sender === 'harness' || m.sender === 'human' ? harmShapeError(b) : campCardBarError(b);
    if (barErr) return { ok: false, id: newId, reason: barErr };
    const rest = withAppends({}, b, m.now, m.sender, undefined, undefined, undefined, undefined, bossWrote) as Raw;
    const card: Raw = { id: newId, status: 'todo', dependsOn: [], createdAt: m.now, ...rest };
    if (createWait) Object.assign(card, { workerWait: createWait, ...(card.status === 'doing' ? { status: 'todo' } : {}) });
    if (card.status === 'doing' && isBacklogged(card)) card.status = 'todo';
    if (isArtCard(card) && card.difficulty !== 'hard') card.difficulty = 'hard';
    let difficultyRaised: DifficultyRaised | undefined;
    if (claudeConfigHardCard(card.fence) && card.difficulty !== 'hard') {
      difficultyRaised = { from: typeof card.difficulty === 'string' ? card.difficulty : null, to: 'hard' };
      card.difficultyHistory = [...(Array.isArray(card.difficultyHistory) ? card.difficultyHistory : []), claudeConfigRaiseEntry(card.difficulty, m.sender, m.now)];
      card.difficulty = 'hard';
    }
    // Open humanQA derives blocked via computeWaitingOn; no stored status change needed.
    if (b.supersededBy !== undefined) Object.assign(card, { status: 'done', merge: false });
    const assignmentError = checkPoolEdit({}, card, m, m.isBoss);
    if (assignmentError) return { ok: false, id: newId, reason: assignmentError };
    const dropped = m.isBoss ? assigneeDropRefusal(undefined, card, b, m, newId) : null;
    if (dropped) return { ok: false, id: newId, reason: dropped };
    if (typeof card.assignee === 'string' && card.assignee && m.agentOff?.(card.assignee)) return { ok: false, id: newId, reason: switchedOffRefusal(card.assignee) };
    if (card.assignment === 'pool' && card.status === 'todo' && m.poolWorkers === 0) return { ok: false, id: newId, reason: NO_POOL_WORKERS_REFUSAL };
    if (card.status === 'done' && card.merge !== false && card.project === 'PokeCamp') {
      const tokensErr = tokensCloseError(newId, card, b);
      if (tokensErr) return { ok: false, id: newId, reason: tokensErr };
    }
    if (card.status === 'done' && card.merge !== false && m.sender !== 'harness') {
      const fixErr = fixCloseError(newId, card, b, m.fileExists ?? fileOnDisk);
      if (fixErr) return { ok: false, id: newId, reason: fixErr.reason };
    }
    if (card.status === 'doing') {
      const startCheck = canStartTask(card as TaskLike, cards as TaskLike[]);
      if (!startCheck.ok) return { ok: false, id: newId, reason: startCheck.reason ?? 'dependencies are not done' };
    }
    const engineErr = m.cardEngineBlock ? cardEngineRefusal(newId, card, m.cardEngineBlock) : undefined;
    if (engineErr) return { ok: false, id: newId, reason: engineErr };
    return { ok: true, kind: 'create', id: newId, card, fields, ...(difficultyRaised ? { difficultyRaised } : {}) };
  }

  if (!id) return { ok: false, reason: 'body needs the card "id"' };
  if (('visualVerdict' in b || 'visualVerdicts' in b || 'blindHeard' in b) && m.sender !== 'harness') return { ok: false, id, reason: 'visualVerdict, visualVerdicts and blindHeard are harness-owned; Snivy records them via the visual_verdict tool' };
  if ('gateLookOwed' in b && m.sender !== 'harness') return { ok: false, id, reason: 'gateLookOwed is harness-owned: it frees a look capture' };
  if (!fields.length) return { ok: false, id, reason: 'nothing to change' };
  const stored = cards.find((c) => c.id === id);
  if (!stored) return { ok: false, id, reason: `no card ${id}` };
  // A worker takes back a card it parked that nobody holds; a park still open releases it again in the same write.
  const takesBack = !m.isBoss && ownParkedCard(stored, m.sender, Date.parse(m.now));
  const card = takesBack ? { ...stored, assignee: m.sender } : stored;
  // A held done's worker may still send the piece it waits for, though the card has lost its assignee.
  if (!m.isBoss && card.assignee !== m.sender && !mayPatchHeldPiece(m.heldDoneOn?.(id), m.sender, card.assignee, fields) && !confirmsReleasedHold(card, m.sender, fields)) return { ok: false, id, reason: `card ${id} is not assigned to you` };
  // Card 827: the Boss accepts the commits whose game-writing load could not be read; the sweep re-drives the done.
  if ('writingLoadAccept' in b) {
    if (b.writingLoadAccept !== true) return { ok: false, id, reason: 'writingLoadAccept must be true' };
    const hold = card.writingLoadHold as { keys: string[]; done?: unknown } | undefined;
    const acc = applyLoadAccept({ hold, accepted: Array.isArray(card.writingLoadAccepted) ? card.writingLoadAccepted as string[] : [] }, m.isBoss && m.sender !== 'harness' ? 'boss' : 'worker');
    if (!acc.ok) return { ok: false, id, reason: acc.reason ?? 'writingLoadAccept refused' };
    b = { ...b, writingLoadAccepted: acc.accepted, writingLoadHold: undefined, ...(hold?.done ? { playerTextRedrive: hold.done } : {}) };
    delete b.writingLoadAccept;
  }
  // Card 827: the Boss's keep or cut on held wording; the sweep acts on it.
  if ('playerTextAnswer' in b) {
    if (b.playerTextAnswer !== 'keep' && b.playerTextAnswer !== 'cut') return { ok: false, id, reason: 'playerTextAnswer must be "keep" or "cut"' };
    if (!m.isBoss || m.sender === 'harness') return { ok: false, id, reason: 'only the Boss gives playerTextAnswer' };
    // A keep also clears a blocking finding: it approves the wording that finding names.
    const flagged = b.playerTextAnswer === 'keep' ? card.playerTextFlagged as string[] | undefined : undefined;
    if (!card.playerTextHold && !flagged?.length) return { ok: false, id, reason: `no wording is held on ${id}` };
    if (card.playerTextHold) b = { ...b, playerTextHold: { ...(card.playerTextHold as object), answer: b.playerTextAnswer } };
    if (flagged?.length) b = { ...b, playerTextApproved: [...new Set([...((card.playerTextApproved as string[] | undefined) ?? []), ...flagged])], playerTextFlagged: undefined };
    delete b.playerTextAnswer;
  }
  if (b.reviewPassed !== undefined && b.reviewPassed !== null) {
    const badReview = validateReviewPassed(b.reviewPassed, cardSteps({ ...card, ...b }));
    if (badReview) return { ok: false, id, reason: badReview };
    // Card 5567: the review covers the step the card is on now, so a later step is never closed on it.
    b = { ...b, reviewPassed: { ...(b.reviewPassed as object), step: currentStep({ ...card, ...b } as StepsCard).number } };
  }
  const relationErr = cardRelationError(cards, id, b.related, b.supersededBy);
  if (relationErr) return { ok: false, id, reason: relationErr };
  if (card.supersededBy && (b.humanQAAppend !== undefined ||
    (b.supersededBy === undefined && ((b.status !== undefined && b.status !== 'done') || b.merge === true)))) {
    return { ok: false, id, reason: `card ${id} was superseded by ${card.supersededBy}` };
  }
  if (b.supersededBy !== undefined) b = { ...b, status: 'done', merge: false };
  if (!m.isBoss && b.status === 'done') return { ok: false, id, reason: DONE_REFUSAL };
  if (!m.isBoss && card.status === 'done' && b.status !== undefined) return { ok: false, id, reason: CLOSED_REFUSAL(id) };
  if (m.closingTime) {
    const reassigns = b.assignee !== undefined && b.assignee !== card.assignee;
    const reopens = (b.status === 'todo' || b.status === 'doing') && b.status !== card.status;
    if (reassigns || reopens) return { ok: false, id, reason: CLOSING_REFUSAL };
  }
  if (b.status === 'done' && card.status !== 'done') {
    if (m.sender !== 'harness') {
      const sd = openSuiteDecline(card, b, m.branchHead);
      if (sd?.kind === 'declined') return { ok: false, id, reason: sd.failing.length || !sd.reason ? SUITE_DECLINE_REFUSAL(id, sd.failing, sd.head) : GATE_REBASE_REFUSAL(id, sd.head, sd.reason) };
      if (sd?.kind === 'unreadable') return { ok: false, id, reason: SUITE_DECLINE_UNREADABLE_REFUSAL(id, sd.branch, sd.head) };
      const open = uncoveredRefusal(card, b, cards);
      if (open) return { ok: false, id, reason: open };
    }
    if ((b.project ?? card.project) === 'PokeCamp' && b.merge !== false && card.merge !== false) {
      const tokensErr = tokensCloseError(id, card, b);
      if (tokensErr) return { ok: false, id, reason: tokensErr };
    }
    if (m.sender !== 'harness') {
      const rv = reviewVerdictsCloseError(card, b, cards, m.reviewFindingIds?.(card) ?? [], m.reviewerId, m.archivedCard ?? (() => false));
      if (rv) return { ok: false, id, reason: rv };
    }
    if (m.sender !== 'harness' && b.merge !== false && card.merge !== false) {
      const fixErr = fixCloseError(id, card, b, m.fileExists ?? fileOnDisk);
      if (fixErr) return { ok: false, id, reason: fixErr.reason };
      const shotErr = screenshotCloseError(id, card, b, m.branchFiles ?? branchChangedFiles);
      if (shotErr) return { ok: false, id, reason: shotErr };
    }
  }
  const reopening = b.status === 'todo' || b.status === 'doing';
  const shelving = text(b.backloggedAt);
  if (reopening && (shelving || (isBacklogged(card) && b.backloggedAt !== null))) {
    return { ok: false, id, reason: BACKLOG_REFUSAL };
  }
  if (b.dependsOn !== undefined) {
    const depVal = validateDependencies(id, b.dependsOn as string[], cards as TaskLike[]);
    if (!depVal.valid) return { ok: false, id, reason: depVal.reason ?? 'invalid dependencies' };
  }
  // Only a requested start is checked: dependsOn alone on a doing card adds a wait, and the card derives blocked (card deponly).
  if (b.status === 'doing') {
    const effectiveDeps = b.dependsOn !== undefined ? (b.dependsOn as string[]) : (Array.isArray(card.dependsOn) ? (card.dependsOn as string[]) : []);
    const candidateTask = { ...card, dependsOn: effectiveDeps };
    const startCheck = canStartTask(candidateTask as TaskLike, cards as TaskLike[]);
    if (!startCheck.ok) return { ok: false, id, reason: startCheck.reason ?? 'dependencies are not done' };
  }
  if (b.kind !== undefined || b.title !== undefined || b.description !== undefined || b.project !== undefined) {
    const artKindErr = artCodeKindError({
      project: b.project !== undefined ? b.project : card.project,
      title: b.title !== undefined ? b.title : card.title,
      description: b.description !== undefined ? b.description : card.description,
      kind: b.kind !== undefined ? b.kind : card.kind,
      kindReason: b.kindReason !== undefined ? b.kindReason : card.kindReason,
      steps: b.steps !== undefined ? b.steps : card.steps
    });
    if (artKindErr) return { ok: false, id, reason: artKindErr };
  }
  const merged = { ...card, ...Object.fromEntries(Object.entries(b).filter(([k]) => ['kind', 'kindReason', 'steps', 'project', 'title', 'description', 'difficulty'].includes(k))) };
  const artDiffErr = isArtCard(merged) ? artDifficultyError({ kind: 'splat', difficulty: b.difficulty, steps: b.steps }) : undefined; // only what this patch sends: stored low values are normalised, not refused
  if (artDiffErr) return { ok: false, id, reason: artDiffErr };
  const cfgCard = claudeConfigHardCard(b.fence !== undefined ? b.fence : card.fence); // the effective fence: a patch that replaces a ~/.claude fence leaves the card non-config
  let fullHead: string | undefined;
  if (isRaw(b.testsReady)) {
    const t = b.testsReady as { branch: string; worktree: string; head: string };
    fullHead = (m.headOnBranch ?? headOnBranch)(t.worktree, t.branch, t.head) ?? undefined;
    if (!fullHead) return { ok: false, id, reason: `testsReady head ${t.head} is not a commit on ${t.branch} in ${t.worktree}; commit the failing tests first, then send the signal` };
    if (isArtCard(merged) && currentStep(card).tests) {
      let changed: string[];
      try { changed = (m.branchFiles ?? branchChangedFiles)(t.worktree, t.branch, fullHead); } catch (e) {
        return { ok: false, id, reason: `testsReady refused: the harness cannot read the diff of ${t.branch} to check it for art in the tests step (${(e as Error).message}). Check the worktree, then send it again.` };
      }
      const art = artOutputFiles(changed);
      if (art.length) return { ok: false, id, reason: `testsReady refused: art goes in the art step. The diff adds or changes art outputs in the tests step of an art card: ${art.slice(0, 5).join(', ')}${art.length > 5 ? ` and ${art.length - 5} more` : ''}. Commit only the failing tests now; make the art in the art step.` };
    }
  }
  if (!m.isBoss && isRaw(b.testsReady) && fullHead) {
    const e = designTestsError(card, b.testsReady as { branch: string; worktree: string; head: string }, fullHead, m.testTitlesAt ?? branchTestTitles);
    if (e) return { ok: false, id, reason: e };
  }
  const checkpoint = card.testsCheckpoint as { state?: string; head?: string } | undefined;
  if (isRaw(b.testsReady) && fullHead && checkpoint?.state === 'done' && checkpoint.head && fullHead !== checkpoint.head) {
    // Past the checkpoint a re-declare may add test commits but not implementation: one that brings non-test files past the checkpoint head (or cannot be read) keeps the checkpoint head, so the judge still sees the implementation.
    const t = b.testsReady as { worktree: string };
    let extra: string[] | undefined;
    try { extra = (m.filesBetween ?? filesBetweenCommits)(t.worktree, checkpoint.head, fullHead); } catch { extra = undefined; }
    if (!extra || !onlyTestFiles(extra)) fullHead = checkpoint.head;
  }
  const stepDone = b.stepDone !== undefined ? planStepDone(card, b, m.sender, m.now, m.isBoss && m.sender !== 'harness') : undefined;
  if (typeof stepDone === 'string') return { ok: false, id, reason: stepDone };
  const designRows = b.designRows !== undefined ? planDesignRows(card, b.designRows, m.now) : undefined;
  if (typeof designRows === 'string') return { ok: false, id, reason: designRows };
  if (b.tokens !== undefined) { const e = tokensError(b.tokens); if (e) return { ok: false, id, reason: e }; }
  const settleReason = isRaw(b.owedQuestionSettled) && typeof b.owedQuestionSettled.reason === 'string' ? b.owedQuestionSettled.reason.trim() : '';
  if (b.owedQuestionSettled !== undefined && !settleReason) return { ok: false, id, reason: OWED_SETTLED_SHAPE };
  if (settleReason && !isRaw(card.owedQuestion)) return { ok: false, id, reason: `card ${id} owes Lime no question` };
  if (b.reviewVerdicts !== undefined) { const e = reviewVerdictsError(b.reviewVerdicts, [], () => true); if (e) return { ok: false, id, reason: e }; }
  if (b.coverage !== undefined) { const e = coverageError(b.coverage, ...stepsFor(cardSteps(withPatchSteps(card, b))), followUpError(cards, id)); if (e) return { ok: false, id, reason: e }; }
  const patch = withAppends(card, b, m.now, m.sender, fullHead, m.escalationTarget, derivedThen, m.doneAutoBlock === true, bossWrote);
  if (typeof patch === 'string') return { ok: false, id, reason: patch };
  if (b.withdrawAsk !== undefined) {
    const refused = planWithdrawAsk(card, b, m.sender, m.isBoss, m.now, patch, cards as TaskLike[]);
    if (refused) return { ok: false, id, reason: refused };
  }
  // Card 4946: the assignee confirms the recorded rules the merge gate held the card on.
  delete patch.ruleCheck;
  if (b.ruleCheck !== undefined) {
    const checks = planRuleCheck(card, b.ruleCheck, b.notesAppend);
    if (typeof checks === 'string') return { ok: false, id, reason: checks };
    patch.ruleChecks = checks;
  }
  // Card 930: a new symptom check is unproven until the harness reads it against the branch head again.
  if (b.symptomCheck !== undefined && card.symptomCheckVerified !== undefined) patch.symptomCheckVerified = undefined;
  if (patch.sendBacks !== undefined) {
    // Card 2450: the head sent back, so a done at it (or before it) is refused rather than merged again.
    // A send-back that finds no head still replaces a recorded noCodeChange: this one asks for a code change.
    const prior = card.sentBackHead as { head?: string; noCodeChange?: boolean } | undefined;
    const rejected = sentBackWorkHead(card, m.worktreeHead) ?? (card.review as { head?: string } | undefined)?.head ?? lastMergedHead(card) ?? (prior?.noCodeChange ? prior.head : undefined);
    if (rejected) patch.sentBackHead = { head: rejected, at: m.now, by: m.sender };
  }
  // A worker the Boss or Dispatcher names takes the card off its review wait: a stamp left on releases the name in this same write.
  const takesOffReview = m.isBoss && m.sender !== 'harness' && card.kind !== 'review' && b.status !== 'done' && !!text(b.assignee) && b.assignee !== card.assignee
    && card.review !== undefined;
  if (takesOffReview) patch.review = undefined;
  // A status change would drop Lime's hold past the approval check and leave accepted work that nothing merges.
  const held = card.bossTriage as { reason?: unknown; waitingOn?: unknown } | undefined;
  if (m.isBoss && m.sender !== 'harness' && (b.status === 'todo' || b.status === 'doing') && card.reviewPassed && held && holdWaiter(held) === 'lime') {
    return { ok: false, id, reason: `${id} has accepted work held for Lime: send triageResolved without status (it merges once Lime's approval covers it), or send it back with rework.` };
  }
  if (m.isBoss && (b.status === 'todo' || b.status === 'doing')) {
    if (card.review !== undefined) patch.review = undefined;
    if (card.verifying !== undefined) patch.verifying = undefined;
    if (card.bossTriage !== undefined) patch.bossTriage = undefined;
    if (card.askHold !== undefined) patch.askHold = undefined;
    const declined = card.queueDecline as { count?: unknown } | undefined;
    if (typeof declined?.count === 'number') patch.declineCapBase = declined.count;
    // Card 3390: a send-back ends every Boss wait, the merge ask included; one left would flip the card back to todo.
    // Card 642: and the old head's harness asks, first, so the merge ask gets supersededBy and the note, not dismissedAt alone.
    endHarnessHeadAsks(card, patch, m.now, m.sender !== 'harness');
    if (b.approveAction === undefined) endMergeAsk(card, patch, m.now);
  }
  // Only the Boss's own notesAppend is Boss-authored; harness bookkeeping lines never are.
  if (m.isBoss && m.sender !== 'harness' && typeof b.notesAppend === 'string' && b.notesAppend.trim()) {
    const prior = Array.isArray(card.bossNotes) ? (card.bossNotes as BossNote[]) : [];
    patch.bossNotes = [...prior, { at: m.now, text: b.notesAppend.trim() }].slice(-BOSS_NOTES_KEEP);
  }
  // The question stays on the card, marked: deleting it would let a replayed done record it again.
  if (settleReason) {
    delete patch.owedQuestionSettled;
    patch.owedQuestion = { ...(card.owedQuestion as Raw), settled: { reason: settleReason, at: m.now, by: m.sender } };
    patch.notes = joinNote(patch.notes ?? card.notes, `owed question settled by ${m.sender}: ${settleReason}`);
  }
  if (!m.isBoss && typeof b.notesAppend === 'string' && PENDING_GATE_RE.test(b.notesAppend)) {
    patch.pendingGate = { at: m.now, by: m.sender, note: b.notesAppend.trim(), round: gateRound(card) } satisfies PendingGate;
  }
  // Card 519: the Decider's ruling (a note, a brief line or triageResolved) ends the hold; a new send-back or decline writes a fresh one.
  // Pichu's notes are routing, not rulings; a hold on Lime is not the Boss's to clear; a hold this patch set stays.
  const ruled = m.sender === m.bossId && (b.triageResolved === true || [b.notesAppend, b.briefAppend].some((v) => typeof v === 'string' && v.trim() !== ''));
  const hold = card.bossTriage as { reason?: unknown; waitingOn?: unknown } | undefined;
  // A wording keep lifts its own hold, in the sweep, with the review that waits on it.
  const keeps = (b.playerTextHold as { answer?: unknown } | undefined)?.answer === 'keep' && String(hold?.reason ?? '').includes(PLAYER_TEXT_HOLD_SUBJECT);
  if (ruled && !keeps && hold && holdWaiter(hold) === 'boss' && !('bossTriage' in patch)) patch.bossTriage = undefined;
  // A hold on Lime is lifted only by an approval of Lime's that covers the work; asking to drop any other is refused, never ignored.
  if (m.sender === m.bossId && b.triageResolved === true && hold && holdWaiter(hold) === 'lime' && !('bossTriage' in patch)) {
    const work = (merged.reviewPassed ?? merged.limeApproval) as { repo?: string; target?: string; branch?: string } | undefined;
    // Asks are judged as they stand after this patch, which may have withdrawn one.
    const asked = { ...merged, humanQA: patch.humanQA ?? card.humanQA } as Record<string, unknown>;
    const of = { repo: work?.repo, target: work?.target, branch: work?.branch };
    const accepted = !!card.reviewPassed;
    const answered = approvalAnswersHold(asked, of, accepted);
    if (!answered) {
      const question = questionStillHolding(asked, of, accepted);
      return { ok: false, id, reason: question
        ? `${id}: triageResolved lifts nothing here. Lime's approval covers the work, but the card still waits on Lime's open question "${question}". Do not ask for the merge again; that question ends with Lime's answer, or with withdrawAsk if you wrote it.`
        : `${id}: triageResolved lifts nothing here. The hold waits on Lime and no approval of Lime's covers the work, so only Lime's answer ends it: use ask_lime with an on_approve merge action.` };
    }
    Object.assign(patch, answered, { bossTriage: undefined });
    // withdrawAsk may have queued the card; accepted work goes to its merge, not back to a worker.
    if (accepted && b.status === undefined) delete patch.status;
    // Unaccepted work with no ask left has nothing to wait on Lime for; a review wait left on it is never claimed.
    const review = card.review as { by?: string } | undefined;
    if (!accepted && review?.by === 'lime' && !hasOpenHumanQA(asked)) patch.review = undefined;
  }
  if (isArtCard(merged) && (b.difficulty ?? card.difficulty) !== 'hard') patch.difficulty = 'hard';
  let difficultyRaised: DifficultyRaised | undefined;
  if (cfgCard && (b.difficulty ?? card.difficulty) !== 'hard') {
    const sent = b.difficulty ?? card.difficulty;
    difficultyRaised = { from: typeof sent === 'string' ? sent : null, to: 'hard' };
    // The explicit-difficulty history entry (if any) already ran in withAppends; the raise to hard replaces its target, so rebuild from the stored history.
    if (card.difficulty === 'hard') { delete patch.difficultyHistory; delete patch.escalation; } // already hard: the refused lowering changes nothing stored
    else {
      const history = Array.isArray(card.difficultyHistory) ? card.difficultyHistory : [];
      patch.difficultyHistory = [...history, claudeConfigRaiseEntry(card.difficulty, m.sender, m.now)];
      if (card.escalation) patch.escalation = null;
    }
    patch.difficulty = 'hard';
  }
  if (stepDone) Object.assign(patch, stepDone);
  if (designRows) Object.assign(patch, designRows);
  if (m.isBoss && b.status === 'done' && card.status !== 'done') dismissMootMergeAsk(card, patch, m);
  // A closed card waits on nothing; a park left on it would read as a live wait edge.
  if (b.status === 'done' && card.status !== 'done' && card.workerWait !== undefined) patch.workerWait = undefined;
  // A Boss-set approvalRequired owns the hold from then on: a shrinking done no longer lifts it (card stickyappr).
  if (m.isBoss && m.sender !== 'harness' && b.approvalRequired === true && card.netHigherHeld === true) patch.netHigherHeld = undefined;
  if (!m.isBoss && (b.project ?? card.project) === 'PokeCamp' && card.approvalRequired !== true && !netHigherApproved(card)
    && netHigherVerdict(b.tokens)) {
    patch.approvalRequired = true;
    patch.netHigherHeld = true;
  }
  // The hold follows the card's current tokens.net: a later net same or lower clears the hold the harness set for a
  // net-higher verdict. A hold Lime already answered (approvalRequired false) or one set another way is left alone,
  // and so is the hold while an ask made for the token approval is still open (Lime has not answered it).
  if (!m.isBoss && b.tokens !== undefined && card.approvalRequired === true && card.netHigherHeld === true && !netHigherVerdict(b.tokens)
    && !tokenApprovalAskOpen(card)) {
    patch.approvalRequired = undefined;
    patch.netHigherHeld = undefined;
  }
  if (!m.isBoss && m.doneAutoBlock === true) {
    const finalBrief = patch.brief !== undefined ? patch.brief : card.brief;
    const hasBrief = typeof finalBrief === 'string' && finalBrief.trim().length > 0;
    if (!hasBrief) return { ok: false, id, reason: BRIEF_REFUSAL };
    const dirty = m.dirtyFiles?.(card) ?? [];
    if (dirty.length) return { ok: false, id, reason: DIRTY_REFUSAL(dirty) };
  }
  // Tests handed to another implementer leave this worktree for good: nothing may stay uncommitted.
  if (!m.isBoss && isRaw(b.testsReady) && derivedThen !== 'implement') {
    const dirty = m.dirtyFiles?.(card) ?? [];
    if (dirty.length) return { ok: false, id, reason: DIRTY_REFUSAL(dirty) };
  }
  if (b.waitingOn === WAITING_ON_UNITY && (m.isBoss || card.status === 'done' || !m.unityInFlight?.(m.sender, id))) {
    return { ok: false, id, reason: 'waitingOn "unity" needs a Unity run of yours in flight on an open card' };
  }
  if (b.waitingOn === WAITING_ON_UNITY && b.status !== undefined && b.status !== 'blocked') {
    return { ok: false, id, reason: `waitingOn "unity" parks a doing card: drop status "${String(b.status)}" from the patch` };
  }
  const park = planPark(card, b, m, id, patch);
  if (typeof park === 'string') return { ok: false, id, reason: park };
  Object.assign(patch, park);
  const dateParkReleased = b.waitingOn === undefined && 'workerWait' in park && park.workerWait === undefined ? workerWaitOf(card) : null;
  if (!m.isBoss && card.status !== 'done' && m.unityInFlight?.(m.sender, id)) {
    if (b.status === 'blocked' || b.waitingOn === WAITING_ON_UNITY) {
      delete patch.status;
      patch.unityBroker = { at: m.now };
    }
  }
  // Shelving sets backloggedAt, which derives blocked via computeWaitingOn.
  // A doing card cannot stay doing while parked: move it out of doing to todo.
  if (shelving && card.status === 'doing' && patch.status === undefined) {
    patch.status = 'todo';
  }
  if (m.closingTime && patch.status === 'blocked' && (card.status === 'todo' || card.status === 'doing') && card.parkedFrom === undefined) {
    patch.parkedFrom = card.status;
    patch.parkedAt = m.now;
  } else if (!m.closingTime && patch.status !== undefined && card.parkedFrom !== undefined) {
    patch.parkedFrom = undefined;
    patch.parkedAt = undefined;
  }
  // Refuse only an edit that puts a card INTO the pool queue; a metadata edit, or a named reassignment that
  // normalizePoolEdit turns manual, leaves the card alone. Both are judged on what the patch makes of the card.
  const reassignsPoolCard = card.assignment === 'pool' && patch.assignment === undefined && text(patch.assignee) && patch.assignee !== card.assignee;
  const resultingPool = !reassignsPoolCard && (patch.assignment ?? card.assignment) === 'pool';
  const entersPoolQueue = (b.assignment === 'pool' && card.assignment !== 'pool') || (patch.status === 'todo' && card.status !== 'todo' && !shelving);
  if (m.isBoss && entersPoolQueue && resultingPool && m.poolWorkers === 0) {
    return { ok: false, id, reason: NO_POOL_WORKERS_REFUSAL };
  }
  const workers = m.spawnedWorkers ?? [];
  if (typeof b.assignee === 'string' && b.assignee && b.assignee !== card.assignee && m.agentOff?.(b.assignee)) {
    return { ok: false, id, reason: switchedOffRefusal(b.assignee) };
  }
  if (typeof b.assignee === 'string' && b.assignee && b.assignee !== card.assignee) {
    const why = singleCardAssignmentRefusal(id, b.assignee, workers);
    if (why) return { ok: false, id, reason: why };
  }
  const wake = singleCardWakeRefusal(
    { id, status: card.status as 'todo' | 'doing' | 'blocked' | 'done', assignee: typeof card.assignee === 'string' ? card.assignee : undefined, assignment: typeof card.assignment === 'string' ? card.assignment : undefined },
    { status: typeof b.status === 'string' ? b.status : undefined, assignee: typeof b.assignee === 'string' ? b.assignee : undefined, assignment: typeof b.assignment === 'string' ? b.assignment : undefined },
    workers);
  if (wake) return { ok: false, id, reason: wake };
  if (m.isBoss) {
    const assignmentError = checkPoolEdit(card, patch, m, true);
    if (assignmentError) return { ok: false, id, reason: assignmentError };
    const dropped = assigneeDropRefusal(card, patch, b, m, id);
    if (dropped) return { ok: false, id, reason: dropped };
  }
  if (takesBack) Object.assign(patch, { assignee: m.sender, releasedBy: undefined, preferredUntil: undefined });
  // Judged on the card this patch leaves, so one patch may set the engine and the step that allows it.
  // A new difficulty or step list is refused too when it takes a pin that ran until now off the current step.
  // A step that only becomes current later is the pick's to report.
  if (m.cardEngineBlock) {
    const setsEngine = b.engine !== undefined && b.engine !== null;
    const reshapes = (b.difficulty !== undefined || b.steps !== undefined) && !cardEngineRefusal(id, card, m.cardEngineBlock);
    const engineErr = setsEngine || reshapes ? cardEngineRefusal(id, { ...card, ...patch }, m.cardEngineBlock) : undefined;
    if (engineErr) return { ok: false, id, reason: engineErr };
  }
  // A worker's then is not its choice: a value that differs from the derived one is ignored and reported (card 2172).
  const thenSent = isRaw(b.testsReady) && b.testsReady.then !== undefined ? String(b.testsReady.then) : undefined;
  return { ok: true, kind: 'patch', id, patch, fields, ...(difficultyRaised ? { difficultyRaised } : {}), ...(thenSent !== undefined && thenSent !== derivedThen ? { thenIgnored: { sent: thenSent, kept: derivedThen } } : {}), ...(dateParkReleased?.kind === 'date' ? { parkReleased: { until: dateParkReleased.until } } : {}) };
}


/** The marker closing time's park note starts with; the park line is the last line the park wrote. */
const PARK_NOTE_MARK = 'wrap-up parked:';

/** Whether a note line was appended after the park: a worker or the Boss edited the card while it was
 *  parked (e.g. in merge review), so its blocked status is theirs and unpark must not wake it. */
function editedSincePark(notes: unknown): boolean {
  const lines = typeof notes === 'string' ? notes.split('\n') : Array.isArray(notes) ? notes.join('\n').split('\n') : [];
  const park = lines.map((l) => l.includes(PARK_NOTE_MARK)).lastIndexOf(true);
  return park >= 0 && lines.slice(park + 1).some((l) => l.trim() !== '');
}

/** The mail a Boss addition to an open card sends its assignee, so a worker mid-session sees it;
 *  null when nothing was added, the card is not open to work, or the Boss did not write it. */
export function bossAdditionMail(card: Raw, m: { sender: string; isBoss: boolean; godId: string; before: object }, b: unknown): { to: string; subject: string; body: string } | null {
  if (!m.isBoss || m.sender === 'harness') return null;
  if (card.status !== 'todo' && card.status !== 'doing') return null;
  if (typeof card.assignee !== 'string' || !card.assignee.trim()) return null;
  // The Boss's own cards (assigned to the sender or to god) have no worker to mail.
  if (card.assignee === m.sender || card.assignee === m.godId) return null;
  const add = isRaw(b) ? b : {};
  // A description counts only when it differs from the card as it stood before the patch.
  const priorDescription = typeof (m.before as Raw).description === 'string' ? ((m.before as Raw).description as string).trim() : '';
  const parts = ([['notesAppend', 'note'], ['briefAppend', 'brief'], ['description', 'description']] as const)
    .filter(([k]) => typeof add[k] === 'string' && (add[k] as string).trim())
    .filter(([k]) => k !== 'description' || (add.description as string).trim() !== priorDescription)
    .map(([k, label]) => `${label}: ${(add[k] as string).trim()}`);
  if (!parts.length) return null;
  const id = String(card.id);
  return {
    to: card.assignee,
    subject: `The Boss added to ${id}`,
    body: `The Boss added to card ${id}${typeof card.title === 'string' ? ` ("${card.title}")` : ''}, while you work it:\n${parts.join('\n')}`
  };
}

/** Cards closing time parked go back to todo once the floor is open again, unless a human question was asked
 *  on the card while it was parked, Lime shelved it in the Backlog, the card was edited after the park, or its
 *  done was merged or awaits the Boss (card 2428: it keeps its status and assignee, so the pool never takes it).
 *  Every parked card loses its marker either way. */
export function unparkPlan(tasks: readonly unknown[]): Array<{ id: string; patch: Raw; restored: boolean }> {
  const out: Array<{ id: string; patch: Raw; restored: boolean }> = [];
  const cards = tasks.filter(isRaw) as TaskLike[];
  for (const c of tasks.filter(isRaw)) {
    if (c.parkedFrom === undefined || typeof c.id !== 'string') continue;
    const wasLive = c.parkedFrom === 'todo' || c.parkedFrom === 'doing';
    // Any open wait keeps the card blocked: an unanswered Lime ask (asked before or after the park),
    // an unfinished dependsOn, a backlog entry, or a done awaiting the Boss, merged or not (card 2428).
    // The park did not end those waits (card 2192).
    const waiting = hasOpenAsk(c) || getUnmetDependencies(c as TaskLike, cards).length > 0 || isBacklogged(c) || doneAwaitsBoss(c);
    const restored = c.status !== 'done' && (c.status === 'blocked' || c.parkedAt !== undefined) && wasLive && !waiting && !editedSincePark(c.notes);
    out.push({ id: c.id, restored, patch: { parkedFrom: undefined, parkedAt: undefined, ...(restored ? { status: 'todo' } : {}) } });
  }
  return out;
}

/** The mail for a refused card edit: the reason, then the refused message whole, so
 *  the sender fixes one field and resends without reading the log. */
export function taskRefusalBody(act: TaskAct, body: unknown, reason: string): string {
  let refused: unknown = body ?? null;
  if (typeof body === 'string') {
    try { refused = JSON.parse(body); } catch { /* not JSON: quote it as sent */ }
  }
  return `Your ${act} did not land and nothing was changed: ${reason}\nResend with a corrected field: fix the message below and write it as ONE new JSON file in your outbox.\n\n${JSON.stringify({ to: 'harness', act, body: refused })}`;
}

export function taskPatchHowTo(engine: CampToolEngine): string {
  const patch = campToolCall('patch_my_card', engine);
  const finish = campToolCall('finish_card', engine);
  return 'tasks.json is read-only for agents. Change your card with the camp tool ' + patch + ' {id, ...only the fields you change}: status "doing", notesAppend, result (the outcome summary), brief or briefAppend (handoff context), stepDone {step, summary}, escalate {reason}, tokens, waitingOn. It returns after the harness applied or refused the edit, with why. ' + CLOSE_CLAIM + ' When your work is finished, call ' + finish + ' {cardId, brief, summary, paths?, uncovered?, testsRun?} once: ' + FINISH_CARD_CLAIM + '. When your failing tests are committed on a branch, call ' + finish + ' with uncovered (it sends the testsReady handoff): one {step, why} per original step these tests do not cover ([] if every step has a test; re-read the original proposal, not just your tests); the harness sets the handoff from your role and refuses a head that is not on the branch. With an "implement" handoff the harness takes over (' + TESTS_READY_CLAIM + '), so end your turn; do not implement in this session. If your model cannot handle the card, call ' + patch + ' with escalate {reason}: your next session starts ' + ONE_TIER_UP_CLAIM + ', and the reason goes in the card notes. A card\'s steps (shown on its line in my-tasks.md, the current one named) each carry a work kind, and your engine follows the current step\'s kind. Finish a step that is neither the tests step nor the last with ' + patch + ' stepDone; ' + STEP_CLAIM + ', so end your turn. For a status message to the Boss or another agent use the camp tool ' + campToolCall('inform', engine) + ' {to, subject, body}.';
}

/** The Boss's version: it creates cards and may change any field it plans with. */
export function taskCardHowToBoss(outboxDir: string): string {
  const pool = 'For generic code, research or neural-net, use "assignment":"pool" instead of assignee, optionally with "preferredAssignee":"<worker-id>".';
  return `tasks.json is read-only for you too; the harness is its only writer. Write ONE JSON file into ${outboxDir} per edit: {"to":"harness","act":"task-create","body":{"id":"<new-id>","title":"...","assignee":"<agent-id>","project":"...","priority":"high|medium|low","description":"..."}} adds a card (status todo wakes its assignee; a card whose dependsOn has an unfinished card or carries humanQAAppend derives blocked automatically, so never set status "blocked"), and {"to":"harness","act":"task-patch","body":{"id":"<card-id>", ...only the fields you change}} edits one: status (todo|doing|done), title, description, assignee, priority, project, dependsOn, notes, notesAppend, brief, briefAppend, result, merge (false when closing a card as dropped so its branch is not merged), humanQAAppend {"q":"..."} (a decision Lime must answer), resultsAppend {"text":"...","label":"answer|check"} (Results tab, nothing to answer), difficulty (easy|normal|hard: the assignee's model at its next fresh session), steps (an ordered list of {"title","kind"} when one card holds work of more than one kind, e.g. measure and capture visual-judgment, then implement code; a step may add "difficulty" (easy|normal|hard) when it differs from the card's, e.g. an easy tests step on a hard card; null clears it), testsReady, tokens (PokeCamp cards: send {net: lower|same|higher, adds, removes, payer, reason} before your done; the harness holds the merge of a PokeCamp done whose card has no valid tokens, ${NET_HIGHER_CLAIM}, which the harness records itself when Lime answers your ask_lime on_approve; never write limeApproval). A refused edit comes back to your inbox with the reason. ${pool}`;
}
