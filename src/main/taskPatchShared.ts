/** Card 921: shared constants, types and tiny helpers of the card-patch rules; split out of taskPatch.ts, moves only. */

import { type TestsThen } from '../shared/agentRole';
import { type SpawnedWorkerRecord } from '../shared/spawnedWorkers';
import { type EscalationTarget } from '../shared/modelTiers';
import { type DifficultyRaised } from './claudeConfigFence';
import { headOnBranch } from './approvedMerge';
import { type WorkerNeedsLookup } from '../shared/poolCard';
import { type HeldPieceRecord } from '../shared/heldPiece';
import { type Opportunity } from '../shared/opportunities';
import { type AgentModelEntry } from '../shared/modelEntry';

/** One policy for appending a line to a card's notes: text joins with a newline, a list keeps its entries and gains the line,
 *  empty becomes the line. Any other shape returns undefined: the caller leaves the notes alone rather than overwrite them. */
export function joinNote(prior: unknown, line: string): string | string[] | undefined {
  if (prior === undefined || prior === null || prior === '') return line;
  if (typeof prior === 'string') return `${prior}\n${line}`;
  if (Array.isArray(prior) && prior.every((e) => typeof e === 'string')) return [...(prior as string[]), line];
  return undefined;
}

/** A done report or worker note that declares a review still pending ("Snivy gate requested", "awaiting Lime"). */
export const PENDING_GATE_RE =
  /(?:snivy|taste)\s+(?:gate|review)\s+(?:is\s+)?(?:requested|pending|open|awaiting)|(?:gate|review)\s+(?:is\s+)?(?:requested|pending)\b|awaiting\s+(?:lime|snivy)\b|lime\s+(?:review\s+)?ask\s+(?:after|pending|next)|pending\s+(?:lime|snivy)\b/i;

/** A worker's own declaration of a pending gate, typed when its note is written so merge time never reads note prose:
 *  notes also hold harness, reviewer and Boss lines that quote these phrases. It lasts until the next send-back. */
export interface PendingGate { at: string; by: string; note: string; round: string }

export function gateRound(card: Record<string, unknown>): string {
  const design = card.designReview as { round?: number } | undefined;
  return `${typeof card.sendBacks === 'number' ? card.sendBacks : 0}:${design?.round ?? 0}`;
}

export function hasPendingGate(card: Record<string, unknown>): boolean {
  return (card.pendingGate as PendingGate | undefined)?.round === gateRound(card);
}

export const TASK_ACTS = ['task-patch', 'task-create'] as const;
export type TaskAct = (typeof TASK_ACTS)[number];

/** Lime's answer that passes a card rather than sending it back. */
export const APPROVAL_ANSWER = /^\s*(?:approved?|looks good|ship it|lgtm|yes,? approved)\b/i;


export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;

export function isTaskAct(act: unknown): act is TaskAct {
  return typeof act === 'string' && (TASK_ACTS as readonly string[]).includes(act);
}

export type Raw = Record<string, unknown>;

/** Why the card's current step cannot run an engine, or undefined when it can. */
export type CardEngineBlock = (card: Raw, engine: AgentModelEntry) => string | undefined;

/** Fields a worker may send for a card assigned to it. */
const WORKER_FIELD_NAMES = ['id', 'status', 'notesAppend', 'result', 'nickname', 'brief', 'briefAppend', 'testsReady', 'stepDone', 'escalate', 'tokens', 'coverage', 'waitingOn', 'symptomCheck', 'cannotReproduce'] as const;
// keepPriorResult is finish_card's, not patch_my_card's: the harness moves the replaced result to the notes (withAppends).
// ruleCheck is the assignee's alone: the Boss cannot confirm a rule for the worker who changed its code (card 4946).
export const WORKER_PATCH = new Set<string>([...WORKER_FIELD_NAMES, 'keepPriorResult', 'ruleCheck']);
/** The video gate and review verdicts are the Boss's alone: a worker that could store them would pass its own close gate or judge findings on its own card. */
const VIDEO_FIELDS = ['videoEvidence', 'noVideoReason'] as const;
/** The Boss may also re-plan a card. */
const REPLAN_FIELDS = ['title', 'description', 'bugFix', 'assignee', 'assignment', 'preferredAssignee', 'priority', 'project', 'dependsOn', 'notes', 'humanQAAppend', 'resultsAppend', 'difficulty', 'deadline', 'difficultyReason', 'effort', 'effortReason', 'engine', 'engineQuote', 'backlogQuote', 'kind', 'kindReason', 'needs', 'backloggedAt', 'fence', 'netAllow', 'approveAction', 'reviewPassed', 'approvalRequired', 'blind', 'merge', 'steps', 'tests', 'lane', 'related', 'supersededBy', 'reviewVerdicts', 'mergesAppend', 'dirtyWorktreeResolution', 'designRows', 'writingLoadAccept', 'playerTextAnswer', 'captureGrant', 'triageResolved', 'owedQuestionSettled', 'waitUntil', 'blocksMergesOf', 'withdrawAsk'] as const;
/** Typed so the patch_card schema fails to compile while it lacks one of these. */
export type BossPatchField = typeof WORKER_FIELD_NAMES[number] | typeof VIDEO_FIELDS[number] | typeof REPLAN_FIELDS[number];
export const BOSS_PATCH = new Set<string>([...WORKER_FIELD_NAMES, ...VIDEO_FIELDS, ...REPLAN_FIELDS]);
/** Every field a task-patch may carry (the Boss's set); the patch_card tool checks arguments against this. */
export const BOSS_PATCH_FIELDS: readonly string[] = [...BOSS_PATCH];
export const BOSS_CREATE = new Set([...BOSS_PATCH].filter((f) => f !== 'notesAppend' && f !== 'briefAppend' && f !== 'resultsAppend' && f !== 'mergesAppend' && f !== 'approveAction' && f !== 'reviewPassed' && f !== 'testsReady' && f !== 'stepDone' && f !== 'merge' && f !== 'waitingOn' && f !== 'owedQuestionSettled' && f !== 'withdrawAsk').concat('origin', 'harm', 'harmEvidence'));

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
  /** An edit that sets engine is refused while the card's current step cannot run it; unset skips the check. */
  cardEngineBlock?: CardEngineBlock;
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
  /** Files that differ between two commits (checkpoint head to a re-declared tests head); throws when git cannot answer. */
  filesBetween?: (worktree: string, from: string, to: string) => string[];
  /** Card 2228: the test titles the branch adds or changes at `head`, undefined when they cannot be read; tests inject it. */
  testTitlesAt?: (worktree: string, branch: string, head: string) => string[] | undefined;
  /** The HEAD of a worktree, for the head a send-back rejects (card 2450); tests inject it. */
  worktreeHead?: (worktree: string, branch?: string) => string | undefined;
  /** Finds an opportunity by id, one still queued included; without it an ask that names one is refused. */
  findOpportunity?: (id: string) => Opportunity | undefined;
  /** Files the branch changes against its base; tests inject it. */
  branchFiles?: (worktree: string, branch: string, head: string, mergedShas?: string[]) => string[];
  /** Whether a path names an existing file (the videoEvidence check); defaults to the real filesystem. */
  fileExists?: (path: string) => boolean;
  /** The current state of a recorded suite decline's branch. A done at the declined head is refused; an unreadable
   *  head refuses it too (fails closed); a branch that is gone (merged and deleted) no longer holds the decline. */
  branchHead?: (decline: { repo: string; branch: string; head: string }) => BranchHeadRead;
  /** The done held on this card (held-dones.json): its worker may send the missing piece on an unassigned card. */
  heldDoneOn?: (cardId: string) => HeldPieceRecord | undefined;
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
  /** A follow-up card that has left the live ledger for the done archive still settles a real finding. */
  archivedCard?: (id: string) => boolean;
  /** Card 2441: the floor's reviewer; a close then counts only the merge-review verdicts it set (reviewVerdictsBy). */
  reviewerId?: string | readonly string[];
}


/** What the branch of a recorded suite decline is now: its head sha, gone (deleted, e.g. after a merge), or unreadable. */
export type BranchHeadRead = { state: 'head'; sha: string } | { state: 'gone' } | { state: 'unreadable' };



export const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
export const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
