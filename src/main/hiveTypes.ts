// Types, constants and small pure helpers of the Hive (split out of hive.ts by card 4500).
import { redactSecrets } from '../shared/redactSecrets';
import type { AgentMcp } from '../shared/agentMcp';
import type { BossMailKind } from '../shared/bossLane';
import type { CardHarm } from '../shared/campCardBar';
import type { CardOrigin } from '../shared/cardOrigin';
import type { HiveStore } from './hiveSeams';
import type { AgentProvider } from '../shared/agentProvider';
import type { ApproveAction, LimeApproval } from './approvedMerge';
import type { CardFocus } from '../shared/focusedTime';
import type { CardModelRun } from '../shared/cardModels';
import type { HandedOff } from '../shared/settleHandoff';
import type { HeldPiece } from '../shared/heldPiece';
import type { CardNeed } from '../shared/cardNeeds';
import type { CardResult } from '../shared/resultsFeed';
import type { CardStep } from '../shared/cardSteps';
import type { CodexSandboxLevel } from '../shared/codexSandbox';
import type { Difficulty } from '../shared/difficulty';
import type { EffortLevel } from '../shared/effort';
import type { FfMergeEval } from './mergeEvalHost';
import type { GateLook, GateRebase, GateResolution } from './gateResolution';
import type { JobResult } from '../shared/jobResults';
import type { KindLayer } from './contextPack';
import type { PriorAssignee } from './cardClone';
import type { ReviewPassed } from './reviewPassedMerge';
import type { PassedReviewCloseout } from './stalePassedReview';
import type { ReworkEscalate } from '../shared/reworkEscalate';
import { type TaskPriority, priorityLevel } from '../shared/taskPriority';
import { ONE_TIER_UP_CLAIM, type Tier } from '../shared/modelTiers';
import type { TypecheckNoVerdict } from './typecheckOutcome';
import type { VaultPass } from '../shared/vaultPass';
import type { VisualBlindHeard, VisualVerdict } from './visualVerdict';
import type { WorkKind } from '../shared/workKind';
import type { WorkerWait } from '../shared/waitingOn';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';


/** Weekly engine ledger cards Camp files (card 2235) start with this id. */
export const ENGINE_LEDGER_CARD_PREFIX = 'engine-ledger-';

export const STALE_WRAPUP_MAX_AGE_MS = 2 * 60 * 60_000; // 2 hours
/** Card 2396: the Boss's pending FYI lines (one JSON object per line), in its agent folder. */
export const BOSS_DIGEST_FILE = 'digest.jsonl';
/** A digest line keeps this much of the message body. */
export const BOSS_DIGEST_BODY_CHARS = 240;
/** git's own exit status for "cannot change to <dir>". */
export const GIT_NO_DIR_STATUS = 128;
/** Card 3997: the files whose stamp gates ensureHive's protocol pass. */
export const PROTOCOL_STAMP_FILES = ['PROTOCOL.md', 'PROTOCOL-BOSS.md', 'COMMANDS.md', '.bundled-protocol-hashes.json'];
/** Merge evaluations sent to the child and not yet answered. The child answers one at a time, so more only wait in its pipe. */
export const FF_EVALS_IN_FLIGHT = 2;
/** How long a merge held for a review that could not run waits before the review is asked for again. */
export const UNRUNNABLE_REVIEW_RETRY_MS = 5 * 60 * 1000;
/** Card 2393: how much of the end of log.jsonl the startup focus backfill reads (about a week of rows). */
export const FOCUS_BACKFILL_TAIL_BYTES = 48 * 1024 * 1024;
/** Card 2393: the startup focus backfill waits this long so it never slows the boot. */
export const FOCUS_BACKFILL_DELAY_MS = 30_000;

/** Card 2762: the longest a testsReady base check may run before it ends as unrunnable. */
export const RED_ON_BASE_DEADLINE_MS = 10 * 60 * 1000;

export const RESULTS_MIGRATION_FILE = 'results-migration.json';

/** The subset of HarnessConfig the hive consumes for the default-MCP merge.
 *  Kept as a local shape so hive.ts never imports the foundation-owned config
 *  module just for a type. */
export type McpDefaultsMap = { [id: string]: { enabled: boolean } } | undefined;

// ─── Types ──────────────────────────────────────────────────────────────────

export type MessageAct = 'request' | 'inform' | 'propose' | 'query' | 'agree' | 'refuse' | 'done';

export interface HiveMessage {
  id: string;
  conversation: string;
  in_reply_to: string | null;
  from: string;
  to: string;                 // an agentId, 'god', or 'broadcast'
  act: MessageAct;
  subject: string;
  body: string;
  hops: number;
  requires_reply: boolean;
  needs_human: boolean;
  created_at: string;
  /** Optional card id linking this message to a task card. */
  card?: string;
  /** A done's typed card id: the card the done is about (preferred over any card id in its text). */
  cardId?: string;
  /** How the harness bound a done it stamped with `cardId` (the worker typed none), for the held-merge mail (card 2398). */
  cardBoundBy?: 'named' | 'wake' | 'sole';
  /** Set by the harness while routing a done: the Boss's approval mail carried it, so it is not delivered on its own. */
  inApprovalMail?: boolean;
  /** What the merge said about holding this done; rides with it in that approval mail. */
  heldNote?: string;
  /** A harness copy of an accepted done (outbox review-accepted-<card>.json, written by replayReviewedDone). It is bound to
   *  the card it names and never re-bound to the session's card (card 3093). */
  replay?: true;
  /** Set in memory by holdBeforeReview: the done goes to a review next, so a replay's changes since its accept hold nothing. */
  beforeReview?: true;
  /** Harness-set on its own send-backs: the head judged, recorded when the card itself names none. */
  reworkHead?: string;
  /** A card-proposals mail's typed proposal file name: what create_card takes as fromProposal. */
  proposalFile?: string;
  /** Harness notices that require action or tracked recovery before filing. */
  action_required?: boolean;
  /** Broadcast only: also deliver to dormant agents, which a broadcast skips by default. */
  includeDormant?: boolean;
  /** The recipient's card this message sends back for another round (a failed review, a
   *  Boss rework): the harness records it on the card and restarts the worker fresh on it. */
  rework?: string;
  /** Required with `rework`: false for a fix list, {reason} when the model could not handle
   *  the problem (puts a hard card on the top tier). Refused when missing or malformed. */
  escalate?: ReworkEscalate;
  /** With `rework`: the send-back asks for no code change, so the next done may name the same head. */
  noCodeChange?: boolean;
  /** Closing time generation during which this shutdown order was delivered. */
  closingGeneration?: number;
  /** Harness mail the recipient must act on now: the Boss inbox batch treats it as
   *  immediate whatever its act. Only mail the harness itself sends keeps it. */
  wake?: boolean;
  /** Card 2396: an FYI the Boss needs no turn for. Mail to the Boss is filed with no inbox file and one
   *  line rides the Boss's next real inbox nudge. Only mail from Camp itself keeps it, never an agent's outbox. */
  digest?: boolean;
  /** A progress-only inform (shared/hiveNudge isProgressOnly): delivered, never woken for. */
  progress?: boolean;
  /** A worker's done whose scope is incomplete: holds auto-merge for Boss review. */
  partial?: boolean;
  /** A worker's done that asks the Boss to rule before merging. */
  needsBossDecision?: { q: string };
  /** A done whose work ends in a question for Lime: the card stays open until an ask is recorded. */
  owedQuestion?: { question: string; options: string[] };
  /** Camp code's name for a Boss-bound mail (shared/bossLane.ts): it fixes the Decider or Dispatcher lane. Dropped from an agent's outbox. */
  bossKind?: BossMailKind;
}

/** One question→answer exchange with the human, recorded ON the task card so
 *  the decision trail stays with the work it unblocked. */
/** A hold written whose Boss mail has not gone out: what the sweep needs to send it after a stop. `approved`: the held
 *  merge is one Lime already approved, so the mail must not ask for a new yes. */
export interface UntoldHold { why: string; sender: string; approved?: boolean; initial: { repo?: string; branch: string; head?: string; cardId?: string; target?: string; worktree?: string } }
/** Card 827: what re-drives a done held at the merge gate (the merge review and merge run again with these). */
export interface PlayerTextDone { sender: string; msg: HiveMessage; initial: { repo: string; branch: string; head: string; target: string; testLine: string; cardId?: string; worktree?: string } }
export type HeldBranch = { repo?: string; branch?: string; worktree?: string; target?: string };

/** The wait's held branch, while the head is still the one it was held at. */
export function heldWork(wait: Partial<ReviewWait> | undefined, head: string | undefined): HeldBranch | undefined {
  return wait && wait.head === head ? wait.work : undefined;
}

/** A card's review wait (card 858): by names who acts next, 'lime' (an open ASK ME) or a reviewer agent holding an open
 *  review card of it. ROUTE_PENDING (reviewWaitRoute.ts) is a planner's hand-off the router settles in the same pass. */
export interface ReviewWait {
  /** The cause of an approval hand-off that waits for an open question to be answered. */
  handoff?: string;
  by: string;
  requestedAt: string;
  head?: string;
  round?: number;
  stage?: 'merge-review' | 'reviewer' | 'no-reviewer' | 'boss-held';
  reviewCard?: string;
  done?: { from: string; subject: string; body: string };
  /** The branch a hold passed in. A re-open passes the head alone and reads it from here. */
  work?: HeldBranch;
  doneAt?: number;
  merged?: { head: string; target: string; source?: string; repo?: string };
  /** Lime asks opened for this wait (a lost ask is asked again once). */
  asks?: number;
  /** With by ROUTE_PENDING: the cause the router routes on. */
  cause?: string;
  reason?: string;
  testsReadyOnly?: boolean;
}

/** Card 650: a claude-config ask's binding. Lime's approval of the shown diff applies it (claudeConfigApply.ts). */
export interface ConfigChange {
  /** Camp's own diff of base against tree, as Lime reads it. The worker's patch is not kept. */
  diff: string;
  base: string;
  tree: string;
  why: string;
  /** Camp's hash of base, tree and diff when the question was asked: the question shows only their summary. */
  digest?: string;
  /** The reviewed commit of the card's own claudeChange this ask is about; unset on an ask the Boss wrote. */
  head?: string;
  state?: 'applying' | 'committed' | 'pushed' | 'refused' | 'declined';
  commit?: string;
  files?: string[];
  reason?: string;
  tries?: number;
  told?: boolean;
  stuckTold?: boolean;
}

export interface HumanQA {
  q: string;
  /** Card 650: set only on a claude-config ask (ask_lime on_approve {type: "claude-config"}), written by the Boss. */
  configChange?: ConfigChange;
  a?: string;
  askedAt?: string;
  answeredAt?: string;
  dismissedAt?: string;
  /** Set when a notice was moved off ASK ME to the card's results. */
  movedToResultsAt?: string;
  /** "camp-propose" when an outside Claude session relayed the answer, "boss-chat" when the Boss recorded one Lime gave in its chat (askRelay.ts); unset when Lime typed it in Camp. */
  via?: string;
  /** Folder of the session that relayed it. */
  relayedFrom?: string;
  /** Agent id that asked (the task-patch sender). */
  askedBy?: string;
  /** "yes_no" or the option labels the ask offered. */
  answers?: 'yes_no' | string[];
  /** The ask carried the card's typed tokens field (ask_lime tokens): Lime's Yes records tokens.limeApproval when the net is higher. */
  tokensAsk?: boolean;
  /** Set by Camp when the Boss writes a plain question to Lime: the only ask that counts as a card's owed question. */
  owedAsk?: boolean;
  /** Option labels (of `answers`) that approve the merge, the net-higher cost or the picture shown: ask_lime approve_answers. [] when none does; unset on an ask that never said. */
  approves?: string[];
  /** The opportunity it is about, or why none applies (opportunityGate.ts). */
  opportunity?: string;
  noOpportunity?: string;
}

export interface HiveTask {
  id: string;
  /** Which model ran each worker session on this card, recorded by the harness from what the session ran on. */
  models?: CardModelRun[];
  /** Focused clock time per agent, model, effort, difficulty and step (card 2393). */
  focus?: CardFocus;
  title: string;
  nickname?: string;
  description?: string;
  /** Hidden handoff brief shown to the assignee in its start message; holds what
   *  was done, branches/commits, decisions, how to verify, and what is left. */
  brief?: string;
  assignee?: string;
  assignment?: 'manual' | 'pool';
  preferredAssignee?: string | null;
  /** Until this time only preferredAssignee may claim the card: a gate decline keeps it for the worker that holds its branch. */
  preferredUntil?: string;
  /** Card 3523: the worker a hand-off released this card from (settleHandoff rule e); the author for a later close. */
  releasedBy?: string;
  /** A weekly hot file review (card camp-weekly-hot-file-check): read-only; reportedAt is set only by its worker's done. */
  hotFile?: { file: string; reportedAt?: string; start?: import('./readOnlyCheckouts').StartState };
  claimId?: string;
  claimedAt?: string;
  claimStartedAt?: string;
  status: 'todo' | 'doing' | 'blocked' | 'done';
  dependsOn: string[];
  related?: string[];
  supersededBy?: string;
  priority?: TaskPriority;
  createdAt: string;
  startedAt?: string;
  doneAt?: string;
  updatedAt?: string;
  /** First-class human feedback: the god appends {q} when a card can only
   *  proceed with the human's input (status goes blocked); the harness UI
   *  fills in {a}. The full history stays on the card forever. */
  humanQA?: HumanQA[];
  /** No-reply entries for the Results tab (answers, passed checks). */
  results?: CardResult[];
  /** The card whose result this one was filed from (Results tab, Make follow-up card). */
  followUpOf?: string;
  /** The status closing time parked this card from (todo/doing, now blocked) and when;
   *  the next app start puts it back to todo (taskPatch.unparkPlan). */
  parkedFrom?: 'todo' | 'doing';
  parkedAt?: string;
  /** Set while Lime has the card shelved in the Backlog (shared/backlog.ts). */
  backloggedAt?: string;
  /** Where the card came from, derived from its proposal at creation (shared/cardOrigin.ts, card 2227). */
  origin?: CardOrigin;
  /** Typed Boss review wait (set by done/testsReady/awaiting-boss-merge, cleared on close or reopen). */
  /** A wait on a review: the Boss's (requestedAt only) or, with `by`, the reviewer agent's (card 2441). `done` keeps the
   *  worker's done so an accept replays it through the merge path, restart-safe. */
  review?: ReviewWait;
  /** Card 2441: on a review card, what the reviewer reviews; the harness fills it in. */
  /** The accepted head whose replayed done was declined for its own text (no test result line): replaying it again at a Camp start cannot merge it. */
  replayDecline?: { head: string; reason: string };
  /** The accepted head that merged (card 5585): Camp starts no longer replay its done. */
  replayedHead?: string;
  /** Full Camp suites run at one patch key (card 5585); `logged` once a suite-repeat row was written for it. */
  suiteRuns?: { key: string; runs: number; logged?: boolean };
  reviewOf?: { card: string; repo?: string; branch?: string; head?: string; worktree?: string; target?: string; round: number; findings: Array<{ id?: string; text: string }>; sentBackMark?: string; /** The ~/.claude commit this review reads. */ claudeHead?: string };
  /** On the one open card that asks a reviewer for the verdicts merged cards still owe: the ids of those cards (owedVerdicts.ts). */
  owedVerdictsFor?: string[];
  /** Card 2441: the reviewer's last typed report, and one line per review round. */
  reviewReport?: Record<string, unknown>;
  owedQuestion?: { question: string; options: string[]; at?: string; settled?: { reason: string; at: string; by: string } };
  /** A harness close found the owed question unasked: the work is finished and the card waits for the Boss's close. */
  askHold?: boolean;
  reviewHistory?: Array<{ round: number; head?: string; verdict: string; by: string; at: string; repo?: string; branch?: string; target?: string; leftoverCards?: string[]; doneKey?: string }>;
  /** A harness close waits on git: the accepted head could not be compared with the target; retried each minute. */
  acceptCheckHeld?: string;
  /** Set with it when the held close was a replayed done: the retry runs that close again, with its push. */
  acceptCheckReplay?: { head: string; target: string; alreadyOnTarget: boolean; heldAccept?: HiveTask['reviewPassed'] };
  reviewSendBacks?: number;
  /** Set on a card filed from a review's leftovers: its own review files no further leftover cards. */
  leftoverOf?: string;
  /** Why a Camp code card earned its place (shared/campCardBar), and what showed it. */
  harm?: CardHarm;
  harmEvidence?: string;
  /** Project whose merges this card blocks: while that project is the focus, the pool claims it first. */
  blocksMergesOf?: string;
  /** Who set reviewVerdicts: a close counts them only when it is the reviewer (card 2441). */
  reviewVerdictsBy?: string;
  /** Card 799: "<finding ids>@<last merge sha>" of the verdicts-recorded mail already sent to the Boss. */
  verdictsReadyMark?: string;
  /** The card's branch, its typed coverage map and typed tokens (written by the reviewer's accept or the Boss's close). */
  branch?: string;
  /** Harness-owned: branches of earlier workers dropped from this card when it changed hands (branchTakeover.ts). A card
   *  start removes each one whose commits are all on the base or the new holder's branch, and names the rest to the worker. */
  priorBranches?: string[];
  coverage?: Array<{ step: number; evidence: string }>;
  tokens?: object;
  /** Card 2441: the Boss exceptions already mailed for this card, one per key. */
  bossExceptions?: Array<{ kind: string; key: string; at: string }>;
  /** Typed Boss triage wait for legacy blocked cards with no other wait. */
  bossTriage?: { at: string; reason?: string; waitingOn?: 'lime' | 'boss'; done?: { from: string; subject: string; body: string } };
  /** Typed broker wait: a Unity run or a request_job job of the assignee's holds this card (card 2493). */
  unityBroker?: unknown;
  /** Card 2493: results of long jobs filed for this card, newest last (shared/jobResults.ts). */
  jobResults?: JobResult[];
  /** A worker's park on its own card (task-patch waitingOn restart, card or date; shared/waitingOn.ts). */
  workerWait?: WorkerWait;
  /** Harness-owned: the accepted merge waits for uncommitted edits in the main tree to go (mergeWait.ts, card 734). */
  mergeWait?: import('./mergeWait').MergeWait;
  /** Harness-owned: the keeper stage of a closed card that merged work (vaultPass.ts). */
  vaultPass?: VaultPass;
  /** Harness-owned: Snivy's visual PASS/FAIL tied to branch head and judged image SHA-256 (visualVerdict.ts). */
  visualVerdict?: VisualVerdict;
  /** Harness-owned: every picture's newest verdict (visualVerdictsOf); voids leave it, so a FAIL stays on record. */
  visualVerdicts?: VisualVerdict[];
  /** Harness-owned: the blind answers per image hash (visualVerdict.ts); never cleared with the verdict. */
  blindHeard?: VisualBlindHeard[];
  /** Outcome summary, surfaced by the Slack done-notifier when this card reaches
   *  'done'. Optional; the notifier falls back to description/title. */
  result?: string;
  /** Set to false on a Boss done patch when closing a card as dropped so its branch is not merged. */
  merge?: boolean;
  /** Set when this task originated from a Slack message — the thread the
   *  done-summary reply is posted back into. Consumed OUTBOUND only; populating
   *  it is the inbound/kanban side's job and does not affect routing. */
  slack?: { channel: string; thread_ts: string };
  /** Set when this task originated from a generic webhook POST. Stores the SHA-256
   *  of the capability token (never the raw token — that's returned to the caller
   *  once and never persisted), so a GET status lookup can match by hashing the
   *  presented token. Read-only capability: it never widens routing or exposure. */
  webhook?: { tokenHash: string };
  /** easy | normal | hard (shared/difficulty.ts): picks the model of the
   *  assignee's next fresh session. Absent picks as if the field did not exist. */
  difficulty?: Difficulty;
  /** Reasoning effort for this card's sessions only (shared/effort.ts); unset follows the Camp setting. */
  effort?: EffortLevel;
  effortHistory?: Array<{ old: string | null; new: string | null; who: string; when: string; reason: string }>;
  /** WORK_KINDS (shared/workKind.ts): which engines the
   *  camp's reservations keep for this card. Absent matches no reservation. */
  kind?: WorkKind;
  /** Override justification when kind is 'code' on a game card naming splat/felt/sprite/strip/export. */
  kindReason?: string;
  /** unity | network (shared/cardNeeds.ts): the assignee holds these while the card is not done. */
  needs?: CardNeed[];
  difficultyHistory?: Array<{ old: string | null; new: string | null; who: string; when: string; reason: string }>;
  /** Typed model override ("provider/model") set only from Lime's words or by Lime; model pick puts it first regardless of tier and balance. */
  engine?: string;
  engineHistory?: Array<{ old: string | null; new: string | null; who: string; when: string; quote: string }>;
  sendBacks?: number;
  /** card.sendBacks when the Boss last reworked the card: REVIEW_SEND_BACK_CAP counts the send-backs after it. */
  sendBackCapBase?: number;
  /** queueDecline.count when the Boss last lifted a hold: GATE_DECLINE_BOSS_AT counts the gate declines after it. */
  declineCapBase?: number;
  /** The worker a send-back took this pool card from (card 2409): its later done on the card is refused. */
  requeuedFrom?: string;
  sendBackHistory?: Array<{ answer: string; when: string }>;
  /** Unity look-capture rounds the Boss or Lime added to this card (unityCaptureLimit). */
  captureGrant?: number;
  /** Lime's last result reply: it starts a new capture count. */
  limeFeedbackAt?: string;
  /** `step` is the step it was sent on; it raises only that step (shared/modelTiers.ts cardEscalation). */
  escalation?: { reason: string; by: string; at: string; source?: 'send-back'; tier?: Tier; from?: string; step?: number; floor?: Tier } | null;
  escalationHistory?: Array<{ who: string; when: string; reason: string }>;
  /** Set by ask_lime on_approve: the merge the harness runs when Lime approves the
   *  question in `approveAction.q` (approvedMerge.ts). Cleared once spent. */
  approveAction?: ApproveAction;
  /** A real date the answer gates (ISO), read by the ASK ME priority (card 658). */
  deadline?: string;
  /** The approveAction a non-approving answer spent: the Boss recording Lime's later approving words restores it (askRelay boss-recorded). */
  spentApproveAction?: ApproveAction;
  /** Lime's recorded approval of the merge ask (head and patch ids); outlives approveAction (card 2157). */
  limeApproval?: LimeApproval;
  /** Conflicts the merge gate resolved on a scratch copy and had reviewed (gateConflict.ts): the resolved head inherits the review and approval of the head it came from. Harness-written, never an input. */
  gateResolutions?: GateResolution[];
  /** Worker heads the merge gate rebased by moving the worker's branch, oldest first. Harness-written, never an input. */
  gateRebases?: GateRebase[];
  /** A PASS judged at `judged` was voided at `head` only for what the new base changed: one look capture there is free when the
   *  merge gate made that head (unityCaptureLimit.ts). Harness-written, never an input. */
  gateLookOwed?: GateLook;
  /** Card 3961: a merge ask held off ASK ME until its head has a merge review with no unresolved blocking finding. */
  heldAsk?: { entry: HumanQA; action: ApproveAction; since: string; blockedHead?: string; failedHead?: string; sentBackMark?: string; fixing?: boolean };
  /** Card 827: the done held at the merge gate while the Boss rules on wording the card did not ask for. `answer` is his
   *  playerTextAnswer; `q` is only on a hold from when Camp asked Lime itself, until the sweep withdraws that question. */
  playerTextHold?: { strings: string[]; head: string; owner?: string; done?: PlayerTextDone; answer?: 'keep' | 'cut'; q?: string; untold?: UntoldHold };
  /** The wording a blocking player-text finding names, which the Boss may keep with playerTextAnswer. */
  playerTextFlagged?: string[];
  /** Card 827: strings kept and strings cut; both outlive a reassign, since the ruling was on the words. */
  playerTextApproved?: string[];
  playerTextCut?: string[];
  /** Card 827: commits whose game-writing load could not be read, held for the Boss's writingLoadAccept. */
  writingLoadHold?: { keys: string[]; head: string; owner?: string; done?: PlayerTextDone; untold?: UntoldHold };
  /** Card 827: hold keys (session:sha7) the Boss accepted as loaded. */
  writingLoadAccepted?: string[];
  /** Card 827: a held done to drive through the merge review again (set by keep or an accept; the sweep runs it). */
  playerTextRedrive?: PlayerTextDone;
  /** The Boss's passed review (reviewPassedMerge.ts): a rebase-only done merges with no second pass. Cleared once spent. */
  reviewPassed?: ReviewPassed;
  /** Harness-owned: the ~/.claude change the worker's done proposed (hiveClaudeChange.ts). */
  claudeChange?: import('./claudeProposal').ClaudeChange;
  /** The agent whose scratch folder holds the card's newest ~/.claude copy (claudeCopy.ts). */
  claudeCopyBy?: string;
  /** Card 930: a fix card's proof (symptomCheck.ts), the head the harness verified it at, and a worker's cannot-reproduce note. */
  symptomCheck?: import('./symptomCheck').SymptomCheck;
  symptomCheckVerified?: { head: string; at: string; carriedFrom?: string; heads?: string[] };
  cannotReproduce?: { reason: string };
  /** Card 4946: what the merge gate last held this card on (harness-written), and the rules its assignee confirmed (ruleCheck.ts). */
  ruleHold?: import('./ruleCheck').CardRuleHold;
  ruleChecks?: import('./ruleCheck').RuleConfirmation[];
  /** Card 5567: a landed passed review closed this card; its worktree closeout is still owed (retried each pool pass). */
  passedReviewCloseout?: PassedReviewCloseout;
  /** Set by the Boss when the branch needs Lime's approval before integration. */
  approvalRequired?: boolean;
  /** An approval hold handed to the Boss. No source means cleared: `cycle` alone keeps an old mail from counting again.
   *  `key` and `to` say which head (or document) and cost was mailed to which seat; `listedAt` when it was listed after a compaction.
   *  `deferred`: someone else has the card, so the hold waits with the facts its mail will need.
   *  `released`: approvalRequired was taken off after the hold was made, so only a new need for a yes mails it again.
   *  `passed` and `asked`: the passed review and approval ask heads it was recorded beside; a newer one replaces its source. */
  approvalHandoff?: { source?: Record<string, unknown>; assignee?: string; key?: string; to?: string; cycle: number; listedAt?: string; reason?: string; failed?: string; measured?: number; deferred?: boolean; released?: boolean; passed?: string; asked?: string; author?: string };
  /** Boss-set: the worker must answer unprompted, so Camp starts it with no exploration findings. */
  blind?: boolean;
  /** When a patch last set approvalRequired true; limeApproval lifts only holds set before its answeredAt (card 2190). */
  approvalHeldAt?: string;
  /** Harness-owned: set when a PokeCamp worker's "net: higher" verdict held the card. Still true after the
   *  Boss clears approvalRequired means Lime approved it, so no later worker patch or done re-holds it. */
  netHigherHeld?: boolean;
  /** Harness-owned: the paperwork refusal last mailed to the worker, so the same one is not mailed twice. */
  closeHeld?: string;
  /** Harness-owned: the full-suite auto-merge check declined this branch head (card 1888). A done at the same head is refused. */
  suiteDecline?: { repo: string; branch: string; head: string; failing: string[]; reason: string; at: string };
  /** Card 798: the gate's decline streak on one branch, which caps the job's priority jump (nextCampSuiteJob). */
  queueDecline?: QueueDecline;
  /** Harness-owned: the head of the work the Boss or a reviewer last sent back (card 2450). A done at this head or an
   *  ancestor of it is refused, not merged: the worker has sent no new commits since. With noCodeChange, a done written
   *  after the send-back at exactly this head goes to review; nothing merges there until a new accept, which clears this. */
  sentBackHead?: { head: string; at: string; by: string; noCodeChange?: true; /** Lime only missed the evidence: a newer visual PASS lets this head back (limeFailedAsk.ts). */ evidenceOnly?: true; /** Heads merged or accepted by the send-back (sentBackWork.ts). */ known?: string[]; /** The ~/.claude files (ClaudeChange.files, '' for none) sent back with this head. */ claude?: string[]; /** The other ~/.claude files a review accepted with this head since. */ claudeAccepted?: string };
  /** Harness-owned: the worker's done for this card is held at the Camp merge gate. While set the card is a typed wait
   *  (shared/waitingOn.ts), so it is not the worker's current card. */
  verifying?: { branch: string; since: string };
  /** Card 3390: set while the card's done waits on the Boss (review, verifying or approveAction); see shared/settleHandoff. */
  handedOff?: HandedOff;
  /** Set while the harness runs this card's testsReady against the merge base (card 2504): a typed harness-check wait. */
  baseCheck?: { by: string; since: string };
  /** Harness-owned: a human answer held back because `for` was busy on another card; released when it is free. */
  heldAnswer?: { for: string; since: string };
  /** A send-back `for`'s running session has not read (hiveRework.ts): refuses its done and is restarted fresh once between turns. */
  reworkUnread?: { for: string; by: string; repick?: boolean };
  /** A worker's "red tests committed" signal (taskPatch.ts testsReady): the branch and head the failing tests sit on. */
  testsReady?: { branch: string; worktree: string; head: string; then: 'implement' | 'handoff'; uncovered?: string | { step: number; why: string }[]; evidence?: string; kind?: 'test-fix'; /** The worker says the head needs no implement step (testsCheckpoint.ts). */ nothingToImplement?: true; declaredAt: string };
  /** Ordered steps, each with its own work kind (shared/cardSteps.ts); absent means the card's kind, with tests (code) first when tests is on (code default). */
  steps?: CardStep[];
  /** Boss resolution for a dead/archived holder's dirty worktree on this card. */
  dirtyWorktreeResolution?: 'keep' | 'discard' | null;
  /** Set when a prior holder's uncommitted work refused this card's start (hive.workerContextFor): a typed wait (shared/waitingOn.ts) until the holder's worktree is clean, its branch head moves or the Boss records a resolution. */
  dirtyWorktreeWait?: { holder: string; path: string; branch: string; head?: string; count: number; deadHolder: boolean; since: string; hash?: string; parkFailed?: boolean; own?: boolean };
  /** Holder worktrees the Boss answered keep for, as they were then (cardPark.applyAnswer). */
  dirtyWorktreeKept?: Array<{ path: string; head: string; hash: string }>;
  /** Set when a live agent's worktree holds this card's branch and refused its start: a typed wait until that agent no longer uses the folder (cardClone.holderUse) or is off the branch; with runsOnly (the claimant's own card folder), until no Unity run is queued or running there (liftBranchHeldWaits). */
  branchHeldWait?: { holder: string; path: string; branch: string; since: string; runsOnly?: boolean };
  /** Workers that gave up this card, whose folders may still hold its branch: sweepBranchReleases frees it from each and drops the record. Blocks nothing. */
  branchRelease?: Array<{ holder: string; path?: string; since: string }>;
  /** Set when a start needed a new Unity checkout while the drive was low: a typed wait liftLowDiskWaits ends. */
  lowDiskWait?: { repo: string; holder: string; freeGb: number; limitGb: number; since: string };
  /** Steps a worker finished with stepDone (taskPatch.ts); a tests step finishes with testsReady instead. */
  stepsDone?: Array<{ step: number; title: string; kind?: WorkKind; summary: string; by: string; at: string }>;
  /** Harness-owned: the tests-to-implementation checkpoint on this card (testsCheckpoint.ts). */
  testsCheckpoint?: { state: 'asked' | 'done'; askedAt: string; resolvedAt?: string; outcome?: 'restart' | 'no-restart' | 'test-fix'; /** Whether that head holds the fix: 'unknown' when the harness did not see its tests fail there. */ fixInHead?: import('./testsCheckpoint').FixInHead; /** The testsReady head it settled for: another head is unsettled (card 1183-2). */ head?: string; /** The assignee it settled for: a reassigned card is unsettled for the new assignee (card 1183). */ assignee?: string };
  /** Short board project name ("WWR", "PokeCamp"); campTools VALID_PROJECTS. */
  project?: string;
  /** Files saved with the card, e.g. a hotkey snip's PNG, context and logs (snipCard.ts). */
  attachments?: Array<{ kind: string; path: string }>;
}

export interface AgentMeta {
  id: string;
  name: string;
  /** Which CLI this agent runs on. Defaults to 'claude' when unset (legacy). */
  provider?: AgentProvider;
  role?: string;
  capabilities?: string[];
  cwd: string;
  isGod?: boolean;
  /** The cards a spawned worker exists for (spawn-request cardId/cards). When the last of them closes the
   *  worker is archived (card 2009). Absent for a legacy spawn, which is never retired by a close. */
  spawnedFor?: string[];
  /** Michael's prep assistant — enriches prompts and forwards them to Michael.
   *  Send-only: excluded from broadcast fan-out so it never drains an inbox. */
  isAssistant?: boolean;
  /** Spawned for direct assignment only: never enrolled in poolAssignment.workers. */
  directAssignOnly?: boolean;
  /** Set on a worker a Boss spawn request created: ephemeral, so its pool enrollment is quiet (no notice). */
  spawnRequest?: true;
  /** Pichu, the Boss's dispatcher lane (shared/bossLane.ts). Created by Camp, never pooled. */
  isDispatcher?: boolean;
}

export interface RegistryAgent extends AgentMeta {
  status: 'idle' | 'working' | 'blocked' | 'gone';
  lastSeen: number;
  /** True once the agent's terminal/PTY tab is closed. The record is retained
   *  (not deleted) so its history/memory survive; only agents with a live PTY
   *  are 'active'. Broadcast fan-out + roster reads skip archived agents. */
  archived?: boolean;
  /** Epoch ms of the last unarchive; a non-explicit archive within 60 s of it is refused (card 5570). Cleared by an archive or a respawn. */
  unarchivedAt?: number;
  /** On the roster and restorable, but not spawned: app launch starts only the
   *  Boss, and the renderer spawns a dormant agent once it has work. Never set
   *  together with `archived`. Direct mail and broadcasts still land in its inbox;
   *  fleet.json lists it marked dormant. */
  dormant?: boolean;
  /** Set by the Boss's unarchive: the agent stays dormant, surviving roster syncs and restarts, until the renderer roster lists it. */
  unarchiveHold?: boolean;
  /** The human has this agent 1:1 and Michael must leave it alone until they
   *  flip it back. Held agents stay ACTIVE and keep their terminal — this is
   *  "do not dispatch to them", not "they are gone", which is why it is its own
   *  flag rather than a reuse of `archived` or a breaker level. */
  onHold?: boolean;
  /** Most recent Claude Code session_id seen for this agent (Lane A #6.6a),
   *  captured from hook payloads. Doubles as the `--resume` key (idempotent
   *  resume after a crash/restart) AND the cost accounting/dedup key on every
   *  AgentUsageSample / cost-ledger row. */
  sessionId?: string;
  /** Whether `cwd` is actually usable for a (re)spawn — i.e. an ABSOLUTE path
   *  that exists as a directory. Computed + persisted at spawn so the roster
   *  reliably exposes each worker's environment validity. A non-absolute fragment
   *  (e.g. "ClaudeTerminalHarness") spawns into a nonexistent dir and fails; this
   *  flag makes that visible instead of letting it slip through silently. */
  cwdValid?: boolean;
  /** Codex agents only: how far the OS sandbox reaches (shared/codexSandbox.ts). Unset, or a
   *  retired 'hive'/'projects' value, reads as 'sandboxed'. */
  codexSandbox?: CodexSandboxLevel | 'hive' | 'projects';
  /** Extra folders the agent's sandbox may write, every provider (shared/workspace.ts). */
  extraDirs?: string[];
  /** Legacy spelling of extraDirs, read only when extraDirs is absent and never written. */
  codexExtraDirs?: string[];
  /** May file Unity batch runs with the harness broker (main/unityBroker.ts). Default off. */
  unity?: boolean;
  /** MCP servers attached to this agent's CLI at spawn (shared/agentMcp.ts). Default none. */
  mcp?: AgentMcp;
}

export interface Registry {
  godId: string | null;
  agents: Record<string, RegistryAgent>;
}

/** Build env + extra spawn args that make an agent process hive-aware. */
export interface SpawnInjection {
  args: string[];
  env: Record<string, string>;
  /** The hive-protocol seed to TYPE into the TUI after boot rather than pass on
   *  argv — set only for `seedDelivery:'type-into-tui'` providers (Crush), whose
   *  bare TUI rejects a positional seed. The renderer types it through the same
   *  per-pty write-chain as the inbox-wake nudge. (ondev-b) */
  seedPrompt?: string;
  /** Set when the agent spawned in a DEGRADED posture the user should know about
   *  (today: the proxy-bridge sidecar never bound after retries, so a proxy-tier
   *  agent such as Crush runs without hive events). Human-readable, one line. */
  degraded?: string;
  /** The start prompt to type as the first message, for a CLI that waits to be typed
   *  to (Claude). Initial-prompt CLIs get it on argv instead and leave this unset. */
  kickoff?: string;
  /** The start prompt already rides in the spawn (argv or seedPrompt). */
  startDelivered?: boolean;
  /** Where the CLI starts: a worker's card clone or scratch folder. Unset for the Boss. */
  cwd?: string;
}

/** What a worker starts with: its card's clone (or scratch folder) and the current step's kind layer. */
export interface WorkerContext {
  cwd: string;
  /** Prepared git branch when the card targets a repo. */
  branch?: string;
  /** Another agent that held this card's work before. */
  prior?: PriorAssignee;
  /** The card's branches whose commits are on neither `branch` nor the base. */
  otherBranches?: string[];
  /** What the start line says about a ~/.claude copy: an earlier worker's unsent copy, or Lime's no. */
  copyNote?: string;
  /** null when context-manifest.json could not be read: the worker runs on the core alone. */
  layer: KindLayer | null;
  /** Every user skill name, for Claude's skillOverrides. */
  skills: string[];
  /** Every user custom agent type (~/.claude/agents), hidden unless the kind layer lists it. */
  agents: string[];
}

export const HOP_CAP = 12;
/** The longest send-back fix list or harness instruction kept on a card's notes (card 2478: the card is the only copy). */
export const REWORK_NOTE_MAX = 4000;
export const MESSAGE_CACHE_MAX = 4096;
export const UNPARSEABLE = Symbol('unparseable');
export function deepFreeze(v: unknown): void {
  if (!v || typeof v !== 'object' || Object.isFrozen(v)) return;
  Object.freeze(v);
  for (const x of Object.values(v)) deepFreeze(x);
}/** Reviews of one done before the Boss takes it: a branch that keeps moving is not chased forever. */
export const MAX_PRE_MERGE_REVIEWS = 3;
export const MAX_CAMP_SUITE_RETRIES = 3;
/** The `<epoch ms>.json` tail of an old per-start replay file name (review-accepted-<card>-<ms>.json). */
export const STALE_REPLAY_SUFFIX = /^\d{13}\.json$/;
/** The one name replayReviewedDone writes; the older per-start copies (-<ms>) are archived, never routed. */
export const REVIEW_ACCEPTED_FILE = /^review-accepted-.+\.json$/;
export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Card 1451: a stable key for a no-code done (its subject and body), so a re-sent identical done is told from a changed one. */
export function noCodeDoneKey(done: { subject: string; body: string }): string {
  return createHash('sha1').update(String(done.subject).trim() + '\n' + String(done.body).trim()).digest('hex').slice(0, 16);
}
/** One job in the Camp suite queue (a suite or a chained merge review) is abandoned after this long. */
export const CAMP_SUITE_JOB_BOUND_MS = 30 * 60 * 1000;
/** How many green suite verdicts suite-green.json keeps: several times the open accepted cards one restart replays. */
export const SAVED_GREEN_SUITES_KEPT = 500;
/** Branch tips a batch declined, kept so later batches leave them out until the branch moves. */
export const BATCH_DECLINED_TIPS_KEPT = 500;
/** One WWR gate run: Core fast and an EditMode Unity run on the candidate, and on a red candidate the base too. The
 *  EditMode run may also wait for a Unity broker slot, and the first run of a repo copies its Library once. */
export const GT_SUITE_JOB_BOUND_MS = 90 * 60 * 1000;
/** Batch verdicts kept for queued dones whose own job has not run yet. */
export const GT_BATCH_VERDICT_MAX = 32;
/** Saved batch gate runs kept for a restart to replay; a bisect of the largest batch makes at most CAMP_BATCH_RUNS_MAX. */
export const BATCH_RUN_CACHE_MAX = 64;
/** A bisect that has this many greens stops splitting and lands them; the rest wait for the next batch. */
export const CAMP_BATCH_LAND_AT = 8;
/** Gate runs one batch may spend bisecting before it leaves the rest to their own jobs: every merge in the serial lane waits on the batch. */
export const CAMP_BATCH_RUNS_MAX = 12;
/** How much of a red batch run's first reason line its camp-batch-gate-run row keeps. */
export const BATCH_RUN_REASON_CHARS = 300;
/** Most dones one batch gate combines; a lane's window starts here, halves after a batch with a red or unjudged done, and grows by one after a clean one. */
export const CAMP_BATCH_SIZE_MAX = 16;
/** The smallest window a run of red batches can shrink a lane to. */
export const CAMP_BATCH_SIZE_MIN = 2;
/** A conflicting branch forked this long before its target's tip goes back to its worker to rebase; the gate resolver does not try it. */
export const GATE_RESOLVE_FORK_AGE_MAX_MS = 24 * 60 * 60 * 1000;
/** How long a card the gate declined stays reserved for the worker whose branch it is (preferredUntil). */
export const DECLINE_RESERVE_MS = 5 * 60_000;
/** How long a card whose park ended stays reserved for a parker that is on another card. In log.jsonl, 3 of 4 gaps
 *  between one worker's pool claims are under 14 minutes (n=4473). */
export const PARK_RETURN_RESERVE_MS = 15 * 60_000;
/** Gate declines with failing tests a branch takes since the Boss last lifted a hold; the one reaching it holds the card for the Boss (Lime 12-15). */
export const GATE_DECLINE_BOSS_AT = 2;
/** Conflict stacks the gate resolves at once; each run holds a scratch worktree and a resolver or reviewer agent. */
export const GATE_CONFLICT_STACKS_MAX = 3;
/** Resolver summaries a stack hands the next resolve on the same files. */
export const GATE_STACK_NOTES_KEPT = 8;
/** Conflicting dones for one repo and target whose conflicts share a file: resolved one after another, each on top of the one
 *  before, so a later resolution already holds the earlier ones. Stacks that share no file resolve side by side. */
export interface GateConflictStack {
  repo: string;
  target: string;
  /** The files its members conflict in; empty for the one stack that takes dones whose files could not be read. */
  files: Set<string>;
  chain: Promise<void>;
  /** Members queued on the chain and not finished. */
  pending: number;
  /** The last resolved member's tip: the next member resolves onto it. Unset until one resolves. */
  tip?: string;
  /** Branches resolved into tip, oldest first. */
  members: string[];
  notes: string[];
}
/** A waiting suite job that this many later jobs have run ahead of runs next, whatever its rank, so priority never starves it. */
export const SUITE_JOB_PASSED_OVER_MAX = 8;
/** How long a batch's head may sit in review while the dones its batch covered wait to land behind it (card 931). */
export const BATCH_REVIEW_HOLD_MS = 20 * 60_000;
/** Queue places kept per repo, target and branch, so a re-queued done goes back to its earlier place. */
export const CAMP_SUITE_SEQ_KEPT = 500;
/** How long a measured guard denial rate is reused before log.jsonl is read again. */
export const CORE_RATES_TTL_MS = 3_600_000;
/** How long a CLI waits for an MCP server to start. Its 30 s default was missed; camp connects took up to 21 s on a good day. */
export const MCP_STARTUP_TIMEOUT_MS = 120_000;
/** Filesystem- and sort-safe timestamp, e.g. 2026-05-30T14-03-11-123Z. */
export const TESTS_FIRST_PROMPT_TEXT = 'TESTS FIRST: every code card starts with failing tests written by its assignee, who implements the same card after declaring `testsReady` (the harness sets then "implement").';

export function withPriorityLevel(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || typeof (entry as { priority?: unknown }).priority !== 'number') return entry;
  return { ...(entry as object), priority: priorityLevel((entry as { priority: number }).priority) };
}

/** A receiptId a camp tool waits on: writeEditReceipt answers it, so the sender need not be mailed a refusal. */
export function isAwaitedReceiptId(receiptId: unknown): receiptId is string {
  return typeof receiptId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(receiptId);
}

export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function shortRand(): string {
  return randomBytes(3).toString('hex');
}

/** Non-memory files `mempalace mine` must not ingest (Claude Code hooks config,
 *  cursor, raw inbox/outbox JSON). `mempalace mine` honors .gitignore, so we drop
 *  one in each agent dir; written on birth here and refreshed by the mine loop.
 *
 *  `.codex/` is here for a second reason as well, and it is the load-bearing one:
 *  a Codex worker's CODEX_HOME lives INSIDE its agent dir (see installCodexHooks —
 *  Codex can only be given hooks through a config.toml in its own home, so it
 *  cannot share the user's ~/.codex). Codex then fills that folder with full
 *  session transcripts, an 80MB+ logs sqlite and a plugin cache, and the hive's
 *  git repo was faithfully versioning every revision of all of it. Twenty Codex
 *  agents took the hive's .git to 7.5GB, at which point git's own auto-gc tried to
 *  repack it and took 22GB of RAM doing so — the machine swapped, the app stopped
 *  responding. None of it was ever wanted in history: it is Codex's private
 *  scratch state, and it stays on disk (so resume still works) either way. */
/** What the hive commit stages: everything outside agents/, then each agent's own
 *  memory, memory archive and identity. An agent's folder is also its workspace, and art or capture
 *  output there runs to gigabytes, more than `git add` can hash inside its timeout;
 *  every commit then failed and froze the app for ~40s (2026-10-01). Other files in
 *  agent folders stay on disk, unversioned. Two adds, because an exclude pathspec
 *  removes a path even when another pathspec in the same call includes it. */
export const HIVE_COMMIT_PATHSPECS: string[][] = [
  ['.', ':(exclude)agents'],
  ['agents/*/memory.md', 'agents/*/memory-archive.md', 'agents/*/identity.md']
];

/** Hive commit coalescing: quiet time after the last change, and the longest a
 *  change waits during a continuous burst. */
export const HIVE_COMMIT_QUIET_MS = 3000;
/** How often the router tick compares each memory.md to its last-good copy. */
export const MEMORY_OBSERVE_MS = 5000;
/** Card 3961: how often the router moves held merge asks on (a fixed branch, a review that ended). */
export const HELD_ASK_SWEEP_MS = 30_000;
export const HIVE_COMMIT_MAX_DELAY_MS = 30_000;
/** Off the main thread a slow add costs nothing but its own time, so it gets far
 *  longer than the 8 s the synchronous calls are held to. */
export const HIVE_GIT_ASYNC_TIMEOUT_MS = 60_000;
export const HIVE_GIT_MAX_BUFFER = 64 * 1024 * 1024;
export const HIVE_COMMIT_SUMMARY_LINES = 30;
// `gc.autoDetach=false`: see git() below.
/** Claude tools the Boss never has (card 2448); `--disallowed-tools` reaches its subagents too. */
export const BOSS_WEB_TOOLS = ['WebFetch', 'WebSearch'];
/** Claude in Chrome tools left out of the Boss's tool list to save context. Not the guard: bossWebDecision (netAllow.ts)
 *  refuses the whole server except tabs_context_mcp and tabs_close_mcp, so a tool missing here is still denied. */
export const BOSS_HIDDEN_CHROME_TOOLS = [
  'browser_batch', 'computer', 'file_upload', 'find', 'form_input', 'get_page_text', 'gif_creator', 'javascript_tool', 'navigate',
  'read_console_messages', 'read_network_requests', 'read_page', 'resize_window', 'shortcuts_execute', 'shortcuts_list',
  'switch_browser', 'tabs_create_mcp', 'update_plan', 'upload_image'
].map((t) => `mcp__claude-in-chrome__${t}`);
export const HIVE_GIT_CONFIG = ['-c', 'commit.gpgsign=false', '-c', 'gc.autoDetach=false', '-c', 'user.name=Hive', '-c', 'user.email=hive@local'];

/** One commit message for a burst: the change itself when there was one, else a count
 *  and the distinct changes with their multiplicity. */
export function combinedCommitMessage(messages: string[]): string {
  if (messages.length === 1) return messages[0];
  const counts = new Map<string, number>();
  for (const m of messages) counts.set(m, (counts.get(m) ?? 0) + 1);
  const lines = [...counts].map(([m, n]) => (n > 1 ? `${m} x${n}` : m));
  const shown = lines.slice(0, HIVE_COMMIT_SUMMARY_LINES);
  if (lines.length > shown.length) shown.push(`... and ${lines.length - shown.length} more`);
  return `hive: ${messages.length} changes\n\n${shown.join('\n')}`;
}

/** `spec` minus the per-agent file globs (agents/<star>/<file>) that no agent has: git add fails outright on a
 *  pathspec that matches nothing, which used to sink every commit on a hive where no
 *  agent had written a memory archive yet. */
export function livePathspecs(root: string, spec: string[]): string[] {
  return spec.filter((p) => {
    const m = /^agents\/\*\/([^/*]+)$/.exec(p);
    if (!m) return true;
    try {
      return readdirSync(join(root, 'agents')).some((id) => existsSync(join(root, 'agents', id, m[1])));
    } catch { return false; }
  });
}

export function delay(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

export const TAIL_CHUNK = 64 * 1024;

/** The end of a file holding at least its last `n` lines (or all of it), read
 *  backwards in chunks instead of loading the whole multi-MB log. */
export function readTailLines(path: string, n: number): string {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return ''; }
  try {
    const size = fstatSync(fd).size;
    const chunks: Buffer[] = [];
    let pos = size;
    let newlines = 0;
    while (pos > 0 && newlines <= n) {
      const len = Math.min(TAIL_CHUNK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, pos);
      chunks.unshift(buf);
      for (let i = 0; i < len; i++) if (buf[i] === 10) newlines++;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    // Drop a partial first line when the read stopped mid-file.
    return pos > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally { closeSync(fd); }
}

/** Proxy-bridge sidecar bind attempts per spawn, and the pause before each retry. */
export const PROXY_BIND_ATTEMPTS = 3;
/** How long a Boss spawn waits for its camp MCP server to check in before raising it. */
export const CAMP_MCP_CHECK_DELAY_MS = 90_000;
export const PROXY_BIND_BACKOFF_MS = [250, 750];
/** An outbox file written this recently may still be mid-write (a shell redirect, a heredoc): an unparseable one waits this long before it is quarantined. */
export const OUTBOX_SETTLE_MS = 1000;

export const MINE_IGNORE_LINES = ['settings.json', 'cursor.json', 'inbox/', 'outbox/', '.codex/', 'my-tasks.md'];

/** Idempotently ensure `<agentDir>/.gitignore` excludes the non-memory files.
 *  Append-only: writes only the missing lines, leaving any existing entries. */
export function ensureMineIgnore(agentDir: string): void {
  const path = join(agentDir, '.gitignore');
  let existing = '';
  try { if (existsSync(path)) existing = readFileSync(path, 'utf8'); } catch { return; }
  const have = new Set(existing.split('\n').map((l) => l.trim()));
  const missing = MINE_IGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const prefix = existing && !existing.endsWith('\n') ? existing + '\n' : existing;
  try { writeFileSync(path, prefix + missing.join('\n') + '\n', 'utf8'); } catch { /* best-effort */ }
}

/** The handoff note a limit switch left in `agentDir` (main/handoff.ts), or null. It is
 *  renamed to handoff.consumed.md as it is read, so exactly one start prompt carries it
 *  and the last one stays on disk to look at. */
export function takeHandoff(agentDir: string): string | null {
  const path = join(agentDir, 'handoff.md');
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  try { renameSync(path, join(agentDir, 'handoff.consumed.md')); } catch { try { unlinkSync(path); } catch { /* read-only; it is shown again next start */ } }
  return text.trim() ? text : null;
}

export { redactSecrets };

// ─── HiveManager ────────────────────────────────────────────────────────────

/**
 * Repair only literal CR/LF characters that occur inside JSON strings.
 *
 * Agents normally publish outbox messages through JSON.stringify, but a manual
 * shell write can put real line-break bytes in a multi-line body. JSON rejects
 * those bytes inside a string even though the intended value is unambiguous.
 * Keep this lexical and deliberately narrow: JSON.parse remains the acceptance
 * gate, and every other malformed shape is left for quarantine.
 */
export function repairLiteralLineBreaksInJsonStrings(raw: string): { text: string; changed: boolean } {
  let text = '';
  let inString = false;
  let escaped = false;
  let changed = false;

  for (const ch of raw) {
    if (!inString) {
      text += ch;
      if (ch === '"') inString = true;
      continue;
    }

    if (escaped) {
      text += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      text += ch;
      escaped = true;
      continue;
    }

    if (ch === '"') {
      text += ch;
      inString = false;
      continue;
    }

    if (ch === '\n') {
      text += '\\n';
      changed = true;
      continue;
    }

    if (ch === '\r') {
      text += '\\r';
      changed = true;
      continue;
    }

    text += ch;
  }

  return { text, changed };
}

export const DROP_NOTICE_HEAD_CHARS = 300;


/** The notesAppend a task-patch body carried (a body sent as a JSON string included). */
export function sentNotesAppend(body: unknown): string | undefined {
  let b = body;
  if (typeof b === 'string') { try { b = JSON.parse(b) as unknown; } catch { return undefined; } }
  const note = b && typeof b === 'object' ? (b as { notesAppend?: unknown }).notesAppend : undefined;
  return typeof note === 'string' && note.trim() ? note.trim() : undefined;
}

export interface TaskEditOutcome { ok: boolean; /** Refused for now only: a 'held' receipt, which a later one replaces. */ held?: boolean; id?: string; reason?: string; card?: unknown; applied?: unknown; note?: string; requeued?: boolean; refusalMail?: { subject: string; body: string } }

/** The mail detail for a recorded suite decline: the declined head, then the failing names (or that none were named). */
export function suiteDeclineDetail(head: string, failing: readonly string[]): string {
  const names = failing.filter((f) => f.length > 0);
  return ` Declined head ${head.slice(0, 8)}; ${names.length > 0 ? `failing: ${names.join('; ')}.` : 'failing tests not named.'}`;
}

/** A done refused during a base check: where it waits (renamed to archived) and where it goes back (full). */
export type HeldDone = { from: string; full: string; archived: string };
/** One typecheck run that gave no verdict, as kept on the hold. */
export type TypecheckRunNote = Omit<TypecheckNoVerdict, 'outcome' | 'detail'>;
/** A done held for a missing piece: the piece the harness waits for, and for a typecheck hold the worktree head it last checked.
 *  todoSendBacks: the card is in todo for a reason other than a send-back (a job result, a park), and had this many sendBackHistory
 *  entries then; the hold stands in todo until that count grows.
 *  typecheckRun: the check was killed or never started; typecheckRuns are those runs on `head`, nextAt is when the next may start. */
export type PieceHeldDone = HeldDone & { piece: HeldPiece; head?: string; heldAt?: string; bossAskedAt?: string; unverifiedLogged?: boolean; reason?: string; mailKey?: string; readPending?: boolean; todoSendBacks?: number; sendBacks?: number; readSince?: number; readFor?: string; receiptId?: string; known?: { check: string; head: string; reason: string }; typecheckRuns?: TypecheckRunNote[]; nextAt?: string };
/** A merge landed on a base branch: what the merge listeners are told. */
export interface MergeNotice { repo: string; branch: string; target: string; head: string; before?: string }

/** How a held done's missing piece reads in the card note the Boss sees (Boss note 12-07: tell the Boss of a held done). */

export const PIECE_LABEL: Record<PieceHeldDone['piece'], string> = { tokens: 'typed tokens', testsReady: 'testsReady', typecheck: 'a commit that typechecks', typecheckRun: 'a typecheck run that finishes (the harness re-runs it)', symptomCheck: 'a symptom check', ruleCheck: 'the recorded rules its diff touches' };
export const PIECE_HOLD_NOTE = 'Your done is held, not lost: the harness replays it itself when this lands, so send only this and no done again.';
/** A done kept for the Boss's review of its head (card 2182): the card id it was held on. */
export type ReviewHeldDone = HeldDone & { cardId: string };

/** The send-back count at which Camp's own review send-back moves the card up one model (Lime 2026-12-08). */
export const REVIEW_ESCALATE_AT = 3;
/** Card 2441: the reviewer's send-back count on one card that mails the Boss (once each). */
/** Review cards one card may open at one head within REVIEW_LOOP_WINDOW_MS; the next is refused and the Boss is mailed once (card 5582). */
export const REVIEW_LOOP_LIMIT = 5;
export const REVIEW_LOOP_WINDOW_MS = 60 * 60 * 1000;
export const REVIEW_SEND_BACK_BOSS_AT = 3;
/** Send-backs from anyone but the Boss a card takes since the Boss last reworked it; the next one is held for the Boss (Lime 12-12). */
export const REVIEW_SEND_BACK_CAP = 2;

/** Process claims (test/process-claims.test.cjs): what a send-back does. hiveRework.ts runs it; the text sits here because hiveRework imports hiveDocs. */
export const ESCALATE_CLAIM = `Only {"reason"} or Camp review send-back ${REVIEW_ESCALATE_AT}+ starts the next session ${ONE_TIER_UP_CLAIM}; a rework without escalate is refused.`;
export const REWORK_CLAIM = 'The harness moves the card to todo and starts the recipient fresh on it.';
export const SEND_BACK_CAP_CLAIM = `a third send-back (held for you after ${REVIEW_SEND_BACK_CAP} since your last rework)`;

/** A Camp review send-back (sender harness) that reaches REVIEW_ESCALATE_AT escalates; any other sender decides its own. */
export function reviewEscalation(sender: string, sendBacks: number): { reason: string } | undefined {
  return sender === 'harness' && sendBacks >= REVIEW_ESCALATE_AT
    ? { reason: `review send-back ${sendBacks}: the card failed review ${sendBacks} times on this model` }
    : undefined;
}

/** A done's merge evaluation running in the merge child (card 3045). */
export interface FfEvalRun { settled: boolean; done: Promise<void>; value?: FfMergeEval; error?: string }

/** Remove undefined-valued keys and turn undefined array slots into null, in place, as JSON.stringify writes them. */
export function dropUndefinedDeep(v: object): void {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (v[i] === undefined) v[i] = null;
      else if (v[i] && typeof v[i] === 'object') dropUndefinedDeep(v[i]);
    }
    return;
  }
  const rec = v as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    const x = rec[k];
    if (x === undefined) delete rec[k];
    else if (x && typeof x === 'object') dropUndefinedDeep(x);
  }
}

/** writeIfChanged on a HiveStore. */
export function writeIfChangedIn(store: HiveStore, path: string, data: string): void {
  try { if (store.readText(path) === data) return; } catch { /* missing: write it */ }
  store.writeText(path, data);
}

/** writeFileSync that leaves the file (and its mtime) alone when the content is already there. */
export function writeIfChanged(path: string, data: string, enc: BufferEncoding): void {
  try { if (readFileSync(path, enc) === data) return; } catch { /* missing: write it */ }
  writeFileSync(path, data, enc);
}

/** Card 798: a branch's run of gate declines. A green on the branch, or the card closing or going done, drops it. */
export type QueueDecline = { branch: string; head: string; count: number; at: string; /** the worker whose branch was declined; a pool reassign to another agent does not inherit the streak */ agent?: string };
/** A decline record older than this is no streak: it neither caps a job nor counts toward the next decline. */
export const QUEUE_DECLINE_TTL_MS = 24 * 60 * 60 * 1000;

/** True for a record that still caps a job on `branch` at `nowMs`. */
export function queueDeclineLive(prev: QueueDecline | undefined, branch: string, nowMs: number, agent?: string): prev is QueueDecline {
  if (!prev || prev.branch !== branch) return false;
  // A record or job with no agent (legacy record, unattributed job) matches any agent.
  if (agent && prev.agent && prev.agent !== agent) return false;
  const at = Date.parse(prev.at);
  return Number.isFinite(at) && nowMs - at < QUEUE_DECLINE_TTL_MS;
}

/** The record after one more decline of `branch` at `head`: the count goes up on a live record for the same branch, else starts at 1. */
export function queueDeclineRecord(prev: QueueDecline | undefined, branch: string, head: string, nowMs: number, agent?: string): QueueDecline {
  return { branch, head, ...(agent ? { agent } : {}), count: queueDeclineLive(prev, branch, nowMs, agent) ? prev.count + 1 : 1, at: new Date(nowMs).toISOString() };
}
