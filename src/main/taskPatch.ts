/**
 * Card edits that agents send through their outbox instead of writing tasks.json.
 *
 * An outbox message with act "task-patch" (or "task-create", Boss only) carries the
 * edit in its body; the router applies it with HiveManager.patchTask/addTask, so the
 * harness is the only writer of the ledger. planTaskMessage decides what to write
 * and never touches disk, so the rules are unit-testable.
 */

import { DIFFICULTIES, isDifficulty } from '../shared/difficulty';
import { isPinCard, isSmallCard, laneError } from '../shared/smallLane';
import { testsReadyThen, type TestsThen } from '../shared/agentRole';
import { singleCardAssignmentRefusal, singleCardWakeRefusal, type SpawnedWorkerRecord } from '../shared/spawnedWorkers';
import { entryLabel, parseModelEntry } from '../shared/modelEntry';
import { secretSlotBackend } from './backendKeys';
import { escalationLine, type EscalationTarget } from '../shared/modelTiers';
import { claudeConfigHardCard, claudeConfigRaiseEntry, type DifficultyRaised } from './claudeConfigFence';
import { artCodeKindError, artDifficultyError, artKindHintError, artOutputFiles, isArtCard, isWorkKind, workKindError } from '../shared/workKind';
import { cardSteps, currentStep, isCoverageCard, stepLabel, stepsError, type StepsCard } from '../shared/cardSteps';
import { CARD_NEEDS, isCardNeeds } from '../shared/cardNeeds';
import { isBacklogged } from '../shared/backlog';
import { hasOpenAsk } from '../shared/openAsk';
import { retireSupersededAsks } from '../shared/taskLedger';
import { RESULT_LABELS, isResultLabel, questionShapedResult } from '../shared/resultsFeed';
import { validateDependencies, canStartTask, getUnmetDependencies, type TaskLike } from '../shared/taskDeps';
import { AGENT_PRIORITIES, NEXT_PRIORITY_REFUSAL, isNextPriority, isTaskPriority } from '../shared/taskPriority';
import { validateApproveAction, headOnBranch, branchChangedFiles, classifyApproveAnswer } from './approvedMerge';
import type { RedOnBaseResult } from './redOnBase';
import { validateReviewPassed } from './reviewPassedMerge';
import { applyLoadAccept } from './writingSkillUse';
import { cardRelationError } from '../shared/cardRelations';
import { ambiguousCardRefReason, resolveCardRef, resolveCardRefList } from '../shared/cardRef';
import { cardOwner, handedOffWait } from '../shared/settleHandoff';
import { doneAwaitsBoss, needsChosenWorker, poolRefusalFix, poolWorkError, type PoolCard, type WorkerNeedsLookup } from '../shared/poolCard';
import { WORKER_WAIT_FORMS, computeWaitingOn, planWorkerWait, workerWaitOf, workerWaitShapeError } from '../shared/waitingOn';
import { TESTS_READY_EVIDENCE_MAX_CHARS, coverageError, keepApproval, noVideoReasonError, reviewVerdictsError, stripLimeApproval, tokensError, tokensHasApproval, tokensNetHigher, videoEvidenceError } from '../shared/closeFields';
import { statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';


/** One policy for appending a line to a card's notes: text joins with a newline, a list keeps its entries and gains the line,
 *  empty becomes the line. Any other shape returns undefined: the caller leaves the notes alone rather than overwrite them. */
export function joinNote(prior: unknown, line: string): string | string[] | undefined {
  if (prior === undefined || prior === null || prior === '') return line;
  if (typeof prior === 'string') return `${prior}\n${line}`;
  if (Array.isArray(prior) && prior.every((e) => typeof e === 'string')) return [...(prior as string[]), line];
  return undefined;
}

export const TASK_ACTS = ['task-patch', 'task-create'] as const;
export type TaskAct = (typeof TASK_ACTS)[number];

/** Lime's answer that passes a card rather than sending it back. */
export const APPROVAL_ANSWER = /^\s*(?:approved?|looks good|ship it|lgtm|yes,? approved)\b/i;
import { isDesignStep, parseDesignTable, designRowsMissing, designPartsMissing, type DesignRow } from '../shared/designTable';
import { branchTestTitles } from './designReview';

export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;

export function isTaskAct(act: unknown): act is TaskAct {
  return typeof act === 'string' && (TASK_ACTS as readonly string[]).includes(act);
}

type Raw = Record<string, unknown>;

/** Fields a worker may send for a card assigned to it. */
const WORKER_PATCH = new Set(['id', 'status', 'notesAppend', 'result', 'nickname', 'brief', 'briefAppend', 'testsReady', 'stepDone', 'escalate', 'tokens', 'coverage', 'waitingOn']);
/** The video gate and review verdicts are the Boss's alone: a worker that could store them would pass its own close gate or judge findings on its own card. */
const VIDEO_FIELDS = ['videoEvidence', 'noVideoReason'];
/** The Boss may also re-plan a card. */
const BOSS_PATCH = new Set([...WORKER_PATCH, ...VIDEO_FIELDS, 'title', 'description', 'bugFix', 'assignee', 'assignment', 'preferredAssignee', 'priority', 'project', 'dependsOn', 'notes', 'humanQAAppend', 'resultsAppend', 'difficulty', 'difficultyReason', 'engine', 'engineQuote', 'backlogQuote', 'kind', 'kindReason', 'needs', 'backloggedAt', 'fence', 'netAllow', 'approveAction', 'reviewPassed', 'approvalRequired', 'merge', 'steps', 'tests', 'lane', 'related', 'supersededBy', 'reviewVerdicts', 'mergesAppend', 'dirtyWorktreeResolution', 'designRows', 'writingLoadAccept']);
/** Every field a task-patch may carry (the Boss's set); the patch_card tool derives its schema check from this. */
export const BOSS_PATCH_FIELDS: readonly string[] = [...BOSS_PATCH];
const BOSS_CREATE = new Set([...BOSS_PATCH].filter((f) => f !== 'notesAppend' && f !== 'briefAppend' && f !== 'resultsAppend' && f !== 'mergesAppend' && f !== 'approveAction' && f !== 'reviewPassed' && f !== 'testsReady' && f !== 'stepDone' && f !== 'merge' && f !== 'waitingOn'));

export type TaskPlan =
  | { ok: true; kind: 'patch'; id: string; patch: Raw; fields: string[]; difficultyRaised?: DifficultyRaised; thenIgnored?: { sent: string; kept: TestsThen }; parkReleased?: { until: string } }
  | { ok: true; kind: 'create'; id: string; card: Raw; fields: string[]; difficultyRaised?: DifficultyRaised }
  | { ok: false; id?: string; reason: string };

export interface TaskMessageInput {
  act: TaskAct;
  /** The message body: an object, or a JSON string of one. */
  body: unknown;
  sender: string;
  /** The sender's registry role: a tests-only writer's testsReady is a handoff, any other implementer's is "implement" (card 2172). */
  senderRole?: string;
  isBoss: boolean;
  /** True only for the harness's own park on a worker's done message: the one edit that starts a merge review (card 2397). */
  doneAutoBlock?: boolean;
  /** The current ledger cards. */
  tasks: readonly unknown[];
  now: string;
  knownAgentIds?: ReadonlySet<string>;
  /** Configured capabilities per pool worker, so a refusal names only workers that can take the card. */
  workerNeeds?: WorkerNeedsLookup;
  poolOwnerSettled?: (id: string) => true | string;
  /** True when the owner is held at a real provider limit with no model switch pending: the Boss may release any of its cards to the pool (card 2259). */
  ownerQuotaBlocked?: (id: string) => boolean;
  /** True when nothing can launch this agent (archived, SDK engine refused, no session): the Boss may not assign a card to it (card 2113). */
  agentOff?: (id: string) => boolean;
  /** The Boss's agent id. A card the Boss owns is released without a settled-owner check: the Boss is never a pool worker. */
  bossId?: string;
  /** How many pool workers the config lists. 0 refuses putting a card into the pool queue, since nothing would claim it; unset skips the check. */
  poolWorkers?: number;
  /** The registry's agents, for the single-card spawned-worker rules (card 2009). */
  spawnedWorkers?: readonly SpawnedWorkerRecord[];
  /** Closing time is running: no edit may start a worker on a card. */
  closingTime?: boolean;
  /** The full sha when `head` is a commit on `branch` in `worktree`; tests inject it. */
  headOnBranch?: (worktree: string, branch: string, head: string) => string | null;
  /** Card 2228: the test titles the branch adds or changes at `head`, undefined when they cannot be read; tests inject it. */
  testTitlesAt?: (worktree: string, branch: string, head: string) => string[] | undefined;
  /** The HEAD of a worktree, for the head a send-back rejects (card 2450); tests inject it. */
  worktreeHead?: (worktree: string, branch?: string) => string | undefined;
  /** Files the branch changes against its base; tests inject it. */
  branchFiles?: (worktree: string, branch: string, head: string, mergedShas?: string[]) => string[];
  /** Whether a path names an existing file (the videoEvidence check); defaults to the real filesystem. */
  fileExists?: (path: string) => boolean;
  /** The current state of a recorded suite decline's branch. A done at the declined head is refused; an unreadable
   *  head refuses it too (fails closed); a branch that is gone (merged and deleted) no longer holds the decline. */
  branchHead?: (decline: { repo: string; branch: string; head: string }) => BranchHeadRead;
  /** True when the sender has a Unity request queued or running for this card. */
  unityInFlight?: (agentId: string, cardId: string) => boolean;
  /** Uncommitted and untracked files (ignored ones excluded) in the card's worktree; a
   *  worker's handoff is refused while any remain. Without it nothing is checked. */
  dirtyFiles?: (card: Raw) => readonly string[];
  /** Where an escalation of this card moves it (shared/modelTiers.ts escalationTarget for
   *  the model its assignee runs on); without it an escalation goes to top. */
  escalationTarget?: (card: Raw) => EscalationTarget | undefined;
  /** Ids of the merge-review findings on the card's merged commits; a Boss close must judge each (reviewVerdicts). */
  reviewFindingIds?: (card: Raw) => readonly string[];
  /** Card 2441: the floor's reviewer; a close then counts only the merge-review verdicts it set (reviewVerdictsBy). */
  reviewerId?: string | readonly string[];
}

/** Why a close leaves merge-review findings unjudged or a real one neither fixed nor out of scope on a follow-up card, or undefined. */
export function reviewVerdictsCloseError(card: Raw, b: Raw, cards: readonly Raw[], findingIds: readonly string[], reviewerId?: string | readonly string[]): string | undefined {
  if (b.merge === false || card.merge === false) return undefined;
  const seats = typeof reviewerId === 'string' ? [reviewerId] : (reviewerId ?? []);
  const seat = seats.length ? seats.join(' or ') : undefined;
  // Card 2441: with a reviewer on the floor, only the verdicts it set count; the Boss no longer judges findings.
  const given = seat
    ? (typeof card.reviewVerdictsBy === 'string' && seats.includes(card.reviewVerdictsBy) ? card.reviewVerdicts : undefined)
    : (b.reviewVerdicts !== undefined ? b.reviewVerdicts : card.reviewVerdicts);
  const e = reviewVerdictsError(given, findingIds, (id) => cards.some((c) => c.id === id));
  return e ? `card ${String(card.id)} cannot be closed: ${e}${seat ? ` (merge-review verdicts come from the reviewer, ${seat}, on its review card)` : ''}` : undefined;
}

/** What closing time refuses, from any sender: workers have packed up, so a card
 *  assigned or (re)opened now would only start work the floor is shutting down on. */
const CLOSING_REFUSAL = 'wrap-up is in progress, so cards cannot be assigned or moved to todo/doing until it ends; park with notes, result or done instead';

/** Lime's rule: a worker never sets done itself; Camp closes a card once the reviewer has passed and merged it with complete paperwork. */
const DONE_REFUSAL = 'a worker cannot set a card to done; send a done message (sha, tests, evidence, tokens, coverage) and write your brief, and Camp closes the card after review and merge';

/** What the branch of a recorded suite decline is now: its head sha, gone (deleted, e.g. after a merge), or unreadable. */
export type BranchHeadRead = { state: 'head'; sha: string } | { state: 'gone' } | { state: 'unreadable' };

/** The Boss closed a card whose branch head the full-suite auto-merge check declined (card 1888). */
const SUITE_DECLINE_REFUSAL = (id: string, failing: readonly string[], head: string): string =>
  `card ${id} cannot be closed: the full-suite auto-merge check declined its branch at ${head.slice(0, 8)}. Failing: ${failing.length ? failing.join('; ') : 'see the card notes'}. Send it back (status doing) for a fix, or close with merge: false to drop it; a new head re-runs the suite`;

/** A failed gate rebase names no tests: the done must bring a new head. */
const GATE_REBASE_REFUSAL = (id: string, head: string, reason: string): string =>
  `card ${id} cannot be closed: the Camp gate could not land its branch at ${head.slice(0, 8)}: ${reason.slice(0, 400)}. Rebase the branch onto the target and send the done again; the same head fails the same way`;

/** The declined branch cannot be read now, so the close cannot show it moved past the decline: fail closed. */
const SUITE_DECLINE_UNREADABLE_REFUSAL = (id: string, branch: string, head: string): string =>
  `card ${id} cannot be closed: the full-suite auto-merge check declined ${branch} at ${head.slice(0, 8)}, and that branch's current head could not be read to show it has moved. Fix the repo or branch so it can be read and close again, or close with merge: false to drop it`;

type OpenSuiteDecline =
  | { kind: 'declined'; failing: string[]; head: string; reason: string }
  | { kind: 'unreadable'; branch: string; head: string };

/** The recorded decline while it still holds for the branch: declined at its head, unreadable (fails closed), or
 *  undefined once the branch has moved on or is gone. */
function openSuiteDecline(card: Raw, b: Raw, headOf?: TaskMessageInput['branchHead']): OpenSuiteDecline | undefined {
  const d = card.suiteDecline;
  if (b.merge === false || card.merge === false || !isRaw(d) || typeof d.head !== 'string' || typeof d.branch !== 'string' || typeof d.repo !== 'string') return undefined;
  const read: BranchHeadRead = headOf ? headOf({ repo: d.repo, branch: d.branch, head: d.head }) : { state: 'unreadable' };
  if (read.state === 'gone') return undefined;
  if (read.state === 'unreadable') return { kind: 'unreadable', branch: d.branch, head: d.head };
  if (read.sha !== d.head) return undefined;
  return { kind: 'declined', head: d.head, reason: typeof d.reason === 'string' ? d.reason : '', failing: Array.isArray(d.failing) ? d.failing.filter((f): f is string => typeof f === 'string') : [] };
}

const CLOSED_REFUSAL = (id: string): string => `card ${id} is already done; a worker cannot change its status. Ask the Boss to reopen it if work remains`;

/** A worker's done must leave a clean worktree and a brief recording what was done and what is left. */
const DIRTY_REFUSAL = (files: readonly string[]): string =>
  `your worktree has ${files.length} uncommitted file${files.length > 1 ? 's' : ''} (${files.slice(0, 8).join(', ')}${files.length > 8 ? ', ...' : ''}); commit them (a new Unity .cs needs its .meta too) or remove them, then hand the card off again`;
const BRIEF_REFUSAL = 'write the card\'s "brief" before sending your done; record what was done, files/branches/commits, gotchas, decisions, how to verify, and what is left';

/** The Boss closed a tests-first card whose tests left proposal steps uncovered, with nothing visible picking them up. */
/** The count and titles coverageError needs, so a missing step is named by its title. */
const stepsFor = (steps: { title: string }[]): [number, string[]] => [steps.length, steps.map((x) => x.title)];
/** The card as this patch leaves its steps: a patch-supplied steps list replaces the stored one. */
const withPatchSteps = (card: Raw, b: Raw): Raw => (b.steps !== undefined ? { ...card, steps: b.steps } : card);
const stepList = (card: Raw, b: Raw): string => cardSteps(withPatchSteps(card, b)).map((x, i) => `step ${i + 1}: ${x.title}`).join('; ');

const UNCOVERED_REFUSAL = (steps: string, id: string, all: string): string => `card ${id} cannot be closed: its tests-first handoff left these proposal steps uncovered: ${steps}. A step inside the card's scope goes back to its worker: send it back (status doing). Or record the typed coverage field, one entry per original numbered step, every one of: ${all}: {step, evidence} (shipped commit and its test), or, only for a step outside this card's scope, {step, card, outOfScope} naming a follow-up card that depends on ${id}, lists it in related, or names it in its title, description or brief (full id, or the counter as in "card 1973" in title or description), and why the step lies outside the card`;

const NO_UNCOVERED = /^\W*none\b\W*$/i;

/** Game projects whose visible gameplay a Boss close must show on video (Lime 2026-12-05). */
const GAME_VIDEO_PROJECTS = new Set(['WWR', 'HoverboardHostile', 'ChillSeekers', 'DoggosInDungeon']);
const SNIP_ID = /^snip-/;

const VIDEO_REFUSAL = (id: string, project: string): string =>
  `card ${id} cannot be closed: video evidence is required for a ${project} code card that came from a snip (snip- id, followUpOf, or snip attachment) or was created with bugFix: true (a snip that asks for new content, not a fix, is closed with bugFix: false). Pass videoEvidence: the path of an existing .mp4 or .webm file of the running game (or attach a video-kind attachment); or, when the change has no visible effect (headless-only logic), pass noVideoReason: the reason text; or close with merge: false. Words in the title, description, result or notes do not count`;

const RENDERER_PATH = /^src\/renderer\//;
const PNG_PATH = /\S+\.png\b/i;
const NO_SCREENSHOT = /\bNo screenshot:\s*\S/i;

const SCREENSHOT_REFUSAL = (id: string): string =>
  `card ${id} cannot be closed: its branch changes src/renderer/**, so a PokeCamp close needs a screenshot. Put the .png path of a screenshot of the running UI in result or notesAppend (or attach an image); or, when the change has no visible effect, write "No screenshot:" and the reason in result or notesAppend; or close with merge: false`;

/** The branch a PokeCamp card's work sits on: the approved-merge action (its head is the final work), else the tests-first handoff. */
function cardBranch(card: Raw): { worktree: string; branch: string; head: string } | undefined {
  for (const src of [card.approveAction, card.testsReady]) {
    if (isRaw(src) && typeof src.worktree === 'string' && typeof src.branch === 'string' && typeof src.head === 'string') return { worktree: src.worktree, branch: src.branch, head: src.head };
  }
  return undefined;
}

/** The live head of a card's work, read from its worktree (tests-first handoff, else the approved-merge action): the head a
 *  send-back rejects (card 2450). The stored head goes stale once the worker commits past it, so it is only the fallback. */
export function sentBackWorkHead(card: Raw, readHead: (worktree: string, branch?: string) => string | undefined = gitWorktreeHead): string | undefined {
  // Card 2762: a worker reuses one worktree across cards, so its checked-out HEAD can belong to another card. When the
  // source names a branch, the head is that branch's tip, never the worktree's HEAD.
  const sources = [card.testsReady, card.approveAction].filter(isRaw);
  const src = sources.find((s) => typeof s.worktree === 'string');
  const worktree = src?.worktree as string | undefined;
  const branch = typeof src?.branch === 'string' ? src.branch : undefined;
  const live = worktree ? readHead(worktree, branch) : undefined;
  return live ?? sources.map((s) => s.head).find((h): h is string => typeof h === 'string');
}

function gitWorktreeHead(worktree: string, branch?: string): string | undefined {
  const r = spawnSync('git', ['-C', worktree, 'rev-parse', branch ? 'refs/heads/' + branch : 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/** Why a close of a PokeCamp card whose branch diff touches src/renderer/** lacks a screenshot, or undefined. A card with
 *  no recorded branch closes with a logged warning: the diff cannot be read. */
function screenshotCloseError(id: string, card: Raw, b: Raw, branchFiles: (worktree: string, branch: string, head: string, mergedShas?: string[]) => string[]): string | undefined {
  if ((b.project ?? card.project) !== 'PokeCamp') return undefined;
  const br = cardBranch(card);
  if (!br) { console.warn(`screenshot gate: card ${id} has no recorded branch; close allowed unchecked`); return undefined; }
  let files: string[];
  try { files = branchFiles(br.worktree, br.branch, br.head, (Array.isArray(card.merges) ? card.merges : []).flatMap((x) => (isRaw(x) && typeof x.sha === 'string' ? [x.sha] : []))); } catch (e) { console.warn(`screenshot gate: card ${id} branch unreadable (${(e as Error).message}); close allowed unchecked`); return undefined; }
  if (!files.some((p) => RENDERER_PATH.test(p))) return undefined;
  const words = [b.result, b.notesAppend, card.result, card.notes].map((v) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v))).join('\n');
  if (PNG_PATH.test(words) || NO_SCREENSHOT.test(words)) return undefined;
  if (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && (a.kind === 'image' || a.kind === 'screenshot'))) return undefined;
  return SCREENSHOT_REFUSAL(id);
}

const TOKEN_REVIEW_REFUSAL = (id: string, why: string): string =>
  `card ${id} cannot be closed: send the typed tokens field on the close patch (a "Tokens:" line in text no longer counts). ${why}`;

const HIGHER_REFUSAL = (id: string): string =>
  `card ${id} cannot be closed: tokens.net is higher, so it needs Lime's approval: ask_lime with tokens (on_approve for a merge, or a yes_no question); the harness records limeApproval when Lime approves`;

/** When the 1979 merge made ask_lime carry tokens: an untagged yes_no ask made before this still bridges to a net higher close. */
const TOKENS_ASK_CUTOFF_MS = Date.parse('2026-12-06T19:59:01Z');

/** True when a yes_no entry may approve a net higher close: it carries tokensAsk, or was asked before the cut-off. */
function countsAsTokenAsk(e: Raw): boolean {
  if (e.tokensAsk === true) return true;
  const at = typeof e.askedAt === 'string' ? Date.parse(e.askedAt) : NaN;
  return Number.isFinite(at) && at < TOKENS_ASK_CUTOFF_MS;
}

/** The text of Lime's approval when the card's latest answered yes_no ask that counts (tokensAsk, or asked before
 *  the cut-off) was answered Yes, else undefined. A later untagged ask is not a tokens question and never counts. */
export function limeYesOnCard(card: Raw): string | undefined {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const last = [...qa].reverse().find((e): e is Raw => isRaw(e) && e.answers === 'yes_no' && typeof e.a === 'string' && !e.dismissedAt && countsAsTokenAsk(e));
  if (!last || classifyApproveAnswer(last.a as string) !== 'approve') return undefined;
  return `Lime answered Yes to "${String(last.q ?? '').slice(0, 60)}" on ${String(last.answeredAt ?? '').slice(0, 10)}`;
}

/** True when the quote is the text of one of the card's answered, undismissed humanQA entries (case- and spacing-insensitive, containing it). */
function limeAnswerQuoted(card: Raw, quote: unknown): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const q = typeof quote === 'string' ? norm(quote) : '';
  if (!q) return false;
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  return qa.some((e) => isRaw(e) && !e.dismissedAt && typeof e.a === 'string' && norm(e.a).includes(q));
}

/** The tokens field a close is judged on: the patch's own, else the one already on the card. */
function closeTokens(card: Raw, b: Raw): unknown {
  return b.tokens !== undefined ? b.tokens : card.tokens;
}

/** Why a PokeCamp close lacks a valid Token cost, or undefined. net higher needs Lime's approval on the field
 *  unless the harness hold was already cleared. */
function tokensCloseError(id: string, card: Raw, b: Raw): string | undefined {
  const t = closeTokens(card, b);
  const err = tokensError(t);
  if (err) return TOKEN_REVIEW_REFUSAL(id, err);
  if (tokensNetHigher(t) && !tokensHasApproval(t) && !netHigherApproved(card)) return HIGHER_REFUSAL(id);
  return undefined;
}

/** Why a close patch fails the typed fields, judged on the card and the whole ledger: the one check the planner
 *  and the patch_card tool share. */
export function closeFieldsReason(card: Raw, b: Raw, cards: Raw[], findingIds: readonly string[] = [], reviewerId?: string | readonly string[]): string | undefined {
  const id = String(card.id);
  if (b.tokens !== undefined) { const e = tokensError(b.tokens); if (e) return e; }
  if (b.coverage !== undefined) { const e = coverageError(b.coverage, ...stepsFor(cardSteps(withPatchSteps(card, b))), followUpError(cards, id)); if (e) return e; }
  if (b.reviewVerdicts !== undefined) { const e = reviewVerdictsError(b.reviewVerdicts, [], () => true); if (e) return e; }
  if (b.status !== 'done') return undefined;
  if ((b.project ?? card.project) === 'PokeCamp' && b.merge !== false && card.merge !== false) {
    const e = tokensCloseError(id, card, b);
    if (e) return e;
  }
  const rv = reviewVerdictsCloseError(card, b, cards, findingIds, reviewerId);
  if (rv) return rv;
  return uncoveredRefusal(card, b, cards);
}

export interface AutoCloseCtx {
  findingIds: readonly string[];
  /** Card 2441: the floor's reviewer seats, whose verdicts alone count. */
  reviewerId?: string | readonly string[];
  exists: (path: string) => boolean;
  branchFiles: (worktree: string, branch: string, head: string, mergedShas?: string[]) => string[];
}
/** Whether Camp may close a merged card from the worker's own paperwork, and if not, whose move it is: the worker
 *  (a field is missing or wrong) or Lime (an approval or an open ask is pending). */
export type AutoCloseVerdict = { close: true } | { close: false; who: 'worker' | 'lime' | 'boss'; reason: string };

export function autoCloseVerdict(card: Raw, cards: Raw[], ctx: AutoCloseCtx): AutoCloseVerdict {
  const id = String(card.id);
  const lime = (reason: string): AutoCloseVerdict => ({ close: false, who: 'lime', reason });
  if (card.approvalRequired === true || card.kind === 'visual-judgment' || hasOpenAsk(card as never)) return lime('the card needs Lime\'s approval or has an open ask');
  if (tokensNetHigher(card.tokens) && !tokensHasApproval(card.tokens) && !netHigherApproved(card)) return lime('tokens.net is higher, so it needs Lime\'s approval');
  const worker = (reason: string): AutoCloseVerdict => ({ close: false, who: 'worker', reason });
  const boss = (reason: string): AutoCloseVerdict => ({ close: false, who: 'boss', reason });
  // A blocked card stays blocked until the Boss closes it, however complete its paperwork is.
  if (card.status === 'blocked') return boss('the card is blocked, so only the Boss closes it');
  // Judging findings and the video gate are Boss-only fields, so a card that owes either is the Boss's to close.
  const owed = reviewVerdictsCloseError(card, {}, cards, ctx.findingIds, ctx.reviewerId);
  if (owed) return boss(owed);
  const cov = coverageError(card.coverage, ...stepsFor(cardSteps(card)), followUpError(cards, id));
  if (cov) return worker(cov);
  const fields = closeFieldsReason(card, { status: 'done' }, cards, ctx.findingIds, ctx.reviewerId);
  if (fields) return worker(fields);
  const video = videoCloseError(id, card, {}, ctx.exists);
  if (video) return boss(video);
  const shot = screenshotCloseError(id, card, {}, ctx.branchFiles);
  if (shot) return worker(shot);
  return { close: true };
}

/** A PokeCamp worker's own typed tokens.net "higher" needs Lime's approval before merge (Lime 11-30). */
export function netHigherVerdict(tokens: unknown): boolean {
  return tokensNetHigher(tokens);
}

/** A net: higher hold the harness set (netHigherHeld) that the Boss has since cleared: Lime approved it.
 *  No later worker patch or done on the card holds it again. */
export function netHigherApproved(card: { netHigherHeld?: unknown; approvalRequired?: unknown }): boolean {
  return card.netHigherHeld === true && card.approvalRequired !== true;
}

/** True while Lime has not answered an ask made for the token approval: a humanQA entry sent with tokens (tokensAsk),
 *  or the on_approve question (approveAction.q). A worker's later net same or lower patch must not lift the hold then. */
export function tokenApprovalAskOpen(card: { humanQA?: unknown; approveAction?: unknown }): boolean {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const approve = card.approveAction && typeof card.approveAction === 'object' ? card.approveAction as { q?: unknown } : undefined;
  return qa.some((e) => {
    if (!e || typeof e !== 'object') return false;
    const q = e as { q?: unknown; a?: unknown; dismissedAt?: unknown; tokensAsk?: unknown };
    const answered = typeof q.a === 'string' && q.a.trim().length > 0;
    const forTokens = q.tokensAsk === true || (approve !== undefined && typeof approve.q === 'string' && q.q === approve.q);
    return !answered && !q.dismissedAt && forTokens;
  });
}

/** A game card whose close must show gameplay on video: kind code, from a snip or flagged bugFix at create. Typed data only,
 *  never words in the title or description. */
function needsGameplayVideo(card: Raw, b: Raw): boolean {
  const project = b.project ?? card.project;
  if (typeof project !== 'string' || !GAME_VIDEO_PROJECTS.has(project)) return false;
  if ((b.kind ?? card.kind) !== 'code') return false;
  const snipOrigin = [card.id, card.followUpOf].some((v) => typeof v === 'string' && SNIP_ID.test(v))
    || (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && a.kind === 'snip'));
  const bugFix = b.bugFix ?? card.bugFix;
  // A snip that asks for new content is not a fix: bugFix false (typed, set by the Boss) lifts the snip-origin gate.
  return bugFix === true || (snipOrigin && bugFix !== false);
}

const fileOnDisk = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };

/** Why a close of a card that needs gameplay video lacks its typed evidence, or undefined. The patch's own typed field is
 *  judged first (a bad one is named); then what the card already holds; then a video-kind attachment. */
function videoCloseError(id: string, card: Raw, b: Raw, exists: (path: string) => boolean): string | undefined {
  if (!needsGameplayVideo(card, b)) return undefined;
  // Each typed value is judged on its own: one valid value passes the gate whatever the other holds.
  if (b.videoEvidence !== undefined && videoEvidenceError(b.videoEvidence, exists) === undefined) return undefined;
  if (b.noVideoReason !== undefined && noVideoReasonError(b.noVideoReason) === undefined) return undefined;
  if (card.videoEvidence !== undefined && videoEvidenceError(card.videoEvidence, exists) === undefined) return undefined;
  if (card.noVideoReason !== undefined && noVideoReasonError(card.noVideoReason) === undefined) return undefined;
  if (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && a.kind === 'video')) return undefined;
  // Nothing passes: name the wrong value the patch sent (videoEvidence first), else the general refusal.
  const wrong = b.videoEvidence !== undefined ? videoEvidenceError(b.videoEvidence, exists)
    : b.noVideoReason !== undefined ? noVideoReasonError(b.noVideoReason) : undefined;
  if (wrong) return `card ${id} cannot be closed: ${wrong}`;
  return VIDEO_REFUSAL(id, String(b.project ?? card.project));
}

/** The steps a card's testsReady.uncovered leaves open, as text for the refusal, or null when none is open. A list
 *  (card 2005) is open per entry; a legacy string filed before the list form keeps its old rule: "none" or nothing
 *  means no step is open. */
function uncoveredSteps(v: unknown): string | null {
  if (Array.isArray(v)) return v.length ? v.map((e: Raw) => `step ${e.step}: ${e.why}`).join('; ') : null;
  if (typeof v !== 'string') return null;
  const steps = v.trim();
  return !steps || NO_UNCOVERED.test(steps) ? null : steps;
}

/** A card id as a whole token: not a prefix or part of a longer id or number. */
const wholeToken = (s: string): RegExp => new RegExp(`(?<![\\w-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
/** The numeric counter of a canonical card id (task-<14-digit time>-<counter>), e.g. "1973". */
const CARD_COUNTER = /^task-\d{14}-(\d+)$/;

/** Whether a follow-up card names the card id: it depends on it, lists it as related, or names it in its
 *  title, description or brief by full id, or by its numeric counter (e.g. "card 1973") in title or description. */
function namesCard(c: Raw, id: string): boolean {
  if (Array.isArray(c.dependsOn) && c.dependsOn.includes(id)) return true;
  if (Array.isArray(c.related) && c.related.includes(id)) return true;
  const full = wholeToken(id);
  const shown = [c.title, c.description, c.brief].filter((v): v is string => typeof v === 'string');
  if (shown.some((t) => full.test(t))) return true;
  const counter = CARD_COUNTER.exec(id)?.[1];
  return counter !== undefined && [c.title, c.description].some((t) => typeof t === 'string' && wholeToken(counter).test(t));
}

/** Why a coverage entry's follow-up card does not hold: it does not exist, or it does not name card `id`. */
const followUpError = (cards: readonly Raw[], id: string) => (cardId: string): string | undefined => {
  const c = cards.find((x) => x.id === cardId);
  if (!c || cardId === id) return `follow-up card ${cardId} does not exist`;
  return namesCard(c, id) ? undefined : `follow-up card ${cardId} does not name ${id} (dependsOn, related, or its id in title, description or brief)`;
};

/** Why a done patch cannot close over its tests-first handoff's uncovered steps, or undefined when closing is fine.
 *  A follow-up card alone no longer closes it (card 2409): the typed coverage must cover every step, a handed-off
 *  step as {step, card, outOfScope}. */
function uncoveredRefusal(card: Raw, b: Raw, cards: Raw[]): string | undefined {
  if (b.merge === false || card.merge === false) return undefined;
  const ready = card.testsReady;
  if (!isRaw(ready)) return undefined;
  const steps = uncoveredSteps(ready.uncovered);
  if (!steps) return undefined;
  const id = String(card.id);
  const cov = b.coverage ?? card.coverage;
  const e = cov === undefined ? 'no coverage given' : coverageError(cov, ...stepsFor(cardSteps(withPatchSteps(card, b))), followUpError(cards, id));
  return e ? `${UNCOVERED_REFUSAL(steps, id, stepList(card, b))}. Coverage: ${e}` : undefined;
}

/** A shelved card must never wake its assignee, so todo/doing waits until the shelf mark is cleared. */
const BACKLOG_QUOTE_REFUSAL = 'only Lime shelves a card: backloggedAt needs backlogQuote, the exact text of Lime\'s answer on that card (its humanQA) saying backlog; a new card has no answer yet, so create it now and shelve it once Lime says backlog';
/** A backlog proposal cannot be turned into a shelved card by the Boss. */
export const BACKLOG_PROPOSAL_REFUSAL = 'that proposal asks for the Backlog, and only Lime shelves a card: ask Lime on the ASK ME card whether to backlog it, create the card now with that ask, and patch backloggedAt with backlogQuote (his exact answer) once he says backlog';
const BACKLOG_REFUSAL = 'this card is in the Backlog, so it cannot be moved to todo/doing; Lime brings it back from the Backlog tab, or the Boss sends "backloggedAt": null (with the new status) when Lime asks';

const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function parseBody(body: unknown): Raw | null {
  if (isRaw(body)) return body;
  if (typeof body !== 'string') return null;
  try {
    const v = JSON.parse(body) as unknown;
    return isRaw(v) ? v : null;
  } catch { return null; }
}

const TESTS_READY_FORM = 'testsReady must be {"branch": "<branch>", "worktree": "<absolute path>", "head": "<commit sha>", "uncovered": [{"step": <number>, "why": "<text>"}] (or [] when every step has a test), "then"?: "implement"|"handoff"}';
const SHA = /^[0-9a-f]{7,40}$/i;
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;
export const TESTS_READY_THEN = ['implement', 'handoff'] as const;

/** Card 2005: testsReady.uncovered is a list of {step, why}; [] means every original step has a test. */
const UNCOVERED_FORM = 'testsReady needs "uncovered" as a list: [] when every original proposal step has a test, or one {"step": <number>, "why": "<text>"} per original step these tests do not cover (free text such as "none" is not accepted)';

function uncoveredError(v: unknown): string | null {
  if (!Array.isArray(v)) return UNCOVERED_FORM;
  const seen = new Set<unknown>();
  for (const e of v) {
    if (!isRaw(e) || Object.keys(e).some((k) => k !== 'step' && k !== 'why')) return UNCOVERED_FORM;
    if (typeof e.step !== 'number' || !Number.isInteger(e.step) || e.step < 1 || !text(e.why)) return UNCOVERED_FORM;
    if (seen.has(e.step)) return `testsReady uncovered lists step ${e.step} twice`;
    seen.add(e.step);
  }
  return null;
}

/** The list form as stored on the card: each entry's step and trimmed why, in the order the worker gave. */
function normalizeUncovered(v: unknown): { step: number; why: string }[] {
  return (v as Raw[]).map((e) => ({ step: e.step as number, why: (e.why as string).trim() }));
}

function badTestsReady(v: unknown): string | null {
  if (v === null) return null; // the Boss clears the checkpoint; planTaskMessage refuses a worker's null
  if (!isRaw(v)) return TESTS_READY_FORM;
  const extra = Object.keys(v).filter((k) => !['branch', 'worktree', 'head', 'then', 'uncovered', 'evidence'].includes(k));
  if (extra.length) return `testsReady field not allowed: ${extra.join(', ')}`;
  if (typeof v.branch !== 'string' || !REF.test(v.branch)) return 'testsReady needs branch, a plain branch name';
  if (typeof v.worktree !== 'string' || !v.worktree.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(v.worktree)) return 'testsReady worktree must be an absolute path';
  if (typeof v.head !== 'string' || !SHA.test(v.head)) return 'testsReady head must be a commit sha';
  const uncovered = uncoveredError(v.uncovered);
  if (uncovered) return uncovered;
  if (v.then !== undefined && !(TESTS_READY_THEN as readonly unknown[]).includes(v.then)) return 'testsReady then must be "implement" or "handoff"';
  if (v.evidence !== undefined && (!text(v.evidence) || v.evidence.length > TESTS_READY_EVIDENCE_MAX_CHARS)) return `testsReady evidence must be the pasted run as text, at most ${TESTS_READY_EVIDENCE_MAX_CHARS} characters`;
  return null;
}

/** The wait a worker declares while a Unity run of its own is in flight; the other waits are park objects (card 2400). */
const WAITING_ON_UNITY = 'unity';

/** A worker's status "blocked" is refused: blocked is derived from a wait, and a worker sets one with waitingOn. */
const BLOCKED_STATUS_REFUSAL = `status "blocked" is derived from a wait, never set by hand. Park a card that waits on something outside you with ${WORKER_WAIT_FORMS}; it leaves your open cards and comes back when the wait ends. For a pick from Lime, message boss the decision instead`;

/** The first field with a wrong type, as a reason, or null. */
function badField(b: Raw, allowBlocked = false): string | null {
  if (b.status !== undefined && !(TASK_STATUSES as readonly unknown[]).includes(b.status) && !(allowBlocked && b.status === 'blocked')) {
    return `status must be one of ${TASK_STATUSES.join(', ')}`;
  }
  for (const f of ['notesAppend', 'briefAppend', 'title']) if (b[f] !== undefined && !text(b[f])) return `${f} must be non-empty text`;
  if (b.waitingOn !== undefined && b.waitingOn !== null && b.waitingOn !== WAITING_ON_UNITY) {
    const bad = workerWaitShapeError(b.waitingOn);
    if (bad) return bad;
  }
  if (b.bugFix !== undefined && typeof b.bugFix !== 'boolean') return 'bugFix must be true or false';
  if (b.dirtyWorktreeResolution !== undefined && b.dirtyWorktreeResolution !== null && b.dirtyWorktreeResolution !== 'keep' && b.dirtyWorktreeResolution !== 'discard') return 'dirtyWorktreeResolution must be "keep", "discard" or null';
  for (const f of ['result', 'description', 'assignee', 'project', 'notes', 'brief']) if (b[f] !== undefined && typeof b[f] !== 'string') return `${f} must be text`;
  if (b.nickname !== undefined && b.nickname !== null) {
    if (typeof b.nickname !== 'string') return 'nickname must be text';
    const trimmed = b.nickname.trim();
    if (trimmed.length > 20) return 'nickname must be at most 20 characters';
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length > 3) return 'nickname must be at most 3 words';
  }
  if (b.priority !== undefined && !isTaskPriority(typeof b.priority === 'string' ? b.priority.trim().toLowerCase() : b.priority)) return `priority must be one of ${AGENT_PRIORITIES.join(', ')}`;
  if (b.difficulty !== undefined && b.difficulty !== null && !isDifficulty(b.difficulty)) return `difficulty must be one of ${DIFFICULTIES.join(', ')}, or null to clear it`;
  if (b.kind !== undefined && b.kind !== null && !isWorkKind(b.kind)) return `${workKindError(b.kind)}, or null to clear it`;
  if (b.needs !== undefined && b.needs !== null && !isCardNeeds(b.needs)) return `needs must be a list of ${CARD_NEEDS.join(', ')}, or null to clear it`;
  if (b.backloggedAt !== undefined && b.backloggedAt !== null && !text(b.backloggedAt)) return 'backloggedAt must be an ISO time, or null to bring the card back';
  if (b.dependsOn !== undefined && !(Array.isArray(b.dependsOn) && b.dependsOn.every((d) => typeof d === 'string'))) return 'dependsOn must be a list of card ids';
  if (b.fence !== undefined && !(Array.isArray(b.fence) && b.fence.every((g) => typeof g === 'string' && g.trim().length > 0))) return 'fence must be a list of non-empty strings';
  if (b.netAllow !== undefined && !(Array.isArray(b.netAllow) && b.netAllow.every((h) => typeof h === 'string' && h.trim().length > 0))) return 'netAllow must be a list of host names';
  if (b.humanQAAppend !== undefined) {
    const qa = b.humanQAAppend;
    if (!isRaw(qa) || !text(qa.q) || (qa.askedAt !== undefined && typeof qa.askedAt !== 'string')) return 'humanQAAppend must be {"q": "...", "askedAt"?: "<iso>", "answers"?: "yes_no" | ["A", "B", ...]}';
    if (qa.answers !== undefined && !isQAAnswers(qa.answers)) return 'humanQAAppend answers must be "yes_no" or two or more option labels';
    if (qa.tokensAsk !== undefined && typeof qa.tokensAsk !== 'boolean') return 'humanQAAppend tokensAsk must be true or false';
    if (qa.answers === undefined && qa.secret === undefined && !isRaw(b.approveAction)) return 'humanQAAppend without answers, approveAction (on_approve) or secret is not a decision Lime can answer on the phone or desktop; ask it with ask_lime kind "decision" and answers "yes_no" or the option labels (create_card question_md + answers), or send the note as resultsAppend';
    if (qa.secret !== undefined) {
      if (!secretSlotBackend(qa.secret)) return 'humanQAAppend secret must be "apikey:<backend>" for a known backend';
      if (qa.answers !== undefined || b.approveAction !== undefined) return 'humanQAAppend secret is a key field; it takes no answers or approveAction';
    }
  }
  if (b.mergesAppend !== undefined) {
    const m = b.mergesAppend;
    if (!isRaw(m) || typeof m.sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(m.sha) || !text(m.repo) || !text(m.target)) return 'mergesAppend must be {"sha": "<commit>", "repo": "<path>", "target": "<branch>"}';
  }
  if (b.resultsAppend !== undefined) {
    const r = b.resultsAppend;
    if (!isRaw(r) || !text(r.text) || !isResultLabel(r.label)) return `resultsAppend must be {"text": "...", "label": ${RESULT_LABELS.map((l) => `"${l}"`).join(' | ')}}`;
    const asks = questionShapedResult(String(r.text));
    if (asks) return `resultsAppend text asks for Lime's call ("${asks}"); a result has nothing to answer. Send the question as humanQAAppend {"q": "..."}`;
    if (r.images !== undefined || r.videos !== undefined) return 'resultsAppend images and videos are copied and embedded by patch_card; send the patch through patch_card, not a raw task-patch';
    const media = mediaPathInProse(String(r.text));
    if (media) return `resultsAppend text names a ${media.kind} file in plain text (${media.path}); a plain path embeds nothing, so Lime sees text. Send it as resultsAppend ${media.kind === 'video' ? 'videos' : 'images'}: ["${media.path}"] on patch_card and the harness copies it and embeds it.`;
  }
  if (b.approveAction !== undefined && b.approveAction !== null) {
    const bad = validateApproveAction(b.approveAction);
    if (bad) return bad;
    if (b.humanQAAppend === undefined) return 'approveAction must come with the humanQAAppend question it belongs to';
  }
  if (b.difficultyReason !== undefined && typeof b.difficultyReason !== 'string') return 'difficultyReason must be text';
  if (b.engine !== undefined && b.engine !== null) {
    const parsed = parseModelEntry(b.engine);
    if (!parsed.ok) return parsed.reason;
  }
  if (b.engineQuote !== undefined && typeof b.engineQuote !== 'string') return 'engineQuote must be text';
  if (b.backlogQuote !== undefined && typeof b.backlogQuote !== 'string') return 'backlogQuote must be text';
  if (b.kindReason !== undefined && typeof b.kindReason !== 'string') return 'kindReason must be text';
  if (b.merge !== undefined && typeof b.merge !== 'boolean') return 'merge must be a boolean';
  if (b.approvalRequired !== undefined && typeof b.approvalRequired !== 'boolean') return 'approvalRequired must be a boolean';
  if (b.tests !== undefined && typeof b.tests !== 'boolean') return 'tests must be true or false';
  if (b.lane !== undefined && laneError(b.lane)) return laneError(b.lane) as string;
  if (b.testsReady !== undefined) {
    const bad = badTestsReady(b.testsReady);
    if (bad) return bad;
  }
  if (b.escalate !== undefined && !(isRaw(b.escalate) && text(b.escalate.reason))) return ESCALATE_FORM;
  if (b.steps !== undefined && b.steps !== null) {
    const bad = stepsError(b.steps);
    if (bad) return bad;
  }
  if (b.stepDone !== undefined && !isStepDone(b.stepDone)) return STEP_DONE_FORM;
  return null;
}

const STEP_DONE_FORM = 'stepDone must be {"step": <the current step number>, "summary": "<what the step produced>"}';

function isStepDone(v: unknown): v is { step: number; summary: string } {
  return isRaw(v) && Object.keys(v).every((k) => k === 'step' || k === 'summary')
    && typeof v.step === 'number' && Number.isInteger(v.step) && v.step >= 1 && text(v.summary);
}

/** Why `stepDone` cannot finish its step on `card` (with this patch's steps and testsReady
 *  folded in), or the stepsDone entry to append. */
function planStepDone(card: Raw, b: Raw, sender: string, now: string): Raw | string {
  const sd = b.stepDone as { step: number; summary: string };
  const after: Raw = { ...card, ...(b.steps !== undefined ? { steps: b.steps ?? undefined } : {}), ...(b.testsReady !== undefined ? { testsReady: b.testsReady } : {}) };
  const cur = currentStep(after);
  if (sd.step !== cur.number) return `stepDone step ${sd.step} is not the current step: ${String(card.id)} is on ${stepLabel(cur)}`;
  if (cur.tests) return `stepDone cannot finish step ${sd.step} (${cur.title}): the tests step finishes with testsReady once its failing tests are committed`;
  if (cur.number === cur.total) return `stepDone cannot finish step ${sd.step}, the last step: finish the card with a done message (it parks the card for review; Camp closes it after merge)`;
  const step = cardSteps(after)[cur.number - 1];
  if (isDesignStep(step)) return planDesignStepDone(card, b, cur.number, sd.summary.trim(), now);
  const prior = Array.isArray(card.stepsDone) ? card.stepsDone : [];
  return { stepsDone: [...prior, { step: cur.number, title: step.title, ...(step.kind ? { kind: step.kind } : {}), summary: sd.summary.trim(), by: sender, at: now }] };
}

/** Card 2228: the design stepDone queues Camp's review of the brief's table instead of finishing the step; the review
 *  (designReview.ts) finishes it when clean. The rows are snapshotted so the tests check reads what was reviewed. */
function planDesignStepDone(card: Raw, b: Raw, step: number, summary: string, now: string): Raw | string {
  const prior = isRaw(card.designReview) ? card.designReview : undefined;
  if (prior?.state === 'pending') return `stepDone refused: the design review of step ${step} is still running; Camp finishes the step or sends it back when it ends`;
  if (prior?.held === true) return `stepDone refused: the design review of step ${step} is held for the Boss after ${String(prior.round ?? '?')} rounds; wait for the Boss's rework`;
  const base = b.brief !== undefined ? b.brief : card.brief;
  const add = typeof b.briefAppend === 'string' ? b.briefAppend.trim() : '';
  const brief = [typeof base === 'string' ? base : '', add].filter(Boolean).join('\n');
  const fromSummary = parseDesignTable(summary);
  const parsed = fromSummary.error === undefined ? fromSummary : parseDesignTable(brief);
  if (parsed.error !== undefined) return `stepDone refused: the design step needs a design table in the card brief (${parsed.error})`;
  return { designReview: { state: 'pending', step, rows: parsed.rows, summary, requestedAt: now, ...designRound(prior) } };
}

/** Card 3437: the round this stepDone's review runs. A blocking review moves to the next round and hands it that round's
 *  findings and rows; a review that failed to run retries its round; the first request, or one after a pass, is round 1. */
function designRound(prior: Raw | undefined): Raw {
  const round = typeof prior?.round === 'number' && prior.round >= 1 ? prior.round : 1;
  if (prior?.state === 'blocking') return { round: round + 1, priorFindings: Array.isArray(prior.findings) ? prior.findings : [], priorRows: Array.isArray(prior.rows) ? prior.rows : [] };
  if (prior?.state === 'failed') return { round, ...(Array.isArray(prior.priorFindings) ? { priorFindings: prior.priorFindings } : {}), ...(Array.isArray(prior.priorRows) ? { priorRows: prior.priorRows } : {}) };
  return { round: 1 };
}

/** Card 3437: the Boss narrows a passed design to the rows named by test in `designRows` (the rest moved to another
 *  card), so the tests gate asks only for those. Only rows the review passed may be kept. */
function planDesignRows(card: Raw, names: unknown, now: string): Raw | string {
  if (!Array.isArray(names) || !names.length || !names.every((n) => typeof n === 'string' && n.trim())) return 'designRows must list the test names of the design rows to keep';
  const dr = isRaw(card.designReview) ? card.designReview : undefined;
  if (dr?.state !== 'passed') return `designRows narrows a passed design review; ${String(card.id)}'s design review has not passed`;
  const rows = (Array.isArray(dr.rows) ? dr.rows : []).filter((r): r is DesignRow => isRaw(r) && typeof r.test === 'string');
  const want = names.map((n) => (n as string).trim());
  const unknown = want.filter((n) => !rows.some((r) => r.test === n));
  if (unknown.length) return `designRows may keep only rows the design review passed; not among them: ${unknown.map((n) => `"${n}"`).join(', ')}`;
  return { designReview: { ...dr, rows: rows.filter((r) => want.includes(r.test)), narrowedAt: now, narrowedFrom: rows.length } };
}

/** Card 2228: why a worker's testsReady on a card with a design step is refused, or undefined. The review must have
 *  passed, and the tests at the head must name one test per row the review passed. */
function designTestsError(card: Raw, ready: { branch: string; worktree: string; head: string }, head: string, titlesAt: (w: string, b: string, h: string) => string[] | undefined): string | undefined {
  if (!cardSteps(card).some(isDesignStep)) return undefined;
  const dr = isRaw(card.designReview) ? card.designReview : undefined;
  if (dr?.state !== 'passed') {
    const now = dr?.state === 'pending' ? 'is still running' : dr?.state === 'blocking' ? 'sent the table back; fix it and send the design stepDone again' : dr?.state === 'failed' ? 'did not run; send the design stepDone again' : 'has not run; finish the design step with stepDone first';
    return `testsReady refused: the design review has not passed (it ${now})`;
  }
  // A card sent back to its design step has no stepsDone entry for it: the earlier pass no longer vouches for the table.
  const stepsDone = Array.isArray(card.stepsDone) ? card.stepsDone : [];
  if (!stepsDone.some((s) => isRaw(s) && s.step === dr.step)) return `testsReady refused: the card was sent back to its design step after the review passed; finish the design step with stepDone again`;
  const rows = (Array.isArray(dr.rows) ? dr.rows : []).filter((r): r is DesignRow => isRaw(r) && typeof r.test === 'string');
  const titles = titlesAt(ready.worktree, ready.branch, head);
  if (!titles) return `testsReady refused: Camp could not read the test names at ${head.slice(0, 9)} on ${ready.branch} to check one test per design row; check the worktree, then send it again`;
  const missing = designRowsMissing(rows, titles);
  if (!missing.length) return undefined;
  return `testsReady refused: the tests cover ${rows.length - missing.length} of ${rows.length} design rows; add a test named for each missing row: ${missing.map((r) => `"${designPartsMissing(r, titles).join('"; "')}" (${r.state}: ${r.path})`).join('; ')}`;
}

const ESCALATE_FORM = 'escalate needs a reason: {"escalate": {"reason": "<why a strong model is not enough>"}}';

/** One note line the Boss wrote on a card, typed so the wake prompt never guesses the author from text. */
export interface BossNote { at: string; text: string }

/** How many Boss note lines a card keeps; the wake prompt shows only the newest few. */
export const BOSS_NOTES_KEEP = 4;

/** Copy the plain fields of `b` that `apply` folds in specially. */
function plainFields(b: Raw): Raw {
  const out: Raw = {};
  for (const [k, v] of Object.entries(b)) if (k !== 'id' && k !== 'notesAppend' && k !== 'briefAppend' && k !== 'humanQAAppend' && k !== 'resultsAppend' && k !== 'mergesAppend') out[k] = v;
  delete out.escalate;
  delete out.stepDone;
  delete out.waitingOn;
  delete out.bossNotes;
  delete out.designRows;
  return out;
}

/** "yes_no", or two or more non-empty option labels: what an ask's answers may be. */
export function isQAAnswers(v: unknown): v is 'yes_no' | string[] {
  return v === 'yes_no' || (Array.isArray(v) && v.length >= 2 && v.every((a) => typeof a === 'string' && a.trim().length > 0));
}

function withAppends(card: Raw, b: Raw, now: string, sender: string, fullHead?: string, target?: (card: Raw) => EscalationTarget | undefined, derivedThen: TestsThen = 'implement', doneAutoBlock = false): Raw | string {
  const out = plainFields(b);
  if (isRaw(b.testsReady)) {
    out.testsReady = { branch: b.testsReady.branch, worktree: b.testsReady.worktree, head: fullHead ?? b.testsReady.head, then: derivedThen, uncovered: normalizeUncovered(b.testsReady.uncovered), ...(typeof b.testsReady.evidence === 'string' ? { evidence: b.testsReady.evidence.trim() } : {}), declaredAt: now };
  }
  delete out.difficultyReason;
  delete out.engineQuote;
  delete out.backlogQuote;
  if (out.difficulty === null) out.difficulty = undefined;
  if (b.engine !== undefined) {
    const oldEngine = typeof card.engine === 'string' ? card.engine : null;
    const nextEngine = b.engine === null ? null : (() => {
      const parsed = parseModelEntry(b.engine);
      return parsed.ok ? entryLabel(parsed.entry) : null;
    })();
    out.engine = nextEngine ?? undefined;
    if (nextEngine !== oldEngine) {
      const history = Array.isArray(card.engineHistory) ? card.engineHistory : [];
      const quote = typeof b.engineQuote === 'string' ? b.engineQuote.trim() : '';
      out.engineHistory = [...history, { old: oldEngine, new: nextEngine, who: sender, when: now, quote }];
    }
  }
  if (out.kind === null) out.kind = undefined;
  if (out.lane === null) out.lane = undefined;
  if (out.reviewPassed === null) out.reviewPassed = undefined;
  if (out.testsReady === null) out.testsReady = undefined;
  if (out.steps === null) out.steps = undefined;
  else if (Array.isArray(out.steps)) out.steps = cardSteps({ steps: out.steps });
  if (typeof out.kindReason === 'string') {
    const trimmed = out.kindReason.trim();
    out.kindReason = trimmed ? trimmed : undefined;
  }
  if ('needs' in out) out.needs = Array.isArray(out.needs) && out.needs.length ? [...new Set(out.needs as string[])] : undefined;
  if (out.backloggedAt === null) out.backloggedAt = undefined;
  if (doneAutoBlock) {
    out.review = { requestedAt: now };
  }
  if (isRaw(b.testsReady) && derivedThen === 'handoff') {
    out.review = { head: fullHead ?? String(b.testsReady.head), requestedAt: now };
  }
  if (b.status === 'done') {
    out.review = undefined;
    out.bossTriage = undefined;
    out.unityBroker = undefined;
    out.parkedFrom = undefined;
    out.parkedAt = undefined;
  }
  const getsRealWait = b.humanQAAppend !== undefined
    || text(b.backloggedAt)
    || (Array.isArray(b.dependsOn) && b.dependsOn.length > 0)
    || out.review !== undefined;
  if (getsRealWait && card.bossTriage !== undefined) {
    out.bossTriage = undefined;
  }
  if (out.nickname === null || out.nickname === '') out.nickname = undefined;
  else if (typeof out.nickname === 'string') out.nickname = out.nickname.trim();
  if (b.notesAppend !== undefined) {
    const prior = out.notes !== undefined ? out.notes : card.notes;
    const joined = joinNote(prior, String(b.notesAppend).trim());
    if (joined === undefined) return 'this card\'s notes are not text or a list; ask the Boss to change them';
    out.notes = joined as typeof out.notes;
  }
  if (b.briefAppend !== undefined) {
    const prior = out.brief !== undefined ? out.brief : card.brief;
    if (prior !== undefined && prior !== null && typeof prior !== 'string') return 'this card\'s brief is not text; ask the Boss to change them';
    const add = String(b.briefAppend).trim();
    out.brief = prior ? `${prior}\n${add}` : add;
  }
  if (b.humanQAAppend !== undefined) {
    const qa = b.humanQAAppend as Raw;
    const prior = Array.isArray(card.humanQA) ? card.humanQA : [];
    const entry: Raw = { q: qa.q, askedAt: typeof qa.askedAt === 'string' ? qa.askedAt : now, askedBy: sender };
    if (isQAAnswers(qa.answers)) entry.answers = qa.answers;
    if (qa.tokensAsk === true) entry.tokensAsk = true;
    if (secretSlotBackend(qa.secret)) entry.secret = qa.secret;
    out.humanQA = retireSupersededAsks({ humanQA: [...prior, entry] }, now).card.humanQA;
  }
  if (isRaw(b.mergesAppend)) {
    const prior = Array.isArray(card.merges) ? card.merges as Raw[] : [];
    const m = b.mergesAppend;
    const sha = String(m.sha).toLowerCase();
    out.merges = prior.some((x) => x.sha === sha && x.repo === m.repo) ? prior : [...prior, { sha, repo: String(m.repo), target: String(m.target) }];
  }
  if (isRaw(b.resultsAppend)) {
    const prior = Array.isArray(card.results) ? card.results : [];
    out.results = [...prior, { text: String(b.resultsAppend.text), label: b.resultsAppend.label, at: now }];
  }
  if (b.approveAction === null || b.merge === false) out.approveAction = undefined;
  else if (isRaw(b.approveAction) && isRaw(b.humanQAAppend)) {
    const qa = b.humanQAAppend;
    // The snapshot is the tokens this ask shows Lime: the card's tokens once this patch lands (limeApproval never rides along).
    const tokensShown = stripLimeApproval(b.tokens !== undefined ? b.tokens : card.tokens);
    out.approveAction = { ...b.approveAction, q: qa.q, askedAt: typeof qa.askedAt === 'string' ? qa.askedAt : now, tokensAtAsk: tokensShown ?? null };
  }
  if (b.difficulty !== undefined && b.difficulty !== card.difficulty) {
    const history = Array.isArray(card.difficultyHistory) ? card.difficultyHistory : [];
    out.difficultyHistory = [...history, { old: card.difficulty ?? null, new: b.difficulty ?? null, who: sender, when: now, reason: typeof b.difficultyReason === 'string' ? b.difficultyReason : '' }];
    // A difficulty change re-decides the walk, so an escalation on the card ends with it.
    if (card.escalation) out.escalation = null;
  }
  if ((b.status === 'todo' || b.status === 'doing') && card.status === 'done') {
    out.sendBacks = (typeof card.sendBacks === 'number' ? card.sendBacks : 0) + 1;
    const why = typeof b.notesAppend === 'string' && b.notesAppend.trim() ? b.notesAppend.trim() : `reopened by ${sender}`;
    out.sendBackHistory = [...(Array.isArray(card.sendBackHistory) ? card.sendBackHistory : []), { answer: why, when: now }];
    // A send-back ends the escalation of the round it sends back; an escalate below sets a new one.
    if (card.escalation) out.escalation = null;
  }
  if (isRaw(b.escalate)) {
    const reason = String(b.escalate.reason).trim();
    const to = target?.(card);
    out.escalation = { reason, by: sender, at: now, step: currentStep(card).number, ...(to ? { tier: to.tier, ...(to.from ? { from: to.from } : {}) } : {}) };
    // A small card that turns out bigger goes back to the normal pipeline (card 2195); only this card changes.
    if (isSmallCard(card)) out.lane = undefined;
    out.escalationHistory = [...(Array.isArray(card.escalationHistory) ? card.escalationHistory : []), { who: sender, when: now, reason }];
    const prior = out.notes !== undefined ? out.notes : card.notes;
    const line = to ? escalationLine(sender, reason, to) : `escalated to top by ${sender}: ${reason}`;
    const joined = joinNote(prior, line);
    if (joined !== undefined) out.notes = joined as typeof out.notes;
  }
  out.updatedAt = now;
  return out;
}


const NO_POOL_WORKERS_REFUSAL = 'no pool workers are configured (poolAssignment.workers is empty), so no worker would claim a pool card; name an assignee instead, or ask Lime to add pool workers';

/** Whether a worker is settled enough to lose an unstarted card: true, or the blocker in words (card 1864). */
export type PoolOwnerCheck = (id: string) => true | string;

/** The refusal for assigning a card to an agent nothing can launch; it names the pool as the route. */
export function switchedOffRefusal(assignee: string): string {
  return `${assignee} is switched off, so nothing would start this card. Send {assignment: "pool"} (no assignee) and a worker that can run it will claim it.`;
}

/** Statuses a card may leave the owner from: a blocked card is released as todo in the same patch (card camp-patch-unblock-to-pool-one-step). */
const RELEASABLE_FROM = new Set(['todo', 'blocked']);

/** Why a release is refused, naming the failed condition and the field to send instead (card 1864). */
function releaseRefusal(before: Raw, oldOwner: string, bossOwned: boolean, resulting: unknown, settled?: PoolOwnerCheck): string {
  const started = before.startedAt || before.doneAt || before.testsReady || before.testsCheckpoint || before.result ||
    before.claimStartedAt || before.heldAnswer || before.sendBacks ||
    (Array.isArray(before.stepsDone) && before.stepsDone.length) || (Array.isArray(before.results) && before.results.length);
  const code = before.kind === 'code';
  const returningPool = before.assignment === 'pool' && before.status === 'blocked';
  const why = before.assignment !== 'pool' && !bossOwned && !code ? `the card is ${String(before.assignment ?? 'manual')}, and only a pool card, a code card or the Boss's own card can be released to the pool`
    : !RELEASABLE_FROM.has(String(before.status)) ? `the card is ${String(before.status)} right now (a release is judged on the card's status before the patch) and its owner is not quota-blocked; only a todo or blocked card can be released`
    : resulting !== 'todo' ? `the edit leaves the card ${String(resulting)}; send status "todo" with the release`
    : !returningPool && (before.claimStartedAt || before.heldAnswer || (started && !code)) ? 'the card has been started (startedAt, a result, a claim start or steps done)'
    : !bossOwned ? (() => { const r = settled?.(oldOwner); return typeof r === 'string' ? r : 'the owner check is not wired (no settled check)'; })()
    : 'the edit is not an explicit pool edit';
  return `Releasing ownership of ${String(before.id ?? 'this card')} from ${oldOwner || 'its owner'} was refused: ${why}.`;
}

const POOL_GATE_FIELDS = ['assignment', 'assignee', 'status', 'reviewPassed', 'approveAction', 'netAllow', 'needs', 'supersededBy'];

export function normalizePoolEdit(before: Raw, edit: Raw, known?: ReadonlySet<string>, settled?: PoolOwnerCheck, bossId?: string, bossSender = false, ownerHeld = false, workerNeeds?: WorkerNeedsLookup): string | undefined {
  if (edit.assignment !== undefined && edit.assignment !== 'pool' && edit.assignment !== 'manual') return 'assignment must be pool or manual';
  if (edit.preferredAssignee !== undefined && edit.preferredAssignee !== null &&
      (typeof edit.preferredAssignee !== 'string' || !known?.has(edit.preferredAssignee))) {
    return 'preferredAssignee must name a known worker or be null';
  }
  const oldOwner = typeof before.assignee === 'string' ? before.assignee : '';
  if (before.assignment === 'pool' && edit.assignment === undefined && text(edit.assignee) && edit.assignee !== oldOwner) {
    edit.assignment = 'manual';
  }
  if (edit.assignment === 'manual') {
    if (!text(edit.assignee ?? before.assignee)) return 'Manual assignment needs an assignee.';
    if (edit.preferredAssignee != null) return 'preferredAssignee applies to pool cards.';
    Object.assign(edit, { claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, preferredAssignee: undefined });
    return;
  }
  const next = { ...before, ...edit };
  if (next.assignment !== 'pool') {
    if (edit.preferredAssignee != null) return 'preferredAssignee applies to pool cards.';
    return;
  }
  if (edit.assignment === 'pool' && text(edit.assignee)) return 'Choose either pool assignment or a manual assignee.';
  if (oldOwner && (edit.assignment === 'pool' || edit.assignee === '')) {
    // The release is judged on the status this patch sets, so a blocked card can be unblocked and pooled in one patch.
    const resulting = edit.status !== undefined ? edit.status : before.status;
    // A snip or other Boss-owned card carries no assignment field (manual by default), so only the
    // Boss's own cards may leave manual for the pool. Worker-owned cards must already be pool cards.
    const bossOwned = !!bossId && oldOwner === bossId;
    // A pool card returning from blocked (any kind) or a code card may go back to the pool after being started (cards 2113, 2177);
    // a todo card with claimStartedAt still blocks release so a recorded launch isn't yanked mid-start.
    // The Boss may release any started pool card that is todo or blocked: neither status means a worker is on it, and the refusal left no way out.
    const returningPool = (before.assignment === 'pool' && before.status === 'blocked') || (bossSender && before.assignment === 'pool');
    const code = before.kind === 'code';
    // A quota-blocked owner will not run any of its cards, so the Boss's explicit pool edit releases them from todo, doing or blocked (card 2259).
    const heldRelease = ownerHeld && bossSender && edit.assignment === 'pool' && (edit.status === undefined || edit.status === 'todo') &&
      (before.status === 'todo' || before.status === 'doing' || before.status === 'blocked');
    if (heldRelease) {
      edit.status = 'todo';
      next.status = 'todo';
    } else if (edit.assignment !== 'pool' || (before.assignment !== 'pool' && !bossOwned && !code) || !RELEASABLE_FROM.has(String(before.status)) || resulting !== 'todo' ||
        (!returningPool && (before.claimStartedAt || before.heldAnswer ||
        (!code && (before.startedAt || before.doneAt || before.testsReady || before.testsCheckpoint || before.result || before.sendBacks ||
        (Array.isArray(before.stepsDone) && before.stepsDone.length) ||
        (Array.isArray(before.results) && before.results.length))))) ||
        (!bossOwned && !bossSender && settled?.(oldOwner) !== true)) return releaseRefusal(before, oldOwner, bossOwned, resulting, settled);
    Object.assign(edit, { assignee: '', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, heldAnswer: undefined });
    next.assignee = '';
  }
  if (next.assignee === undefined || next.assignee === '') {
    // Card 3523: the Boss's doing patch on a released hand-off is a send-back: back to the pool, its author preferred.
    const author = cardOwner(before);
    if (next.status === 'doing' && bossSender && !oldOwner && author) {
      edit.status = 'todo';
      next.status = 'todo';
      if (!before.preferredAssignee && edit.preferredAssignee === undefined) edit.preferredAssignee = next.preferredAssignee = author;
    }
    if (next.status === 'doing') return 'An unclaimed pool card cannot be doing.';
    // A patch that closes or supersedes the card is not putting it into the pool's work (card 3064). Nor is one that
    // leaves the manual-assignment fields alone on a card already in the pool (notes, brief): it must not be refused
    // for a passed review it never touched (card 3990). The project and kind checks still run.
    const keepsGate = before.assignment === 'pool' && !POOL_GATE_FIELDS.some((k) => k in edit);
    // Card 3523: nor is a handed-off card waiting on the Boss (a review accept's reviewPassed, a merge ask): the pool
    // never claims it while it waits, and the hand-off released its assignee.
    const error = poolWorkError(next, keepsGate || edit.status === 'done' || edit.supersededBy !== undefined || handedOffWait(next));
    return error && needsChosenWorker(next as PoolCard) ? error + poolRefusalFix(next as PoolCard, [...(known ?? [])], bossId, workerNeeds) : error;
  }
  if (!text(next.assignee)) return 'A pool card needs an empty or valid assignee.';
}

/** Card 3390: a send-back ends the merge ask: clear the card's approveAction and dismiss its open question. */
export function endMergeAsk(card: Raw, patch: Raw, now: string): void {
  const action = isRaw(card.approveAction) ? card.approveAction : undefined;
  if (!action) return;
  const qa = Array.isArray(patch.humanQA) ? patch.humanQA : Array.isArray(card.humanQA) ? card.humanQA : null;
  if (qa) patch.humanQA = qa.map((e) => (isRaw(e) && e.q === action.q && !e.a && !e.dismissedAt ? { ...e, dismissedAt: now } : e));
  patch.approveAction = undefined;
}

/** A card's pending merge ask whose head already sits in its target is moot: the merge is
 *  done, so a Boss close clears the action and dismisses its question instead of holding. */
function dismissMootMergeAsk(card: Raw, patch: Raw, m: TaskMessageInput): void {
  const action = isRaw(card.approveAction) ? card.approveAction : undefined;
  if (!action || typeof action.repo !== 'string' || typeof action.target !== 'string' || typeof action.head !== 'string') return;
  if (!(m.headOnBranch ?? headOnBranch)(action.repo, action.target, action.head)) return;
  const qa = Array.isArray(patch.humanQA) ? patch.humanQA : Array.isArray(card.humanQA) ? card.humanQA : [];
  patch.humanQA = qa.map((e) => (isRaw(e) && e.q === action.q && !e.a && !e.dismissedAt ? { ...e, dismissedAt: m.now } : e));
  patch.approveAction = undefined;
}

/** Executed-test count in a node --test run (tap "# pass N" or spec "ℹ pass N"); 0 when absent. */
export function passedTests(output: string): number {
  const m = /(?:^|\n)\s*(?:#|ℹ)\s+pass\s+(\d+)/.exec(output);
  return m ? Number(m[1]) : 0;
}

/** The pin lane's gate: tests of existing behaviour must PASS on the merge base, and must really have run. */
export interface RedOnBaseReopen { body: Raw; reason: string; subject: string; dropReason: string }

function pinReopen(card: { id: unknown }, run: RedOnBaseResult): RedOnBaseReopen | null {
  const why = run.red
    ? `these tests fail on the merge base (${run.files.join(', ')}), so they do not pin behaviour that already works. If the behaviour is broken on base, this is a bug card: ask the Boss to drop the pin lane.`
    : passedTests(run.output) === 0 ? `the base run of ${run.files.join(', ')} executed no passing test, so nothing is pinned. Make the files run at least one test.` : '';
  if (!why) return null;
  return {
    subject: run.red ? `testsReady refused on ${String(card.id)}: these pin tests fail on the merge base` : `testsReady refused on ${String(card.id)}: these pin tests ran no passing test on the merge base`,
    dropReason: `the pin-lane base check refused testsReady (${run.red ? 'the tests fail on the merge base' : 'no test passed on the merge base'}), and the harness could not clear it`,
    body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness (pin lane): ${why}` },
    reason: `testsReady refused (pin lane: tests of existing behaviour must be green on the merge base): ${why}\nRun output (tail):\n${run.output}`,
  };
}

/** Card 2033: the refusal for a worker's testsReady whose new or changed tests all pass on the merge base's src. */
export function notCatchingBugReason(run: RedOnBaseResult): string {
  const reason = `testsReady refused: these tests do not catch the bug. Every new or changed test file (${run.files.join(', ')}) passes against the merge base's src, so none of them fails without your fix. Write a test that fails on the base, then send testsReady again. Run output (tail):\n${run.output}`;
  const landed = run.landed?.length ? `\nCommits on the base already name this card (${run.landed.join(', ')}): its fix may have landed while you worked. If so, do not rewrite the tests: send done saying "landed at ${run.landed[0]}" (the sha that landed it), and the harness routes it to the Boss as a close-as-landed, with no merge.` : '';
  if (!run.testsOnly) return `${reason}${landed}`;
  return `${reason}${landed}\nYour diff changes only test files, so a pasted run is accepted in its place: send testsReady again with its evidence set to the run of these tests against the old code (failing, or hung and killed), or with your fix reverted, as text: finish_card's evidence field, or testsReady.evidence in a task patch.`;
}

/** A coverage step's tests describe shipped behaviour, so one that fails on the merge base is wrong (or not coverage): the reopen refuses it. */
function coverageRedReopen(card: { id: unknown }, run: RedOnBaseResult): RedOnBaseReopen {
  return {
    subject: `testsReady refused on ${String(card.id)}: these coverage tests fail on the merge base`,
    dropReason: 'the coverage tests fail on the merge base, so testsReady was refused, and the harness could not clear it',
    body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness: coverage tests must pass on the merge base, but ${run.files.join(', ')} fail there; the tests step is open again` },
    reason: `testsReady refused: this is a coverage step (tests for behaviour already shipped), so every test must PASS against the merge base's src, and some of ${run.files.join(', ')} fail there. Fix the tests so they describe what the base does (or change the step kind to code if they test new behaviour), then send testsReady again. Run output (tail):\n${run.output}`,
  };
}

/** Card 2033: the harness's reopen of a testsReady the base run refused: testsReady cleared (the tests step is open again) plus the reason for the worker. Null when the run is red or could not run, or the card moved on (done, or its testsReady is no longer `head`). Card 2060: a tests-only card's green run is accepted when its testsReady carries the worker's pasted evidence. */
export function redOnBaseReopen(card: { id: unknown; status?: unknown; testsReady?: unknown; lane?: unknown; kind?: unknown; steps?: unknown }, head: string, run: RedOnBaseResult | null): RedOnBaseReopen | null {
  if (!run || card.status === 'done') return null;
  const ready = card.testsReady;
  if (!isRaw(ready) || ready.head !== head) return null;
  if (isPinCard(card)) return pinReopen(card, run);
  if (isCoverageCard(card as StepsCard)) return run.red ? coverageRedReopen(card, run) : null;
  if (run.red) return null;
  if (run.testsOnly && typeof ready.evidence === 'string' && ready.evidence.trim()) return null;
  return {
    subject: `testsReady refused on ${String(card.id)}: these tests do not catch the bug`,
    dropReason: 'the tests pass on the merge base, so testsReady was refused, and the harness could not clear it',
    body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness: these tests do not catch the bug (${run.files.join(', ')} pass on the merge base); the tests step is open again` },
    reason: notCatchingBugReason(run),
  };
}

/** What a waitingOn park or unpark (card 2400) adds to the patch, or why it is refused. A worker parks its own open
 *  card, the Boss any open card (a doing card goes back to todo, so it holds no restart); waitingOn null lifts a park,
 *  from the worker or the Boss, only with a notesAppend saying what changed. A worker cannot start a card its park still holds. */
function planPark(card: Raw, b: Raw, m: TaskMessageInput, id: string, patch: Raw): Raw | string {
  const held = workerWaitOf(card);
  const passed = held?.kind === 'date' && Date.parse(m.now) >= Date.parse(held.until);
  const holds = held !== null && !passed && computeWaitingOn(card, m.tasks).some((w) => w.kind === held.kind && (held.kind !== 'card' || (w.kind === 'card' && w.id === held.id)));
  if (b.waitingOn === null) {
    if (!held) return `waitingOn null lifts a park, and ${id} is not parked`;
    if (!text(b.notesAppend)) return 'waitingOn null lifts a park only with a notesAppend saying what changed';
    return { workerWait: undefined };
  }
  if (isRaw(b.waitingOn)) {
    if (card.status === 'done') return `waitingOn cannot park ${id}: it is done`;
    const wait = planWorkerWait(b.waitingOn, id, m.tasks, m.now);
    if (typeof wait === 'string') return wait;
    return { workerWait: wait, ...(b.status === 'doing' || (b.status === undefined && card.status === 'doing') ? { status: 'todo' } : {}) };
  }
  if (!m.isBoss && b.status === 'doing' && passed) {
    // The date it waited on is behind us: the patch lifts the park itself, no need to wait for the next worker-wake beat.
    const prior = patch.notes !== undefined ? patch.notes : card.notes;
    const note = `park released: the date it waited on (${held.until}) has passed.`;
    const joined = joinNote(prior, note);
    return joined === undefined ? { workerWait: undefined } : { workerWait: undefined, notes: joined as typeof patch.notes };
  }
  if (!m.isBoss && b.status === 'doing' && holds) {
    return `${id} is parked (waitingOn ${held.kind}); lift the park with waitingOn null and a notesAppend saying what changed, then start it`;
  }
  return {};
}

export function planTaskMessage(m: TaskMessageInput): TaskPlan {
  const derivedThen = testsReadyThen(m.senderRole);
  let b = parseBody(m.body);
  if (!b) return { ok: false, reason: 'body must be a JSON object' };
  let id = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : undefined;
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
  const allowed = m.act === 'task-create' ? BOSS_CREATE : m.isBoss ? BOSS_PATCH : WORKER_PATCH;
  const extra = Object.keys(b).filter((k) => !allowed.has(k));
  if (extra.length) return { ok: false, id, reason: `field${extra.length > 1 ? 's' : ''} not allowed: ${extra.join(', ')} (allowed: ${[...allowed].join(', ')})` };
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
    const rest = withAppends({}, b, m.now, m.sender) as Raw;
    const card: Raw = { id: newId, status: 'todo', dependsOn: [], createdAt: m.now, ...rest };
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
    const assignmentError = normalizePoolEdit({}, card, m.knownAgentIds, undefined, m.bossId, m.isBoss, false, m.workerNeeds);
    if (assignmentError) return { ok: false, id: newId, reason: assignmentError };
    if (typeof card.assignee === 'string' && card.assignee && m.agentOff?.(card.assignee)) return { ok: false, id: newId, reason: switchedOffRefusal(card.assignee) };
    if (card.assignment === 'pool' && card.status === 'todo' && m.poolWorkers === 0) return { ok: false, id: newId, reason: NO_POOL_WORKERS_REFUSAL };
    if (card.status === 'done' && card.merge !== false && card.project === 'PokeCamp') {
      const tokensErr = tokensCloseError(newId, card, b);
      if (tokensErr) return { ok: false, id: newId, reason: tokensErr };
    }
    if (card.status === 'done' && card.merge !== false && m.sender !== 'harness') {
      const videoErr = videoCloseError(newId, card, b, m.fileExists ?? fileOnDisk);
      if (videoErr) return { ok: false, id: newId, reason: videoErr };
    }
    if (card.status === 'doing') {
      const startCheck = canStartTask(card as TaskLike, cards as TaskLike[]);
      if (!startCheck.ok) return { ok: false, id: newId, reason: startCheck.reason ?? 'dependencies are not done' };
    }
    return { ok: true, kind: 'create', id: newId, card, fields, ...(difficultyRaised ? { difficultyRaised } : {}) };
  }

  if (!id) return { ok: false, reason: 'body needs the card "id"' };
  if (!fields.length) return { ok: false, id, reason: 'nothing to change' };
  const card = cards.find((c) => c.id === id);
  if (!card) return { ok: false, id, reason: `no card ${id}` };
  if (!m.isBoss && card.assignee !== m.sender) return { ok: false, id, reason: `card ${id} is not assigned to you` };
  // Card 827: the Boss accepts the commits whose game-writing load could not be read; the sweep re-drives the done.
  if ('writingLoadAccept' in b) {
    if (b.writingLoadAccept !== true) return { ok: false, id, reason: 'writingLoadAccept must be true' };
    const hold = card.writingLoadHold as { keys: string[]; done?: unknown } | undefined;
    const acc = applyLoadAccept({ hold, accepted: Array.isArray(card.writingLoadAccepted) ? card.writingLoadAccepted as string[] : [] }, m.isBoss && m.sender !== 'harness' ? 'boss' : 'worker');
    if (!acc.ok) return { ok: false, id, reason: acc.reason ?? 'writingLoadAccept refused' };
    b = { ...b, writingLoadAccepted: acc.accepted, writingLoadHold: undefined, ...(hold?.done ? { playerTextRedrive: hold.done } : {}) };
    delete b.writingLoadAccept;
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
      const rv = reviewVerdictsCloseError(card, b, cards, m.reviewFindingIds?.(card) ?? [], m.reviewerId);
      if (rv) return { ok: false, id, reason: rv };
    }
    if (m.sender !== 'harness' && b.merge !== false && card.merge !== false) {
      const videoErr = videoCloseError(id, card, b, m.fileExists ?? fileOnDisk);
      if (videoErr) return { ok: false, id, reason: videoErr };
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
  const stepDone = b.stepDone !== undefined ? planStepDone(card, b, m.sender, m.now) : undefined;
  if (typeof stepDone === 'string') return { ok: false, id, reason: stepDone };
  const designRows = b.designRows !== undefined ? planDesignRows(card, b.designRows, m.now) : undefined;
  if (typeof designRows === 'string') return { ok: false, id, reason: designRows };
  if (b.tokens !== undefined) { const e = tokensError(b.tokens); if (e) return { ok: false, id, reason: e }; }
  if (b.reviewVerdicts !== undefined) { const e = reviewVerdictsError(b.reviewVerdicts, [], () => true); if (e) return { ok: false, id, reason: e }; }
  if (b.coverage !== undefined) { const e = coverageError(b.coverage, ...stepsFor(cardSteps(withPatchSteps(card, b))), followUpError(cards, id)); if (e) return { ok: false, id, reason: e }; }
  const patch = withAppends(card, b, m.now, m.sender, fullHead, m.escalationTarget, derivedThen, m.doneAutoBlock === true);
  if (typeof patch === 'string') return { ok: false, id, reason: patch };
  if (patch.sendBacks !== undefined) {
    // Card 2450: the head sent back, so a done at it (or before it) is refused rather than merged again.
    const rejected = sentBackWorkHead(card, m.worktreeHead);
    if (rejected) patch.sentBackHead = { head: rejected, at: m.now, by: m.sender };
  }
  if (m.isBoss && (b.status === 'todo' || b.status === 'doing')) {
    if (card.review !== undefined) patch.review = undefined;
    if (card.verifying !== undefined) patch.verifying = undefined;
    if (card.bossTriage !== undefined) patch.bossTriage = undefined;
    // Card 3390: a send-back ends every Boss wait, the merge ask included; one left would flip the card back to todo.
    if (b.approveAction === undefined) endMergeAsk(card, patch, m.now);
  }
  // Only the Boss's own notesAppend is Boss-authored; harness bookkeeping lines never are.
  if (m.isBoss && m.sender !== 'harness' && typeof b.notesAppend === 'string' && b.notesAppend.trim()) {
    const prior = Array.isArray(card.bossNotes) ? (card.bossNotes as BossNote[]) : [];
    patch.bossNotes = [...prior, { at: m.now, text: b.notesAppend.trim() }].slice(-BOSS_NOTES_KEEP);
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
    return { ok: false, id, reason: `waitingOn "unity" is a wait on a blocked card: drop status "${String(b.status)}" from the patch, or send status "blocked"` };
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
    const ownerHeld = typeof card.assignee === 'string' && card.assignee !== '' && m.ownerQuotaBlocked?.(card.assignee) === true;
    const assignmentError = normalizePoolEdit(card, patch, m.knownAgentIds, m.poolOwnerSettled, m.bossId, m.isBoss, ownerHeld, m.workerNeeds);
    if (assignmentError) return { ok: false, id, reason: assignmentError };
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

export function taskPatchHowTo(): string {
  return 'tasks.json is read-only for agents. Change your card with the camp tool patch_my_card {id, ...only the fields you change}: status "doing", notesAppend, result (the outcome summary), brief or briefAppend (handoff context), stepDone {step, summary}, escalate {reason}, tokens, waitingOn. It returns after the harness applied or refused the edit, with why. Only the Boss sets a card to done. When your work is finished, call finish_card {cardId, brief, summary, paths?, uncovered?, testsRun?} once: it commits the paths you name (or refuses with the dirty files), writes the brief, sends your done to the Boss, files the card\'s inbox notices and returns one line. When your failing tests are committed on a branch, call finish_card with uncovered (it sends the testsReady handoff): one {step, why} per original step these tests do not cover ([] if every step has a test; re-read the original proposal, not just your tests); the harness sets the handoff from your role and refuses a head that is not on the branch. With an "implement" handoff it takes over: it writes your handoff and restarts you fresh on this card on your current model, so end your turn; do not implement in this session. If your model cannot handle the card, call patch_my_card with escalate {reason}: your next fresh session starts one tier above the model you run on now (capped at top), and the reason goes in the card notes. A card\'s steps (shown on its line in my-tasks.md, the current one named) each carry a work kind, and your engine follows the current step\'s kind. Finish a step that is neither the tests step nor the last with patch_my_card stepDone; when the next step\'s kind differs, the harness writes your handoff and restarts you fresh on it, so end your turn after sending it. For a status message to the Boss or another agent use the camp tool inform {to, subject, body}.';
}

/** The Boss's version: it creates cards and may change any field it plans with. */
export function taskCardHowToBoss(outboxDir: string): string {
  const pool = 'For generic code, research or neural-net, use "assignment":"pool" instead of assignee, optionally with "preferredAssignee":"<worker-id>".';
  return `tasks.json is read-only for you too; the harness is its only writer. Write ONE JSON file into ${outboxDir} per edit: {"to":"harness","act":"task-create","body":{"id":"<new-id>","title":"...","assignee":"<agent-id>","project":"...","priority":"high|medium|low","description":"..."}} adds a card (status todo wakes its assignee; a card whose dependsOn has an unfinished card or carries humanQAAppend derives blocked automatically, so never set status "blocked"), and {"to":"harness","act":"task-patch","body":{"id":"<card-id>", ...only the fields you change}} edits one: status (todo|doing|done), title, description, assignee, priority, project, dependsOn, notes, notesAppend, brief, briefAppend, result, merge (false when closing a card as dropped so its branch is not merged), humanQAAppend {"q":"..."} (a decision Lime must answer), resultsAppend {"text":"...","label":"answer|check"} (Results tab, nothing to answer), difficulty (easy|normal|hard: the assignee's model at its next fresh session), steps (an ordered list of {"title","kind"} when one card holds work of more than one kind, e.g. measure and capture visual-judgment, then implement code; a step may add "difficulty" (easy|normal|hard) when it differs from the card's, e.g. an easy tests step on a hard card; null clears it), testsReady, tokens (PokeCamp cards: send {net: lower|same|higher, adds, removes, payer, reason} before your done; the harness holds the merge of a PokeCamp done whose card has no valid tokens, and net higher waits for Lime's approval, which the harness records itself when Lime answers your ask_lime on_approve; never write limeApproval). A refused edit comes back to your inbox with the reason. ${pool}`;
}

const RESULT_VIDEO_PATH = /\.(?:mp4|m4v|webm|mov|mkv)$/i;
const RESULT_IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** A local video or image path named in resultsAppend text outside a code span or an image embed: prose that Lime sees as text, not media. */
export function mediaPathInProse(text: string): { path: string; kind: 'video' | 'image' } | null {
  const prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ');
  for (const token of prose.split(/[\s()<>"'\[\]]+/)) {
    const p = token.replace(/[.,;:]+$/, '');
    if (!p.includes('/')) continue;
    if (RESULT_VIDEO_PATH.test(p)) return { path: p, kind: 'video' };
    if (RESULT_IMAGE_PATH.test(p)) return { path: p, kind: 'image' };
  }
  return null;
}
