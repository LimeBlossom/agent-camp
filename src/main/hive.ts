import { agentStamp } from './agentTime';
import { releaseWorkerWaitsPlan, type WorkerWait } from '../shared/waitingOn';
import { DeferredAskQueue } from './deferredAsks';
import { SPAWN_KIND_PROSE } from './engineChoice';
import { engineLedgerAsk, type EngineLedgerAsk, type EngineLedgerAskInput } from './engineLedger';
import { hasOpenAsk } from '../shared/openAsk';

/** Weekly engine ledger cards Camp files (card 2235) start with this id. */
const ENGINE_LEDGER_CARD_PREFIX = 'engine-ledger-';
/**
 * The Hive — the on-disk multi-agent coordination layer.
 *
 * Lives under `<harnessHome>/hive/` as a single git repo that ONLY this main
 * process commits to (agents never call git — they just write files). See
 * HIVE.md for the full design. Responsibilities:
 *   - per-agent workspace (identity.md, memory.md, inbox/, outbox/, cursor.json)
 *   - hive identity (registry.json: id/role/cwd/session — what agents read),
 *     separate from the UI floor roster (`<harnessHome>/roster.json`)
 *   - shared blackboard (board.md), task ledger, and an append-only event log (log.jsonl)
 *   - a router that drains each agent's outbox into recipients' inboxes
 *
 * Human-in-the-loop is native to each agent's Claude Code session: permission
 * prompts surface in the agent's own terminal (and can be approved remotely via
 * `/remote-control`). The hive keeps no separate approval queue — a message aimed
 * at "human" is routed to the god/orchestrator, the human's proxy on the floor.
 *   - single-committer git with retry/backoff + stale-lock recovery
 *
 * Everything here runs in the Electron main process.
 */
import { CreditsOnlyRouteError, creditsKeyHelper } from './creditsOnly';
import { reviewCardBrief, type MergeReviewer } from './mergeReview';
import { HIVE_ACK_CJS, hiveAckSh } from './hiveAck';
import { HIVE_CARD_CJS } from './hiveCard';
import { HIVE_ARCHIVE_CJS } from './hiveArchive';
import { HIVE_SHOT_CJS } from './hiveShot';
import { MEMPALACE_SEARCH_LOG_CJS } from './mempalaceSearchLog';
import { HIVE_SEND_CJS, hiveSendSh } from './hiveSendReceipt';
import { CAMP_EFFORT } from '../shared/effort';
import type { Difficulty } from '../shared/difficulty';
import type { TasksReply } from '../shared/tasksFeed';
import { VISUAL_CHECK_TIERS, WORK_KINDS, WORK_KIND_GUIDE, type WorkKind } from '../shared/workKind';
import { HOOK_FRAME_JS } from './hookFrame';
import { CARD_NEEDS, cardNeedsOf, chromeLaunch, type CardNeed } from '../shared/cardNeeds';
import { isCodexSandboxLevel, mergeHookTrust, trustOwnHooks, type ListedCodexHook, normalizeCodexSandbox, setSandboxWorkspaceWrite, setTomlTableKey, setTopLevelTomlKey, type CodexSandboxLevel } from '../shared/codexSandbox';
import { agentGitDirs, enclosingRepo, gitDirsOf, taskRepoRoots } from './gitDirs';
import { withoutOpenCards } from './handoff';
import { MEMORY_DIGEST_CAP, type WakeTask, putPickedFirst, dormantWakeReason, sessionCards, humanAnswerBody, ownedStartCards, startNamedMessageIds, startPromptText, startTaskOf, tasksOf, type StartWork } from '../shared/dormantWake';
import { cardWorkingText, sendBackHistoryText, type StartPacket } from '../shared/startPacket';
import { gatherBranchState } from './startPacketGit';
import { briefWithFindings, explorationFailures, EXPLORATION_FAILED_NOTE, EXPLORATION_MAX_ATTEMPTS, needsExploration, type ExplorationCard, type ExplorationResult } from './cardExploration';
import type { HelperUsage } from './claudeHelper';
import { estimateCostUsd } from './pricing';
import { NudgeLedger } from './nudgeLedger';
import { openCards, type NudgeCard } from './todoNudge';
import { sessionCardOf } from '../shared/openCards';
import { renderTaskView } from './taskViews';
import { cleanExtraDirs, extraDirsOf } from '../shared/workspace';
import { CODEX_SUBAGENT_CATALOG, catalogFetchedAt, codexNoSubagentArgs, disableCodexSubagents, stripSubagentCatalog } from '../shared/codexSubagents';
import { agentToolsLine, claudeMcpConfig, cleanAgentMcp, codexFeatureEnabled, codexMcpServerNames, codexWebSearchMode, enabledAgentMcp, setCodexMcpServers, type AgentMcp, type AgentMcpId } from '../shared/agentMcp';
import { unityPromptText, unityResultsBase, unityWaitingCardIds } from './unityBroker';
import { hiveScratchRoot, migrateRegistryWorkerCwds } from './workspacePaths';
import { BUNDLED_MESSAGE_TEMPLATES, loadMessageTemplate, renderMessageTemplate } from './messageTemplates';
import { CLAUDE_HOOK_ADAPTER, codexClaudeHookCommands } from './claudeHookAdapter';
import { isShutdownOrder, isWrapUpAck } from './closingTime';
import { isPinTitle, isSmallCard, PIN_LANE, smallAutoMerge } from '../shared/smallLane';
import { dropCardCommits, triageBatch } from './smallBatch';
import { mergeRepos } from './workspacePaths';
import { closeMergeOutcome, rebaseIdleWorkerBranch } from './harnessFfMerge';

export const STALE_WRAPUP_MAX_AGE_MS = 2 * 60 * 60_000; // 2 hours
/** Card 2396: the Boss's pending FYI lines (one JSON object per line), in its agent folder. */
export const BOSS_DIGEST_FILE = 'digest.jsonl';
/** A digest line keeps this much of the message body. */
const BOSS_DIGEST_BODY_CHARS = 240;
/** git's own exit status for "cannot change to <dir>". */
const GIT_NO_DIR_STATUS = 128;
/** Card 3997: the files whose stamp gates ensureHive's protocol pass. */
const PROTOCOL_STAMP_FILES = ['PROTOCOL.md', 'PROTOCOL-BOSS.md', 'COMMANDS.md', '.bundled-protocol-hashes.json'];
/** Merge evaluations sent to the child and not yet answered. The child answers one at a time, so more only wait in its pipe. */
const FF_EVALS_IN_FLIGHT = 2;
/** Card 2393: how much of the end of log.jsonl the startup focus backfill reads (about a week of rows). */
const FOCUS_BACKFILL_TAIL_BYTES = 48 * 1024 * 1024;
/** Card 2393: the startup focus backfill waits this long so it never slows the boot. */
export const FOCUS_BACKFILL_DELAY_MS = 30_000;
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync,
  readdirSync, statSync, lstatSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, copyFileSync, cpSync, chmodSync, readlinkSync,
  openSync, readSync, fstatSync, closeSync
} from 'node:fs';
import { join, dirname, basename, isAbsolute, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync, spawn, execFile, type ChildProcess } from 'node:child_process';
import { AsyncGitReads, GitReadPending, type GitReadResult } from './asyncGitReads';
import { resolveCommand } from './shellEnv';
import { inAgentScope } from './agentScope';
import { randomBytes, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { planPoolClaim, workerHasBusyCards, type PoolState } from './poolAssignment';
import { POOL_LAUNCH_ENV } from './poolStartupLifecycle';
import type { AgentUsageSample } from './usage';
import { AppendQueue, LatestWriter } from './asyncFileWriter';
import { COMMAND_GROUPS } from '../shared/claudeCommands';
import {
  isClaudeProvider,
  isHiveAwareProvider,
  canReceiveInbox,
  providerPreset,
  bridgeOf,
  inferAgentProvider,
  type AgentProvider
} from '../shared/agentProvider';
import { RESTART_AGENT_ACT, validateRestartRequest } from './agentRestart';
import { INTERRUPT_AGENT_ACT, freezeOrder, validateInterruptRequest, type FreezeOrder, type InterruptResult } from './agentInterrupt';
import { BOSS_PUSH_ACT, validateBossPush, type BossPushRequest, type BossPushResult } from './bossPush';
import { RESTART_CAMP_ACT, validateCampRestart, type CampRestartRequest, type RestartResult } from './campRestart';
import { ARCHIVE_AGENT_ACT, UNARCHIVE_AGENT_ACT, openCardsFor, validateArchiveRequest, validateUnarchiveRequest } from '../shared/agentArchive';
import { CLEAR_PIN_ACT, validateClearPinRequest, type ClearPinRequest, type ClearPinResult } from '../shared/agentClearPin';
import { RUN_CREDITS_CARD_ACT, validateCreditsCardRunRequest, type CreditsCardRunResult, type NormalizedCreditsCardRunRequest } from '../shared/creditsCardRun';
import { CAPTURE_MAX_CONCURRENT, CAPTURE_PAGE_ACT, validateCapturePageRequest, type CapturePageRequest } from '../shared/pageCapture';
import type { CaptureResult } from './pageCapture';
import {
  AGENT_CONFIG_ACT,
  entryLabel,
  isAgentConfigAct,
  planAgentConfigMessage,
  type AgentBalancerPatch,
  type AgentBalancerState,
  type AgentModelEntry,
  type AgentPlacement
} from '../shared/modelBalance';
import { escalationLine, escalationTarget, isTier, type EscalationTarget, type ModelTiers, type Tier } from '../shared/modelTiers';
import { RosterStore } from './roster';
import { catalogMcpServers, type McpStdioSpec } from '../shared/mcpCatalog';
import { McpProbeCache, type McpProbe } from './mcpProbe';
import { selectBroadcastTargets } from '../shared/broadcast';
import { preferredAgentRole } from '../shared/agentRole';
import { mergeTaskLedger, retireSupersededAsks } from '../shared/taskLedger';
import { cardRelationError, editCardRelations, noteRelatedChanges, type RelatedNotice } from '../shared/cardRelations';
import { closeAgentOpenRuns, closeSessionRuns, openSessionRun, recordModelRun, type CardModelRun } from '../shared/cardModels';
import { addFocusSegment, backfillFocus, TurnTracker, type CardFocus } from '../shared/focusedTime';
import { landedTestsStep } from './reworkResume';
import { cardSteps, currentStep, onLastStep, stepChange, type CardStep, type CurrentStep, type StepsCard } from '../shared/cardSteps';
import { projectEntry, PROJECTS_FILE } from './projects';
import { cardRepoEntry, claudeConfigDir, withClaudeConfigDifficulty } from './claudeConfigFence';
import { CardContextError, cardBranch, gitRun, cardCloneRequest, cloneFolder, ensureCardClone, movedTestsReady, priorAssigneeLine, warnOnce, type LiveHolder, type PriorAssignee } from './cardClone';
import { HIVE_SCRATCH_NAME } from './strayFiles';
import { linkWorktreeDeps } from './worktreeDeps';
import {
  CORE_CAP, buildCore, buildPack, claudeSkillOverrides, guardDenialRates, kindLayer, manifestLint,
  memoryFileNames, readContextManifest, readGuardDenials, skillNames, type ContextManifest, type KindLayer
} from './contextPack';
import { DEFAULT_PRIORITY, TASK_PRIORITIES, inheritedPriority, isNextPriority, priorityLevel, priorityRank, type TaskPriority } from '../shared/taskPriority';
import { reworkEscalateError, type ReworkEscalate } from '../shared/reworkEscalate';
import { coverageText, keepApproval, tokensError, tokensHasApproval, tokensMovedSinceAsk, tokensNetHigher, tokensReviewText } from '../shared/closeFields';
import { reviewerMailError } from './reviewerMail';
import { hasReviewerSeat, parseReviewReport, reviewFromBody, pickReviewer, isReviewerRole, reviewerSeatIdOf, reviewerSeatIdsOf, reviewReportShape, type ReviewReport, type ReviewLeftover } from '../shared/reviewReport';
import { REVIEW_VERDICTS_ACT, findingIdsForCard, judgedFindingIds, mayScoreReviewVerdicts, mergeLinkPatch, mergesOf, owedFindings, owedFindingsOf, owedVerdictFindings, ownedFindingLines, reviewVerdictsRequest, scorecardFindingIds, verdictsOwedLine, withOwedFindings, writeReviewVerdicts, type MergeLink } from './reviewVerdicts';
import { baseCheckNotice, baseCheckWait, redOnBase, messageNamesCard, type RedOnBaseResult } from './redOnBase';
import { mergeReviewStamp } from './mergeReviewStamp';

/** Card 2762: the longest a testsReady base check may run before it ends as unrunnable. */
const RED_ON_BASE_DEADLINE_MS = 10 * 60 * 1000;
import { landedClaim } from './doneTestsReady';
import { joinNote, APPROVAL_ANSWER, autoCloseVerdict, bossAdditionMail, isTaskAct, normalizePoolEdit, planTaskMessage, redOnBaseReopen, taskCardHowToBoss, taskPatchHowTo, taskRefusalBody, sentBackWorkHead, unparkPlan, type BranchHeadRead, type TaskAct, type TaskPlan } from './taskPatch';
import { retiredOnClose, singleCardChangeRequestRelease, type SpawnedWorkerRecord } from '../shared/spawnedWorkers';
import { doneAutoBlockPatch } from './doneAutoBlock';
import { HAND_MERGE_NOTE, inReview, MERGE_WAIT_LINE } from './mergeNote';
import { doneTokensRefusal } from './doneTokens';
import { doneTestsReadyRefusal } from './doneTestsReady';
import { isBossMailAlias, isBossMailTarget } from './bossMail';
import { DoneTypechecks } from './mergePreflight';
import { MergeEvalHost, type FfMergeEval, type FfMergeInput } from './mergeEvalHost';
import { applyDependsOnHolds, DEPENDS_ON_HOLD, isCardBlocked, migrateBlockedCards, openAskSweepPlan, planAutoUnblock } from './autoUnblockDependents';
import { cardsAssignedTo, cardsRequeuedFrom, cardWithId, describeDoneBinding, doneBranchClaims, doneMessageText, doneTypedCardId, mentionsCardId, resolveDoneCardCached, senderWorkerName } from './doneCard';
import { APPROVAL_PENDING, approvalHoldInstruction, approvalPendingReason, cardBranchIntegrated, cardReviewPassedAtTip, declaresNetHigher, declineMail, type DeclineCause, deriveDoneTokens, warmDoneRenders, ffMergeRunsGit, findWorktree, defaultGit, handleHarnessFfMerge, needsLimeApproval, prepareQueuedCampSuite, resolveRepoKind, targetBranch, typedCardBranches, typedMergeBranch, type HarnessFfMergeDeps, type HarnessFfMergeOutcome, type QueuedCampSuite } from './harnessFfMerge';
import { resolveHeldDoneCard, branchInWorkerNamespace } from './doneCard';
import { raceDeadline } from './jobDeadline';
import { runCampMergeSuite, type CampSuiteEvidence, type CampSuitePlan, type CampSuiteResult } from './campMergeSuite';
import { bisectGtBatch, chainGtCandidate, gtTreeOf, runGtMergeSuite } from './gtMergeSuite';
import { SUITE_LOCK_NOTICE_MS } from './suiteLock';
import { GateHoldTable, type GateHold } from './gateHolds';
import { asyncGit, claudeGateAgent, resolveGateConflict, type GateAgent } from './gateConflict';
import { gateResolutionsOf, withGateResolution, type GateResolution } from './gateResolution';
import { attemptReviewPassedMerge, type ReviewPassed, type ReviewPassedAttempt } from './reviewPassedMerge';
import { type PushOutcome } from './pushTarget';
import { mainCheckoutOf } from './worktreeCloseout';
/** How long a Boss close's push-failure ASK ME waits for the close patch before it is filed. */
import { landAndPush, landNote, type LandDeps, type LandOutcome } from './mergeLandPush';
import { AMBIGUOUS_NOTE, TOKENS_MOVED_NOTE, APPROVED_REBASE_TIMEOUT_MS, approvalNewCommitsNote, branchChangedFiles, limeApprovalCovers, MAX_REBASE_ROUNDS, approveLeadNote, attemptApprovedMerge, limeApprovalFor, type LimeApproval, type SettledAttempt, type ReviewLookup, bossExceptionNote, classifyApproveAnswer, cleanupMergedWorktree, handoffWorktreeOf, mergedWorkerBody, mergedWorkerMailNeeded, pushedText, rebaseRequestBody, rebaseTimeoutReason, type ApproveAction, type CleanupResult, type MergeAttempt } from './approvedMerge';
import { approveAsked, askedApproveAction } from '../shared/approveAsked';
import { backlogPatch, isBacklogged } from '../shared/backlog';
import { doneAwaitsBoss, needsChosenWorker, poolNeeds, type PoolCard } from '../shared/poolCard';
import { readProposalWhen } from './proposalWhen';
import { fileHandledInbox } from './inboxFiling';
import { answerNeedsBoss, assigneeAnswerBody, bossAnswerNote } from './answerRoute';
import { trimMemoryFile } from './memoryTrim';
import { observeMemory } from './memoryGuard';
import { expandTilde } from './fs';
import { resolveGodName } from '../shared/godIdentity';
import { isBlockedByDeps, type TaskLike } from '../shared/taskDeps';
import { HIVE_COMMIT_MAX_FILE_BYTES, HiveCommitMonitor, excludePathspecs, oversizedPaths, removeTmpObjects, type HiveCommitHealth } from './hiveCommitGuard';
import { newlyDismissedAsks, looseEnds, dismissMailBody, type LooseEnds } from './dismissAsk';
import { appendJobResult, type JobResult } from '../shared/jobResults';
import { RESULT_LABELS, isCardResult, isResultLabel, quoteResult, type CardResult, type ResultLabel } from '../shared/resultsFeed';
import { DEFAULT_APP_TITLE } from '../shared/themePack';
import { brandTitle } from './themePacks';
import { asksForWork, isSpawnWorkerId, workMailRefusal } from '../shared/workMail';

export const RESULTS_MIGRATION_FILE = 'results-migration.json';

/** The subset of HarnessConfig the hive consumes for the default-MCP merge.
 *  Kept as a local shape so hive.ts never imports the foundation-owned config
 *  module just for a type. */
type McpDefaultsMap = { [id: string]: { enabled: boolean } } | undefined;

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
}

/** One question→answer exchange with the human, recorded ON the task card so
 *  the decision trail stays with the work it unblocked. */
export interface HumanQA {
  q: string;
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
  /** Typed Boss review wait (set by done/testsReady/awaiting-boss-merge, cleared on close or reopen). */
  /** A wait on a review: the Boss's (requestedAt only) or, with `by`, the reviewer agent's (card 2441). `done` keeps the
   *  worker's done so an accept replays it through the merge path, restart-safe. */
  review?: { head?: string; requestedAt: string; by?: string; round?: number; stage?: 'merge-review' | 'reviewer' | 'no-reviewer'; reviewCard?: string; done?: { from: string; subject: string; body: string }; doneAt?: number; merged?: { head: string; target: string } };
  /** Card 2441: on a review card, what the reviewer reviews; the harness fills it in. */
  /** The accepted head whose replayed done was declined for its own text (no test result line): replaying it again at a Camp start cannot merge it. */
  replayDecline?: { head: string; reason: string };
  reviewOf?: { card: string; repo?: string; branch?: string; head?: string; worktree?: string; target?: string; round: number; findings: Array<{ id?: string; text: string }> };
  /** Card 2441: the reviewer's last typed report, and one line per review round. */
  reviewReport?: Record<string, unknown>;
  reviewHistory?: Array<{ round: number; head?: string; verdict: string; by: string; at: string; repo?: string; branch?: string; leftoverCards?: string[] }>;
  reviewSendBacks?: number;
  /** Set on a card filed from a review's leftovers: its own review files no further leftover cards. */
  leftoverOf?: string;
  /** Who set reviewVerdicts: a close counts them only when it is the reviewer (card 2441). */
  reviewVerdictsBy?: string;
  /** The card's branch, its typed coverage map and typed tokens (written by the reviewer's accept or the Boss's close). */
  branch?: string;
  coverage?: Array<{ step: number; evidence: string }>;
  tokens?: object;
  /** Card 2441: the Boss exceptions already mailed for this card, one per key. */
  bossExceptions?: Array<{ kind: string; key: string; at: string }>;
  /** Typed Boss triage wait for legacy blocked cards with no other wait. */
  bossTriage?: { at: string; reason?: string };
  /** Typed broker wait: a Unity run or a request_job job of the assignee's holds this card (card 2493). */
  unityBroker?: unknown;
  /** Card 2493: results of long jobs filed for this card, newest last (shared/jobResults.ts). */
  jobResults?: JobResult[];
  /** A worker's park on its own card (task-patch waitingOn restart, card or date; shared/waitingOn.ts). */
  workerWait?: WorkerWait;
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
  /** The worker a send-back took this pool card from (card 2409): its later done on the card is refused. */
  requeuedFrom?: string;
  sendBackHistory?: Array<{ answer: string; when: string }>;
  /** `step` is the step it was sent on; it raises only that step (shared/modelTiers.ts cardEscalation). */
  escalation?: { reason: string; by: string; at: string; source?: 'send-back'; tier?: Tier; from?: string; step?: number } | null;
  escalationHistory?: Array<{ who: string; when: string; reason: string }>;
  /** Set by ask_lime on_approve: the merge the harness runs when Lime approves the
   *  question in `approveAction.q` (approvedMerge.ts). Cleared once spent. */
  approveAction?: ApproveAction;
  /** Lime's recorded approval of the merge ask (head and patch ids); outlives approveAction (card 2157). */
  limeApproval?: LimeApproval;
  /** Conflicts the merge gate resolved on a scratch copy and had reviewed (gateConflict.ts): the resolved head inherits the review and approval of the head it came from. Harness-written, never an input. */
  gateResolutions?: GateResolution[];
  /** The Boss's passed review (reviewPassedMerge.ts): a rebase-only done merges with no second pass. Cleared once spent. */
  reviewPassed?: ReviewPassed;
  /** Set by the Boss when the branch needs Lime's approval before integration. */
  approvalRequired?: boolean;
  /** When a patch last set approvalRequired true; limeApproval lifts only holds set before its answeredAt (card 2190). */
  approvalHeldAt?: string;
  /** Harness-owned: set when a PokeCamp worker's "net: higher" verdict held the card. Still true after the
   *  Boss clears approvalRequired means Lime approved it, so no later worker patch or done re-holds it. */
  netHigherHeld?: boolean;
  /** Harness-owned: the paperwork refusal last mailed to the worker, so the same one is not mailed twice. */
  closeHeld?: string;
  /** Harness-owned: the full-suite auto-merge check declined this branch head (card 1888). A done at the same head is refused. */
  suiteDecline?: { repo: string; branch: string; head: string; failing: string[]; reason: string; at: string };
  /** Harness-owned: the head of the work the Boss or a reviewer last sent back (card 2450). A done at this head or an
   *  ancestor of it is refused, not merged: the worker has sent no new commits since. */
  sentBackHead?: { head: string; at: string; by: string };
  /** Harness-owned: the worker's done for this card is held at the Camp merge gate. While set the card is a typed wait
   *  (shared/waitingOn.ts), so it is not the worker's current card. */
  verifying?: { branch: string; since: string };
  /** Set while the harness runs this card's testsReady against the merge base (card 2504): a typed harness-check wait. */
  baseCheck?: { by: string; since: string };
  /** Harness-owned: a human answer held back because `for` was busy on another card; released when it is free. */
  heldAnswer?: { for: string; since: string };
  /** A worker's "red tests committed" signal (taskPatch.ts testsReady): the branch and head the failing tests sit on. */
  testsReady?: { branch: string; worktree: string; head: string; then: 'implement' | 'handoff'; uncovered?: string | { step: number; why: string }[]; declaredAt: string };
  /** Ordered steps, each with its own work kind (shared/cardSteps.ts); absent means the card's kind, with tests (code) first when tests is on (code default). */
  steps?: CardStep[];
  /** Boss resolution for a dead/archived holder's dirty worktree on this card. */
  dirtyWorktreeResolution?: 'keep' | 'discard' | null;
  /** Set when a prior holder's uncommitted work refused this card's start (hive.workerContextFor): a typed wait (shared/waitingOn.ts) until the holder's worktree is clean, its branch head moves or the Boss records a resolution. */
  dirtyWorktreeWait?: { holder: string; path: string; branch: string; head?: string; count: number; deadHolder: boolean; since: string };
  /** Steps a worker finished with stepDone (taskPatch.ts); a tests step finishes with testsReady instead. */
  stepsDone?: Array<{ step: number; title: string; kind?: WorkKind; summary: string; by: string; at: string }>;
  /** Harness-owned: the tests-to-implementation checkpoint on this card (testsCheckpoint.ts). */
  testsCheckpoint?: { state: 'asked' | 'done'; askedAt: string; resolvedAt?: string };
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
  /** Michael's prep assistant — enriches prompts and forwards them to Michael.
   *  Send-only: excluded from broadcast fan-out so it never drains an inbox. */
  isAssistant?: boolean;
}

export interface RegistryAgent extends AgentMeta {
  status: 'idle' | 'working' | 'blocked' | 'gone';
  lastSeen: number;
  /** True once the agent's terminal/PTY tab is closed. The record is retained
   *  (not deleted) so its history/memory survive; only agents with a live PTY
   *  are 'active'. Broadcast fan-out + roster reads skip archived agents. */
  archived?: boolean;
  /** On the roster and restorable, but not spawned: app launch starts only the
   *  Boss, and the renderer spawns a dormant agent once it has work. Never set
   *  together with `archived`. Direct mail and broadcasts still land in its inbox;
   *  fleet.json lists it marked dormant. */
  dormant?: boolean;
  /** The cards a spawned worker exists for (spawn-request cardId/cards). When the last of them closes the
   *  worker is archived (card 2009). Absent for a legacy spawn, which is never retired by a close. */
  spawnedFor?: string[];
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
interface WorkerContext {
  cwd: string;
  /** Prepared git branch when the card targets a repo. */
  branch?: string;
  /** Another agent that held this card's work before. */
  prior?: PriorAssignee;
  /** null when context-manifest.json could not be read: the worker runs on the core alone. */
  layer: KindLayer | null;
  /** Every user skill name, for Claude's skillOverrides. */
  skills: string[];
}

const HOP_CAP = 12;
/** The longest send-back fix list or harness instruction kept on a card's notes (card 2478: the card is the only copy). */
const REWORK_NOTE_MAX = 4000;
const MESSAGE_CACHE_MAX = 4096;
const UNPARSEABLE = Symbol('unparseable');
function deepFreeze(v: unknown): void {
  if (!v || typeof v !== 'object' || Object.isFrozen(v)) return;
  Object.freeze(v);
  for (const x of Object.values(v)) deepFreeze(x);
}/** Reviews of one done before the Boss takes it: a branch that keeps moving is not chased forever. */
const MAX_PRE_MERGE_REVIEWS = 3;
const MAX_CAMP_SUITE_RETRIES = 3;
/** The `<epoch ms>.json` tail of an old per-start replay file name (review-accepted-<card>-<ms>.json). */
const STALE_REPLAY_SUFFIX = /^\d{13}\.json$/;
/** The one name replayReviewedDone writes; the older per-start copies (-<ms>) are archived, never routed. */
const REVIEW_ACCEPTED_FILE = /^review-accepted-.+\.json$/;
const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');
/** One job in the Camp suite queue (a suite or a chained merge review) is abandoned after this long. */
const CAMP_SUITE_JOB_BOUND_MS = 30 * 60 * 1000;
/** How many green suite verdicts suite-green.json keeps: several times the open accepted cards one restart replays. */
const SAVED_GREEN_SUITES_KEPT = 500;
/** One WWR gate run: Core fast and an EditMode Unity run on the candidate, and on a red candidate the base too. The
 *  EditMode run may also wait for a Unity broker slot, and the first run of a repo copies its Library once. */
const GT_SUITE_JOB_BOUND_MS = 90 * 60 * 1000;
/** Batch verdicts kept for queued dones whose own job has not run yet. */
const GT_BATCH_VERDICT_MAX = 32;
/** How long a measured guard denial rate is reused before log.jsonl is read again. */
const CORE_RATES_TTL_MS = 3_600_000;
/** Filesystem- and sort-safe timestamp, e.g. 2026-05-30T14-03-11-123Z. */
const TESTS_FIRST_PROMPT_TEXT = 'TESTS FIRST: every code card starts with failing tests written by its assignee, who implements the same card after declaring `testsReady` (the harness sets then "implement" and restarts it fresh on its current model).';

function withPriorityLevel(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || typeof (entry as { priority?: unknown }).priority !== 'number') return entry;
  return { ...(entry as object), priority: priorityLevel((entry as { priority: number }).priority) };
}

/** A receiptId a camp tool waits on: writeEditReceipt answers it, so the sender need not be mailed a refusal. */
function isAwaitedReceiptId(receiptId: unknown): receiptId is string {
  return typeof receiptId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(receiptId);
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function shortRand(): string {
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
const MEMORY_OBSERVE_MS = 5000;
export const HIVE_COMMIT_MAX_DELAY_MS = 30_000;
/** Off the main thread a slow add costs nothing but its own time, so it gets far
 *  longer than the 8 s the synchronous calls are held to. */
const HIVE_GIT_ASYNC_TIMEOUT_MS = 60_000;
const HIVE_GIT_MAX_BUFFER = 64 * 1024 * 1024;
const HIVE_COMMIT_SUMMARY_LINES = 30;
// `gc.autoDetach=false`: see git() below.
/** Claude tools the Boss never has (card 2448); `--disallowed-tools` reaches its subagents too. */
const BOSS_WEB_TOOLS = ['WebFetch', 'WebSearch'];
const HIVE_GIT_CONFIG = ['-c', 'commit.gpgsign=false', '-c', 'gc.autoDetach=false', '-c', 'user.name=Hive', '-c', 'user.email=hive@local'];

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

function delay(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

const TAIL_CHUNK = 64 * 1024;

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
const PROXY_BIND_ATTEMPTS = 3;
/** How long a Boss spawn waits for its camp MCP server to check in before raising it. */
const CAMP_MCP_CHECK_DELAY_MS = 90_000;
const PROXY_BIND_BACKOFF_MS = [250, 750];
/** An outbox file written this recently may still be mid-write (a shell redirect, a heredoc): an unparseable one waits this long before it is quarantined. */
const OUTBOX_SETTLE_MS = 1000;

const MINE_IGNORE_LINES = ['settings.json', 'cursor.json', 'inbox/', 'outbox/', '.codex/', 'my-tasks.md'];

/** Idempotently ensure `<agentDir>/.gitignore` excludes the non-memory files.
 *  Append-only: writes only the missing lines, leaving any existing entries. */
function ensureMineIgnore(agentDir: string): void {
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

/**
 * Strip secret-shaped substrings out of free text before it leaves the main
 * process (the handoff note redacts through it): a message body can quote a key,
 * paste a token, or echo a credential. The renderer holds ZERO redaction policy.
 *
 * Deliberately CONSERVATIVE: it matches known credential SHAPES (provider key
 * prefixes, JWTs, PEM private keys, bearer tokens) and sensitive key=value /
 * key: value assignments, then replaces the secret with `[redacted]`. It does
 * NOT blanket-redact on entropy, so operator-meaningful content the briefing
 * needs — git SHAs, agent ids, file paths, ordinary prose — survives intact.
 * Over-redaction (e.g. a non-secret `apikey:openai` ref) is acceptable; leaking
 * a real secret is not.
 *
 */
export function redactSecrets(text: unknown): string {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  let s = text;
  // 1. PEM private-key blocks (RSA/EC/OPENSSH/PGP — header through footer).
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted]');
  // 2. JSON Web Tokens — three base64url segments separated by dots.
  s = s.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '[redacted]');
  // 3. Known credential prefixes: OpenAI/Anthropic (sk-, sk-ant-), Slack
  //    (xoxb/xoxp/xoxa/xoxr/xoxs-, xapp-), GitHub (ghp_/gho_/ghu_/ghs_/ghr_,
  //    github_pat_), AWS access-key ids (AKIA…), Google API keys (AIza…).
  s = s.replace(
    /(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|xox[bpaors]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|gh[posru]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{20,})/g,
    '[redacted]'
  );
  // 4. Bearer tokens — keep the label, drop the credential.
  s = s.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');
  // 5. Sensitive key = value / key: value — keep the key name, drop the value.
  //    An optional namespace prefix (aws_, gcp_, …) is folded into the captured
  //    key so a LABELED secret survives the \b boundary: `aws_secret_access_key`
  //    is all word chars, so a bare `\b(secret)\b` never sees it. Listing
  //    secret_access_key / private_key alone is not enough — the prefix run is
  //    what lets `aws_secret_access_key=…` (no AKIA shape on the value) redact.
  s = s.replace(
    /\b((?:[a-z0-9]+[_-])*(?:api[_-]?key|secret[_-]?access[_-]?key|secret|token|password|passwd|pwd|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|auth[_-]?token|bot[_-]?token|private[_-]?key))(\s*[:=]\s*)(["']?)[^\s"',}]{6,}\3/gi,
    (_m, k) => `${k}=[redacted]`
  );
  return s;
}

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
function repairLiteralLineBreaksInJsonStrings(raw: string): { text: string; changed: boolean } {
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

const DROP_NOTICE_HEAD_CHARS = 300;


/** The notesAppend a task-patch body carried (a body sent as a JSON string included). */
function sentNotesAppend(body: unknown): string | undefined {
  let b = body;
  if (typeof b === 'string') { try { b = JSON.parse(b) as unknown; } catch { return undefined; } }
  const note = b && typeof b === 'object' ? (b as { notesAppend?: unknown }).notesAppend : undefined;
  return typeof note === 'string' && note.trim() ? note.trim() : undefined;
}

interface TaskEditOutcome { ok: boolean; id?: string; reason?: string; card?: unknown; applied?: unknown; note?: string; requeued?: boolean; refusalMail?: { subject: string; body: string } }

/** The mail detail for a recorded suite decline: the declined head, then the failing names (or that none were named). */
export function suiteDeclineDetail(head: string, failing: readonly string[]): string {
  const names = failing.filter((f) => f.length > 0);
  return ` Declined head ${head.slice(0, 8)}; ${names.length > 0 ? `failing: ${names.join('; ')}.` : 'failing tests not named.'}`;
}

/** A done refused during a base check: where it waits (renamed to archived) and where it goes back (full). */
type HeldDone = { from: string; full: string; archived: string };
/** A done held for a missing piece: the piece the harness waits for, and for a typecheck hold the worktree head it last checked. */
type PieceHeldDone = HeldDone & { piece: 'tokens' | 'testsReady' | 'typecheck'; head?: string };
/** How a held done's missing piece reads in the card note the Boss sees (Boss note 12-07: tell the Boss of a held done). */
const PIECE_LABEL: Record<PieceHeldDone['piece'], string> = { tokens: 'typed tokens', testsReady: 'testsReady', typecheck: 'a commit that typechecks' };
const PIECE_HOLD_NOTE = 'Your done is held, not lost: the harness replays it itself when this lands, so send only this and no done again.';
/** A done kept for the Boss's review of its head (card 2182): the card id it was held on. */
type ReviewHeldDone = HeldDone & { cardId: string };

/** The send-back count at which Camp's own review send-back moves the card up one model (Lime 2026-12-08). */
export const REVIEW_ESCALATE_AT = 3;
/** Card 2441: the reviewer's send-back count on one card that mails the Boss (once each). */
export const REVIEW_SEND_BACK_BOSS_AT = 3;

/** A Camp review send-back (sender harness) that reaches REVIEW_ESCALATE_AT escalates; any other sender decides its own. */
export function reviewEscalation(sender: string, sendBacks: number): { reason: string } | undefined {
  return sender === 'harness' && sendBacks >= REVIEW_ESCALATE_AT
    ? { reason: `review send-back ${sendBacks}: the card failed review ${sendBacks} times on this model` }
    : undefined;
}

/** A done's merge evaluation running in the merge child (card 3045). */
interface FfEvalRun { settled: boolean; done: Promise<void>; value?: FfMergeEval; error?: string }

/** Remove undefined-valued keys and turn undefined array slots into null, in place, as JSON.stringify writes them. */
function dropUndefinedDeep(v: object): void {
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

/** writeFileSync that leaves the file (and its mtime) alone when the content is already there. */
function writeIfChanged(path: string, data: string, enc: BufferEncoding): void {
  try { if (readFileSync(path, enc) === data) return; } catch { /* missing: write it */ }
  writeFileSync(path, data, enc);
}

export class HiveManager {
  /**
   * @param getHome  Lazily resolve harnessHome so the hive follows config changes.
   * @param emit     Optional sink for renderer-facing events (set by the main
   *                 process to `webContents.send`). Used to animate routed
   *                 messages on the office floor; a no-op in tests/headless.
   */
  constructor(
    private getHome: () => string | null,
    private emit?: (channel: string, payload: unknown) => boolean | void
  ) {}

  private routerTimer: NodeJS.Timeout | null = null;

  /** The home whose per-user agy and grok hook files this hive owns. Unset, those
   *  installers write nothing: one file serves every hive on the machine, so only the
   *  running app may claim it. */
  private userConfigHome: string | null = null;
  setUserConfigHome(home: string | null): void { this.userConfigHome = home; }

  private mcpProbes = new McpProbeCache(() => { const r = this.root(); return r ? join(r, 'mcp-probe.json') : null; });

  /** Quit: end any MCP probe server still running. */
  stopMcpProbes(): void { this.mcpProbes.stop(); }

  /** Replace the default-MCP startup check (tests). */
  setMcpProbe(probe: McpProbe): void { this.mcpProbes.setProbe(probe); }

  /** The embedded OTLP collector's loopback URL, set by the main process once the
   *  collector is bound (telemetry.ts). null = telemetry off → no OTel env is
   *  injected at spawn (the transcript reconciler remains the cost source). */
  private _otelEndpoint: string | null = null;
  /** Point newly-spawned agents at the live telemetry collector. Call after the
   *  collector starts; only affects spawns made afterwards. */
  setOtelEndpoint(url: string | null): void {
    this._otelEndpoint = url;
  }
  /** The collector URL agents are pointed at, or null when telemetry is off. */
  otelEndpoint(): string | null {
    return this._otelEndpoint;
  }

  /** What the app running this hive actually IS: its version, and whether it is a
   *  packaged build or a local dev run.
   *
   *  Agents could not see this before, and it cost real time. A multi-agent
   *  investigation into anomalous file modes ran for hours before the explanation
   *  turned out to be that the operator had quit a downloaded build and started a
   *  local one, which inherits the launching shell's umask instead of Finder's
   *  022. No agent could observe that, several published conclusions had to be
   *  withdrawn, and log.jsonl carried no app-start marker to notice the switch
   *  from either. */
  private _runtime: { version: string; packaged: boolean; appPath?: string } | null = null;
  setRuntimeInfo(info: { version: string; packaged: boolean; appPath?: string } | null): void {
    this._runtime = info;
  }
  runtimeInfo(): { version: string; packaged: boolean; appPath?: string } | null {
    return this._runtime;
  }

  /** Whether config.orchestratorMaySpawn is on, mirrored here so the prompt
   *  builder can decide whether to tell god the spawn queue is available. Set at
   *  bootstrap and on every config write; hive.ts deliberately does not import
   *  the config module. */
  private _maySpawn = false;
  setOrchestratorMaySpawn(on: boolean): void {
    this._maySpawn = on;
  }
  orchestratorMaySpawn(): boolean {
    return this._maySpawn;
  }

  /** Outside script path for camp MCP server; unset falls back to bundled script. */
  private _campMcpServerPath: string | null = null;
  setCampMcpServerPath(path: string | null): void {
    this._campMcpServerPath = path;
  }
  campMcpServerPath(): string | null {
    return this._campMcpServerPath;
  }
  /** Resolve the camp MCP server script path. Falls back to bundled when missing or unset. */
  campMcpServerScript(customPath?: string): string {
    const candidate = customPath ?? process.env.CAMP_MCP_SERVER_PATH ?? this._campMcpServerPath;
    try {
      if (candidate && isAbsolute(candidate) && statSync(candidate).isFile()) return candidate;
    } catch { /* missing override uses the bundled server */ }
    return join(__dirname, 'campMcpServer.js');
  }

  /** The camp server's launch entry, without the session identity. */
  private campMcpEntry(root: string, opts: { campMcpServerPath?: string; campConfigPath?: string }): { command: string; args: string[]; env: Record<string, string> } {
    return {
      command: process.execPath,
      args: [this.campMcpServerScript(opts.campMcpServerPath)],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        HIVE_ROOT: root,
        CAMP_MERGE_CLEANUP: this.approvedMergeDeps.cleanup?.() ? '1' : '0',
        ...(opts.campConfigPath ? { CAMP_CONFIG_PATH: opts.campConfigPath } : {})
      }
    };
  }

  /** The camp MCP servers a headless Boss wake runs with: the entry the PTY Boss gets, serving only that Boss. */
  bossMcpServers(bossId: string, opts: { campMcpServerPath?: string; campConfigPath?: string }): Record<string, unknown> {
    const camp = this.campMcpEntry(this.root() ?? '', opts);
    return { camp: { ...camp, env: { ...camp.env, CAMP_BOSS_ID: bossId } } };
  }

  /** agy has no per-session MCP flag and reads servers only from the per-user
   *  mcp_config.json, so the Boss's camp server goes there. Every agy session then starts
   *  it; CAMP_BOSS_ID makes it serve only the session whose inherited AGENT_ID matches.
   *  Rewritten on each Boss spawn, since a packaged Camp's execPath moves per launch. */
  private installAgyCampMcp(bossId: string, root: string, opts: { campMcpServerPath?: string; campConfigPath?: string }): void {
    const home = this.userConfigHome;
    if (!home) return;
    const p = join(home, '.gemini', 'config', 'mcp_config.json');
    try {
      let existing: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
      if (existsSync(p)) {
        try { existing = JSON.parse(readFileSync(p, 'utf8')); } catch {
          // agy tolerates comments here; never overwrite a file we cannot parse.
          this.appendLog({ kind: 'camp-mcp-install-skipped', agentId: bossId, reason: 'unparseable mcp_config.json', path: p });
          return;
        }
      }
      const camp = this.campMcpEntry(root, opts);
      existing.mcpServers = { ...(existing.mcpServers ?? {}), camp: { ...camp, env: { ...camp.env, CAMP_BOSS_ID: bossId } } };
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify(existing, null, 2), 'utf8');
    } catch (e) {
      this.appendLog({ kind: 'camp-mcp-install-failed', agentId: bossId, error: String(e) });
    }
  }

  private _campMcpCheckDelayMs = CAMP_MCP_CHECK_DELAY_MS;
  private readonly campMcpSpawnedAt = new Map<string, number>();
  private readonly campMcpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  setCampMcpCheckDelayMs(ms: number): void { this._campMcpCheckDelayMs = ms; }
  cancelCampMcpChecks(): void {
    for (const t of this.campMcpTimers.values()) clearTimeout(t);
    this.campMcpTimers.clear();
  }

  /** Whether the Boss's camp server checked in (camp-mcp.json) since its latest spawn. */
  campMcpHealth(agentId: string): { ok: boolean; reason: string } {
    const root = this.root();
    const since = this.campMcpSpawnedAt.get(agentId);
    if (!root || since === undefined) return { ok: false, reason: 'no spawn recorded' };
    let rec: { at?: string } | null = null;
    try { rec = JSON.parse(readFileSync(join(root, 'agents', agentId, 'camp-mcp.json'), 'utf8')); } catch { /* none */ }
    if (!rec) return { ok: false, reason: 'the camp MCP server never checked in' };
    const at = Date.parse(rec.at ?? '');
    if (!(at >= since)) return { ok: false, reason: 'the last camp MCP check-in is from before this spawn (stale)' };
    return { ok: true, reason: 'checked in' };
  }

  private scheduleCampMcpCheck(meta: AgentMeta): void {
    this.campMcpSpawnedAt.set(meta.id, Date.now());
    const prev = this.campMcpTimers.get(meta.id);
    if (prev) clearTimeout(prev);
    const waitedMs = this._campMcpCheckDelayMs;
    const timer = setTimeout(() => {
      this.campMcpTimers.delete(meta.id);
      const health = this.campMcpHealth(meta.id);
      if (health.ok) return;
      const message = `${meta.name} has no camp tools: ${health.reason} within ${Math.round(waitedMs / 1000)}s of its spawn (provider ${meta.provider ?? 'claude'}). Respawn it to retry.`;
      this.appendLog({ kind: 'camp-mcp-missing', agentId: meta.id, provider: meta.provider ?? 'claude', reason: health.reason, waitedMs });
      this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'camp-mcp', message });
      // No renderer listens for hive:degraded, and a Boss without camp still reads its inbox.
      try { this.send({ to: meta.id, act: 'inform', subject: 'camp MCP server missing: your camp tools are not attached', body: message, action_required: true }, 'harness'); } catch { /* the log line stands */ }
    }, waitedMs);
    timer.unref?.();
    this.campMcpTimers.set(meta.id, timer);
  }

  /** The Boss's own system prompt, for its headless wake; undefined for any other agent (card 1904). */
  bossSystemPrompt(agentId: string): string | undefined {
    const root = this.root();
    const meta = this.registry().agents[agentId];
    if (!root || !meta?.isGod) return undefined;
    return this.injectedPrompt({ ...meta, id: agentId } as AgentMeta, this.agentDir(agentId), root, false, false);
  }

  /** Load prompt template from <hive>/prompts/ if present, or null to use bundled template. */
  loadPromptTemplate(meta: AgentMeta): string | null {
    const root = this.root();
    if (!root) return null;
    try {
      return readFileSync(join(root, 'prompts', meta.isGod ? 'boss.md' : 'worker.md'), 'utf8');
    } catch { return null; }
  }

  /** Read a section afresh at spawn; null preserves its bundled text. */
  loadPromptSection(key: string, values: Record<string, string> = {}): string | null {
    const root = this.root();
    if (!root || !/^[A-Za-z][A-Za-z0-9]*$/.test(key)) return null;
    try {
      const template = readFileSync(join(root, 'prompts', 'sections', `${key}.md`), 'utf8');
      return template.replace(/\{\{(name|id|dir|root|tools)\}\}/g, (match, name: string) => values[name] ?? match);
    } catch { return null; }
  }

  /** Read a message template from <hive>/prompts/messages/<key>.md afresh per send; null preserves bundled text. */
  loadMessageTemplate(key: string, values: Record<string, string | number | undefined | null> = {}): string | null {
    return loadMessageTemplate(this.root(), key, values);
  }


  // — paths —
  root(): string | null {
    const memo = this.passMemo;
    if (memo && memo.root !== undefined) return memo.root;
    const home = this.getHome();
    const root = home ? join(home, 'hive') : null;
    if (memo) memo.root = root;
    return root;
  }
  enabled(): boolean {
    return this.root() !== null;
  }
  private agentDir(id: string): string {
    return join(this.root()!, 'agents', id);
  }
  /** IPC endpoint the cth-hook shim talks to (Phase 1 autonomy).
   *  On POSIX this is a Unix-domain socket file under the hive root. On Windows,
   *  Node's `net` IPC uses named pipes (a flat `\\.\pipe\` namespace, not the
   *  filesystem), so a raw file path fails to bind with EACCES — derive a stable,
   *  per-root pipe name instead. Both the server (`listen`) and the shim
   *  (`createConnection`) read this same value, so they stay in sync. */
  sockPath(): string | null {
    const root = this.root();
    if (!root) return null;
    if (process.platform === 'win32') {
      const id = createHash('sha1').update(root).digest('hex').slice(0, 12);
      return `\\\\.\\pipe\\munder-difflin-${id}`;
    }
    return join(root, 'hooks.sock');
  }
  private shimPath(): string | null {
    const root = this.root();
    return root ? join(root, 'bin', 'cth-hook.cjs') : null;
  }
  /** The proxy-bridge sidecar (qwen). Pure-Node loopback reverse-proxy that
   *  observes a hookless CLI's LLM traffic and synthesizes the same HIVE_SOCK
   *  payloads the hook shims emit. Written in ensureHive alongside cth-hook.cjs. */
  private proxyShimPath(): string | null {
    const root = this.root();
    return root ? join(root, 'bin', 'hive-proxy.cjs') : null;
  }

  /**
   * The BUNDLED-NODE launcher: `<root>/bin/hive-node` (POSIX) / `hive-node.cmd`
   * (Windows). Every `.cjs` shim in the hive is executed through it.
   *
   * Why it exists: hooks are run by the agent CLI through a plain
   * `/bin/sh -c` with a bare `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. A user whose
   * node comes from nvm (PATH set only by an interactive login shell) has NO node
   * there, so a hook written as `node "<shim>"` exits **127 — command not found**
   * and every payload is silently lost: no live status, no Stop→inbox drain, no
   * session ids. Electron's own binary IS a full Node runtime under
   * `ELECTRON_RUN_AS_NODE=1`, and it is guaranteed present (it is us).
   *
   * A wrapper SCRIPT rather than an inline `ELECTRON_RUN_AS_NODE=1 "<exe>" …`
   * prefix because that prefix is POSIX-sh syntax — it is a hard error under
   * cmd.exe, which is what runs hook commands on Windows. The wrapper also gives
   * agents a `$HIVE_NODE` they can invoke directly (running the Electron binary
   * WITHOUT the env var would launch a second app window, not a script).
   *
   * Rewritten on every bootstrap, so an app update/move re-bakes execPath.
   */
  private nodeLauncherPath(): string | null {
    const root = this.root();
    if (!root) return null;
    return join(root, 'bin', process.platform === 'win32' ? 'hive-node.cmd' : 'hive-node');
  }

  /** Write the launcher described above. Best-effort: on failure callers fall
   *  back to bare `node`, i.e. exactly the pre-fix behavior. */
  private writeNodeLauncher(): void {
    const p = this.nodeLauncherPath();
    if (!p) return;
    try {
      if (process.platform === 'win32') {
        writeIfChanged(p, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`, 'utf8');
      } else {
        // The AppImage mount vanishes when the app quits, but agy's hooks live in the user's
        // global ~/.gemini config and keep calling this; exiting 0 then keeps the user's own
        // agy usable instead of failing every tool call on a 127.
        writeIfChanged(p, `#!/bin/sh\nEXE="${process.execPath}"\n[ -x "$EXE" ] || exit 0\nELECTRON_RUN_AS_NODE=1 exec "$EXE" "$@"\n`, 'utf8');
        chmodSync(p, 0o755);
      }
    } catch (e) {
      console.error('[hive] writeNodeLauncher failed:', e);
    }
  }

  /** The launcher path if it is actually on disk, else null (→ callers fall back
   *  to bare `node`, i.e. exactly the pre-fix behavior — never worse than before). */
  private nodeLauncher(): string | null {
    const p = this.nodeLauncherPath();
    return p && existsSync(p) ? p : null;
  }

  /** The ABSOLUTE bundled-node command to BAKE into any text an agent is expected
   *  to run (`<launcher> <script> …`), falling back to bare `node`.
   *
   *  Exactly the value of the agent's `HIVE_NODE` env var — but agent-facing text
   *  must never spell it as `$HIVE_NODE`: that is POSIX shell syntax. A Windows
   *  agent runs its commands through cmd.exe/PowerShell, where `$HIVE_NODE`
   *  expands to NOTHING (cmd) or to an undefined variable (PowerShell), so every
   *  such instruction is dead on arrival there. The absolute path is correct on
   *  every platform and needs no expansion at all. */
  nodeCommand(): string {
    return this.nodeLauncher() ?? 'node';
  }

  /**
   * `<root>/bin/runtime` — the same bundled-node trick as `hive-node`, but the
   * wrapper is NAMED `node`, so anything that resolves `node` off PATH finds one.
   *
   * `hive-node` only covers commands WE generate. It does nothing for node that
   * the agent's own work needs at runtime: an MCP server declared as
   * `node ./server.js`, a provider CLI that shells out to node, a `.cjs` helper an
   * agent wrote itself. On a machine with no system node those all die with 127
   * exactly like the hooks did.
   *
   * This dir is APPENDED to the agent's PATH (see pty.spawn), never prepended: a
   * user who has their own node keeps their own version — we are strictly the
   * fallback. Prepending would silently swap every agent's node for Electron's
   * (20.18.1 as of Electron 32.3.3) underneath the user's own projects.
   *
   * NOTE: `node` only — deliberately no `npm`/`npx`. Electron bundles the Node
   * RUNTIME, not the npm CLI (which is ~12MB of JS we do not ship), so an `npm`
   * wrapper here could only be a stub that fails confusingly. A missing `npm` is
   * the honest signal; the install ladder (main/cliInstall.ts) detects it and
   * installs a REAL system Node — which brings npm with it. This shim is only the
   * last resort for when that install could not run (offline, or a platform with
   * no official installer).
   */
  runtimeBinDir(): string | null {
    const root = this.root();
    return root ? join(root, 'bin', 'runtime') : null;
  }

  /** Write the `node` shim described above. Best-effort: on failure the dir is
   *  simply absent from PATH and behavior is exactly as before. */
  private writeRuntimeShims(): void {
    const dir = this.runtimeBinDir();
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      if (process.platform === 'win32') {
        writeIfChanged(
          join(dir, 'node.cmd'),
          `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`,
          'utf8'
        );
        writeIfChanged(join(dir, '..', 'hive-ack.cjs'), HIVE_ACK_CJS, 'utf8');
        writeIfChanged(join(dir, 'hive-ack.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-ack.cjs" %*\r\n`, 'utf8');
        writeIfChanged(join(dir, '..', 'hive-archive.cjs'), HIVE_ARCHIVE_CJS, 'utf8');
        writeIfChanged(join(dir, 'hive-archive.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-archive.cjs" %*\r\n`, 'utf8');
        writeIfChanged(join(dir, '..', 'hive-card.cjs'), HIVE_CARD_CJS, 'utf8');
        writeIfChanged(join(dir, 'hive-card.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-card.cjs" %*\r\n`, 'utf8');
        writeIfChanged(join(dir, '..', 'hive-send.cjs'), HIVE_SEND_CJS, 'utf8');
        writeIfChanged(join(dir, 'hive-send.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-send.cjs" %*\r\n`, 'utf8');
      } else {
        const p = join(dir, 'node');
        writeIfChanged(p, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "$@"\n`, 'utf8');
        chmodSync(p, 0o755);
        const blender = join(dir, 'hive-blender');
        writeIfChanged(blender, HIVE_BLENDER_SH, 'utf8');
        chmodSync(blender, 0o755);
        const ackCjs = join(dir, '..', 'hive-ack.cjs');
        writeIfChanged(ackCjs, HIVE_ACK_CJS, 'utf8');
        const ack = join(dir, 'hive-ack');
        writeIfChanged(ack, hiveAckSh(process.execPath, ackCjs), 'utf8');
        chmodSync(ack, 0o755);
        const archiveCjs = join(dir, '..', 'hive-archive.cjs');
        writeIfChanged(archiveCjs, HIVE_ARCHIVE_CJS, 'utf8');
        const archive = join(dir, 'hive-archive');
        writeIfChanged(archive, hiveAckSh(process.execPath, archiveCjs), 'utf8');
        chmodSync(archive, 0o755);
        const cardCjs = join(dir, '..', 'hive-card.cjs');
        writeIfChanged(cardCjs, HIVE_CARD_CJS, 'utf8');
        const cardBin = join(dir, 'hive-card');
        writeIfChanged(cardBin, hiveAckSh(process.execPath, cardCjs), 'utf8');
        chmodSync(cardBin, 0o755);
        const sendCjs = join(dir, '..', 'hive-send.cjs');
        writeIfChanged(sendCjs, HIVE_SEND_CJS, 'utf8');
        const send = join(dir, 'hive-send');
        writeIfChanged(send, hiveSendSh(process.execPath, sendCjs), 'utf8');
        chmodSync(send, 0o755);
        // Card 2493: no wait binary; a long job's result lands on its card. Remove an older Camp's copy.
        for (const stale of [join(dir, 'hive-unity-wait'), join(dir, '..', 'hive-unity-wait.cjs')]) {
          try { unlinkSync(stale); } catch { /* not there */ }
        }
        const shotCjs = join(dir, '..', 'hive-shot.cjs');
        writeIfChanged(shotCjs, HIVE_SHOT_CJS, 'utf8');
        const shot = join(dir, 'hive-shot');
        writeIfChanged(shot, hiveAckSh(process.execPath, shotCjs), 'utf8');
        chmodSync(shot, 0o755);
        // `mempalace` search logger. Its own dir, PREPENDED to PATH (pty.withHiveSearchLog): the
        // runtime dir is appended, so a `mempalace` there would lose to the user's own install.
        const logDir = join(dir, '..', 'search-log');
        mkdirSync(logDir, { recursive: true });
        const logCjs = join(dir, '..', 'mempalace-search-log.cjs');
        writeIfChanged(logCjs, MEMPALACE_SEARCH_LOG_CJS, 'utf8');
        const logShim = join(logDir, 'mempalace');
        writeIfChanged(logShim, hiveAckSh(process.execPath, logCjs), 'utf8');
        chmodSync(logShim, 0o755);
      }
    } catch (e) {
      console.error('[hive] writeRuntimeShims failed:', e);
    }
  }

  /** Build a hook command string that runs `script` under the guaranteed node,
   *  DOUBLE-QUOTED (safe for paths with spaces). */
  private nodeRun(script: string, ...args: string[]): string {
    const launcher = this.nodeLauncher();
    return [launcher ? `"${launcher}"` : 'node', `"${script}"`, ...args].join(' ');
  }

  /** Same, but UNQUOTED — only for configs or platforms that cannot preserve
   *  embedded quotes. POSIX JSON hook configs must use nodeRun() because the
   *  user-selected hive path may legitimately contain spaces. */
  private nodeRunUnquoted(script: string, ...args: string[]): string {
    return [this.nodeLauncher() ?? 'node', script, ...args].join(' ');
  }

  /** One proxy sidecar per live proxy-tier agent, keyed by agentId. Spawned in
   *  ensureAgent, killed on PTY exit / removeAgent / app quit (index.ts) — so a
   *  dead agent never leaks an orphan loopback listener. */
  private proxyChildren = new Map<string, ChildProcess>();

  // — bootstrap —

  /** Create the hive skeleton + git repo if missing. Idempotent. */
  ensureHive(): void {
    const root = this.root();
    if (!root) return;
    mkdirSync(join(root, 'agents'), { recursive: true });

    // Card 3997: spawns call ensureHive often. The protocol files are read, hashed and reconciled only when one of them
    // (or the hash record) changed on disk since the last pass; otherwise a repeat call costs four stats.
    if (this.protocolStamp.get(root) !== this.protocolFilesStamp(root)) {
      this.ensureProtocolFiles(root);
      this.protocolStamp.set(root, this.protocolFilesStamp(root));
    }

    const registry = join(root, 'registry.json');
    if (!existsSync(registry)) {
      this.writeJson(registry, { godId: null, agents: {} } as Registry);
    }
    const userCodexHome = join(homedir(), '.codex');
    for (const [id, agent] of Object.entries(this.registry().agents)) {
      const codexHome = join(root, 'agents', id, '.codex');
      if (agent.provider === 'codex' && existsSync(codexHome)) {
        this.exposeCodexDataDirs(codexHome, userCodexHome, id);
      }
    }
    const board = join(root, 'board.md');
    if (!existsSync(board)) {
      writeIfChanged(board, '# Hive board\n\n_Shared plans live here. The Boss is the scribe._\n', 'utf8');
    }
    const tasks = join(root, 'tasks.json');
    if (!existsSync(tasks)) this.writeJson(tasks, { tasks: [] });
    const log = join(root, 'log.jsonl');
    if (!existsSync(log)) writeIfChanged(log, '', 'utf8');

    // Keep the churny/ephemeral live files out of the hive git repo.
    const gitignore = join(root, '.gitignore');
    // `crashes/` holds raw PTY output from abnormal agent exits. It is
    // DELIBERATELY ignored: that output is whatever the provider printed, which
    // can include tokens, paths and prompt fragments, and the hive repo is
    // committed on every change — a secret written there would be permanent.
    // log.jsonl gets the structured, non-sensitive fields; the dump stays local.
    const want = ['fleet.json', 'fleet.json.tmp', 'hooks.sock', 'cost-ledger.jsonl', 'crashes/', '.camp-activity/', '.DS_Store'];
    let lines: string[] = [];
    if (existsSync(gitignore)) { try { lines = readFileSync(gitignore, 'utf8').split('\n'); } catch { lines = []; } }
    const missing = want.filter((w) => !lines.includes(w));
    if (missing.length) writeIfChanged(gitignore, [...lines.filter(Boolean), ...missing].join('\n') + '\n', 'utf8');

    // The hook shim: a dumb pipe between a `claude` hook and our UDS. Refreshed
    // on every bootstrap so it tracks code changes.
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeIfChanged(this.shimPath()!, HOOK_SHIM, 'utf8');
    // The proxy-bridge sidecar for hookless CLIs (qwen). Same refresh policy.
    writeIfChanged(this.proxyShimPath()!, PROXY_BRIDGE_SHIM, 'utf8');
    // Runs the user's Claude hooks for Codex workers (installCodexHooks registers it).
    writeIfChanged(join(root, 'bin', 'claude-hook-adapter.cjs'), CLAUDE_HOOK_ADAPTER, 'utf8');
    // The bundled-node launcher every shim above is invoked through — MUST be
    // written before any hook installer runs (they probe for it).
    this.writeNodeLauncher();
    // …and the PATH-visible `node` fallback for the agent's OWN subprocesses.
    this.writeRuntimeShims();

    if (!existsSync(join(root, '.git'))) {
      this.git(['init', '-q'], root);
      this.commit('hive: init');
    }
    this.ensuredHiveRoot = root;
  }

  /** Per hive root, the protocol files' on-disk stamp after this process last reconciled them (card 3997). */
  private protocolStamp = new Map<string, string>();

  /** mtime and size of the protocol files and their hash record; any edit, removal or rewrite changes it. */
  private protocolFilesStamp(root: string): string {
    return PROTOCOL_STAMP_FILES.map((name) => {
      try { const s = statSync(join(root, name)); return `${s.mtimeMs}:${s.size}`; } catch { return 'missing'; }
    }).join('|');
  }

  /** Writes PROTOCOL.md, PROTOCOL-BOSS.md and COMMANDS.md from the bundle unless the hive copy was edited since the
   *  last bundle (that copy is kept and logged), and records the bundle's hashes. */
  private ensureProtocolFiles(root: string): void {
    const hashPath = join(root, '.bundled-protocol-hashes.json');
    let previous: Record<string, string> = {};

    try { previous = JSON.parse(readFileSync(hashPath, 'utf8')); } catch { /* first upgrade */ }
    const hashes: Record<string, string> = {};
    for (const [name, bundled] of Object.entries({
      'PROTOCOL.md': PROTOCOL_MD, 'PROTOCOL-BOSS.md': protocolBossMarkdown(), 'COMMANDS.md': COMMANDS_MD
    })) {
      const path = join(root, name);
      const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
      hashes[name] = hash(bundled);
      // Before hash tracking, every bootstrap replaced these with the bundle.
      if (!existsSync(path) || !previous?.[name] || hash(readFileSync(path, 'utf8')) === previous[name]) {
        writeIfChanged(path, bundled, 'utf8');
      } else {
        // Once per file content: spawns call ensureHive often and the file stays edited.
        const keptKey = name + ':' + hash(readFileSync(path, 'utf8'));
        if (!this.loggedKeptProtocol.has(keptKey)) {
          this.loggedKeptProtocol.add(keptKey);
          this.appendLog({ kind: 'protocol-file-kept', file: name });
        }
      }
    }
    writeIfChanged(hashPath, JSON.stringify(hashes, null, 2), 'utf8');
  }

  /** For per-write and per-spawn paths: ensureHive rewrites shims and protocol files, too costly on every ledger
   *  save or spawn. App start runs the full bootstrap; a deleted ledger, protocol or bin dir reruns it. */
  private ensureHiveOnce(): void {
    const root = this.root();
    if (root && this.ensuredHiveRoot === root
      && ['tasks.json', 'PROTOCOL.md', 'bin'].every((name) => existsSync(join(root, name)))) return;
    this.ensureHive();
  }

  private ensuredHiveRoot: string | null = null;
  private loggedKeptProtocol = new Set<string>();

  /** Points a registry entry whose cwd is invalid (cwdValid false) at the folder a card start placed. A valid
   *  cwd is the Boss's to set and is left alone. */
  private refreshInvalidCwd(root: string, id: string, cwd: string): void {
    const reg = this.registry();
    const entry = reg.agents[id];
    if (!entry || entry.cwdValid !== false) return;
    entry.cwd = cwd;
    entry.cwdValid = true;
    this.atomicWriteJson(join(root, 'registry.json'), reg);
  }

  /** Validate an agent's cwd the way a spawn does — it must be an ABSOLUTE path
   *  that exists as a directory. Surfaced as `cwdValid` on the registry entry so
   *  the roster reliably exposes whether a worker's working directory is usable.
   *  Best-effort; never throws (a stat error degrades to invalid). */
  private cwdValidity(cwd: string | undefined): { valid: boolean; issue: string | null } {
    if (!cwd || typeof cwd !== 'string') return { valid: false, issue: 'missing' };
    // Defense-in-depth: a `~/…` cwd from an older registry entry (written before
    // ingestion-time expansion) would read as 'not-absolute' forever. Expand first
    // so the roster reports the truth about the directory the spawn would use.
    cwd = expandTilde(cwd);
    if (!isAbsolute(cwd)) return { valid: false, issue: 'not-absolute' };
    try {
      return statSync(cwd).isDirectory()
        ? { valid: true, issue: null }
        : { valid: false, issue: 'not-a-directory' };
    } catch {
      return { valid: false, issue: 'missing-dir' };
    }
  }

  /**
   * Ensure an agent's workspace + registry entry, returning the spawn injection
   * (provider-specific args + env) that makes the process hive-aware.
   */
  async ensureAgent(
    meta: AgentMeta,
    opts: {
      semanticMemory?: boolean;
      knowledgeGraph?: boolean;
      /** ABSOLUTE path to the Knowledge-Graph CLI (`knowledge.env().KG_CLI`), baked
       *  into the agent's prompt instead of a `$KG_CLI` shell reference — `$VAR` is
       *  POSIX-only and expands to nothing under cmd.exe/PowerShell, so the KG
       *  instructions were unusable on Windows. Optional: undefined degrades to the
       *  old env-var spelling. */
      kgCliPath?: string;
      theme?: 'light' | 'dark';
      /** Consent state for the default-MCP bundle (W3). Threaded from the live
       *  HarnessConfig by the caller; undefined gives a Claude agent no catalog servers. */
      mcpDefaults?: { [id: string]: { enabled: boolean } };
      /** App-resources `skills/` source dir (W3). The bundled read-only skills are
       *  copied into the agent's `.claude/skills/` per spawn; undefined or missing
       *  is a no-op (tolerated until Kevin populates the resource dir). */
      skillsDir?: string;
      /** Extra directories the agent's sandbox may write (e.g. the shared
       *  MemPalace dir, which `mempalace` mutates). Absolute paths; ignored
       *  for providers without a sandbox. */
      extraWritableDirs?: string[];
      /** False drops the Claude sandbox block; the Edit/Write dirs stay. */
      sandbox?: boolean;
      /** True sets `disableBundledSkills` for a Claude worker (never the Boss, whose
       *  Chrome work leans on the bundled claude-in-chrome skill). User, project and
       *  plugin skills are unaffected. */
      disableBundledSkills?: boolean;
      /** Custom outside path for the camp MCP server script; unset falls back to bundled script. */
      campMcpServerPath?: string;
      /** Path to Camp's config.json so the MCP process can read live timings without Electron. */
      campConfigPath?: string;
      /** A credits-only run (main/creditsOnly.ts): a proxy that cannot bind refuses the
       *  spawn with CreditsOnlyRouteError instead of routing the CLI direct. */
      creditsOnly?: boolean;
      /** A credits-only Claude run: its settings name the Console key helper
       *  (creditsOnly.creditsKeyHelper), which outranks the subscription login. */
      consoleKeyHelper?: boolean;
      /** A boot resume (bootResume.ts): the session continues its conversation, so this one line replaces
       *  the start prompt. The start prompt is still read, which consumes any stale handoff.md. */
      resumePrompt?: string;
    } = {}
  ): Promise<SpawnInjection> {
    const root = this.root();
    if (!root) return { args: [], env: {} };
    this.ensureHiveOnce();

    const dir = this.agentDir(meta.id);
    mkdirSync(join(dir, 'inbox', '.done'), { recursive: true });
    mkdirSync(join(dir, 'outbox', '.sent'), { recursive: true });
    if (this.capabilitiesOf(meta.id).unity) mkdirSync(join(dir, 'unity-requests'), { recursive: true });

    // Resolve role BEFORE writing identity.md. A restart passes the floor
    // roster's `description`, which can be a status caption ("on standby").
    // identity.md and registry.role are the durable job from the hire.
    const reg = this.registry();
    const prev = reg.agents[meta.id];
    if (meta.cwd) meta = { ...meta, cwd: expandTilde(meta.cwd) };
    const role = preferredAgentRole(meta.role, prev?.role, !!meta.isGod);
    meta = { ...meta, role };

    const identity = join(dir, 'identity.md');
    writeFileSync(identity, this.identityText(meta), 'utf8'); // refresh on each spawn

    // W3 — bundled read-only skills: refresh the agent's .claude/skills/ from the
    // app-resources skills/ dir on every spawn (same policy as identity.md), so an
    // agent always rides with the shipped safe skill set. Tolerant: a missing or
    // partial source dir is a no-op (Kevin populates the resource dir in lp-manifest).
    const skillsDest = join(dir, '.claude', 'skills');
    if (opts.skillsDir && (meta.isGod || opts.disableBundledSkills !== true)) {
      this.copyBundledSkills(opts.skillsDir, skillsDest);
    } else if (opts.disableBundledSkills === true && !meta.isGod) {
      try { rmSync(skillsDest, { recursive: true, force: true }); } catch { /* best effort */ }
    }

    const memory = join(dir, 'memory.md');
    if (!existsSync(memory)) {
      writeFileSync(memory, `# Memory — ${meta.name} (${meta.isGod ? 'boss' : meta.id})\n\n_Append durable facts, decisions, and context below._\n`, 'utf8');
    }
    ensureMineIgnore(dir); // keep settings.json / cursor / messages / Codex homes out of the hive's git
    const cursor = join(dir, 'cursor.json');
    if (!existsSync(cursor)) this.writeJson(cursor, { lastProcessed: null });

    // upsert registry — spread the PRIOR entry first so a respawn preserves
    // fields the spawn `meta` doesn't carry, above all `sessionId`. Without this,
    // ensureAgent (which runs before the resume lookup in the pty:spawn handler)
    // would wipe the recorded session id, so `lastSession()` returns undefined and
    // `--resume` is never attached — i.e. every restart starts a fresh thread.
    // Validate the working directory at the source so a bad value is visible on
    // the roster (cwdValid) rather than silently spawning into a nonexistent dir.
    // Store the EXPANDED cwd, never the raw `~/…` the user typed — the registry is
    // read by hooks, the roster and the worker watcher, none of which run a shell.
    const cwd = this.cwdValidity(meta.cwd);
    reg.agents[meta.id] = {
      ...prev,
      ...meta,
      // A session belongs to the CLI that recorded it; after a provider switch it
      // would hand Restart & Continue an id the new CLI cannot resume.
      ...(prev?.provider && meta.provider && prev.provider !== meta.provider ? { sessionId: undefined } : {}),
      capabilities: meta.capabilities ?? prev?.capabilities ?? [],
      role,
      status: 'idle',
      cwdValid: cwd.valid,
      // A (re)spawn always means a live terminal — clear any prior archived flag.
      archived: false,
      dormant: false,
      lastSeen: Date.now()
    };
    if (meta.isGod) reg.godId = meta.id;
    this.atomicWriteJson(join(root, 'registry.json'), reg);

    this.appendLog({ kind: 'spawn', agentId: meta.id, name: meta.name, isGod: !!meta.isGod });
    if (meta.isGod) this.scheduleCampMcpCheck(meta);
    // Only logs on an invalid cwd (rare) — not a per-spawn line, so no log spam.
    if (!cwd.valid) {
      this.appendLog({ kind: 'cwd_invalid', agentId: meta.id, cwd: meta.cwd, issue: cwd.issue });
    }
    this.commit(`hive: register ${meta.id}`);
    this.refreshTaskViews(true);
    // Read before the spawn: a fresh session's first turn gets exactly this work.
    const fresh = this.startPrompt(meta, dir, root);
    let start: { text: string; typeIt: boolean; input: StartWork; cardId?: string } = opts.resumePrompt ? { text: opts.resumePrompt, typeIt: true, input: fresh.input } : fresh;
    // A Claude session sees the start text only when it is typed; other engines always get it. A resume prompt names no mail.
    this.nudges.startSession(meta.id, !opts.resumePrompt && (start.typeIt || !isClaudeProvider(meta.provider ?? 'claude')) ? fresh.namedIds : []);
    // The Boss (and its prep assistant) keep the context they always had.
    const packEngine = isClaudeProvider(meta.provider ?? 'claude') || meta.provider === 'codex';
    const work = meta.isGod || meta.isAssistant ? null : await this.workerContext(meta, root, packEngine);
    const spawnCwd = work?.cwd ?? (meta.cwd ? expandTilde(meta.cwd) : undefined);
    if (work) writeFileSync(identity, this.identityText({ ...meta, cwd: work.cwd }), 'utf8');
    // A card clone the harness placed is the folder the worker now runs in. A registry cwd that no longer
    // exists is refreshed to it, so the roster and the Unity broker follow the spawn.
    if (work && work.cwd !== join(hiveScratchRoot(), meta.id)) this.refreshInvalidCwd(root, meta.id, work.cwd);
    if (work && start.cardId) start = await this.withExploration(meta, start, work.cwd);
    if (work && start.cardId) start = await this.withStartPacket(meta, start, work.cwd);

    const env: Record<string, string> = {
      AGENT_ID: meta.id,
      AGENT_NAME: meta.name,
      HIVE_ROOT: root,
      AGENT_DIR: dir,
      // Games that honour this flag send no telemetry, so a game an
      // agent launches from its shell never lands in the player data.
      LBS_NO_TELEMETRY: '1'
    };
    // The bundled-node launcher, so an agent can run the hive's .cjs helpers (KG
    // CLI, Slack reply helper) even when `node` is not on its PATH. Invoking the
    // Electron binary directly would open a second app window, so this must stay
    // the wrapper path and never process.execPath.
    //
    // Kept as an env var for agent CONVENIENCE and for anything that reads it
    // programmatically — but agent-facing TEXT no longer references it by name:
    // `$HIVE_NODE` is POSIX-only syntax and expands to nothing under cmd.exe /
    // PowerShell, so every such instruction was dead on a Windows floor. Commands
    // we write for an agent to run bake `nodeCommand()`'s absolute path instead.
    env.HIVE_NODE = this.nodeCommand();
    // Generic light/dark hint for TUIs that paint their own background. The app
    // defaults to light but every agent CLI assumed a dark terminal, so Crush and
    // OpenCode looked pasted into a light window. COLORFGBG is the classic
    // "fg;bg" convention (rxvt/konsole) that lipgloss/termenv fall back to when
    // an OSC 11 query gets no answer. Claude Code gets the same hint through its
    // per-session settings.json (hookSettings); Crush and OpenCode through their
    // per-agent config dirs below. A running TUI does not re-read this: new
    // agents pick up the current theme, running ones keep the one they started with.
    if (opts.theme) env.COLORFGBG = opts.theme === 'dark' ? '15;0' : '0;15';

    const claudeProvider = isClaudeProvider(meta.provider ?? 'claude');
    const packed = !!work && packEngine;
    // The user's SessionStart inject hooks stand down for a worker whose pack carries their lines.
    if (packed) env.HIVE_PACK = '1';
    const placed = work ? { cwd: work.cwd } : {};

    // Non-hive-aware providers (Antigravity's `agy`, OpenAI's `codex`, xAI's
    // `grok`) don't
    // understand Claude Code's flags (no `--append-system-prompt`, no telemetry,
    // no `--settings`). Instead: (1) the hive identity+protocol rides in as the
    // session's INITIAL prompt — the closest thing to `--append-system-prompt`
    // these CLIs offer (after the first turn the session continues normally); and
    // (2) lifecycle hooks are wired via the preset's `hookBridge` below. Together
    // that makes a Gemini/Codex worker a full hive citizen — live status +
    // Stop→inbox-drain — without Claude installed at all.
    //
    // How the prompt rides in differs by CLI:
    //  - agy takes it under a flag (`agy -i "<prompt>"`) → push [flag, prompt].
    //  - codex/grok take it POSITIONALLY (`codex|grok "<prompt>"`) → push the
    //    bare prompt as a trailing arg (node-pty passes argv literally, so it
    //    arrives as one positional argument after codex's own flags).
    if (!isHiveAwareProvider(meta.provider)) {
      const preset = providerPreset(meta.provider ?? 'claude');
      const flag = preset.initialPromptFlag;
      // agy, codex, and grok expose a Claude-style lifecycle-hook surface, so each
      // gets the SAME live status + Stop→inbox-drain Claude does — selected by the
      // preset's `hookBridge`. agy needs a translating shim (its hook stdin/stdout
      // shape differs from Claude's); codex reuses the Claude `cth-hook` shim
      // verbatim (its hook payload + response contract are already Claude-shaped)
      // and is isolated to a per-agent CODEX_HOME so the user's global Codex
      // configuration is never mutated. Both share the HIVE_SOCK wiring below.
      const preArgs: string[] = [];
      let degraded: string | undefined;
      // Dispatch on the structured bridge descriptor (the foundation's `bridgeOf`
      // derives {kind:'hooks'} from the legacy `hookBridge` for agy/codex, and
      // returns the explicit {kind:'proxy'} for qwen). Two ways a hookless CLI
      // becomes a hive citizen:
      //   - 'hooks' → install a config-file hook shim (agy translator / codex verbatim).
      //   - 'proxy' → spawn a loopback reverse-proxy sidecar that observes the CLI's
      //               LLM traffic and SYNTHESIZES the same HIVE_SOCK payloads.
      const desc = bridgeOf(meta.provider);
      const sock = this.sockPath();
      if (desc && sock) {
        env.HIVE_SOCK = sock;
        try {
          if (desc.kind === 'hooks') {
            if (desc.shim === 'agy') this.installAgyHooks();
            else if (desc.shim === 'codex') {
              const extraDirs = extraDirsOf(prev).map(expandTilde);
              const projectDirs = [spawnCwd, meta.cwd, ...extraDirs].filter((d): d is string => !!d).map(expandTilde);
              // workspace-write keeps every .git read-only, even under a writable root, so a
              // worker could not commit; the repos it works in get their git dir as a root.
              const gitDirs = agentGitDirs(spawnCwd, extraDirs,
                this.taskRepos(meta.id, projectDirs), homedir());
              const writable = this.sandboxWritableDirs(meta, dir, root,
                [...(opts.extraWritableDirs ?? []), ...projectDirs, ...gitDirs]);
              const camp = meta.isGod ? this.campMcpEntry(root, opts) : undefined;
              if (camp) camp.env.AGENT_ID = meta.id;
              env.CODEX_HOME = this.installCodexHooks(dir, meta.id, writable, this.capabilitiesOf(meta.id).network, enabledAgentMcp(prev?.mcp), spawnCwd, work ? work.layer : undefined, camp);
              preArgs.push('-c', `model_reasoning_effort=${JSON.stringify(CAMP_EFFORT)}`);
              if (meta.isGod) preArgs.push('-c', 'web_search="disabled"');
              const catalog = join(env.CODEX_HOME, CODEX_SUBAGENT_CATALOG);
              preArgs.push(...codexNoSubagentArgs(existsSync(catalog) ? catalog : null));
              await this.trustOwnCodexHooks(env.CODEX_HOME);
              // Codex refuses to run hooks from a config dir without persisted
              // "hook trust" (normally an interactive gate). Our hooks.json is
              // hive-authored inside an isolated CODEX_HOME, so we bypass that gate
              // for this automated spawn — the flag's documented use ("automation
              // that already vets hook sources"). Without it the hooks silently
              // never fire. Must precede the positional prompt.
              preArgs.push('--dangerously-bypass-hook-trust');
              // Auto mode keeps codex's OS sandbox (`-a never -s workspace-write`,
              // agentProvider.ts). workspace-write only covers cwd, so the agent
              // folder (inbox/.done, memory.md, outbox) and the shared hive root
              // (research deliverables, the board for god) are added as extra
              // writable roots. Harmless outside auto mode.
              for (const d of writable) preArgs.push('--add-dir', d);
              // workspace-write also makes the session cwd writable, so it must be the
              // agent's folder, never $HOME. --no-daemon keeps the TUI off any shared
              // app-server in this CODEX_HOME, where one TUI's model change reached all.
              if (spawnCwd) preArgs.push('-C', spawnCwd);
              preArgs.push('--no-daemon');
            }
            else if (desc.shim === 'pi') {
              // Pi (earendil-works) has a rich pi.on(event) lifecycle. We drop a
              // bundled extension into a PER-AGENT PI_CODING_AGENT_DIR (so the user's
              // global ~/.pi is never touched) that posts cth-hook-shaped payloads to
              // HIVE_SOCK on tool_call/agent_end and auto-approves tools when the floor
              // is in auto mode. HIVE_AUTO_APPROVE (set in spawnAgentCore from
              // config.autoMode) gates the auto-allow — Pam guardrail #5.
              // LIVE-UNVERIFIED: the exact extension API surface needs BYOK keys to
              // prove; the renderer idle inbox-wake nudge is the guaranteed drain.
              env.PI_CODING_AGENT_DIR = this.installPiHooks(dir);
            }
            else if (desc.shim === 'opencode') {
              // OpenCode (anomalyco/opencode) has no Claude-shaped Stop hook, but its
              // plugin API exposes a real session.idle event (god Decision 1). We drop
              // a bundled plugin into a PER-AGENT OPENCODE config dir that posts
              // HIVE_SOCK payloads on tool.execute.before/after + session.idle — the
              // same Stop→drain semantics, provider-agnostic, no traffic interception.
              // LIVE-UNVERIFIED (plugin auto-load + session.idle firing); the renderer
              // idle inbox-wake nudge is the guaranteed drain fallback.
              env.OPENCODE_CONFIG_DIR = this.installOpenCodePlugin(dir, opts.theme);
            }
            else if (desc.shim === 'gemini') {
              // Point only this worker at a per-agent system settings file so
              // the bridge is trusted and ~/.gemini/settings.json stays untouched.
              env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = this.installGeminiHooks(dir);
            }
            else if (desc.shim === 'grok') this.installGrokHooks();
          } else if (desc.kind === 'proxy') {
            // Stable per-spawn session id, stamped on every synthesized payload so
            // recordSession (registry resume key) and the cost ledger persist.
            const spawnTs = String(Date.now());
            const sessionId = `proxy-${meta.id}-${createHash('sha1').update(root + meta.id + spawnTs).digest('hex').slice(0, 12)}`;
            env.HIVE_PROXY_SESSION = sessionId;
            // The CLI normally reads its upstream base URL from `baseUrlEnv`; capture
            // the user's configured value as the sidecar's UPSTREAM, then point the
            // CLI at the loopback proxy instead. Fall back to the cloud default if
            // the user hasn't set one.
            const upstream = process.env[desc.baseUrlEnv]
              || (desc.api === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
            // A loopback bind on port 0 fails only transiently (a busy moment, a
            // slow sidecar start past the 4s ceiling), so try a few times before
            // giving up: without this ONE bad moment at spawn cost the agent its
            // hive events for the whole session.
            const port = await this.startProxyBridgeWithRetry(meta.id, { sock, sessionId, api: desc.api, upstream });
            // Only redirect the CLI through the proxy if the sidecar actually bound a
            // port. On failure leave routing untouched → the CLI talks to its real
            // upstream directly (degraded: no synthesized hive events, but it still
            // runs). Deliberate degradation is fine; SILENT degradation is not, so
            // the failure goes to log.jsonl, the renderer and the spawn result.
            if (port > 0) {
              const loopback = `http://127.0.0.1:${port}`;
              if (meta.provider === 'crush') {
                // Crush has NO base-URL env override, so the generic env-rewrite is a
                // no-op for it. Route it instead via a per-agent CRUSH_GLOBAL_CONFIG
                // whose chosen provider's base_url points at the loopback proxy
                // (installCrushConfig — sibling of installCodexHooks). `upstream`
                // (captured above from the inert sentinel env or cloud default) is the
                // proxy's real target. Per-agent CRUSH_GLOBAL_DATA isolates session
                // state from the user's global ~/.config/crush.
                const crush = this.installCrushConfig(dir, loopback, desc.api, opts.theme);
                env.CRUSH_GLOBAL_CONFIG = dir;
                env.CRUSH_GLOBAL_DATA = crush.data;
              } else {
                env[desc.baseUrlEnv] = loopback;
              }
            }
            else {
              if (opts.creditsOnly) {
                const error = `${meta.name} is credits-only and its proxy bridge did not bind after ${PROXY_BIND_ATTEMPTS} attempts; refusing to route it direct.`;
                this.appendLog({ kind: 'credits-only-refused', agentId: meta.id, name: meta.name, provider: meta.provider, attempts: PROXY_BIND_ATTEMPTS });
                throw new CreditsOnlyRouteError(error);
              }
              // Direct to the upstream the operator configured: ptyEnv strips inherited
              // provider endpoints, so the CLI only sees one set here on purpose.
              if (meta.provider !== 'crush' && process.env[desc.baseUrlEnv]) env[desc.baseUrlEnv] = upstream;
              degraded = `${meta.name} is running without hive events: its proxy bridge did not bind after ${PROXY_BIND_ATTEMPTS} attempts. Live status, cost and inbox wake will not work for this session. Respawn the agent to try again.`;
              console.error(`[hive] proxy bridge for ${meta.id} did not bind — spawning without hive events`);
              this.appendLog({ kind: 'proxy-degraded', agentId: meta.id, name: meta.name, provider: meta.provider, attempts: PROXY_BIND_ATTEMPTS });
              this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'proxy-bind', message: degraded });
            }
          }
        } catch (e) {
          if (e instanceof CreditsOnlyRouteError) throw e;
          if (opts.creditsOnly && desc.kind === 'proxy') {
            this.appendLog({ kind: 'credits-only-refused', agentId: meta.id, name: meta.name, provider: meta.provider, error: String(e) });
            throw new CreditsOnlyRouteError(`${meta.name} is credits-only and its proxy bridge failed to install (${e instanceof Error ? e.message : String(e)}); refusing to route it direct.`);
          }
          console.error(`[hive] install ${desc.kind} bridge failed:`, e);
        }
      }
      // These CLIs run a turn on the initial prompt, so it carries the work too. Built after
      // the bridge install because the tools line reads the CODEX_HOME config it wrote.
      if (meta.isGod && meta.provider === 'antigravity') this.installAgyCampMcp(meta.id, root, opts);
      const tools = await this.toolsLineFor(meta, env.CODEX_HOME);
      // A Codex worker's rules last the session in AGENTS.md; its first message is only the work.
      const codexPack = packed && env.CODEX_HOME ? env.CODEX_HOME : null;
      if (codexPack && work && !this.writeCodexAgentsMd(codexPack, this.workerPack(meta, dir, root, opts, tools, work))) {
        throw new CardContextError(`Cannot start ${meta.name}: writing its protocol pack to ${join(codexPack, 'AGENTS.md')} failed.`);
      }
      const prompt = opts.resumePrompt || codexPack ? start.text : `${this.injectedPrompt(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath, tools)}\n\n${start.text}`;
      // Inject the protocol text whichever way the CLI accepts it.
      // type-into-tui (Crush): the bare TUI reads a positional as a Cobra subcommand
      // → `Unknown command`. So DROP the positional and hand the protocol back as
      // seedPrompt; the renderer types it into the TUI after boot (ondev-b).
      const why = degraded ?? '';
      const deg = { ...placed, ...(why ? { degraded: why } : {}) };
      if (!prompt.trim()) return { args: preArgs, env, ...deg };
      if (preset.seedDelivery === 'type-into-tui') return { args: [...preArgs], env, seedPrompt: prompt, startDelivered: true, ...deg };
      // If a provider somehow exposes neither a flag nor a positional prompt, spawn bare.
      if (flag) return { args: [...preArgs, flag, prompt], env, startDelivered: true, ...deg };
      if (preset.positionalInitialPrompt) return { args: [...preArgs, prompt], env, startDelivered: true, ...deg };
      return { args: preArgs, env, ...deg };
    }

    // Stage 7A — first-party Claude Code telemetry → the embedded loopback OTLP
    // collector (telemetry.ts). Pure env, no --settings change. Only injected
    // for Claude Code once the collector is up (otelEndpoint set), so telemetry-
    // off installs and non-Claude providers spawn exactly as before.
    if (claudeProvider && this._otelEndpoint) {
      env.CLAUDE_CODE_ENABLE_TELEMETRY = '1';
      env.OTEL_METRICS_EXPORTER = 'otlp';
      env.OTEL_LOGS_EXPORTER = 'otlp';
      env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';
      env.OTEL_EXPORTER_OTLP_ENDPOINT = this._otelEndpoint;
      env.OTEL_METRIC_EXPORT_INTERVAL = '5000'; // 5s — near-live without spamming
      env.OTEL_LOGS_EXPORT_INTERVAL = '2000';
      env.OTEL_RESOURCE_ATTRIBUTES = `agent.id=${meta.id},agent.name=${meta.name}`;
    }
    const args: string[] = [];
    if (!claudeProvider) return { args, env, ...placed };
    // Claude in Chrome does not exist in a Code Mode session, and ~/.claude/settings.json turns Code Mode on for every
    // session that loads it. The Boss (standing rule: it opens pages in Chrome) and an agent holding an open card
    // tagged needs:["chrome"] launch with Code Mode off and --chrome; everyone else, and Lime's own sessions, keep it.
    const chrome = chromeLaunch(meta.isGod === true, this.capabilitiesOf(meta.id).chrome);
    Object.assign(env, chrome.env);

    // Claude Code ignores `mcpServers` in a --settings file (probed on 2.1.287: a server
    // listed there never launched, the same one under --mcp-config did), so the per-agent
    // switches and the default catalog servers ride in their own file. The `=` form keeps
    // the variadic flag from taking the next argument as a second config.
    const mcpPath = join(dir, 'mcp.json');
    const catalog = await this.startableCatalogMcp(meta, spawnCwd ?? meta.cwd, opts.mcpDefaults);
    // The Boss gets the camp tools (ask_lime, create_card, dispatch); they write into its outbox.
    if (meta.isGod) {
      const camp = this.campMcpEntry(root, opts);
      catalog.camp = { ...camp, env: { ...camp.env, AGENT_ID: meta.id } };
    }
    // Every worker's bulk reading goes to a cheap-model helper (card 2479); the Boss's tools are unchanged.
    if (!meta.isGod && !meta.isAssistant) catalog.camp_helper = this.helperMcpEntry(meta.id);
    // Card 2480: a Claude worker finishes and patches its card through typed tools, not hand-written outbox JSON.
    if (!meta.isGod && !meta.isAssistant) {
      const camp = this.campMcpEntry(root, opts);
      catalog.camp = { ...camp, env: { ...camp.env, AGENT_ID: meta.id, CAMP_ROLE: 'worker' } };
    }
    const mcpCfg = claudeMcpConfig(enabledAgentMcp(prev?.mcp), catalog);
    if (mcpCfg) {
      this.writeJson(mcpPath, mcpCfg);
      args.push(`--mcp-config=${mcpPath}`);
    } else {
      try { unlinkSync(mcpPath); } catch { /* none was written */ }
    }
    // The Boss reloads its whole context every turn, and the user's own MCP servers
    // and claude.ai connectors (~4k tokens) are tools it never calls. Strict mode
    // keeps only the file above, and drops Chrome too unless `--chrome` is passed;
    // the Boss does drive Chrome.
    if (meta.isGod) {
      // AskUserQuestion is blocked: Lime cannot answer it from his phone. Every question
      // to him goes through ask_lime (the ASK ME board).
      args.push('--strict-mcp-config', '--chrome', '--disallowed-tools', ['AskUserQuestion', ...BOSS_WEB_TOOLS].join(','));
    } else {
      // Headless workers: strict MCP config drops user global MCPs (blender,
      // claude-in-chrome, claude.ai connectors) while keeping explicitly configured
      // agent MCPs; disallow Artifact and unused interactive tools.
      if (!args.includes('--strict-mcp-config')) args.push('--strict-mcp-config');
      if (chrome.flag && !args.includes('--chrome')) args.push('--chrome');
      if (!args.includes('--disallowed-tools') && !args.includes('--disallowedTools')) {
        args.push('--disallowed-tools', 'Artifact,SendFeedback,AskUserQuestion,ScheduleWakeup,ReportFindings');
      }
    }
    const claudeTools = await this.toolsLineFor(meta, undefined, Object.keys(catalog));
    args.push('--append-system-prompt', work
      ? this.workerPack(meta, dir, root, opts, claudeTools, work)
      : this.injectedPrompt(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath, claudeTools));
    // Claude sits idle until typed to. Mail alone needs no kickoff (the inbox nudge
    // delivers it); cards, a Boss wake, the archive step and the Boss's boot do.
    const kickoff = start.typeIt ? start.text : undefined;

    // Phase 1 — autonomy: attach lifecycle hooks via --settings (no edits to the
    // user's repo) so the agent reports activity and drains its inbox on Stop.
    const sock = this.sockPath();
    const shim = this.shimPath();
    if (opts.consoleKeyHelper && !(sock && shim)) {
      const error = `${meta.name} is credits-only and has no settings file to carry its Console key helper; refusing to start it on the subscription.`;
      this.appendLog({ kind: 'credits-only-refused', agentId: meta.id, reason: error });
      throw new CreditsOnlyRouteError(error);
    }
    if (sock && shim) {
      env.HIVE_SOCK = sock;
      const settingsPath = join(dir, 'settings.json');
      const ownScratch = work ? join(hiveScratchRoot(), meta.id) : undefined;
      const realOf = (p: string | undefined): string[] => {
        if (!p) return [];
        try {
          const r = realpathSync(p);
          return r && r !== p ? [r] : [];
        } catch {
          return [];
        }
      };
      const writable = this.sandboxWritableDirs(meta, dir, root, [
        ...(spawnCwd ? [spawnCwd] : []),
        ...(opts.extraWritableDirs ?? []),
        ...extraDirsOf(prev).map(expandTilde),
        ...(ownScratch ? [ownScratch] : []),
        ...realOf(spawnCwd),
        ...realOf(ownScratch),
        ...(spawnCwd ? gitDirsOf(spawnCwd) : [])
      ]);
      const settings = this.hookSettings(shim, opts.theme, writable, opts.sandbox !== false, opts.disableBundledSkills === true && !meta.isGod) as Record<string, unknown>;
      if (opts.consoleKeyHelper) settings.apiKeyHelper = creditsKeyHelper(process.platform);
      // Lime's rule: no Claude co-author trailer on commits or PR text, in any repo.
      settings.attribution = { commit: '', pr: '' };
      // The user's settings env sets Code Mode; this file is a flag layer above it, so it wins there too.
      if (chrome.flag) settings.env = { ...((settings.env as Record<string, string> | undefined) ?? {}), ...chrome.env };
      this.writeJson(settingsPath, work ? { ...settings, ...this.workerClaudeSettings(work) } : settings);
      args.push('--settings', settingsPath);
    }
    return { args, env, ...placed, ...(kickoff ? { kickoff } : {}) };
  }

  /** Update the durable job string (hire role) without respawning. Refreshes
   *  registry.json + identity.md so the floor editor and the hive stay aligned. */
  patchAgentRole(id: string, role: string): { ok: boolean; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled' };
    const next = role.trim();
    if (!next) return { ok: false, error: 'empty role' };
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'unknown agent' };
      if (agent.role === next) return { ok: true };
      agent.role = next;
      agent.lastSeen = Date.now();
      this.writeJson(join(root, 'registry.json'), reg);
      writeFileSync(join(this.agentDir(id), 'identity.md'), this.identityText(agent), 'utf8');
      this.appendLog({ kind: 'role', agentId: id, role: next });
      this.commit(`hive: role ${id}`);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Records the cards a spawned worker exists for (card 2009). No-op for an unknown agent or no cards. */
  recordSpawnedFor(id: string, cards: string[]): void {
    const root = this.root();
    if (!root || cards.length === 0) return;
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return;
      agent.spawnedFor = cards;
      agent.lastSeen = Date.now();
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.commit(`hive: ${id} spawned for ${cards.join(', ')}`);
    } catch { /* best-effort: a spawn never fails on bookkeeping */ }
  }

  /** The registry's agents as the single-card worker rules read them (card 2009). */
  spawnedWorkersList(): SpawnedWorkerRecord[] {
    try { return Object.values(this.registry().agents); } catch { return []; }
  }

  /** Archives the single-card spawned workers whose last card this close finished (card 2009). */
  private archiveSpawnedOnClose(closedId: string, cards: HiveTask[]): void {
    for (const workerId of retiredOnClose(closedId, this.spawnedWorkersList(), cards)) this.setArchived(workerId, true);
  }

  /**
   * Flip an agent's archived flag and persist the registry. Closing a terminal
   * tab archives the agent (retained + flagged, NOT deleted); a (re)spawn clears
   * it. No-op if the agent isn't registered or the flag is already set the way
   * asked. Best-effort — never throws, so a dying PTY/kill handler can't crash.
   */
  setArchived(id: string, archived: boolean): void {
    const root = this.root();
    if (!root) return;
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent || (agent.archived === archived && !(archived && agent.dormant))) return;
      agent.archived = archived;
      if (archived) agent.dormant = false;
      agent.lastSeen = Date.now();
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.appendLog({ kind: 'archive', agentId: id, archived });
      this.commit(`hive: ${archived ? 'archive' : 'unarchive'} ${id}`);
      if (archived) this.requeueReviewCards();
    } catch { /* best-effort — never crash a lifecycle handler */ }
  }

  /**
   * A PTY that exited on its own archives its agent, unless the harness already put the
   * agent dormant (limit hold, closed for a new card): that stays dormant so its cards
   * and pool slot survive. Explicit retires go through setArchived instead.
   */
  archiveOnExit(id: string): void {
    try { if (this.registry().agents[id]?.dormant === true) return; } catch { /* unreadable registry: fall through */ }
    this.setArchived(id, true);
  }

  /**
   * Set PTY-less agents dormant or archived in ONE registry write and commit (a
   * hive commit is synchronous git on the main thread). Unknown ids and ones
   * already in the asked state are skipped. Best-effort, never throws.
   */
  setDormancy(changes: { dormant: string[]; archived: string[] }): void {
    const root = this.root();
    if (!root) return;
    try {
      const reg = this.registry();
      const changed: string[] = [];
      for (const id of changes.dormant) {
        this.expireAgentShutdownOrders(id);
        const agent = reg.agents[id];
        if (!agent || (agent.dormant && !agent.archived)) continue;
        agent.dormant = true;
        agent.archived = false;
        changed.push(id);
        this.appendLog({ kind: 'dormant', agentId: id });
      }
      for (const id of changes.archived) {
        const agent = reg.agents[id];
        if (!agent || (agent.archived && !agent.dormant)) continue;
        agent.archived = true;
        agent.dormant = false;
        agent.lastSeen = Date.now();
        changed.push(id);
        this.appendLog({ kind: 'archive', agentId: id, archived: true });
      }
      if (!changed.length) return;
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.commit(`hive: dormancy ${changed.join(', ')}`);
      if (changes.archived.length) this.requeueReviewCards();
      for (const id of changes.dormant) if (changed.includes(id)) this.releaseHeldAnswer(id);
    } catch { /* best-effort */ }
  }

  /**
   * Change an agent's display name without changing its durable identity.
   * The registry key, agent directory, session id, and every mailbox path remain
   * keyed by `id`; only the human-facing name is updated.
   *
   * `fleet.json` is patched in the same operation so god's next prompt receives
   * the new name immediately rather than waiting for the periodic fleet refresh.
   */
  /**
   * Put an agent on hold, or take it off, and tell Michael immediately.
   *
   * `fleet.json` is patched in the same operation for the same reason
   * `renameAgent` does it: god's roster is injected from that file on its next
   * prompt, and waiting up to 8s for the periodic refresh means one more
   * dispatch can still land on someone the human has just claimed.
   */
  setAgentHold(id: string, hold: boolean): { ok: boolean; onHold?: boolean; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'Agent not found' };
      if (!!agent.onHold === hold) return { ok: true, onHold: hold };

      agent.onHold = hold;
      this.writeJson(join(root, 'registry.json'), reg);

      const fleetPath = join(root, 'fleet.json');
      if (this.snapshots.latest(fleetPath) !== undefined || existsSync(fleetPath)) {
        try {
          const fleet = this.readFleet<{ agents?: Array<{ id?: string; onHold?: boolean }> }>(root);
          if (Array.isArray(fleet.agents)) {
            const row = fleet.agents.find((candidate) => candidate.id === id);
            if (row) { row.onHold = hold; this.writeFleetSnapshot(fleet); }
          }
        } catch { /* fleet is a cache — the registry above is the record */ }
      }
      this.appendLog({ kind: 'agent-hold', id, onHold: hold });
      if (hold) this.reclaimUnavailablePoolCards();
      return { ok: true, onHold: hold };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** The agent's Codex sandbox level and its extra folders, from the registry entry.
   *  `stored` is false when no level was ever set (the level is then the default). */
  codexSandboxOf(id: string): { level: CodexSandboxLevel; extraDirs: string[]; stored: boolean } {
    const agent = this.root() ? this.registry().agents[id] : undefined;
    return { level: normalizeCodexSandbox(agent?.codexSandbox), extraDirs: extraDirsOf(agent), stored: agent?.codexSandbox !== undefined };
  }

  /** Stores the Codex sandbox level on the registry entry. Applies on the next spawn or resume. */
  setCodexSandbox(id: string, level: unknown): { ok: boolean; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
    if (!isCodexSandboxLevel(level)) return { ok: false, error: 'Unknown sandbox level' };
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'Agent not found' };
      agent.codexSandbox = level;
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** The agent's main folder, extra folders and Unity flag, from the registry entry. */
  workspaceOf(id: string): { cwd: string; extraDirs: string[]; unity: boolean; network: boolean; mcp: AgentMcp } | null {
    const agent = this.root() ? this.registry().agents[id] : undefined;
    if (!agent) return null;
    return { cwd: agent.cwd, extraDirs: extraDirsOf(agent), unity: agent.unity === true, network: this.capabilitiesOf(id).network, mcp: cleanAgentMcp(agent.mcp) };
  }

  /** What the agent may use this session: its registry override flag, or the needs of any
   *  of its cards that is not done. `from` says which granted each. */
  capabilitiesOf(id: string): Record<CardNeed, boolean> & { from: Record<CardNeed, string[]> } {
    const agent = this.root() ? this.registry().agents[id] : undefined;
    const ledger = this.root() ? this.readLedger() ?? [] : [];
    const cards = cardNeedsOf(ledger, id).cards;
    const out = { from: {} } as Record<CardNeed, boolean> & { from: Record<CardNeed, string[]> };
    for (const n of CARD_NEEDS) {
      // Network comes from open cards only: the per-agent flag is gone from Edit Agent, so a stale one grants nothing.
      const override = n === 'unity' && agent?.[n] === true;
      const from = [...(override ? ['agent override'] : []), ...cards[n].map((c) => `card ${c}`)];
      out[n] = from.length > 0;
      out.from[n] = from;
    }
    return out;
  }

  /** The broker's view of an agent: its workspace with Unity as granted by capabilitiesOf. */
  brokerAgent(id: string): { cwd: string; extraDirs: string[]; unity: boolean } | null {
    const ws = this.workspaceOf(id);
    return ws ? { cwd: ws.cwd, extraDirs: ws.extraDirs, unity: this.capabilitiesOf(id).unity } : null;
  }

  /** Stores a workspace edit on the registry entry: a new main folder (when `cwd` is given;
   *  it must exist), the extra folders and the Unity flag. Applies on the next spawn. The
   *  renderer roster holds the cwd a spawn actually uses, so the caller updates it too. */
  setWorkspace(id: string, patch: { cwd?: unknown; extraDirs?: unknown; unity?: unknown; mcp?: unknown }): { ok: boolean; cwd?: string; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
    let cwd: string | undefined;
    if (patch.cwd !== undefined) {
      if (typeof patch.cwd !== 'string' || !patch.cwd.trim()) return { ok: false, error: 'Folder is required' };
      cwd = expandTilde(patch.cwd.trim());
      const v = this.cwdValidity(cwd);
      if (!v.valid) return { ok: false, error: `Folder ${v.issue === 'not-absolute' ? 'must be an absolute path' : 'does not exist'}: ${cwd}` };
    }
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'Agent not found' };
      if (cwd !== undefined) { agent.cwd = cwd; agent.cwdValid = true; }
      if (patch.extraDirs !== undefined) {
        agent.extraDirs = cleanExtraDirs(patch.extraDirs).map(expandTilde);
        delete agent.codexExtraDirs;
      }
      if (typeof patch.unity === 'boolean') {
        agent.unity = patch.unity;
        if (patch.unity) mkdirSync(join(this.agentDir(id), 'unity-requests'), { recursive: true });
      }
      if (patch.mcp !== undefined) agent.mcp = { ...cleanAgentMcp(agent.mcp), ...cleanAgentMcp(patch.mcp) };
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.appendLog({ kind: 'workspace', agentId: id, cwd: agent.cwd, extraDirs: agent.extraDirs ?? [], unity: agent.unity === true, mcp: enabledAgentMcp(agent.mcp) });
      this.commit(`hive: workspace ${id}`);
      return { ok: true, cwd: agent.cwd };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  renameAgent(id: string, name: string): { ok: boolean; name?: string; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };

    const nextName = name.trim();
    if (!nextName) return { ok: false, error: 'Name is required' };

    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'Agent not found' };
      if (agent.name === nextName) return { ok: true, name: nextName };

      const previousName = agent.name;
      agent.name = nextName;
      this.writeJson(join(root, 'registry.json'), reg);

      // fleet.json is ephemeral and may not exist yet. When it does, keep its
      // display name in lockstep with the registry so rosterContext() is fresh.
      const fleetPath = join(root, 'fleet.json');
      if (this.snapshots.latest(fleetPath) !== undefined || existsSync(fleetPath)) {
        try {
          const fleet = this.readFleet<{ agents?: Array<{ id?: string; name?: string }> }>(root);
          if (Array.isArray(fleet.agents)) {
            const row = fleet.agents.find((candidate) => candidate.id === id);
            if (row) {
              row.name = nextName;
              this.writeFleetSnapshot(fleet);
            }
          }
        } catch { /* periodic snapshot will repair a malformed/stale fleet file */ }
      }

      this.appendLog({ kind: 'rename', agentId: id, previousName, name: nextName });
      this.commit(`hive: rename ${id}`);
      return { ok: true, name: nextName };
    } catch {
      return { ok: false, error: 'Could not rename agent' };
    }
  }

  /**
   * Persist the agent's Claude Code session_id (Lane A #6.6a). Captured from hook
   * payloads; written only when it actually changes (a new session), so this is a
   * no-op on the vast majority of hook events. The id is the `--resume` key for
   * idempotent resume after a crash/restart AND the accounting/dedup key for cost
   * samples. Best-effort — never throws into a hook handler.
   */
  recordSession(agentId: string, sessionId: string): void {
    const root = this.root();
    if (!root || !sessionId) return;
    try {
      const reg = this.registry();
      const agent = reg.agents[agentId];
      if (!agent || agent.sessionId === sessionId) return; // unknown agent or unchanged → no write
      agent.sessionId = sessionId;
      agent.lastSeen = Date.now();
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.appendLog({ kind: 'session', agentId, sessionId });
      this.commit(`hive: session ${agentId}`);
    } catch { /* best-effort — never crash a hook handler */ }
  }

  /** The last known session_id for an agent, or undefined. Used to build a
   *  `claude --resume <id>` spawn so a restarted agent resumes its thread. */
  lastSession(agentId: string): string | undefined {
    return this.registry().agents[agentId]?.sessionId;
  }

  /** Claude Code settings that route every relevant hook through the shim, plus
   *  (W3) the default MCP bundle merged into this PER-SESSION settings file. cwd
   *  scopes the filesystem/git servers; cfg (the consent map) gates which servers
   *  are written. Claude-only — this is invoked solely on the Claude spawn path. */
  /**
   * Directories a sandboxed agent may write BESIDES its cwd: its own agent
   * folder (hive housekeeping), the hive root (research deliverables; the
   * board and tasks.json for god; outbox delivery is done by main, not the agent)
   * and its home folder, which a worker started in a card clone still writes.
   * This is what lets auto mode keep the OS sandbox on — the old full-bypass
   * posture existed only because these paths sit outside the project cwd.
   */
  private sandboxWritableDirs(meta: AgentMeta, dir: string, root: string, extra?: string[]): string[] {
    const out = [dir, root, meta.cwd ? expandTilde(meta.cwd) : '', ...(extra ?? [])].filter((d) => typeof d === 'string' && d.length > 0);
    return Array.from(new Set(out));
  }

  private hookSettings(shim: string, theme?: 'light' | 'dark', writableDirs: string[] = [], sandbox = true, disableBundledSkills = false): unknown {
    // Bundled node, NOT bare `node` — see nodeLauncherPath(). Claude runs each of
    // these through `sh -c` with a stripped PATH, where `node` is often absent.
    const cmd = this.nodeRun(shim);
    const entry = (matcher?: string) => ({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: cmd }]
    });
    return {
      // Match the TUI's truecolor palette to the harness terminal theme —
      // PER SESSION, so the user's global Claude theme (their own terminals
      // outside the app) is never touched.
      //
      // 'auto', not the literal light/dark. Pinning the value matched the theme at
      // SPAWN and then ignored every change: Claude Code supports DEC 2031 theme
      // notifications, but a pinned theme has nothing to reconsider, so flipping
      // the app left a running agent painting its message blocks in the old
      // palette (black highlight on a cream terminal). 'auto' is the value that
      // listens. The terminal reports the current theme the moment the CLI enables
      // 2031, so startup still matches without pinning anything.
      ...(theme ? { theme: 'auto' } : {}),
      // Every Camp agent runs at CAMP_EFFORT, so the user's global effortLevel never applies.
      effortLevel: CAMP_EFFORT,
      ...(disableBundledSkills ? { disableBundledSkills: true } : {}),
      // lot-map opens a side pane in any session 144+ columns wide and cannot be
      // closed. Lime wants it in his own terminals, not in Camp. --settings merges
      // over user settings per plugin key (checked on the CLI's init event), so
      // only this one plugin goes off.
      enabledPlugins: { 'lot-map@lot-map': false },
      // The status line gets the session status JSON after every response —
      // including context_window.{total_input_tokens,context_window_size},
      // the only clean programmatic source for the session's REAL context
      // window. The shim prints a compact in-terminal gauge and forwards the
      // payload to the harness (agent-card context gauge, exact limit).
      statusLine: { type: 'command', command: `${cmd} --status`, padding: 0 },
      // Native OS sandbox for Bash subprocesses (macOS Seatbelt / Linux bubblewrap).
      // Auto mode spawns with `--permission-mode bypassPermissions`, which only
      // silences PROMPTS; the sandbox is a separate, opt-in layer that was never
      // switched on. Verified live (claude 2.1.239): with this block, bypass mode
      // still writes cwd and the listed dirs but `touch $HOME/x` fails with
      // "Operation not permitted". Two layers are needed: `sandbox.filesystem`
      // governs Bash children, `permissions.additionalDirectories` governs the
      // Edit/Write tools; with only one the agent deadlocks on its own inbox.
      // failIfUnavailable stays false: a platform without a sandbox (Windows)
      // runs as before rather than refusing to spawn.
      ...(writableDirs.length
        ? {
            ...(sandbox ? { sandbox: { enabled: true, filesystem: { allowWrite: writableDirs } } } : {}),
            permissions: { additionalDirectories: writableDirs }
          }
        : {}),
      hooks: {
        Stop: [entry()],
        SubagentStop: [entry()],
        PreToolUse: [entry('*')],
        PostToolUse: [entry('*')],
        UserPromptSubmit: [entry()],
        Notification: [entry()],
        SessionStart: [entry()],
        // #5C: surface mid-`/compact` so an agent boxing up its context reads as
        // 'compacting' on the floor instead of looking frozen.
        PreCompact: [entry()],
        PostCompact: [entry()]
      }
    };
  }

  /** The enabled catalog servers that answer a stdio handshake, for this agent's cwd.
   *  One that is unconfigured or cannot start is left out and logged (`mcp-drop`), so a
   *  broken server never holds the agent's startup. */
  private async startableCatalogMcp(meta: AgentMeta, cwd: string, consent: McpDefaultsMap): Promise<Record<string, McpStdioSpec>> {
    const { servers, dropped } = catalogMcpServers(cwd, consent, process.env);
    const checked = await Promise.all(Object.entries(servers).map(async ([name, spec]) => [name, spec, await this.mcpProbes.check(spec)] as const));
    const out: Record<string, McpStdioSpec> = {};
    for (const [name, spec, r] of checked) {
      if (r.ok) out[name] = spec;
      else dropped.push({ id: name.replace(/^munder-/, ''), reason: r.reason ?? 'did not start' });
    }
    for (const d of dropped) {
      console.warn(`[hive] MCP ${d.id} left out for ${meta.id}: ${d.reason}`);
      this.appendLog({ kind: 'mcp-drop', agentId: meta.id, server: d.id, reason: d.reason });
    }
    return out;
  }

  /**
   * W3 — refresh an agent's bundled skills from the app-resources `skills/` dir.
   * Mirrors `identity.md`: overwritten every spawn so the shipped safe set tracks
   * the app. Best-effort and fully tolerant — a missing/empty source dir is a no-op
   * (Kevin populates the resource dir in lp-manifest), and any IO error is swallowed
   * so skill provisioning can never block a spawn.
   */
  private copyBundledSkills(srcDir: string, destDir: string): void {
    try {
      if (!existsSync(srcDir)) return;
      const copyTree = (from: string, to: string): void => {
        const entries = readdirSync(from, { withFileTypes: true });
        if (!entries.length) return;
        mkdirSync(to, { recursive: true });
        for (const ent of entries) {
          const s = join(from, ent.name);
          const d = join(to, ent.name);
          if (ent.isDirectory()) copyTree(s, d);
          else if (ent.isFile()) copyFileSync(s, d);
        }
      };
      copyTree(srcDir, destDir);
    } catch (e) { console.error('[hive] copyBundledSkills failed:', e); }
  }

  /**
   * W1 — start a proxy-bridge sidecar for a hookless proxy-tier agent (qwen).
   * Spawns `<root>/bin/hive-proxy.cjs` under Node, which binds a loopback port and
   * reports it back as a one-line `{"port":N}` on stdout. Resolves the bound port
   * (or 0 on failure, so the caller degrades gracefully without redirecting the
   * CLI). Idempotent: any prior sidecar for the agent is killed first, so a respawn
   * never leaks a listener. Tracked in `proxyChildren` for teardown.
   */
  /** startProxyBridge with a short retry ladder. Every attempt kills the previous
   *  sidecar first (startProxyBridge is idempotent), so a retry never leaks a
   *  listener. Resolves the bound port, or 0 once every attempt has failed. */
  private async startProxyBridgeWithRetry(
    agentId: string,
    cfg: { sock: string; sessionId: string; api: 'openai' | 'anthropic'; upstream: string }
  ): Promise<number> {
    for (let attempt = 1; attempt <= PROXY_BIND_ATTEMPTS; attempt++) {
      const port = await this.startProxyBridge(agentId, cfg);
      if (port > 0) return port;
      if (attempt < PROXY_BIND_ATTEMPTS) {
        console.warn(`[hive] proxy bridge for ${agentId} did not bind (attempt ${attempt}/${PROXY_BIND_ATTEMPTS}), retrying`);
        await new Promise((r) => setTimeout(r, PROXY_BIND_BACKOFF_MS[attempt - 1] ?? 1000));
      }
    }
    return 0;
  }

  private startProxyBridge(
    agentId: string,
    cfg: { sock: string; sessionId: string; api: 'openai' | 'anthropic'; upstream: string }
  ): Promise<number> {
    this.stopProxyBridge(agentId);
    const script = this.proxyShimPath();
    if (!script) return Promise.resolve(0);
    return new Promise<number>((resolve) => {
      let settled = false;
      const settle = (port: number): void => { if (!settled) { settled = true; resolve(port); } };
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [script], {
          env: {
            ...process.env,
            // Run the .cjs under Electron's bundled Node, not as a second app window.
            ELECTRON_RUN_AS_NODE: '1',
            HIVE_SOCK: cfg.sock,
            AGENT_ID: agentId,
            UPSTREAM_BASE_URL: cfg.upstream,
            HIVE_PROXY_SESSION: cfg.sessionId,
            HIVE_PROXY_API: cfg.api
          },
          // Read the port line from stdout; never inherit stdio (the sidecar must
          // never write into the agent's terminal or leak request bodies to a log).
          stdio: ['ignore', 'pipe', 'ignore']
        });
      } catch (e) {
        console.error(`[hive] startProxyBridge spawn failed for ${agentId}:`, e);
        return settle(0);
      }
      this.proxyChildren.set(agentId, child);
      let buf = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => {
        if (settled) return;
        buf += d;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        try {
          const msg = JSON.parse(buf.slice(0, nl));
          if (typeof msg.port === 'number' && msg.port > 0) settle(msg.port);
          else settle(0);
        } catch { settle(0); }
      });
      child.on('error', () => settle(0));
      child.on('exit', () => {
        if (this.proxyChildren.get(agentId) === child) this.proxyChildren.delete(agentId);
        settle(0); // never hang the spawn if the sidecar dies before reporting
      });
      // Hard ceiling: if the sidecar never reports a port, degrade rather than hang.
      setTimeout(() => settle(0), 4000).unref?.();
    });
  }

  /** Kill the proxy sidecar for an agent, if any. Idempotent; never throws. */
  stopProxyBridge(agentId: string): void {
    const child = this.proxyChildren.get(agentId);
    if (!child) return;
    this.proxyChildren.delete(agentId);
    try { child.kill(); } catch { /* already gone */ }
  }

  /** Kill every live proxy sidecar (app quit). Best-effort. */
  stopAllProxyBridges(): void {
    for (const id of [...this.proxyChildren.keys()]) this.stopProxyBridge(id);
  }

  /**
   * Drain an agent's inbox for the Stop hook. Returns whether to block-to-continue
   * and the message text to feed back. Uses the per-agent cursor so a message is
   * surfaced exactly once (no infinite loop).
   */
  drainForStop(agentId: string): { block: boolean; reason?: string } {
    const dir = this.agentDir(agentId);
    if (!existsSync(dir)) return { block: false };
    const cursorPath = join(dir, 'cursor.json');
    const cursor = this.readJson<{ lastProcessed: string | null }>(cursorPath, { lastProcessed: null });
    const fresh = this.inbox(agentId)
      .filter((m) => !cursor.lastProcessed || m.id > cursor.lastProcessed)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    if (fresh.length === 0) return { block: false };

    cursor.lastProcessed = fresh[fresh.length - 1].id;
    this.atomicWriteJson(cursorPath, cursor);
    this.appendLog({ kind: 'drain', agentId, count: fresh.length });

    const lines = fresh.map((m) => `- [from ${m.from}, ${m.act}] ${m.subject}: ${m.body}`).join('\n');
    // Native separators (join, not string-concatenated `/`) so a Windows agent is
    // handed a path its own shell/tools accept, not `C:\…\agents\god/inbox/`.
    const reason = renderMessageTemplate(this.root(), 'drainForStop', {
      count: fresh.length,
      lines,
      inboxDir: join(dir, 'inbox'),
      doneDir: join(dir, 'inbox', '.done')
    }, BUNDLED_MESSAGE_TEMPLATES.drainForStop);
    return { block: true, reason };
  }

  // — agent-facing text —

  private identityText(meta: AgentMeta): string {
    const caps = (meta.capabilities ?? []).join(', ') || '—';
    return [
      `# ${meta.name} (${meta.isGod ? 'boss' : meta.id})`,
      '',
      `- Role: ${meta.role ?? (meta.isGod ? 'orchestrator (boss)' : 'agent')}`,
      `- Capabilities: ${caps}`,
      `- Working directory: ${meta.cwd}`,
      meta.isGod ? '- You are the **Boss / orchestrator**. You run the floor — keep awareness of the whole team, delegate execution, and personally own only the important calls (decomposition, sign-offs, conflicts, integration), not the grunt work.' : '',
      meta.isGod ? '- Monitor the team with the `floor` camp tool; full command reference in `COMMANDS.md`. `claude agents` does NOT list your hive siblings.' : '',
      meta.isGod ? '- Workers marked `dormant` in `fleet.json` are asleep until they have work (an assigned todo/doing task or direct mail starts them); `wake-requests/<agentId>.json` wakes one by id. Dormant is not stalled.' : '',
      ''
    ].filter(Boolean).join('\n');
  }

  /** The identity prompt's "tools you have" lines, read from what this spawn configured:
   *  the CLI's MCP servers (the agent's CODEX_HOME config for Codex, its own --mcp-config
   *  servers for Claude, agy's global config), Codex's native tools, the Unity broker and
   *  the skills the CLI can see. Best-effort: anything unreadable is left out. */
  private async toolsLineFor(meta: AgentMeta, codexHome?: string, claudeCatalog: string[] = []): Promise<string> {
    const provider = meta.provider ?? 'claude';
    const entry = this.registry().agents[meta.id];
    const readText = (p: string): string => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
    const skillNames = (base: string): string[] => {
      try { return readdirSync(base).filter((n) => !n.startsWith('.') && existsSync(join(base, n, 'SKILL.md'))); } catch { return []; }
    };
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    let mcpServers: string[] = [];
    let skills: string[] = [];
    let imageGeneration = false;
    let webSearch: string | null = null;
    if (provider === 'codex' && codexHome) {
      const cfg = readText(join(codexHome, 'config.toml'));
      mcpServers = codexMcpServerNames(cfg);
      webSearch = codexWebSearchMode(cfg);
      imageGeneration = codexFeatureEnabled(await codexFeatureListing(), 'image_generation');
      skills = skillNames(join(codexHome, 'skills'));
    } else if (isClaudeProvider(provider)) {
      // Every Claude agent starts with --strict-mcp-config, so only its own --mcp-config
      // servers load; the user's ~/.claude.json servers never reach it.
      mcpServers = [...new Set([...enabledAgentMcp(entry?.mcp), ...claudeCatalog])];
      skills = skillNames(join(claudeDir, 'skills'));
    } else if (provider === 'antigravity') {
      try { mcpServers = Object.keys(JSON.parse(readText(join(homedir(), '.gemini', 'config', 'mcp_config.json')) || '{}').mcpServers ?? {}); } catch { /* unreadable */ }
      // The per-user file holds the Boss's camp entry, which serves no other session.
      if (!meta.isGod) mcpServers = mcpServers.filter((n) => n !== 'camp');
    }
    return agentToolsLine({ provider, imageGeneration, webSearch, mcpServers, unity: this.capabilitiesOf(meta.id).unity, skills });
  }

  /**
   * The system-prompt prefix injected into every spawn via --append-system-prompt.
   *
   * 🔒 PROMPT-CACHE INVARIANT — keep this prefix VOLATILE-FREE. It interpolates
   * only values stable for an agent's whole lifetime (name, id, dir, root,
   * semanticMemory). Do NOT add dates, UUIDs, counters, board/registry state, or
   * any `Date.now()`-derived text here: a prefix that changes per spawn defeats
   * Anthropic's prompt cache (re-priming the whole system prompt every turn).
   * Volatile context belongs on the live channels — the inbox (hive messages) and
   * the PTY — never baked into this prefix. (Lane A #6.1.)
   *
   * 🪟 NO SHELL SYNTAX. Every path and command here is written the way the AGENT
   * will actually type it, on the platform it is running on. That rules out two
   * habits that were silently Windows-only breakage:
   *  - `$VAR` — POSIX-only. Under cmd.exe `$HIVE_NODE`/`$KG_CLI` expand to nothing
   *    and under PowerShell to an undefined variable, so those instructions were
   *    dead on every Windows floor. Bake the ABSOLUTE resolved path instead: it is
   *    platform-independent, needs no expansion, and stays prompt-cache-stable.
   *  - `'…' + '/inbox/'` — string-concatenating separators told a Windows agent to
   *    read `C:\Users\x\hive\agents\god/inbox/`. Use join() so the agent's own
   *    tooling gets a path it can pass straight to its shell.
   */
  private injectedPrompt(
    meta: AgentMeta,
    dir: string,
    root: string,
    semanticMemory: boolean,
    knowledgeGraph: boolean,
    kgCliPath?: string,
    toolsLine = ''
  ): string {
    return this.injectedPromptParts(meta, dir, root, semanticMemory, knowledgeGraph, kgCliPath, toolsLine).all;
  }

  /** The role prompt whole, and split for a worker's pack: `stable` without the lines that change
   *  between launches (tools, running build) and without VISUAL_CHECK_TIERS, which the core carries. */
  private injectedPromptParts(
    meta: AgentMeta,
    dir: string,
    root: string,
    semanticMemory: boolean,
    knowledgeGraph: boolean,
    kgCliPath?: string,
    toolsLine = ''
  ): { all: string; stable: string; volatile: string; custom: boolean } {
    const customTemplate = this.loadPromptTemplate(meta);
    if (customTemplate !== null) {
      const values: Record<string, string> = { name: meta.name, id: meta.id, dir, root, tools: toolsLine };
      const text = customTemplate.replace(/\{\{(name|id|dir|root|tools)\}\}/g, (_, key: string) => values[key]);
      return { all: text, stable: text, volatile: '', custom: true };
    }

    // Native-separator path helpers — see the 🪟 note above.
    const inDir = (...parts: string[]): string => join(dir, ...parts);
    const inRoot = (...parts: string[]): string => join(root, ...parts);
    // Resolved ONCE here, at THIS agent's own spawn — same prompt-cache-stable
    // shape as name/id/dir/root above it, not a live re-read on every turn.
    // Needed only for the PREP ASSISTANT persona below, which refers to god by
    // name in prose; god's own prompt already gets its name via `meta.name`.
    const godRegistry = meta.isAssistant ? this.registry() : null;
    const godNameForPrompt = godRegistry
      ? resolveGodName(godRegistry.agents[godRegistry.godId ?? 'god']?.name)
      : '';
    const timeLine = 'TIMES: Camp reads time in America/Chicago. Write every clock time as CST/CDT ("09:45 CST"), never UTC or a bare "Z" stamp; use created_local and note stamps, not ISO conversion.';
    const ctxLine = 'LIVE CONTEXT: each agent row in the LIVE ROSTER carries a `ctx NN%` tag — its live context-window occupancy. Treat it as the real headroom signal when routing: prefer an agent with a LOW `ctx` for a big task; treat a HIGH `ctx` (near 100%) as busy rather than idle, even if the cumulative token count looks modest.';

    const memoryLine = semanticMemory
      // The palace location is named, not spelled as `$MEMPALACE_PALACE_PATH`:
      // `mempalace` reads that env var itself, and the POSIX `$` form was noise
      // (or an empty expansion) for a Windows agent that tried to use it literally.
      ? 'Semantic memory: the whole hive shares a searchable MemPalace at the path in your MEMPALACE_PALACE_PATH environment variable. To recall relevant past knowledge across the team, run `mempalace search "<query>"` when a task needs past context (`mempalace wake-up` prints a broad digest; only run it when you are lost). memory.md, memory-archive.md and your other top-level, research/ and reviews/ .md notes are mined into the palace automatically, so write durable facts there.'
      : '';
    // Enterprise Knowledge Graph (opt-in). Volatile-free: the bundled-node launcher
    // and the KG CLI are both fixed absolute paths for an install, so baking them
    // keeps the prefix prompt-cache-stable while making the command runnable in
    // cmd.exe/PowerShell as well as a POSIX shell.
    const hiveNode = this.nodeCommand();
    const kgCli = kgCliPath || (process.platform === 'win32' ? '%KG_CLI%' : '$KG_CLI');
    const knowledgeLine = knowledgeGraph
      ? `Enterprise knowledge: this organisation has a private Knowledge Graph of its documents, policies, and business context. When you need that context (company facts, house style, processes), query it instead of guessing: run \`"${hiveNode}" "${kgCli}" search "<query>"\` for ranked passages, \`"${hiveNode}" "${kgCli}" list\` to see what is available, and \`"${hiveNode}" "${kgCli}" get <id>\` for a full document. (Use that bundled Node, not bare \`node\`.)`
      : '';
    // Opt-in by presence of the folder. memory.md is private to one agent and one
    // machine, so knowledge written only there never reaches the shared vault.
    const vaultLine = existsSync(inRoot('vault-inbox'))
      ? 'VAULT INBOX: File shared knowledge when you learn it; read the Vault inbox section in PROTOCOL.md for the rules.'
      : '';
    // Item 13: state the build. Agents had no way to tell which version, or even
    // which KIND of build, they were running inside, so anything that varies
    // between a packaged app and a local dev run (umask being the one that bit
    // us) was invisible to every investigation.
    const rt = this.runtimeInfo();
    const runtimeLine = rt
      ? `RUNNING BUILD: ${brandTitle() === DEFAULT_APP_TITLE ? DEFAULT_APP_TITLE : `${brandTitle()} (a fork of ${DEFAULT_APP_TITLE})`} v${rt.version}, ${rt.packaged ? 'packaged app' : 'local dev build'}${rt.appPath ? `, from ${rt.appPath}` : ''}. Say this version if asked which one is running, and do not assume behaviour from an older one. A local dev build inherits the launching shell's environment (umask included) where a packaged app does not, so file modes and inherited env can legitimately differ between the two. \`log.jsonl\` records an \`app-start\` event on every launch, which is how you spot a restart or a build switch.`
      : '';
    const spawnQueueLine = meta.isGod && this.orchestratorMaySpawn()
      ? 'SPAWNING A WORKER: Read the Spawning a worker section in PROTOCOL-BOSS.md for the spawn request schema and rules; reuse an existing agent first.'      : '';
    const unityLine = this.capabilitiesOf(meta.id).unity ? unityPromptText(inDir('unity-requests'), unityResultsBase(dir, meta.id, hiveScratchRoot(), false), this.root()) : '';
    const godLine = meta.isGod
      ? `You are the BOSS / ORCHESTRATOR of this hive - your job is to ORCHESTRATE, not to implement: maintain live situational awareness and delegate the work. (1) AWARENESS - use the \`floor\` camp tool for a live compact view of the fleet and open cards, or inspect ${inRoot('fleet.json')} and ${inRoot('registry.json')} when needed; drain your inbox continually and triage requests so the team runs autonomously. (2) DELEGATE - use \`dispatch\` to assign tasks with a 4-part contract (objective, output, tools, boundaries); prefer routing to existing agents over spawning duplicates. Use \`send\` for informs: work reaches a worker only as a card (\`create_card\`, or \`patch_card\` \`rework\` {fixes, escalate} for a send-back), and send refuses request, query and propose to a worker (never reply to scheduler, inform or done). (3) OWN ONLY THE IMPORTANT - decomposition, sign-offs, branch integration (\`merge_preflight\` then \`merge\` camp tools), and final QA. Remain sole scribe of board.md. (4) HUMAN DECISIONS - use \`ask_lime\` kind "decision" (with \`answers\`: "yes_no" or the option labels) only when work waits on Lime's answer; an answer to his own question or a passed final check is kind "result" (label answer|check), which goes to the Results tab and never blocks. Embed worker-checked screenshots or videos, opened only for the ASK (\`ask_lime\` validates formatting). For a merge sign-off pass \`on_approve\` {type:'merge', repo, worktree, branch, target}: a bare "good" then makes the harness preflight and fast-forward it (never a push), close the card and mail the worker; you hear back only on a failed check, a changed rebase or a hedged answer. Use \`create_card\` and \`patch_card\` for ledger updates. ASK RULES the tools cannot check: show visual decisions as embedded images or videos, never describe them; never point at something without putting it on the card; when the ask comes from another agent's report, rewrite it into the decision, never paste the report; no HumanQuestion.md files, and never wait on the human in your session. patch_card fields: status, title, description, assignee, priority (\"next\", ahead of high, only when Lime asks for it), project, dependsOn, notes, notesAppend, brief, briefAppend, result, merge (false when closing a card as dropped without merging its branch), humanQAAppend {q} (a decision), resultsAppend {text, label: answer|check}  (Results tab), difficulty (easy|normal|hard: the assignee's model at its next fresh session), needs (a list of unity|network|chrome, null clears; tag every card whose work needs Unity batch runs with [\"unity\"], every card that needs network with [\"network\"] and every card that needs Claude in Chrome with [\"chrome\"]: its assignee gets the Unity broker or Codex network only while such a card is open, so an untagged Unity card's requests are refused). ${TESTS_FIRST_PROMPT_TEXT} The harness runs the checkpoint (handoff written, fresh session on the implementer's current model; nothing asks Lime); do not reassign it or restart the agent yourself. REVIEW AND CLOSE: a worker's done goes to the reviewer agent, not to you; on its accept the harness merges and closes the card with the reviewer's coverage, tokens and merge-review verdicts, a send_back returns a pool card to the pool for any free worker (a directly assigned card stays with its worker), with the fixes in its brief, and leftovers become pool cards. You get one mail per exception: needs_boss, a third send-back, a merge failure the worker cannot fix, a close that needs Lime, or no live reviewer (the Closing a card section of PROTOCOL-BOSS.md). When closing a card as dropped / not-a-bug / wontfix so its branch must stay unmerged, pass \`merge: false\` on the done patch so the harness skips auto-merge and autobuild. A tests-first handoff states its uncovered steps (testsReady \`uncovered\`, or a \"Steps not covered by these tests\" section in a done message); the harness refuses done on a card whose uncovered steps lack typed \`coverage\` (unless \`merge: false\`). For PokeCamp, the harness derives the Token cost from the merge diff and stores it on the card: the closing patch needs no tokens field, and a higher net still needs Lime’s approval on the card. Merge-review verdicts are the reviewer's to set; a close over unjudged findings is refused. A real finding inside the card's scope goes back on the same card (Camp sends blocking ones back itself) and is judged "fixed" once fixed and re-reviewed; only one outside the card's scope gets a follow-up card, as {verdict:"real", card, outOfScope:"<why>"} or coverage {step, card, outOfScope}. WORKER RULES: workers never set done, only you do; a worker that finishes sends you a done message and writes its brief (no brief, no handoff). Dormant agents wake automatically when assigned work or mailed.`
      : meta.isAssistant
      ? `You are ${godNameForPrompt}'s PREP ASSISTANT. You will be handed short, possibly vague instructions (each begins with "ENRICH TASK:"). For each one: (1) figure out which project it concerns and cd into the most relevant repo — you start in ${godNameForPrompt}'s home directory; (2) gather concrete context READ-ONLY (exact file paths, current state, relevant code, conventions, active branch, gotchas) — NEVER modify, create, or delete files; (3) rewrite the instruction into ONE clear, self-contained prompt that ${godNameForPrompt} can execute autonomously, preserving the user's original intent without inventing scope. Then deliver it: write ONE message JSON into your outbox with "to":"boss", "act":"request", a short subject, and the finished prompt as the body. Do NOT perform the task yourself — your only output is the improved prompt sent to ${godNameForPrompt}.`
      : 'For anything ambiguous, cross-cutting, or needing sign-off, address a message to "boss".';
    const guardrailsLine = 'Guardrails: a circuit breaker watches the floor — a "Circuit breaker: steer/constrain" message means you are looping or overspending, so STOP repeating, summarize what you tried, and follow it. Be token-frugal (a floor-wide or per-agent token budget can pause you). The shared plan has two parts: board.md (freeform; the Boss is the sole scribe) and tasks.json (structured kanban — todo/doing/blocked/done).';
    // Codex's own subagents are off (codexSubagents.ts), so its helpers run on Claude.
    const subagentsKey = meta.provider === 'codex' ? 'subagentsLineCodex' : 'subagentsLine';
    const subagentsLine = meta.provider === 'codex'
      ? 'SUBAGENTS (Lime 2026-11-27): keep your own context small. Codex subagents are switched off for you; hand bulk reading to a Claude helper with the `claude_helper` tool (camp_helper MCP server) and take back only its conclusion: sweeping files or logs, broad greps, reading long docs, and with mode "run" running a test suite and reporting failures verbatim. It cannot edit and sees none of your conversation, so give it a self-contained task. Do the judgment, the edits and the final check yourself.'
      : 'SUBAGENTS (Lime 2026-10-30): keep your own context small. Hand bulk reading to a cheap-model Camp helper with the `claude_helper` tool (camp_helper MCP server) and take back only its conclusion: sweeping files or logs, broad greps, reading long docs, and with mode "run" running a test suite and reporting failures verbatim. Its reading never enters your context and its spend is logged to your card. It cannot edit and sees none of your conversation, so give it a self-contained task. Do the judgment, the edits and the final check yourself. A tool result over 4000 chars arrives cut, with the whole text in the file its [camp: ...] marker names: read a range of that file (Read offset and limit) instead of all of it; CAMP_FULL_OUTPUT=1 in a command or script asks for the whole output.';
    // Codex's write_stdin and wait never reach the hooks; main/codexPollGuard.ts catches a streak.
    const codexWaitsLine = meta.provider === 'codex'
      ? 'CODEX WAITS: never poll a running command with repeated empty write_stdin or wait calls; each poll is a model call that resends your whole context. '
        + 'After a Unity request or request_job, end your turn: the result lands on your card and a fresh session starts on it. '
        + 'For a long shell command (tests, a rebase, a build), await it in ONE exec cell: first line // @exec: {"yield_time_ms": 3600000}, start it with exec_command, '
        + 'then loop write_stdin with chars "" and yield_time_ms 300000 inside the JS until it exits. To wait on a file, run a plain `until [ -e "$F" ]; do sleep 10; done` loop, not `bash -c`, which the guard cannot read.'
      : '';
    const visualChecksLine = meta.isGod || meta.isAssistant
      ? ''
      : VISUAL_CHECK_TIERS;
    const slackLine = meta.isGod
      ? 'SLACK REPLIES: When composing a Slack reply (or writing the `result` field of a Slack-origin kanban card), you MUST: (1) directly address what the user asked — never a bare "done"; (2) include the relevant specifics, outcome, and details; (3) format for Slack mrkdwn — open with a short *bold* headline, use bullet points for multiple items, wrap code/paths in `backtick` blocks, keep it concise (no walls of text). When finishing a Slack-origin task, always write a complete, user-facing, well-formatted `result` on the kanban card — the system posts it verbatim to Slack as the done reply.'
      : `SLACK REPLIES: If the Boss dispatches you a task that came from Slack, it will include an exact \`"${hiveNode}" "<helper>" --channel … --thread … --text "…"\` reply command — when you finish, run it VERBATIM to post your result back to that thread yourself. The reply must be SUBSTANTIVE Slack mrkdwn (a short *bold* headline + the actual outcome/specifics/links), NEVER a bare "done".`;
    const ledgerLine = meta.isGod
      ? `5. Never read the whole ${inRoot('tasks.json')} or ${inRoot('board.md')} (both run to hundreds of KB): ${inDir('my-tasks.md')} lists every open card in a few lines, \`jq '.tasks[] | select(.id=="<id>")' "${inRoot('tasks.json')}"\` reads one card, and grep or tail finds the board section you need. ${taskCardHowToBoss(inDir('outbox'))}`
      : `5. Never read the whole ${inRoot('tasks.json')} or ${inRoot('board.md')} (both run to hundreds of KB). Your open cards are in ${inDir('my-tasks.md')}, which the harness keeps current; read one card with \`hive-card <id>\` (its working fields; add --full for the whole JSON). ${taskPatchHowTo()} board.md is the Boss's: propose edits to the Boss.`;
    const values = { name: meta.name, id: meta.id, dir, root, tools: toolsLine };
    const section = (key: string, bundled: string, enabled = true): string =>
      enabled ? this.loadPromptSection(key, values) ?? bundled : '';
    // `volatile` lines go last in a worker's pack; `core` lines are carried by buildCore.
    const items: Array<string | { volatile?: string; core?: string }> = [
      `You are "${meta.name}" (${meta.id}), an autonomous agent in a collaborating hive of Claude agents.`,
      meta.isGod
        ? `Your private workspace is ${dir}. The shared hive is ${root}. Boss reference sections (fleet, dormant agents, spawning, ASK ME cards) are in ${inRoot('PROTOCOL-BOSS.md')}; open the one you need, not the whole file.`
        : `Your private workspace is ${dir}. The shared hive is ${root}. ${inRoot('PROTOCOL.md')} restates the rules below at length; you do not need to read it.`,
      '',
      'HIVE PROTOCOL: follow it every task.',
      `1. At the START of a task, read ${inDir('memory.md')}. A card session's first prompt already carries its card, messages and branch state, so do not re-read them; otherwise the start message, an inbox nudge or a Stop-hook notice names the pending files in ${inDir('inbox')} and the task ids. Never reread ${inDir('inbox', '.done')}. File routine messages with \`hive-ack <id>...\`; action-required notices need \`hive-ack <id> --action "recorded action or tracked recovery"\` before filing.`,
      `2. ${inDir('memory.md')} is a short CURRENT digest, under ${MEMORY_DIGEST_CAP} chars: durable facts, decisions, open threads. When it outgrows that, move older lines out with \`hive-archive --move "<fixed text>"\` (never Read the archive, it is megabytes) and keep memory.md a digest. Before recording a send failure, check it with \`hive-send --check-memory ${inDir('memory.md')}\`; a confirmed delivery has a matching \`message\` row in \`log.jsonl\` whose \`delivered\` list includes the recipient. For one message with a receipt, run \`hive-send <recipient> <act> <subject> <body>\`; it reports delivered, refused, or timeout. Check the same id in \`log.jsonl\` before retrying a timeout.`,
      meta.isGod
        ? `3. To ask another agent for something or share information, write ONE message JSON into ${inDir('outbox')}: {"to":"<agent-id>|boss|broadcast","act":"request|inform|propose|query|agree|refuse|done","subject":"...","body":"..."}, optionally "conversation" and "in_reply_to". Work reaches a worker only as a card, so request, query and propose go to boss. To send one of the recipient's cards back (a failed review, a rework request), add "rework":"<card-id>" and "escalate": "escalate":false for small errors (a fix list), or "escalate":{"reason":"..."} when the model could not handle the problem (wrong approach, the same failure repeated); only the latter moves a card up one tier from the model that failed, and a rework without escalate is refused. The harness records it on the card, moves the card to todo and starts the recipient fresh on it. Only request, query and propose expect a reply; never reply to inform or done. NEVER write into another agent's folder: the orchestrator delivers your outbox.`
        : `3. To ask another agent for something or share information, use \`inform {to, subject, body}\` for information and \`hive-send boss request|query|propose <subject> <body>\` to ask. Work reaches a worker only as a card, so request, query and propose go to boss. To send one of the recipient's cards back (a failed review, a rework request), add "rework":"<card-id>" and "escalate": "escalate":false for small errors (a fix list), or "escalate":{"reason":"..."} when the model could not handle the problem (wrong approach, the same failure repeated); only the latter moves a card up one tier from the model that failed, and a rework without escalate is refused. The harness records it on the card, moves the card to todo and starts the recipient fresh on it. A send-back is a message JSON in ${inDir('outbox')}. Only request, query and propose expect a reply; never reply to inform or done. NEVER write into another agent's folder: the orchestrator delivers your messages.`,
      meta.isGod
        ? '4. At the END of a task, update memory.md so future-you remembers.'
        : '4. At the END of a task, update memory.md so future-you remembers. Each card starts in a fresh session: when you end a turn with a todo card to start next (and none "doing"), the harness closes this session and starts a new one on that card, and nothing in this conversation carries over. Never set your next card to "doing" in the turn that finished the last one: that edit is refused, so end the turn instead. Before you end a turn after finishing or blocking a card, make sure its status (patch_my_card or finish_card, see 5), any open question for the human (sent to boss for the ASK ME card) and memory.md say where things stand. After finish_card and an updated memory.md, the harness also closes a finished last card; later mail wakes you fresh to answer from that handoff.',
      section('ledgerLine', ledgerLine),
      { volatile: meta.isGod ? undefined : 'END OF TURN: end each turn with one short line: what you sent or did, card id, sha7. Do not restate it. A turn asking Lime something in the terminal may run longer.' },
      section('guardrailsLine', guardrailsLine),
      section(subagentsKey, subagentsLine),
      section('codexWaitsLine', codexWaitsLine, Boolean(codexWaitsLine)),
      { core: section('visualChecksLine', visualChecksLine, Boolean(visualChecksLine)) },
      section('memoryLine', memoryLine, Boolean(memoryLine)),
      section('knowledgeLine', knowledgeLine, Boolean(knowledgeLine)),
      section('vaultLine', vaultLine, Boolean(vaultLine)),
      meta.isGod ? section('godLine', godLine) : godLine,
      section('spawnQueueLine', spawnQueueLine, Boolean(spawnQueueLine)),
      section('unityLine', unityLine, Boolean(unityLine)),
      { volatile: section('toolsLine', toolsLine, Boolean(toolsLine)) },
      { volatile: section('runtimeLine', runtimeLine, Boolean(runtimeLine)) },
      section('slackLine', slackLine),
      section('ctxLine', ctxLine),
      section('timeLine', timeLine),
      `Env vars available to you: AGENT_ID, AGENT_NAME, HIVE_ROOT, AGENT_DIR.`
    ];
    const join_ = (xs: Array<string | undefined>): string => xs.filter(Boolean).join('\n');
    return {
      all: join_(items.map((x) => typeof x === 'string' ? x : x.volatile ?? x.core)),
      stable: join_(items.map((x) => typeof x === 'string' ? x : undefined)),
      volatile: join_(items.map((x) => typeof x === 'string' ? undefined : x.volatile)),
      custom: false
    };
  }

  /** The Boss's wake-request reasons, consumed by the next spawn of that agent. */
  private wakeReasons = new Map<string, string>();
  /** Card snip-20261207-151431: which inbox ids each session was already told about. */
  readonly nudges = new NudgeLedger();
  /** tasks.json mtime the my-tasks.md views were last built from. */
  private taskViewsMtime = -1;

  /** The card each agent's last fresh-start model pick was made for, consumed by its next start prompt (card 2271). */
  private pickedCards = new Map<string, string>();

  /** The card each agent's current session was started on (card 2273): the floor's "working on" card reads this. */
  private sessionCardIds = new Map<string, string>();
  /** Cards already `doing` for each agent when its current session began, so pre-existing doing cards do not log as mid-session switches. */
  private sessionBaselineDoing = new Map<string, Set<string>>();
  private sessionSeq = new Map<string, number>();
  private switchLogged = new Set<string>();
  sessionCardOf(agentId: string): string | undefined { return this.sessionCardIds.get(agentId); }
  sessionCardMap(): Record<string, string> { return Object.fromEntries(this.sessionCardIds); }

  /** Record the card a model pick was made for, so the start prompt names that card first. */
  notePickedCard(agentId: string, cardId: string | undefined): void {
    if (cardId) this.pickedCards.set(agentId, cardId); else this.pickedCards.delete(agentId);
  }

  /** Remember why the Boss woke `agentId`, for that agent's start prompt. */
  noteWakeReason(agentId: string, reason: string | undefined): void {
    if (reason) this.wakeReasons.set(agentId, reason);
  }

  /** Cards in tasks.json, tolerant of a missing or hand-broken file. */
  private ledgerTasks(): Array<Partial<HiveTask> & { notes?: string; project?: string }> {
    return tasksOf(this.tasks()) as Array<Partial<HiveTask> & { notes?: string; project?: string }>;
  }

  /** The start prompt for a fresh spawn: the agent's work by id (open cards, pending
   *  mail, the Boss's wake reason) and the memory.md archive step when it is over the
   *  cap. `typeIt` says whether an idle-until-typed CLI (Claude) needs it typed: not for
   *  mail alone, which the inbox nudge already delivers. */
  private startPrompt(meta: AgentMeta, dir: string, root: string): { text: string; typeIt: boolean; input: StartWork; namedIds: string[]; cardId?: string } {
    const tasks = this.ledgerTasks();
    const inbox = this.inbox(meta.id);
    const why = dormantWakeReason(meta.id, tasks, []);
    // In the order the next-card nudge uses, so the first one listed is the one to start.
    let open = why ? sessionCards(meta.id, tasks as Array<NudgeCard & WakeTask>, inbox) : [];
    const picked = this.pickedCards.get(meta.id);
    this.pickedCards.delete(meta.id);
    open = putPickedFirst(open, picked);
    if (open[0]?.id) {
      this.sessionCardIds.set(meta.id, open[0].id);
      this.sessionBaselineDoing.set(
        meta.id,
        new Set(tasks.filter((t) => t.assignee === meta.id && t.status === 'doing' && typeof t.id === 'string').map((t) => t.id as string))
      );
      this.sessionSeq.set(meta.id, (this.sessionSeq.get(meta.id) ?? 0) + 1);
    } else {
      this.sessionCardIds.delete(meta.id);
      this.sessionBaselineDoing.delete(meta.id);
    }
    if (picked && open[0]?.id !== picked) this.appendLog({ kind: 'pick-card-mismatch', agentId: meta.id, picked, prompt: open[0]?.id ?? null });
    const owned = ownedStartCards(meta.id, tasks as Array<NudgeCard & WakeTask>);
    // Wake and pick share one rule, so this never fires; if they drift, the prompt still lists the cards.
    const unpicked = open.length ? [] : owned.filter((c) => !c.waitingOn.length).map((c) => c.id);
    if (unpicked.length) {
      this.appendLog({ kind: 'start-pick-empty', level: 'error', agentId: meta.id, cards: unpicked });
      console.error('[start] empty session pick while open cards exist', meta.id, unpicked);
    }
    try {
      const moved = trimMemoryFile(dir, new Date().toISOString().slice(0, 10));
      if (moved) this.appendLog({ kind: 'memory-trimmed', agentId: meta.id, chars: moved });
    } catch (e) { console.error('[memory-trim]', meta.id, e); }
    let memoryChars = 0;
    try { memoryChars = readFileSync(join(dir, 'memory.md'), 'utf8').length; } catch { /* seeded below on first spawn */ }
    const bossReason = this.wakeReasons.get(meta.id);
    this.wakeReasons.delete(meta.id);
    const handoff = takeHandoff(dir);
    const input: StartWork = {
      isGod: !!meta.isGod,
      memoryPath: join(dir, 'memory.md'),
      archivePath: join(dir, 'memory-archive.md'),
      memoryChars,
      myTasksPath: join(dir, 'my-tasks.md'),
      tasksPath: join(root, 'tasks.json'),
      inboxDir: join(dir, 'inbox'),
      tasks: open.map((t) => startTaskOf(t)),
      messages: inbox.map((m) => ({ id: m.id, from: m.from, subject: m.subject })),
      hiveRoot: root,
      bossReason,
      handoff: handoff ?? undefined,
      owned
    };
    return { text: startPromptText(input), typeIt: !!meta.isGod || open.length > 0 || !!bossReason || !!handoff || memoryChars > MEMORY_DIGEST_CAP, input, namedIds: startNamedMessageIds(inbox.map((m) => ({ id: m.id }))), ...(open[0]?.id ? { cardId: String(open[0].id) } : {}) };
  }

  private explorer: ((card: ExplorationCard, cwd: string) => Promise<ExplorationResult | null>) | null = null;
  /** How a card start runs its exploration helper (index.ts supplies the spawn). */
  setExplorer(cb: ((card: ExplorationCard, cwd: string) => Promise<ExplorationResult | null>) | null): void { this.explorer = cb; }

  /** Card 2479: a throwaway cheap-model helper reads for the card, its findings land on the card's brief and the
   *  start prompt is rebuilt with them, so the worker's context never carries the reading. */
  /** Card 2492: a worker's first prompt carries the card, brief, handoff, notes, unread informs and branch state, so it
   *  spends no calls orienting. Uncut parts go to agents/<id>/start-packet.md, which the prompt names where it cuts. */
  private async withStartPacket<S extends { text: string; input: StartWork }>(meta: AgentMeta, start: S, cwd: string): Promise<S> {
    const cardId = start.input.tasks[0]?.id;
    if (!cardId || meta.isGod || meta.isAssistant) return start;
    const card = this.ledgerTasks().find((t) => t.id === cardId) as (Record<string, unknown> & { notes?: unknown }) | undefined;
    if (!card) return start;
    const dir = this.agentDir(meta.id);
    const full = join(dir, 'start-packet.md');
    const str = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(String).join('\n') : '');
    const informs = this.inbox(meta.id)
      .filter((m) => m.act === 'inform' && JSON.stringify(m).includes(cardId))
      .map((m) => ({ id: m.id, from: m.from, subject: m.subject, body: m.body }));
    const packet: StartPacket = {
      cardText: cardWorkingText(card),
      cardPath: full,
      brief: str(card.brief) || undefined,
      briefPath: full,
      handoff: start.input.handoff ? withoutOpenCards(start.input.handoff) : start.input.handoff,
      handoffPath: full,
      history: str(card.notes),
      historyPath: full,
      sendBackHistory: sendBackHistoryText(card.sendBackHistory) || undefined,
      sendBackHistoryPath: full,
      informs,
      inboxDir: join(dir, 'inbox'),
      git: await gatherBranchState(cwd)
    };
    try {
      writeFileSync(full, [packet.cardText, packet.brief ? `## brief\n${packet.brief}` : '', packet.handoff ? `## handoff\n${packet.handoff}` : '', packet.history ? `## notes\n${packet.history}` : '', packet.sendBackHistory ? `## send-back history\n${packet.sendBackHistory}` : ''].filter(Boolean).join('\n\n'), 'utf8');
    } catch (e) { console.error('[start-packet]', meta.id, e); }
    const input = { ...start.input, packet };
    return { ...start, input, text: startPromptText(input) };
  }

  private async withExploration<S extends { text: string; input: StartWork }>(meta: AgentMeta, start: S, cwd: string): Promise<S> {
    const cardId = start.input.tasks[0]?.id;
    const explorer = this.explorer;
    if (!explorer || meta.isGod || meta.isAssistant || !cardId) return start;
    const card = this.ledgerTasks().find((t) => t.id === cardId) as (HiveTask & { notes?: unknown; kind?: string }) | undefined;
    const notes = card && typeof card.notes === 'string' ? card.notes : card && Array.isArray(card.notes) ? (card.notes as string[]).join('\n') : '';
    if (!card || !needsExploration({ id: cardId, brief: typeof card.brief === 'string' ? card.brief : undefined, notes })) return start;
    const found = await explorer({ id: cardId, title: card.title, description: card.description, brief: typeof card.brief === 'string' ? card.brief : undefined, notes, kind: card.kind }, cwd);
    if (found?.usage) this.appendHelperLedger(meta.id, found.usage, cardId);
    if (!found?.text) {
      // Re-read the notes: the helper ran for up to 180 s and patchTask replaces the whole field.
      const fresh = this.ledgerTasks().find((t) => t.id === cardId) as (HiveTask & { notes?: unknown }) | undefined;
      const current = fresh && typeof fresh.notes === 'string' ? fresh.notes : fresh && Array.isArray(fresh.notes) ? (fresh.notes as string[]).join('\n') : '';
      const failures = explorationFailures(current) + 1;
      const tail = failures >= EXPLORATION_MAX_ATTEMPTS ? ': starting without exploration from now on' : ': one retry left';
      this.patchTask(cardId, { notes: `${current ? `${current}\n` : ''}${EXPLORATION_FAILED_NOTE} (${failures}/${EXPLORATION_MAX_ATTEMPTS})${tail}` } as Partial<Omit<HiveTask, 'id'>>);
      return start;
    }
    const brief = briefWithFindings(typeof card.brief === 'string' ? card.brief : undefined, found.text);
    if (!this.patchTask(cardId, { brief } as Partial<Omit<HiveTask, 'id'>>)) return start;
    this.appendLog({ kind: 'card-exploration', agentId: meta.id, card: cardId, model: found.model, chars: found.text.length });
    const tasks = start.input.tasks.map((t, i) => (i === 0 ? { ...t, brief } : t));
    const input = { ...start.input, tasks };
    return { ...start, input, text: startPromptText(input) };
  }

  /** One helper run's spend as a cost-ledger row carrying its card (the reviewer's rows do the same). */
  appendHelperLedger(agentId: string, usage: HelperUsage | { model: string; input: number; output: number; cacheRead: number; cacheCreation: number }, cardId?: string): void {
    const root = this.root();
    if (!root) return;
    const card = cardId ?? this.sessionCardIds.get(agentId) ?? (this.ledgerTasks().find((t) => t.assignee === agentId && t.status === 'doing')?.id as string | undefined);
    const usd = 'usd' in usage && usage.usd > 0 ? usage.usd : estimateCostUsd(usage.model, { inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheCreation });
    const row = {
      agent_id: agentId, session_id: `helper-${Date.now().toString(36)}`, ts: Date.now(),
      input: usage.input, output: usage.output, cache_read: usage.cacheRead, cache_creation: usage.cacheCreation,
      model: usage.model, usd, helper: true, ...('timedOut' in usage && usage.timedOut ? { timed_out: true } : {}), ...(card ? { card } : {})
    };
    this.appends.append(join(root, 'cost-ledger.jsonl'), JSON.stringify(row) + '\n');
  }

  /** The pending ids no earlier nudge (or the start message) named this session; recorded as named now. */
  claimNudgeIds(agentId: string, ids: readonly string[], closing: boolean): string[] {
    return this.nudges.claim(agentId, ids, closing);
  }

  /** Repo roots named by the agent's todo/doing cards, inside its project dirs. */
  private taskRepos(agentId: string, projectDirs: string[]): string[] {
    const open = this.ledgerTasks().filter((t) => t.assignee === agentId && (t.status === 'todo' || t.status === 'doing'));
    return taskRepoRoots(open.map((t) => ({ text: `${t.title ?? ''}\n${t.description ?? ''}\n${t.notes ?? ''}`, project: t.project })), projectDirs);
  }

  /**
   * Rewrite each agent's `my-tasks.md`, a few-line view of its open cards, so no agent
   * has to read tasks.json (hundreds of KB) to find its own work. The Boss's view lists
   * every open card on the floor. Cheap to call often: it does nothing until tasks.json
   * changes, and only writes a file whose content changed.
   */
  refreshTaskViews(force = false): void {
    const root = this.root();
    if (!root) return;
    let mtime = 0;
    try { mtime = statSync(join(root, 'tasks.json')).mtimeMs; } catch { return; }
    if (!force && mtime === this.taskViewsMtime) return;
    this.taskViewsMtime = mtime;
    const tasks = this.ledgerTasks();
    const reg = this.registry();
    const judged = judgedFindingIds(root);
    for (const [id, a] of Object.entries(reg.agents)) {
      const dir = this.agentDir(id);
      if (!existsSync(dir)) continue;
      this.logCardSwitch(id, tasks);
      const body = renderTaskView({ tasks, agentId: id, isBoss: !!a.isGod, tasksPath: join(root, 'tasks.json'), judged });
      const path = join(dir, 'my-tasks.md');
      try {
        if (existsSync(path) && readFileSync(path, 'utf8') === body) continue;
        writeFileSync(path, body, 'utf8');
      } catch { /* best-effort; the next change retries */ }
    }
  }

  // — messaging —

  /** Log once when a card becomes doing (started) after the session began, differing from the session card; the model stays until the next session re-picks (card 2273). */
  private logCardSwitch(agentId: string, tasks: ReadonlyArray<Partial<HiveTask>>): void {
    const session = this.sessionCardIds.get(agentId);
    if (!session) return;
    const baseline = this.sessionBaselineDoing.get(agentId);
    if (baseline) {
      for (const id of baseline) {
        if (!tasks.some((t) => t.assignee === agentId && t.status === 'doing' && t.id === id)) baseline.delete(id);
      }
    }
    const seq = this.sessionSeq.get(agentId) ?? 0;
    for (const doing of tasks) {
      if (doing.assignee !== agentId || doing.status !== 'doing' || !doing.id || doing.id === session) continue;
      if (baseline?.has(doing.id)) continue;
      const key = `${agentId}:${seq}:${session}:${doing.id}`;
      if (this.switchLogged.has(key)) continue;
      this.switchLogged.add(key);
      this.appendLog({ kind: 'session-card-switch', agentId, from: session, to: doing.id });
    }
  }

  /** Normalize a partial message into a full HiveMessage. */
  private normalize(partial: Partial<HiveMessage>, from: string): HiveMessage {
    const act = (partial.act ?? 'inform') as MessageAct;
    const bossDecisionQ = partial.needsBossDecision && typeof partial.needsBossDecision === 'object'
      && typeof partial.needsBossDecision.q === 'string'
      ? partial.needsBossDecision.q.trim()
      : '';
    return {
      id: partial.id ?? `${stamp()}-${shortRand()}`,
      conversation: partial.conversation ?? `conv-${shortRand()}`,
      in_reply_to: partial.in_reply_to ?? null,
      from: partial.from ?? from,
      to: partial.to ?? 'god',
      act,
      subject: partial.subject ?? '',
      body: partial.body ?? '',
      hops: typeof partial.hops === 'number' ? partial.hops : 0,
      requires_reply: partial.requires_reply ?? ['request', 'query', 'propose'].includes(act),
      needs_human: partial.needs_human ?? false,
      created_at: partial.created_at ?? new Date().toISOString(),
      ...(typeof partial.cardId === 'string' && partial.cardId.trim() ? { cardId: partial.cardId.trim() } : {}),
      ...(typeof partial.proposalFile === 'string' && partial.proposalFile.trim() ? { proposalFile: partial.proposalFile.trim() } : {}),
      ...(partial.includeDormant === true ? { includeDormant: true } : {}),
      ...(partial.action_required === true ? { action_required: true } : {}),
      ...(typeof partial.rework === 'string' && partial.rework.trim() ? { rework: partial.rework.trim() } : {}),
      ...(partial.escalate !== undefined ? { escalate: partial.escalate } : {}),
      ...(partial.wake === true && from === 'harness' ? { wake: true } : {}),
      ...(partial.digest === true && !Object.prototype.hasOwnProperty.call(this.registry().agents ?? {}, from) ? { digest: true } : {}),
      ...(partial.progress === true && act === 'inform' ? { progress: true } : {}),
      ...(partial.partial === true && act === 'done' ? { partial: true } : {}),
      ...(bossDecisionQ && act === 'done' ? { needsBossDecision: { q: bossDecisionQ } } : {})
    };
  }

  /** Atomically deliver a message into a recipient agent's inbox.
   *  Returns false when the recipient has no inbox, so the caller can bounce and
   *  log the drop rather than let the message vanish. */
  private deliver(msg: HiveMessage, toId: string): boolean {
    const inbox = join(this.agentDir(toId), 'inbox');
    if (!existsSync(inbox)) return false; // unknown recipient — the caller reports it
    if (this.isClosingActive() && isShutdownOrder(msg) && msg.closingGeneration === undefined) {
      msg.closingGeneration = this.getClosingGeneration();
    }
    // Lime's-zone rendering beside the UTC field: agents quote this instead of converting.
    const created_local = typeof msg.created_at === 'string' && msg.created_at ? agentStamp(msg.created_at) : undefined;
    this.atomicWriteJson(join(inbox, `${msg.id}.json`), created_local ? { ...msg, created_local } : msg);
    return true;
  }

  /** Inject a message directly (used by the orchestrator / UI / tests). */
  send(partial: Partial<HiveMessage>, from = 'system'): HiveMessage {
    const msg = this.normalize(partial, from);
    if (this.isWorkMailToCardWorker(msg)) {
      // Card 2478: work reaches a worker only as a card, so Camp code cannot mail it either.
      this.appendLog({ kind: 'work-mail-refused', from: msg.from, to: msg.to, act: msg.act, subject: oneLine(msg.subject, 160) });
      console.error(`[hive] ${workMailRefusal(msg.to)} (refused ${msg.act} from ${msg.from}: ${oneLine(msg.subject, 160)})`);
      // Tell the sender, as the outbox path does; a sender with no inbox (harness, breaker) just stays in the log.
      try {
        this.deliver(this.normalize({
          to: msg.from,
          act: 'inform',
          subject: `message to ${msg.to} refused: ${oneLine(msg.subject, 100)}`,
          body: workMailRefusal(msg.to),
          requires_reply: false
        }, 'harness'), msg.from);
      } catch { /* best-effort bounce */ }
      return msg;
    }
    this.routeMessage(msg);
    this.commit(`hive: msg ${msg.from}→${msg.to} (${msg.act})`);
    return msg;
  }

  /** A request, query or propose to a card worker (or a broadcast), with no rework: work that must go on a card. */
  private isWorkMailToCardWorker(msg: HiveMessage): boolean {
    // A closing-time shutdown order is floor control, not card work: it still reaches every session.
    if (!asksForWork(msg.act, msg.rework) || isShutdownOrder(msg)) return false;
    if (msg.to === 'broadcast') return true;
    if (isBossMailAlias(msg.to) || isSpawnWorkerId(msg.to)) return false;
    const agent = this.registry().agents[msg.to];
    return !!agent && !agent.isGod && !agent.isAssistant;
  }

  private routeMessage(msg: HiveMessage, meta?: { doneAlreadyReported?: boolean }): void {
    if (msg.hops > HOP_CAP) {
      // loop guard — drop a runaway message rather than let agents ping-pong.
      // There's no human queue to fall back on; the god agent owns conflicts.
      this.appendLog({ kind: 'drop', reason: 'hop-cap', from: msg.from, to: msg.to, id: msg.id });
      this.writeSendReceipt(msg, [], 'hop-cap');
      return;
    }
    const reg = this.registry();
    const godId = reg.godId ?? 'god';
    // The hive has no separate human-approval queue — approvals are native to
    // each agent's Claude Code session (and approvable remotely). A message aimed
    // at "human" is handled by the god/orchestrator, the human's proxy here.
    // "harness" is the orchestrator's name in dispatches; worker mail to it (a rebuild reply) is the Boss's mail.
    const resolveTo = (to: string): string => (isBossMailAlias(to) ? godId : to);
    const live = this.liveAgentSource?.();
    const targets = msg.to === 'broadcast'
      // Fan-out reaches agents with a live session only, plus dormant ones when the
      // message opts in. Hookless providers are NOT skipped: the per-target path
      // below serves them a terminal work order. See selectBroadcastTargets.
      ? selectBroadcastTargets(reg.agents, msg.from, live ? new Set(live) : null, msg.includeDormant === true)
      // Never deliver to self — guards a god → "human" message looping back to god.
      : [resolveTo(msg.to)].filter((t) => t !== msg.from);
    // Targets that actually took delivery. The log below reports these instead of
    // intent, so a bounced or dropped message can never read as delivered.
    const delivered: string[] = [];
    let digested = false;
    let refusalReason = msg.to === 'broadcast' && !targets.length ? 'broadcast has no eligible recipients' : undefined;
    for (const t of targets) {
      // The send-only prep assistant must never be a delivery target: it doesn't
      // drain an inbox, so direct mail to it would rot unread (observed live: a
      // task brief plus the follow-up reprimand about the unread inbox, both
      // unread for hours). Bounce such mail to god instead, so the sender's intent
      // surfaces immediately and nothing is silently lost.
      if (reg.agents[t]?.isAssistant) {
        refusalReason = `recipient "${t}" is the send-only prep assistant; message was bounced to Boss`;
        this.deliver({
          ...msg,
          to: godId,
          subject: `[bounced — "${t}" is the send-only prep assistant; route work to a real agent] ${msg.subject}`
        }, godId);
        continue;
      }
      // A provider without safe-idle lifecycle state (a hookless custom command)
      // would let direct mail rot unread. Claude and bridged Antigravity/Codex
      // receive directly into inbox/ for guarded renderer delivery. Otherwise try
      // a terminal work-order handoff to its REPL (#53);
      // if the renderer is unavailable, bounce to god to relay. God is exempt
      // (the bounce target).
      if (t !== godId && !canReceiveInbox(reg.agents[t]?.provider)) {
        if (!this.emitTerminalHandoff(msg, t)) {
          refusalReason = `terminal handoff to "${t}" failed; message was bounced to Boss`;
          this.deliver({
            ...msg,
            to: godId,
            subject: `[undeliverable — "${t}" runs ${reg.agents[t]?.provider ?? 'a hookless CLI'} and the terminal handoff failed (renderer unavailable); relay this to it] ${msg.subject}`
          }, godId);
        } else delivered.push(t);
        continue;
      }
      // 1d — proxy-tier providers (qwen) CAN receive inbox, but only via a
      // SYNTHESIZED Stop, which just advances the cursor — the sidecar observes the
      // CLI's stream and can't inject a drain reason back into its turn. So the real
      // mail rides the terminal work-order path verbatim, exactly like a hookless
      // provider; the synthesized Stop→drain keeps the cursor in step.
      const proxyDesc = bridgeOf(reg.agents[t]?.provider);
      if (t !== godId && proxyDesc?.kind === 'proxy' && proxyDesc.inboxDelivery === 'terminal') {
        if (!this.emitTerminalHandoff(msg, t)) {
          refusalReason = `terminal handoff to "${t}" failed; message was bounced to Boss`;
          this.deliver({
            ...msg,
            to: godId,
            subject: `[undeliverable — "${t}" runs ${reg.agents[t]?.provider ?? 'a proxy-tier CLI'} and the terminal handoff failed (renderer unavailable); relay this to it] ${msg.subject}`
          }, godId);
        } else delivered.push(t);
        continue;
      }
      if (t === godId && existsSync(join(this.agentDir(t), 'inbox')) && this.digestForBoss(msg)) {
        this.fileBossDigest(msg, t);
        digested = true;
        delivered.push(t);
        continue;
      }
      if (this.deliver(msg, t)) { delivered.push(t); continue; }
      // No agents/<t>/inbox — an id that isn't on the floor. This was the one
      // delivery failure with neither bounce nor log, so the sender saw a routed
      // message and the mail simply ceased to exist. Record the drop beside the
      // hop-cap one and bounce to god, mirroring the undeliverable bounces above.
      this.appendLog({ kind: 'drop', reason: 'no-inbox', from: msg.from, to: t, id: msg.id });
      refusalReason = `no agent "${t}"`;
      this.tellSenderOfNoInboxDrop(msg, t);
      if (t !== godId) {
        this.deliver({
          ...msg,
          to: godId,
          subject: `[undeliverable — no agent "${t}" on this floor; check the id against the roster] ${msg.subject}`
        }, godId);
      }
    }
    this.appendLog({ kind: 'message', from: msg.from, to: msg.to, act: msg.act, subject: msg.subject, id: msg.id, delivered, ...(msg.cardId ? { cardId: msg.cardId } : {}), ...(digested ? { digest: true } : {}) });
    this.writeSendReceipt(msg, delivered, refusalReason ?? (delivered.length ? undefined : `recipient "${msg.to}" was not delivered; inspect log.jsonl`));
    this.emitMessage(msg, targets);
    // Main-process observer (e.g. the closing-time controller watching for the
    // team's ACKs and the god's COMPLETE). Best-effort, never breaks routing.
    try { this.routedObserver?.(msg, targets, meta); } catch { /* observer error */ }
  }

  /** Card 2396: mail the Boss reads as a digest line rather than wakes for: Camp marked it digest, or a
   *  worker's done lands on a card the harness already closed or whose close waits on the worker's own
   *  paperwork (Camp mailed the worker what is missing). A done asking a question or incomplete still wakes. */
  private digestForBoss(msg: HiveMessage): boolean {
    if (msg.digest === true) return true;
    if (msg.act !== 'done' || msg.needsBossDecision || msg.partial || !msg.cardId) return false;
    try {
      const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === msg.cardId);
      if (!card) return false;
      if (card.status === 'done') return true;
      if (!mergesOf({ ...card }).length) return false;
      const verdict = this.closeVerdictOf(card);
      return !verdict.close && verdict.who === 'worker';
    } catch { return false; }
  }

  /** File a digest message for the Boss: the full message in inbox/.done, one line in the digest file. */
  private fileBossDigest(msg: HiveMessage, godId: string): void {
    const doneDir = join(this.agentDir(godId), 'inbox', '.done');
    mkdirSync(doneDir, { recursive: true });
    const created_local = typeof msg.created_at === 'string' && msg.created_at ? agentStamp(msg.created_at) : undefined;
    this.atomicWriteJson(join(doneDir, `${msg.id}.json`), { ...msg, digest: true, ...(created_local ? { created_local } : {}) });
    const body = oneLine(msg.body ?? '', BOSS_DIGEST_BODY_CHARS);
    const line = `${created_local ? `${created_local} ` : ''}${msg.from}: ${msg.subject}${body ? ` (${body})` : ''}`;
    try { appendFileSync(join(this.agentDir(godId), BOSS_DIGEST_FILE), `${JSON.stringify({ id: msg.id, line })}\n`, 'utf8'); } catch { /* the full message is filed */ }
  }

  private removeDigestLines(file: string, shown: readonly string[]): string[] {
    if (!shown.length) return [];
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { return []; }
    const owed = new Map<string, number>();
    for (const l of shown) owed.set(l, (owed.get(l) ?? 0) + 1);
    const keep: string[] = [];
    const taken: string[] = [];
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let line: unknown;
      try { line = (JSON.parse(raw) as { line?: unknown }).line; } catch { continue; }
      const n = typeof line === 'string' ? owed.get(line) ?? 0 : 0;
      if (n > 0 && typeof line === 'string') { owed.set(line, n - 1); taken.push(line); } else keep.push(raw);
    }
    if (!taken.length) return [];
    try {
      if (keep.length) {
        const tmp = `${file}.${process.pid}-${Date.now()}.tmp`;
        writeFileSync(tmp, `${keep.join('\n')}\n`);
        renameSync(tmp, file);
      } else unlinkSync(file);
    } catch { return []; }
    return taken;
  }

  private readDigestLines(file: string): string[] {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { return []; }
    return text.split('\n').flatMap((l) => {
      try { const o = JSON.parse(l) as { line?: unknown }; return typeof o.line === 'string' ? [o.line] : []; } catch { return []; }
    });
  }

  /** The Boss's pending digest lines, oldest first. */
  bossDigest(): string[] {
    return this.readDigestLines(join(this.agentDir(this.registry().godId ?? 'god'), BOSS_DIGEST_FILE));
  }

  /** Removes digest lines once the Boss has seen them and returns what it removed. `shown` is the lines a
   *  delivered nudge typed: only those go, so a line filed after the nudge peeked waits for the next one.
   *  With no `shown`, every pending line is taken. Digest writes all run synchronously in this process. */
  takeBossDigest(shown?: readonly string[]): string[] {
    const file = join(this.agentDir(this.registry().godId ?? 'god'), BOSS_DIGEST_FILE);
    if (shown) return this.removeDigestLines(file, shown);
    const taken = `${file}.${process.pid}-${Date.now()}.taking`;
    try { renameSync(file, taken); } catch { return []; }
    const lines = this.readDigestLines(taken);
    try { unlinkSync(taken); } catch { /* read once; a leftover is never read again */ }
    return lines;
  }

  private writeSendReceipt(msg: HiveMessage, delivered: string[], reason?: string): void {
    if (!msg.id.startsWith('send-') || !msg.from || msg.from === 'harness' || msg.from === 'system') return;
    const dir = join(this.agentDir(msg.from), 'outbox', '.receipts');
    try {
      mkdirSync(dir, { recursive: true });
      const receipt: Record<string, unknown> = {
        id: msg.id,
        outcome: delivered.length ? 'delivered' : reason === 'hop-cap' ? 'dropped' : 'refused',
        to: delivered.length ? delivered.join(',') : msg.to
      };
      if (reason) receipt.reason = reason;
      writeFileSync(join(dir, `${msg.id}.json`), JSON.stringify(receipt), 'utf8');
    } catch { /* receipt failure is visible to hive-send as a timeout */ }
  }

  /** Observer invoked for EVERY routed message with its resolved targets.
   *  Used by main-process features that react to hive traffic (closing time). */
  private routedObserver: ((msg: HiveMessage, targets: string[], meta?: { doneAlreadyReported?: boolean }) => void) | null = null;
  setRoutedObserver(cb: ((msg: HiveMessage, targets: string[], meta?: { doneAlreadyReported?: boolean }) => void) | null): void {
    this.routedObserver = cb;
  }

  /** Observer invoked when a worker's done enters the suite hold before routing. */
  private doneReportedObserver: ((agentId: string) => void) | null = null;
  setDoneReportedObserver(cb: ((agentId: string) => void) | null): void {
    this.doneReportedObserver = cb;
  }

  /** Ids of agents with a live PTY, which broadcast fan-out is limited to. Main
   *  supplies it; unset, the registry `dormant` flag decides who is asleep. */
  private liveAgentSource: (() => string[]) | null = null;
  /** True when a live session has ended its turn: it is waiting, not working on any card. */
  private agentIdleSource: ((agentId: string) => boolean) | null = null;
  /** Main's at-rest check (between turns); unset, a live agent counts as mid-turn. */
  private agentAtRestSource: ((agentId: string) => boolean) | null = null;
  private closingTimeSource: (() => boolean) | null = null;
  private poolWorkerCountSource?: () => number;
  private poolWorkerConfigSource?: (id: string) => { projects: readonly string[]; kinds: readonly string[]; needs?: readonly string[] } | undefined;
  private poolWorkerNeedsSource?: (id: string) => readonly string[] | undefined;
  private closingSessionInfo: { active: boolean; startedAt: number; generation: number } = {
    active: false,
    startedAt: 0,
    generation: 0
  };
  private closingSessionSource: (() => { active: boolean; startedAt: number; generation: number }) | null = null;
  /** Cards whose worker testsReady is being run against the merge base (card 2050), by card id to worker. */
  private redOnBasePending = new Map<string, string>();
  /** Small-lane dones (by file) whose per-card triage is running or finished (card 2195). */
  private smallTriage = new Map<string, 'running' | 'done'>();
  /** Per lead card: the batch's cards that passed triage, which the merge then closes. */
  private smallBatchGreen = new Map<string, string[]>();
  /** The branch head each triage verdict covers: a merge of any other head (a declined merge, later work) has no verdict. */
  private smallBatchHead = new Map<string, string>();
  /** Small dones (by file) whose triage could not finish: the done goes to the Boss and nothing is merged. */
  private smallTriageBlocked = new Map<string, string>();
  /** Card held-done-autoaccept: cardId -> the dones refused while that card's base check ran; the verdict replays or drops them. */
  private heldDones = new Map<string, HeldDone[]>();
  /** Card 2186: the one done held per card for a missing piece (tokens, testsReady, a typechecking worktree), by card id. */
  private pieceHeldDones = new Map<string, PieceHeldDone>();
  private pieceHeldLoaded = false;
  /** Outbox files of dones just replayed from a piece hold: the worker already knows they are held, so a base-check hold mails nothing. */
  private pieceReplayedFiles = new Set<string>();
  /** Card 2182: the done held at "awaits Boss review", by card id; the Boss's reviewPassed at its head replays it. */
  private reviewHeldDones = new Map<string, ReviewHeldDone>();
  private lastAwaitsReview: string | null = null;
  /** Set while a done's merge attempt skipped on an approval hold, so the done still opens its code review. */
  private lastApprovalHeld = false;
  /** Card 2441: set when the last autoFfMergeOnDone took the done into the merge path (its merge review runs or ran). */
  private lastMergeFlowStarted = false;
  /** The card of the done the last autoFfMergeOnDone queued for the Camp suite. */
  private lastPendingCard: string | null = null;
  /** Held done file -> the card marked verifying while it waits at the Camp gate. */
  private readonly campSuiteCards = new Map<string, string>();
  /** Card 2182: cards whose held done was replayed on the Boss's reviewPassed; their merge closes the card. */
  private replayedReviewDones = new Set<string>();
  /** SHA-256 of each review-accepted-<card>.json the harness wrote, by path: a file of that name with other content was hand-written. */
  private readonly replayFileHashes = new Map<string, string>();
  private redOnBaseRuns = new Set<Promise<void>>();
  private redOnBaseDeps: { run: (worktree: string, head: string, cardId?: string) => Promise<RedOnBaseResult | null>; deadlineMs: number } = { run: (w, h, c) => redOnBase(w, h, undefined, c), deadlineMs: RED_ON_BASE_DEADLINE_MS };
  private testsReadyObserver: ((sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>) => void) | null = null;
  private stepObserver: ((sender: string, cardId: string, from: CurrentStep, to: CurrentStep) => void) | null = null;
  /** Card 2228: runs Camp's design review once a design stepDone records it pending. */
  private designReviewObserver: ((cardId: string) => void) | null = null;
  private restartAgentHook: Parameters<HiveManager['setRestartAgentHook']>[0] = null;
  private interruptAgentHook: ((sender: string, body: Record<string, unknown>) => Promise<InterruptResult>) | null = null;
  private freezeInterruptHook: ((order: FreezeOrder) => void) | null = null;
  private restartCampHook: Parameters<HiveManager['setRestartCampHook']>[0] = null;
  private bossPushHook: ((request: BossPushRequest) => BossPushResult) | null = null;
  private archiveAgentGuard: ((id: string) => string | null) | null = null;
  private freshStartHook: ((agentId: string, cardId: string, repick?: boolean) => void) | null = null;
  private cardPatchGate: ((sender: string, cardId: string, patch: Record<string, unknown>, ledger: readonly unknown[]) => string | null) | null = null;
  /** Called when a card is delivered to an agent whose session is live and idle: main ends it through the handoff path and starts a fresh one. */
  /** Main's restart of a hung agent; called with the authenticated sender after the Boss-only checks pass. */
  setRestartAgentHook(cb: ((sender: string, body: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; warnings?: string[] }> | { ok: boolean; error?: string }) | null): void {
    this.restartAgentHook = cb;
  }
  /** Main's Boss interrupt of an agent; called with the authenticated sender after the Boss-only checks pass. */
  setInterruptAgentHook(cb: ((sender: string, body: Record<string, unknown>) => Promise<InterruptResult>) | null): void {
    this.interruptAgentHook = cb;
  }
  /** Main interrupts the assignee of a doing card that a Boss or Lime edit froze (freezeOrder). */
  setFreezeInterruptHook(cb: ((order: FreezeOrder) => void) | null): void {
    this.freezeInterruptHook = cb;
  }
  /** Main's brokered Boss push (card 2506): checks the owner and pushes with Camp's own credentials. */
  setBossPushHook(cb: ((request: BossPushRequest) => BossPushResult) | null): void {
    this.bossPushHook = cb;
  }
  setRestartCampHook(cb: ((sender: string, request: CampRestartRequest) => RestartResult | Promise<RestartResult>) | null): void {
    this.restartCampHook = cb;
  }
  /** Main's veto on a Boss archive request: a reason string refuses it (e.g. a live session). */
  setArchiveAgentGuard(cb: ((id: string) => string | null) | null): void {
    this.archiveAgentGuard = cb;
  }
  private clearPinHook: ((sender: string, request: ClearPinRequest) => ClearPinResult) | null = null;
  /** Main's handler for a Boss clear-pin request; runs through the same path as /api/clear-pin. */
  setClearPinHook(cb: ((sender: string, request: ClearPinRequest) => ClearPinResult) | null): void {
    this.clearPinHook = cb;
  }
  private creditsCardHook: ((sender: string, request: NormalizedCreditsCardRunRequest, onStarted: () => void) => Promise<CreditsCardRunResult>) | null = null;
  /** Main's handler for a Boss run-credits-card request. */
  setCreditsCardHook(cb: ((sender: string, request: NormalizedCreditsCardRunRequest, onStarted: () => void) => Promise<CreditsCardRunResult>) | null): void {
    this.creditsCardHook = cb;
  }
  private capturePageHook: ((request: CapturePageRequest) => Promise<CaptureResult>) | null = null;
  /** Main's in-process page capture (pageCapture.ts) for a capture-page act from any agent. */
  setCapturePageHook(cb: ((request: CapturePageRequest) => Promise<CaptureResult>) | null): void {
    this.capturePageHook = cb;
  }
  setFreshStartHook(cb: ((agentId: string, cardId: string, repick?: boolean) => void) | null): void {
    this.freshStartHook = cb;
  }
  setAgentIdleSource(cb: ((agentId: string) => boolean) | null): void {
    this.agentIdleSource = cb;
  }

  setLiveAgentSource(cb: (() => string[]) | null): void {
    this.liveAgentSource = cb;
  }
  setAgentAtRestSource(cb: ((agentId: string) => boolean) | null): void {
    this.agentAtRestSource = cb;
  }

  /** Main's ClosingTimeController.isActive, which outbox card edits are checked against. */
  private modelTiersSource: (() => ModelTiers) | null = null;
  /** The camp tier lists (config.json modelTiers), for the walk agent-config reports. */
  setModelTiersSource(cb: (() => ModelTiers) | null): void {
    this.modelTiersSource = cb;
  }

  private currentEntrySource: ((agentId: string) => AgentModelEntry | undefined) | null = null;
  /** The engine an agent's session runs on now, which an escalation steps up from. */
  setCurrentEntrySource(cb: ((agentId: string) => AgentModelEntry | undefined) | null): void {
    this.currentEntrySource = cb;
  }

  /** Where escalating a card of `assignee` moves it: one tier above its current engine. */
  private escalationTargetFor(assignee: unknown): EscalationTarget | undefined {
    const tiers = this.modelTiersSource?.();
    if (!tiers) return undefined;
    return escalationTarget(tiers, typeof assignee === 'string' ? this.currentEntrySource?.(assignee) : undefined);
  }

  setClosingTimeSource(cb: (() => boolean) | null): void {
    this.closingTimeSource = cb;
  }

  /** The cards a headless SDK wake of this agent is running on, lead first; [] when none runs (card 1899). */
  setWakeCardsOf(cards: (agentId: string, atMs: number) => readonly string[]): void {
    this.wakeCardsOf = cards;
  }

  private wakeCardsOf?: (agentId: string, atMs: number) => readonly string[];

  setPoolOwnerSettled(check: (id: string) => true | string): void {
    this.poolOwnerSettled = check;
  }

  setOwnerQuotaBlocked(check: (id: string) => boolean): void {
    this.ownerQuotaBlocked = check;
  }

  setAgentOff(check: (id: string) => boolean): void {
    this.agentOff = check;
  }

  setPoolWorkerUnavailableSource(cb: ((id: string) => boolean) | null): void {
    this.poolWorkerUnavailableSource = cb ?? undefined;
  }

  /** Pool-owner fencing: `paused` is true while Lime merely pauses or halts the agent (its card is
   *  kept); `fence` stops the agent's live session so a re-queued card has no stale owner. */
  setPoolOwnerFence(source: { paused: (id: string) => boolean; fence: (id: string) => void } | null): void {
    this.poolOwnerPaused = source?.paused;
    this.poolOwnerFence = source?.fence;
  }

  /** Configured worker capabilities for pool refusals and fallback assignment. */
  setPoolWorkerConfigSource(cb: (id: string) => { projects: readonly string[]; kinds: readonly string[]; needs?: readonly string[] } | undefined): void {
    this.poolWorkerConfigSource = cb;
  }

  setPoolWorkerNeedsSource(cb: (id: string) => readonly string[] | undefined): void {
    this.poolWorkerNeedsSource = cb;
  }

  setPoolWorkerCountSource(count: () => number): void {
    this.poolWorkerCountSource = count;
  }

  /** True while the harness itself is restarting `id` on its card (rework, checkpoint, model switch): not a reason to re-queue a doing card. */
  setPoolOwnerRestartSource(cb: ((id: string) => boolean) | null): void {
    this.poolOwnerRestarting = cb ?? undefined;
  }

  onPoolLedgerChange(schedule: () => void): void {
    this.poolLedgerChanged = schedule;
  }

  private poolOwnerSettled?: (id: string) => true | string;
  private ownerQuotaBlocked?: (id: string) => boolean;
  private agentOff?: (id: string) => boolean;
  private poolWorkerUnavailableSource?: (id: string) => boolean;
  private poolLedgerChanged?: () => void;
  private poolOwnerPaused?: (id: string) => boolean;
  private poolOwnerRestarting?: (id: string) => boolean;
  private poolOwnerFence?: (id: string) => void;

  private isAgentUnavailable(agentId: string): boolean {
    if (!agentId) return false;
    const agent = this.registry().agents[agentId];
    if (agent?.onHold === true || agent?.archived === true) return true;
    return this.poolWorkerUnavailableSource?.(agentId) === true;
  }

  /** Unavailable (held, archived, pool-unavailable) or switched off by Lime. */
  private isAgentUnavailableOrOff(agentId: string): boolean {
    return this.isAgentUnavailable(agentId) || this.agentOff?.(agentId) === true;
  }

  /** The harness is restarting `agentId` on its own card and the agent is not held or archived: its card stays put. */
  private isPoolOwnerRestarting(agentId: string): boolean {
    const agent = this.registry().agents[agentId];
    return this.poolOwnerRestarting?.(agentId) === true && agent?.onHold !== true && agent?.archived !== true;
  }

  /** A card that needs a chosen worker stays put; any other pool card is off its worker when that worker is busy or unavailable. */
  private isPoolCardOffItsWorker(card: HiveTask, ledger: HiveTask[]): boolean {
    if (needsChosenWorker(card as PoolCard)) return false;
    const assignee = card.assignee ?? '';
    if (card.sendBacks && this.hasStartedOnSendBack(card)) return false;
    return this.isPoolAssigneeNotFree(assignee, card.id, ledger);
  }

  /** The worker is mid-rework on a sent-back card (card 3105): it has a live session, or its branch moved past the
   *  head that was sent back. A re-queue would clear the assignee and refuse its done as "not your card". */
  private hasStartedOnSendBack(card: HiveTask): boolean {
    if (this.isLive(card.assignee ?? '') && !workerHasBusyCards(card.assignee ?? '', this.readLedger() as HiveTask[] ?? [], card.id)) return true;
    const sent = card.sentBackHead?.head;
    const head = sent ? this.cardWorkHead(card) : undefined;
    return !!head && head !== sent;
  }

  private isPoolAssigneeNotFree(agentId: string, cardId: string, ledger: HiveTask[]): boolean {
    return (this.isLive(agentId) && workerHasBusyCards(agentId, ledger, cardId)) || this.isAgentUnavailable(agentId);
  }

  private requeuePoolCard(cardId: string, note: string, extra: Partial<HiveTask> = {}): boolean {
    const ledger = this.readLedger();
    if (!ledger) return false;
    const tasks = ledger as HiveTask[];
    const idx = tasks.findIndex((t) => t?.id === cardId);
    if (idx < 0) return false;
    const before = tasks[idx];
    if (before.assignment !== 'pool' || before.status === 'done') return false;
    const baseNotes = (extra as { notes?: unknown }).notes !== undefined ? (extra as { notes?: unknown }).notes : (before as { notes?: unknown }).notes;
    const notes = note ? (joinNote(baseNotes, note) ?? baseNotes) : (baseNotes ?? '');
    const nextCard = {
      ...before,
      ...extra,
      status: 'todo',
      assignee: '',
      claimId: undefined,
      claimedAt: undefined,
      claimStartedAt: undefined,
      heldAnswer: undefined,
      // A passed review no longer holds once the card re-queues, and it makes poolWorkError ask for manual assignment (card 3965).
      reviewPassed: undefined,
      // A re-queued card is ordinary work again: a review wait left on it pins it in the Review column.
      review: undefined,
      ...(notes ? { notes } : {})
    } as HiveTask;
    const next = tasks.slice();
    next[idx] = nextCard;
    return this.writeTasks(next);
  }

  /** An available worker with the required capabilities and no work already assigned. */
  private fallbackWorkerFor(card: HiveTask, ledger: HiveTask[]): string | undefined {
    const needs = poolNeeds(card);
    const kinds = cardSteps(card as never).map((s) => s.kind ?? (typeof card.kind === 'string' ? card.kind : 'code'));
    return [...this.knownPoolWorkers()].sort().find((id) => {
      if (id === card.assignee || this.isAgentUnavailableOrOff(id)) return false;
      const cfg = this.poolWorkerConfigSource?.(id);
      if (!cfg || !cfg.projects.includes(card.project as string) || !kinds.every((k) => cfg.kinds.includes(k))) return false;
      return needs.every((need) => cfg.needs?.includes(need)) && !this.busyCardOf(id, card.id, ledger)
        && !ledger.some((c) => c?.status === 'todo' && c.assignee === id && c.id !== card.id);
    });
  }

  /** Re-queue pool cards whose assignee is unavailable (doing cards of onHold/quota-held/paused
   *  owners, keeping branch; heldAnswer or todo pool cards of busy or unavailable assignees). A card whose done
   *  awaits the Boss (a merged done awaiting its close included) stays on its assignee (card 2428). */
  reclaimUnavailablePoolCards(): string[] {
    this.requeueReviewCards();
    const ledger = this.readLedger();
    if (!ledger) return [];
    const tasks = ledger as HiveTask[];
    const reg = this.registry();
    const released: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const fenced = new Set<string>();
    const reassigned: Array<{ id: string; to: string }> = [];
    const next = tasks.slice();
    for (let i = 0; i < next.length; i++) {
      const t = next[i];
      if (!t || t.assignment !== 'pool' || !t.assignee || t.status === 'done' || isBacklogged(t) || doneAwaitsBoss(t)) continue;
      if (reg.agents[t.assignee]?.isGod) continue;
      let note = '';
      let source = '';
      if (t.status === 'todo' && !t.heldAnswer && needsChosenWorker(t as PoolCard) && this.isAgentUnavailable(t.assignee)
        && !isBlockedByDeps(t as TaskLike, tasks as TaskLike[])) {
        const fallback = this.fallbackWorkerFor(t, next as HiveTask[]);
        if (fallback) {
          const line = `reassigned: ${t.assignee} unavailable, role card kept off the pool; ${fallback} takes it`;
          const prior = typeof (t as { notes?: unknown }).notes === 'string' ? ((t as { notes?: string }).notes ?? '') : '';
          next[i] = { ...t, assignee: fallback, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, notes: prior ? `${prior}\n${line}` : line } as HiveTask;
          logs.push({ kind: 'pool-reassign', id: t.id, from: t.assignee, to: fallback });
          reassigned.push({ id: t.id, to: fallback });
        }
        continue;
      }
      if (t.status === 'doing' && this.isAgentUnavailable(t.assignee)) {
        if (this.isPoolOwnerRestarting(t.assignee)) continue;
        // A live owner keeps working on the card unless it is stopped here: Lime merely pausing it
        // keeps the card, and without a fence the old session would race the next claimer.
        if (this.isLive(t.assignee)) {
          if (this.poolOwnerPaused?.(t.assignee) || !this.poolOwnerFence) continue;
          fenced.add(t.assignee);
        }
        note = `re-queued to pool: ${t.assignee} unavailable while doing`;
        source = 'owner-unavailable';
      } else if ((t.heldAnswer || t.status === 'todo') && !isBlockedByDeps(t as TaskLike, tasks as TaskLike[]) && this.isPoolCardOffItsWorker(t, tasks)) {
        if (t.heldAnswer) {
          const latest = Array.isArray(t.humanQA)
            ? [...t.humanQA].reverse().find((item) => item && typeof item === 'object' && (item as { a?: unknown }).a && !(item as { dismissedAt?: unknown }).dismissedAt) as { q?: string; a?: string } | undefined
            : undefined;
          const qaPart = latest ? `: Q: ${oneLine(latest.q, 300)} | A: ${oneLine(latest.a, 800)}` : '';
          note = `Held answer re-queued to pool (${t.assignee} not free)${qaPart}`;
          source = 'held-answer';
        } else {
          note = `re-queued to pool: ${t.assignee} not free`;
          source = 'todo-unavailable';
        }
      } else {
        continue;
      }
      const notes = joinNote((t as { notes?: unknown }).notes, note) ?? (t as { notes?: unknown }).notes;
      next[i] = {
        ...t,
        status: 'todo',
        assignee: '',
        claimId: undefined,
        claimedAt: undefined,
        claimStartedAt: undefined,
        heldAnswer: undefined,
        reviewPassed: undefined,
        notes
      } as HiveTask;
      released.push(t.id);
      logs.push({ kind: 'pool-requeue', id: t.id, from: t.assignee, source });
    }
    if (!released.length && !reassigned.length) return [];
    if (!this.writeTasks(next)) return [];
    for (const entry of logs) this.appendLog(entry);
    for (const { id, to } of reassigned) this.startFreshIfFree(to, id);
    for (const id of fenced) {
      try { this.poolOwnerFence?.(id); } catch { /* the card is already released; the old owner's patch is refused as not its card */ }
      this.appendLog({ kind: 'pool-owner-fenced', id });
    }
    return released;
  }

  private knownPoolWorkers(): Set<string> {
    const reg = this.registry();
    return new Set(Object.entries(reg.agents)
      .filter(([id, agent]) => id !== reg.godId && !agent.isGod && !agent.isAssistant)
      .map(([id]) => id));
  }

  setClosingSessionSource(cb: (() => { active: boolean; startedAt: number; generation: number }) | null): void {
    this.closingSessionSource = cb;
  }

  setClosingSessionInfo(info: Partial<{ active: boolean; startedAt: number; generation: number }>): void {
    this.closingSessionInfo = { ...this.closingSessionInfo, ...info };
  }

  isClosingActive(): boolean {
    if (this.closingTimeSource) {
      try { return !!this.closingTimeSource(); } catch { return false; }
    }
    if (this.closingSessionSource) {
      try { return !!this.closingSessionSource().active; } catch { return false; }
    }
    return this.closingSessionInfo.active;
  }

  getClosingSessionStartedAt(): number {
    if (this.closingSessionSource) {
      try { return this.closingSessionSource().startedAt; } catch { return 0; }
    }
    return this.closingSessionInfo.startedAt;
  }

  getClosingGeneration(): number {
    if (this.closingSessionSource) {
      try { return this.closingSessionSource().generation; } catch { return 0; }
    }
    return this.closingSessionInfo.generation;
  }

  /** A worker's card patch, checked against the pre-edit ledger: a refusal reason, or
   *  null to apply it. Main refuses a card the worker's session was not started for. */
  /** Called after a worker's testsReady lands on its card. */
  setTestsReadyObserver(cb: ((sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>) => void) | null): void {
    this.testsReadyObserver = cb;
  }

  /** Called after a design stepDone queues a design review (card 2228). */
  setDesignReviewObserver(cb: ((cardId: string) => void) | null): void {
    this.designReviewObserver = cb;
  }

  /** Card 2228: a blocking design review sends the step back the way a merge-review send-back does. */
  sendDesignBack(cardId: string, worker: string, subject: string, body: string): { ok: boolean; reason?: string } {
    const out = this.applyRework('harness', { id: 'design-review', from: 'harness', to: worker, act: 'request', subject, body, rework: cardId, escalate: false, designRound: true, timestamp: new Date().toISOString() } as unknown as HiveMessage);
    return { ok: out.ok, ...(out.reason ? { reason: out.reason } : {}) };
  }

  /** Called after a stepDone moves a card to its next step. */
  setStepObserver(cb: ((sender: string, cardId: string, from: CurrentStep, to: CurrentStep) => void) | null): void {
    this.stepObserver = cb;
  }

  /** Called after any sender's card patch lands, the Boss's included (the card patch gate sees only non-Boss patches). */
  private cardPatchedObserver: ((sender: string, cardId: string) => void) | null = null;
  setCardPatchedObserver(cb: ((sender: string, cardId: string) => void) | null): void {
    this.cardPatchedObserver = cb;
  }

  /** Record the checkpoint on the card as done, note the outcome and hand a blocked card back to its assignee as todo. The "implement now" mail is sendCheckpointMail's, sent once the fresh session exists. */
  settleTestsCheckpoint(cardId: string, note: string): void {
    const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
    if (!card) return;
    const now = new Date().toISOString();
    this.patchTask(cardId, {
      ...(card.status === 'blocked' ? { status: 'todo' as const } : {}),
      testsCheckpoint: { state: 'done', askedAt: now, resolvedAt: now },
      notes: joinNote((card as { notes?: unknown }).notes, note) ?? (card as { notes?: unknown }).notes,
      updatedAt: now
    } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'tests-checkpoint-settled', id: cardId });
  }

  /** Tell the card's assignee to implement, after the restart so only the fresh session reads it. */
  sendCheckpointMail(cardId: string): void {
    const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
    if (!card?.assignee) return;
    this.send({ to: card.assignee, act: 'inform', subject: `CHECKPOINT passed on ${cardId}: implement now`, body: `Checkpoint: failing tests committed; you are in the fresh session.\nYour handoff note holds the context. The failing tests are on ${card.testsReady?.branch ?? 'your branch'} @ ${card.testsReady?.head?.slice(0, 8) ?? '?'}. Implement ${cardId} now; set it doing first.` }, 'harness');
  }

  setCardPatchGate(cb: ((sender: string, cardId: string, patch: Record<string, unknown>, ledger: readonly unknown[]) => string | null) | null): void {
    this.cardPatchGate = cb;
  }

  private ffMergeDeps?: HarnessFfMergeDeps;
  setFfMergeDeps(deps?: HarnessFfMergeDeps): void {
    this.ffMergeDeps = deps ? { ...deps, land: deps.land ?? this.ffLandDeps() } : deps;
  }

  private mergeReviewer?: MergeReviewer;
  setMergeReviewer(reviewer?: MergeReviewer): void {
    this.mergeReviewer = reviewer;
  }

  private agentBalancerAdapter: {
    readAgents?: () => Record<string, AgentBalancerState>;
    apply: (patches: AgentBalancerPatch[]) => { ok: boolean; reason?: string };
  } | null = null;

  /** Wire the main-process balancer store (RosterStore + config.json for the Boss +
   *  renderer IPC sync). When unset (unit tests), HiveManager falls back to
   *  RosterStore(getHome) + registry.json directly. */
  setAgentBalancerAdapter(
    adapter: {
      readAgents?: () => Record<string, AgentBalancerState>;
      apply: (patches: AgentBalancerPatch[]) => { ok: boolean; reason?: string };
    } | null
  ): void {
    this.agentBalancerAdapter = adapter;
  }

  /** Tell the renderer a message was routed, with its resolved recipients, so
   *  the floor can fly an envelope from the sender to each one. Best-effort. */
  private emitMessage(msg: HiveMessage, targets: string[]): void {
    this.emit?.('hive:message', {
      id: msg.id,
      from: msg.from,
      to: msg.to,
      act: msg.act,
      subject: msg.subject,
      targets,
      // Coral-tints the floor envelope for a message the agent flagged for the
      // human (now routed to the god proxy). Cosmetic only — no queue behind it.
      needsHuman: msg.to === 'human'
    });
  }

  /** Non-Claude providers cannot drain hive inbox; hand direct mail to the
   *  renderer so it can queue a terminal work order for the target PTY. */
  private emitTerminalHandoff(msg: HiveMessage, targetId: string): boolean {
    const delivered = this.emit?.('hive:terminalHandoff', {
      id: msg.id,
      from: msg.from,
      to: targetId,
      act: msg.act,
      subject: msg.subject,
      body: msg.body,
      requiresReply: msg.requires_reply,
      createdAt: msg.created_at
    }) === true;
    this.appendLog({
      kind: 'terminal-handoff',
      from: msg.from,
      to: targetId,
      act: msg.act,
      subject: msg.subject,
      id: msg.id,
      delivered
    });
    return delivered;
  }

  // — router: drain outboxes → inboxes —

  /** Poll-based router. Cheap and robust vs fs.watch quirks on macOS. */
  startRouter(intervalMs = 1500): void {
    if (this.routerTimer || !this.enabled()) return;
    try { this.autoUnblockDependents(); } catch { /* best-effort at startup */ }
    try { this.flushDeferredAsks(); } catch { /* asks a quit left behind */ }
    try { this.resumeApprovedRebaseTimers(); } catch { /* best-effort at startup */ }
    this.routerTimer = setInterval(() => {
      try { this.routeOnce(); } catch { /* keep the loop alive */ }
      try { this.observeMemoryFiles(); } catch { /* best-effort backstop */ }
    }, intervalMs);
  }
  private memoryObservedAt = 0;
  /** Backstop for card 2196: every few seconds compare each agent's memory.md to its last-good copy
   *  and restore the copy when the file was wiped (memoryGuard.observeMemory). */
  private observeMemoryFiles(now = Date.now()): void {
    if (now - this.memoryObservedAt < MEMORY_OBSERVE_MS) return;
    this.memoryObservedAt = now;
    for (const id of Object.keys(this.registry().agents)) {
      // Per agent: one agent's unreadable folder must not skip the agents after it.
      try {
        const shrunk = observeMemory(this.agentDir(id), now);
        if (shrunk) this.appendLog({ kind: 'memory-shrunk', agentId: id, from: shrunk.from, to: shrunk.to, restored: true });
        this.memoryObserveFailed.delete(id);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        if (this.memoryObserveFailed.get(id) === error) continue;
        this.memoryObserveFailed.set(id, error);
        this.appendLog({ kind: 'memory-observe-failed', agentId: id, error });
      }
    }
  }
  /** Agent id -> the last observeMemoryFiles error logged for it, so a lasting fault is logged once. */
  private memoryObserveFailed = new Map<string, string>();
  stopRouter(): void {
    if (this.routerTimer) { clearInterval(this.routerTimer); this.routerTimer = null; }
    for (const timer of this.rebaseTimers.values()) clearTimeout(timer);
    this.rebaseTimers.clear();
  }

  /** While routeOnce drains outboxes, card edits apply to this in-memory ledger and
   *  tasks.json is written once at the end: one parse and one write per tick, not per
   *  patch (a 172-card retag rewrote the 1.2 MB file 172 times on the main thread). */
  /** Last 'cannot start card' notice per agent and card: a repeated refusal for the same cause is not mailed again. */
  private spawnRefusalSeen = new Map<string, string>();
  /** A persistent submodule warning is logged once per worktree and message, not on every wake. */
  private submoduleWarned = warnOnce();
  /** Agent id -> card whose start a failed park refused; retrying cannot help, so wakes wait. */
  private cloneHolds = new Map<string, string>();

  /** True while `agentId`'s start on `card` waits on leftovers the harness could not park. */
  cloneRefusalHeld(agentId: string, card: string | undefined): boolean {
    return !!card && this.cloneHolds.get(agentId) === card;
  }

  /** A Boss wake request: the next automatic wake retries the start. */
  releaseCloneHold(agentId: string): void { this.cloneHolds.delete(agentId); }
  private ledgerBatch: {
    tasks: unknown[];
    dirty: boolean;
    /** The ledger array this batch was copied from. */
    source: unknown[];
    relationNotices?: RelatedNotice[];
    todoStarts?: Map<string, string>;
  } | null = null;
  /** The copy a pass made of the ledger and then changed no card of, with the ledger array it came from: the next pass
   *  over the same array takes it instead of copying the ledger (past 25 MB) again. A write always starts a new copy. */
  private cleanBatchCopy: { of: unknown[]; tasks: unknown[] } | null = null;

  /** Start the pass's ledger batch if none is open. */
  private openLedgerBatch(): void {
    if (this.ledgerBatch) return;
    const ledger = this.readLedger();
    if (!ledger) return;
    const kept = this.cleanBatchCopy?.of === ledger ? this.cleanBatchCopy.tasks : null;
    this.cleanBatchCopy = null;
    this.ledgerBatch = { tasks: kept ?? structuredClone(ledger), dirty: false, source: ledger };
  }
  /** Leave done files in the outbox until verification finishes so a restart can retry them. */
  private readonly campSuiteOutbox = new Map<string, CampSuiteEvidence | null>();
  private readonly campSuiteRetries = new Map<string, number>();
  /** Green suite verdicts by base commit and candidate tree, persisted in suite-green.json: a Camp restart replays every
   *  accepted done, and the same code on the same base is not tested twice. Reds are never kept, so a red always reruns. */
  private savedGreenSuites: Record<string, { line: string; at: string }> | null = null;

  private savedGreenSuitesFile(): string | null {
    const root = this.root();
    return root ? join(root, 'suite-green.json') : null;
  }

  private savedGreenKey(plan: CampSuitePlan): string | undefined {
    const args = ['rev-parse', '--verify', '-q', `${plan.candidate}^{tree}`];
    const r = this.ffMergeDeps?.git ? this.ffMergeDeps.git(plan.repo, args) : spawnSync('git', ['-C', plan.repo, ...args], { encoding: 'utf8' });
    const tree = r.status === 0 ? (r.stdout ?? '').trim() : '';
    return tree ? `${plan.repo}\0${plan.base}\0${tree}` : undefined;
  }

  private loadSavedGreenSuites(): Record<string, { line: string; at: string }> {
    if (this.savedGreenSuites) return this.savedGreenSuites;
    const file = this.savedGreenSuitesFile();
    let rows: Record<string, { line: string; at: string }> = {};
    try { if (file && existsSync(file)) rows = JSON.parse(readFileSync(file, 'utf8')) as typeof rows; } catch (e) {
      this.appendLog({ kind: 'suite-green-load-failed', file, reason: String(e) });
    }
    return this.savedGreenSuites = rows && typeof rows === 'object' ? rows : {};
  }

  private savedGreenLine(plan: CampSuitePlan): string | undefined {
    const key = this.savedGreenKey(plan);
    const line = key ? this.loadSavedGreenSuites()[key]?.line : undefined;
    return typeof line === 'string' && line ? line : undefined;
  }

  private saveGreenSuite(plan: CampSuitePlan, line: string): void {
    const key = this.savedGreenKey(plan);
    const file = this.savedGreenSuitesFile();
    if (!key || !file) return;
    const rows = { ...this.loadSavedGreenSuites(), [key]: { line, at: new Date().toISOString() } };
    // Insertion order is age order: the oldest verdicts fall off first.
    const kept = Object.fromEntries(Object.entries(rows).slice(-SAVED_GREEN_SUITES_KEPT));
    this.savedGreenSuites = kept;
    try { this.atomicWriteJson(file, kept); } catch (e) { this.appendLog({ kind: 'suite-green-save-failed', file, reason: String(e) }); }
  }

  /** Dones whose Camp suite could not judge the branch (leak, timeout, broken prep): held for a retry, persisted in gate-holds.json. */
  private readonly gateHolds = new GateHoldTable();
  private gateHoldsLoaded = false;

  private gateHoldsFile(): string | null {
    const root = this.root();
    return root ? join(root, 'gate-holds.json') : null;
  }

  private loadGateHolds(): void {
    if (this.gateHoldsLoaded) return;
    this.gateHoldsLoaded = true;
    const file = this.gateHoldsFile();
    if (!file || !existsSync(file)) return;
    try { this.gateHolds.load(JSON.parse(readFileSync(file, 'utf8')) as Record<string, GateHold>); } catch (e) {
      this.appendLog({ kind: 'gate-hold-load-failed', file, reason: String(e) });
    }
  }

  private saveGateHolds(): void {
    const file = this.gateHoldsFile();
    if (file) this.atomicWriteJson(file, this.gateHolds.snapshot());
  }

  /** The gate judged the done, or its file is gone: the hold row ends. */
  private endGateHold(full: string, state: 'released' | 'dropped', why?: string): void {
    this.loadGateHolds();
    const row = this.gateHolds.get(full);
    if (!this.gateHolds.end(full)) return;
    this.saveGateHolds();
    this.appendLog({ kind: 'gate-hold', state, path: full, ...(row?.cardId ? { id: row.cardId } : {}), branch: row?.branch ?? '', attempts: row?.attempts ?? 0, ...(why ? { reason: why } : {}) });
  }

  /** True while a held done waits for its retry. Rows whose file is gone end here. */
  private gateHoldWaits(full: string): boolean {
    const row = this.gateHolds.get(full);
    if (!row) return false;
    if (!existsSync(full)) { this.endGateHold(full, 'dropped', 'done file gone'); return false; }
    const wasHeld = row.state === 'held';
    const waits = this.gateHolds.waits(full, Date.now());
    if (wasHeld && !waits) {
      this.saveGateHolds();
      this.appendLog({ kind: 'gate-hold', state: 'retried', path: full, ...(row.cardId ? { id: row.cardId } : {}), branch: row.branch, attempts: row.attempts });
    }
    return waits;
  }
  private campSuiteQueue = Promise.resolve();
  private campSuitePending = 0;
  /** Suite jobs waiting for their turn in campSuiteQueue; each queue link runs the best one (see nextCampSuiteJob). */
  private readonly campSuiteJobs: { cardId?: string; run: () => Promise<void>; position: number; branch: string; target: string; agentId?: string; /** Set on a WWR gate job: its repo. */ gtRepo?: string }[] = [];

  /** The open card whose recorded branch (resolvedBranch, its testsReady branch or branch) is this suite job's branch; none when no card or several cards record it, since a guess could promote the wrong job. */
  private cardForSuiteBranch(branch: string): string | undefined {
    try {
      const owners = ((this.readLedger() ?? []) as HiveTask[]).filter((t) => {
        if (!t || t.status === 'done') return false;
        return [(t as { resolvedBranch?: string }).resolvedBranch, t.testsReady?.branch, t.branch].includes(branch);
      });
      return owners.length === 1 ? owners[0].id : undefined;
    } catch { return undefined; /* an unreadable ledger leaves the job without a card, as before */ }
  }

  /** The waiting job to run next: a card other open cards depend on first, then by card priority (next, high, medium, low; a job with no card counts as the default), oldest first within each class. */
  private nextCampSuiteJob(): { run: () => Promise<void> } | undefined {
    if (!this.campSuiteJobs.length) return undefined;
    let depended = new Set<string>();
    const priority = new Map<string, unknown>();
    try {
      for (const t of (this.readLedger() ?? []) as HiveTask[]) {
        if (t?.id) priority.set(t.id, t.priority);
        if (t?.status === 'done' || !Array.isArray(t?.dependsOn)) continue;
        for (const id of t.dependsOn) depended.add(id);
      }
    } catch { depended = new Set(); priority.clear(); }
    const rank = (job: { cardId?: string }): number =>
      (job.cardId && depended.has(job.cardId) ? 0 : TASK_PRIORITIES.length) + priorityRank(job.cardId ? priority.get(job.cardId) : undefined);
    let best = 0;
    for (let i = 1; i < this.campSuiteJobs.length; i++) {
      if (rank(this.campSuiteJobs[i]) < rank(this.campSuiteJobs[best])) best = i;
    }
    const picked = this.campSuiteJobs.splice(best, 1)[0];
    // Every job before it in the FIFO is still waiting, so `jumped` is how many older jobs it ran ahead of.
    if (best > 0) this.appendLog({ kind: 'suite-promoted', branch: picked.branch, target: picked.target, position: picked.position, jumped: best, ...(picked.agentId ? { agentId: picked.agentId } : {}), ...(picked.cardId ? { card: picked.cardId } : {}) });
    return picked;
  }
  /** How long one job in the suite queue (a suite, or a chained merge review) may run before it is abandoned. */
  campSuiteJobBoundMs = CAMP_SUITE_JOB_BOUND_MS;
  /** How long one WWR gate job (Core fast, compile, EditMode) may run before it is abandoned. */
  gtSuiteJobBoundMs = GT_SUITE_JOB_BOUND_MS;
  /** The last decline of a Boss close, set while that close's merge runs so the close answers with it. */
  private lastCloseDecline: { id?: string; reason: string; cause: string } | null = null;
  /** A close whose merge was refused or skipped (not already integrated): the card stays open. */
  private lastCloseRefusal: { reason: string; landed?: boolean } | null = null;
  /** The merge a close actually landed (or found already integrated): the queued outcome is 'merged' only with this. */
  private lastCloseMerged: { sha: string } | null = null;

  /** The card of a done held at the Camp gate is a typed wait until the gate resolves. */
  private markVerifying(full: string, cardId: string, branch: string): void {
    this.campSuiteCards.set(full, cardId);
    const card = this.cardRecord(cardId) as HiveTask | null;
    if (card && card.status !== 'done' && card.verifying?.branch !== branch) this.patchTask(cardId, { verifying: { branch, since: new Date().toISOString() } });
  }

  private clearVerifying(full: string): void {
    const cardId = this.campSuiteCards.get(full);
    if (!cardId) return;
    this.campSuiteCards.delete(full);
    if ((this.cardRecord(cardId) as HiveTask | null)?.verifying) this.patchTask(cardId, { verifying: undefined });
  }

  /** A held done the gate declined: a pool card goes back to the pool, preferring the worker that did the work, with the
   *  reason on the card, so the worker's current card is not interrupted. False for a card the pool does not own. */
  private returnDeclinedToPool(d: { branch: string; reason: string; cardId?: string; head?: string; failing?: readonly string[]; repo?: string }, worker: string): boolean {
    const card = d.cardId ? this.cardRecord(d.cardId) as HiveTask | null : null;
    if (!card || card.assignment !== 'pool' || card.assignee !== worker || card.status === 'done') return false;
    const failing = (d.failing ?? []).filter((f) => f.length > 0);
    const note = `Camp gate declined ${d.branch}${d.head ? ` at ${d.head.slice(0, 8)}` : ''}: ${d.reason}`;
    const patch: Partial<HiveTask> = {
      preferredAssignee: worker, review: undefined, verifying: undefined,
      ...(failing.length && d.head && d.repo ? { suiteDecline: { repo: d.repo, branch: d.branch, head: d.head, failing, reason: d.reason, at: new Date().toISOString() } } : {})
    };
    if (!this.requeuePoolCard(card.id, note, patch)) return false;
    this.appendLog({ kind: 'suite-decline-pooled', id: card.id, branch: d.branch, agentId: worker, ...(failing.length ? { failing } : {}) });
    return true;
  }

  /** Runs one suite on a prepared plan; tests replace it to count runs. */
  campSuiteRunner: typeof runCampMergeSuite = runCampMergeSuite;
  /** Runs the WWR gate (card 3987) on a prepared GT plan; tests replace it. */
  gtSuiteRunner: typeof runGtMergeSuite = runGtMergeSuite;
  /** Verdicts of a batch gate, by repo and candidate tree, each for the queued done it covers; used once. */
  private readonly gtBatchVerdicts = new Map<string, CampSuiteResult>();

  /** One WWR gate run under its bound; the run is aborted when the bound passes. */
  private async runGtGate(plan: CampSuitePlan): Promise<CampSuiteResult> {
    const abort = new AbortController();
    try {
      return await raceDeadline(this.gtSuiteRunner(plan, { signal: abort.signal }), this.gtSuiteJobBoundMs, 'WWR gate');
    } catch (error) {
      abort.abort();
      throw error;
    }
  }

  /** The gate verdict for the WWR job at the head of the queue. With other WWR dones for the same target waiting
   *  behind it, one gate runs on all of them combined and only a red one bisects (bisectGtBatch); each covered done
   *  then takes its verdict by candidate tree when its own job runs, and runs its own gate if its tree differs. */
  private async gtQueuedResult(plan: QueuedCampSuite, fresh: CampSuitePlan): Promise<CampSuiteResult> {
    const git = this.ffMergeDeps?.git ?? defaultGit;
    const verdictKey = (tree: string): string => `${plan.repo}\0${tree}`;
    const ownTree = this.gtBatchVerdicts.size ? gtTreeOf(plan.repo, fresh.candidate, git) : null;
    const covered = ownTree ? this.gtBatchVerdicts.get(verdictKey(ownTree)) : undefined;
    if (ownTree && covered) {
      this.gtBatchVerdicts.delete(verdictKey(ownTree));
      this.appendLog({ kind: 'gt-batch-verdict-used', branch: plan.branch, target: plan.target, ok: covered.ok });
      return covered;
    }
    type Item = { branch: string; tip: string };
    const own: Item = { branch: plan.branch, tip: fresh.candidate };
    const waiting = this.campSuiteJobs.filter((j) => j.gtRepo === plan.repo && j.target === plan.target && j.branch !== plan.branch)
      .map((j) => ({ branch: j.branch, tip: git(plan.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${j.branch}^{commit}`]).stdout.trim() }))
      .filter((item, i, all) => item.tip && all.findIndex((o) => o.branch === item.branch) === i);
    if (!waiting.length) return this.runGtGate(fresh);

    const testedTree = new Map<CampSuiteResult, string>();
    /** The bisect asks again for a group it already gated (the first half alone, then on top of nothing new). */
    const byTree = new Map<string, CampSuiteResult>();
    let green: Extract<CampSuiteResult, { ok: true }> | null = null;
    let runs = 0;
    const outcome = await bisectGtBatch<Item>([own, ...waiting], async (group) => {
      const combined = chainGtCandidate(plan.repo, fresh.base, group.map((item) => item.tip), git);
      if (!combined) return { ok: false, reason: `${group[group.length - 1].branch} does not merge cleanly into the batch candidate`, failing: [] };
      const known = byTree.get(combined.tree);
      if (known) return known;
      runs++;
      const result = await this.runGtGate({ repo: plan.repo, base: fresh.base, candidate: combined.commit });
      byTree.set(combined.tree, result);
      testedTree.set(result, combined.tree);
      if (result.ok) green = result;
      return result;
    });
    const remember = (tree: string, verdict: CampSuiteResult): void => {
      this.gtBatchVerdicts.set(verdictKey(tree), verdict);
      while (this.gtBatchVerdicts.size > GT_BATCH_VERDICT_MAX) this.gtBatchVerdicts.delete(this.gtBatchVerdicts.keys().next().value as string);
    };
    const greenLine = (green as Extract<CampSuiteResult, { ok: true }> | null)?.line ?? '';
    const batchLine = outcome.accepted.length > 1 ? `${greenLine} (one gate on ${outcome.accepted.length} queued dones combined: ${outcome.accepted.map((item) => item.branch).join(', ')})` : greenLine;
    let ownVerdict: CampSuiteResult | undefined;
    outcome.accepted.forEach((item, i) => {
      if (item === own) { ownVerdict = { ok: true, line: batchLine }; return; }
      // The done lands on top of the accepted ones before it, so that prefix is the tree its own job will see.
      const prefix = chainGtCandidate(plan.repo, fresh.base, outcome.accepted.slice(0, i + 1).map((o) => o.tip), git);
      if (prefix) remember(prefix.tree, { ok: true, line: batchLine });
    });
    for (const { item, result } of outcome.declined) {
      if (item === own) { ownVerdict = result; continue; }
      const tree = testedTree.get(result);
      // A batch conflict or a gate that could not verify proves nothing about the done alone: its own job decides.
      if (tree && !result.ok && result.failing.length) remember(tree, result);
    }
    this.appendLog({ kind: 'gt-batch-gate', target: plan.target, branches: [own, ...waiting].map((item) => item.branch), runs, accepted: outcome.accepted.map((item) => item.branch), declined: outcome.declined.map(({ item }) => item.branch) });
    return ownVerdict ?? this.runGtGate(fresh);
  }

  /** Logs a gate suite run that waited on the host suite lock, or ran without it. */
  private logSuiteLock(card: string | null, lock: { held: boolean; waitedMs: number }): void {
    if (lock.held && lock.waitedMs < SUITE_LOCK_NOTICE_MS) return;
    this.appendLog({ kind: 'suite-lock', card, held: lock.held, waitedMs: lock.waitedMs });
  }

  /** The subagents and the loop that resolve a real rebase conflict at the gate; tests replace them. */
  gateConflictAgent: GateAgent = claudeGateAgent();
  gateConflictResolver: typeof resolveGateConflict = resolveGateConflict;

  /** A prepare that stopped on a real conflict gets it resolved here, on a scratch copy, before the suite runs: a resolver and a
   *  reviewer subagent started by the gate, no trip through the card system. A resolution the card already holds for these exact
   *  tips is reused (a restart between resolution and merge). Anything else returns the original failure with the reason added,
   *  so the existing send-back runs unchanged. */
  private async resolveConflictAtGate(plan: QueuedCampSuite, prepared: ReturnType<typeof prepareQueuedCampSuite>, cardId: string | undefined, agentId?: string): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
    if (!('rebaseFailure' in prepared) || !prepared.conflict) return prepared;
    const { repo, target, branch } = plan;
    const startedAt = Date.now();
    const files = prepared.conflict.files;
    const who = { branch, target, ...(cardId ? { card: cardId } : {}), ...(agentId ? { agentId } : {}) };
    const declined = (reason: string, durationMs = Date.now() - startedAt): CampSuiteEvidence => {
      this.appendLog({ kind: 'gate-conflict-failed', ...who, files, durationMs, reason });
      const { conflict: _spent, ...rest } = prepared;
      return { ...rest, rebaseFailure: `${prepared.rebaseFailure} Camp tried to resolve the conflict at the gate and could not: ${reason}` };
    };
    const tip = async (ref: string): Promise<string> => (await asyncGit(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout.trim();
    try {
      const [base, original] = await Promise.all([tip(`refs/heads/${target}`), tip(`refs/heads/${branch}`)]);
      if (!base || !original) return declined('could not read the branch and target tips');
      const held = gateResolutionsOf(cardId ? this.cardRecord(cardId) : null).find((r) => r.original === original && r.base === base);
      if (held && await tip(held.resolved)) {
        this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: held.files, durationMs: Date.now() - startedAt, resolved: held.resolved, original, reused: true });
        return { repo, base, candidate: held.resolved, rebasedFrom: original, resolution: held };
      }
      const outcome = await this.gateConflictResolver({ repo, target, branch, base, original }, { git: asyncGit, agent: this.gateConflictAgent, now: Date.now });
      if (!outcome.ok) return declined(outcome.reason, outcome.durationMs);
      const resolution = outcome.plan.resolution;
      if (resolution) {
        this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: resolution.files, durationMs: outcome.durationMs, rounds: outcome.rounds, resolved: resolution.resolved, original, verdict: resolution.verdict.why });
        if (cardId) {
          this.patchTask(cardId, { gateResolutions: withGateResolution(this.cardRecord(cardId), resolution) } as Partial<Omit<HiveTask, 'id'>>);
          try { this.appendCardNote(cardId, `Camp gate resolved a rebase conflict in ${resolution.files.join(', ')} when landing ${branch} onto ${target} (${resolution.resolved.slice(0, 8)} from ${original.slice(0, 8)}); a reviewer subagent passed the resolution and the suite ran on it. Your branch ref is unchanged and the resolved commits are what landed.`); } catch { /* the log and the record say it */ }
        }
      }
      return outcome.plan;
    } catch (error) {
      return declined(error instanceof Error ? error.message : String(error));
    }
  }

  /** A verdict of ok:false with no failing test names is runCampMergeSuite saying it could not verify (leak, runner crash): with a hold available that is a gate failure, so it throws into the same path as a timeout. */
  private gateJudgment(result: CampSuiteResult, canHold: boolean): CampSuiteResult {
    if (canHold && !result.ok && result.failing.length === 0) throw new Error(result.reason);
    return result;
  }

  private queueCampSuite(plan: QueuedCampSuite, isCurrent: () => boolean, onResult: (evidence: CampSuiteEvidence) => void, workerIdle?: () => boolean, meta?: { agentId?: string; cardId?: string }, prior?: CampSuiteEvidence, onGateFailure?: (message: string) => void): void {
    const position = ++this.campSuitePending;
    // A done's suite job names no card when its routing did not resolve one; the card that recorded this branch is still the card it is for (card 3625).
    const cardId = meta?.cardId ?? this.cardForSuiteBranch(plan.branch);
    this.appendLog({
      kind: 'suite-queued',
      branch: plan.branch,
      target: plan.target,
      position,
      ...(meta?.agentId ? { agentId: meta.agentId } : {}),
      ...(cardId ? { card: cardId } : {})
    });
    // Finish routing (including the merge) before the next job reads the target.
    this.campSuiteJobs.push({ cardId, position, branch: plan.branch, target: plan.target, ...(meta?.agentId ? { agentId: meta.agentId } : {}), ...(plan.kind === 'GT' ? { gtRepo: plan.repo } : {}), run: async () => {
      try {
        if (!isCurrent()) return;
        const startedAt = Date.now();
        this.appendLog({ kind: 'suite-started', branch: plan.branch, target: plan.target, ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
        let evidence: CampSuiteEvidence;
        let timedOut = false;
        let reused = false;
        let snapshotSetupMs: number | undefined;
        const suiteAbort = new AbortController();
        try {
          const fresh = await this.resolveConflictAtGate(plan, await this.prepareSuiteOffMain(plan, workerIdle, prior), cardId, meta?.agentId);
          const judged = 'rebaseFailure' in fresh || 'result' in fresh;
          const savedLine = judged ? undefined : this.savedGreenLine(fresh);
          reused = savedLine !== undefined || ('result' in fresh && !('rebaseFailure' in fresh));
          evidence = 'rebaseFailure' in fresh || 'result' in fresh
            ? fresh
            : savedLine !== undefined
            ? { ...fresh, result: { ok: true, line: savedLine } }
            : { ...fresh, result: this.gateJudgment(plan.kind === 'GT'
              ? await this.gtQueuedResult(plan, fresh)
              : await raceDeadline(this.campSuiteRunner(fresh, { signal: suiteAbort.signal, onCoreBareRestored: (info) => this.appendLog({ kind: 'camp-suite-core-bare-restored', ...info }), onSnapshotSetup: ({ setupMs }) => { snapshotSetupMs = Math.max(snapshotSetupMs ?? 0, setupMs); }, onSuiteFlake: (flake) => this.appendLog({ kind: 'suite-flake', card: meta?.cardId ?? null, ...flake }), onSuiteLock: (lock) => this.logSuiteLock(meta?.cardId ?? null, lock) }), this.campSuiteJobBoundMs, 'Camp suite'), Boolean(onGateFailure)) };
        } catch (error) {
          suiteAbort.abort();
          const message = error instanceof Error ? error.message : String(error);
          timedOut = /timed out after/.test(message);
          evidence = { ...plan, rebaseFailure: `Camp suite preparation failed: ${message}` };
          if (onGateFailure) {
            // The gate could not judge the branch: the caller holds the done for a retry (or declines once the cap is spent).
            this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: timedOut ? 'timeout' : 'gate-failure', ...(meta?.agentId ? { agentId: meta.agentId } : {}) });
            if (timedOut) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${plan.branch}: Camp suite timed out`, body: `${message}. The suite for ${plan.branch} onto ${plan.target} was abandoned so the queue can move on; the done is held for a retry.` }, 'harness');
            onGateFailure(message);
            return;
          }
          if (timedOut) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${plan.branch}: Camp suite timed out`, body: `${message}. The suite for ${plan.branch} onto ${plan.target} was abandoned so the queue can move on; the worker was told to resend.` }, 'harness');
        }
        if (!reused && !('rebaseFailure' in evidence) && evidence.result.ok) this.saveGreenSuite(evidence, evidence.result.line);
        this.appendLog({ kind: 'suite-finished', branch: plan.branch, target: plan.target, durationMs: Date.now() - startedAt, outcome: timedOut ? 'timeout' : 'rebaseFailure' in evidence ? 'rebase-failure' : reused ? 'reused-green-evidence' : 'ran', ...(snapshotSetupMs === undefined ? {} : { snapshotSetupMs }), ...(meta?.agentId ? { agentId: meta.agentId } : {}), ...(!('rebaseFailure' in evidence) && !evidence.result.ok && evidence.result.messages?.length ? { red: evidence.result.messages } : {}) });
        onResult(evidence);
      } finally {
        this.campSuitePending = Math.max(0, this.campSuitePending - 1);
      }
    } });
    this.campSuiteQueue = this.campSuiteQueue.then(() => this.nextCampSuiteJob()?.run()).catch((error) => console.error('[camp auto-merge suite]', error));
  }

  /** log.jsonl and cost-ledger.jsonl appends and the fleet.json snapshot run off the
   *  main thread: see asyncFileWriter.ts. */
  private readonly appends = new AppendQueue();
  /** Last cost-ledger row written per root+agent+session, minus its ts. */
  private readonly lastLedgerFingerprint = new Map<string, string>();
  private readonly snapshots = new LatestWriter();

  /** routeOnce, then again whenever a done's merge evaluation, router git read or done typecheck settles, until none
   *  is in flight: the done is routed to the end, as one routeOnce did before card 3045. */
  async routeSettled(): Promise<number> {
    let routed = this.routeOnce();
    for (;;) {
      const open = [...this.ffEvals.values()].filter((e) => !e.settled).map((e) => e.done);
      const reads = this.gitReads.inFlight();
      const typechecks = this.doneTypechecks.inFlight();
      if (!open.length && !reads.length && !typechecks.length) return routed;
      await Promise.all([...open, ...reads, ...typechecks]);
      routed += this.routeOnce();
    }
  }

  routeOnce(): number {
    if (this.routeDepth++ === 0) this.passMemo = {};
    try { return this.routePass(); } finally { if (--this.routeDepth === 0) { this.reviewerMemo = null; this.passMemo = null; } }
  }
  private routeDepth = 0;
  /** root() and registry() within one router pass (card 4830): every gate asks both for every held done, and each
   *  ask read config and registry.json afresh. A registry write drops the registry answer (forgetCachedParse). */
  private passMemo: { root?: string | null; registry?: Registry } | null = null;
  /** reviewerId answers within one router pass, for one ledger array and registry: every done asks it, and each
   *  answer checks every agent's availability. */
  private reviewerMemo: { ledger: unknown; registry: unknown; byProject: Map<string, string | undefined> } | null = null;

  private routePass(): number {
    const root = this.root();
    if (!root) return 0;
    // A held done's git reads are fresh enough when they started in the previous pass or later.
    this.heldReadsSince = this.passStartedAt;
    this.passStartedAt = Date.now();
    const agentsDir = join(root, 'agents');
    if (!existsSync(agentsDir)) return 0;
    let routed = 0;
    try {
      routed = this.drainOutboxes(agentsDir);
    } finally {
      const batch = this.ledgerBatch;
      this.ledgerBatch = null;
      if (batch && !batch.dirty) {
        // Under node:test only (the compare walks the whole ledger): a pass that edits a card in place must mark the batch dirty.
        if (process.env.NODE_TEST_CONTEXT && !isDeepStrictEqual(batch.tasks, batch.source)) throw new Error('a ledger batch changed a card and was left clean');
        this.cleanBatchCopy = { of: batch.source, tasks: batch.tasks };
      }
      if (batch?.dirty) {
        this.atomicWriteLedgerKeep(join(root, 'tasks.json'), { tasks: batch.tasks });
        this.poolLedgerChanged?.();
        this.appendLog({ kind: 'tasks', count: batch.tasks.length });
        if (batch.relationNotices) this.mailRelatedChanges(batch.relationNotices);
        // Kick off only assignments that survived the full batch and reached disk.
        for (const [cardId, assignee] of batch.todoStarts ?? []) {
          this.startOrRequeueTodoCard(cardId, assignee);
        }
      }
    }
    if (this.replayPieceHeldDones() > 0) routed += this.routeOnce();
    if (routed > 0) this.commit(`hive: routed ${routed} message(s)`);
    return routed;
  }

  /** Mail the sender that its outbox file was dropped, and the Boss too when it looks like a done. */
  private tellSenderOfDrop(sender: string, file: string, reason: string, raw: string): void {
    try {
      let parseError = '';
      try { JSON.parse(raw); } catch (e) { parseError = e instanceof Error ? e.message : String(e); }
      const head = raw.slice(0, DROP_NOTICE_HEAD_CHARS);
      this.deliver(this.normalize({
        to: sender,
        act: 'inform',
        subject: `outbox file dropped (${file}): ${reason}`,
        body: `Dropped outbox/${file} (${reason}); kept as outbox/.sent/bad-${file}. Nobody received it.\n`
          + `Parse error: ${parseError}\nFirst ${DROP_NOTICE_HEAD_CHARS} chars:\n${head}\n\n`
          + 'Rewrite it as valid JSON and send again.',
        requires_reply: false
      }, 'harness'), sender);
      const looksDone = /done/i.test(file) || /"act"\s*:\s*"done"/.test(raw);
      if (!looksDone) return;
      const godId = this.registry().godId ?? 'god';
      if (sender === godId) return;
      const owned = (this.readLedger() ?? []) as Array<{ id?: string; assignee?: string; status?: string }>;
      const cards = owned.filter((c) => c.assignee === sender && c.status !== 'done').map((c) => c.id).filter(Boolean);
      const hit = cards.filter((c) => raw.includes(c as string) || file.includes(c as string));
      const named = hit.length ? hit : cards;
      this.deliver(this.normalize({
        to: godId,
        act: 'inform',
        subject: `${sender}'s done was dropped (${file}): not delivered`,
        body: `${sender} sent outbox/${file}, which was malformed JSON and dropped; ${sender} was told to resend. `
          + `Cards of theirs not yet done: ${named.join(', ') || 'none'}. Raw copy: agents/${sender}/outbox/.sent/bad-${file}.`,
        requires_reply: false
      }, 'harness'), godId);
    } catch { /* best-effort notice */ }
  }

  private tellSenderOfNoInboxDrop(msg: HiveMessage, target: string): void {
    try {
      if (!msg.from || msg.from === 'harness' || msg.from === target) return;
      if (msg.from === (this.registry().godId ?? 'god')) return; // the god bounce already reaches the Boss
      this.deliver(this.normalize({
        to: msg.from,
        act: 'inform',
        subject: `message not delivered: no agent "${target}"`,
        body: `Dropped (no-inbox): "${msg.subject}" to "${target}", which is not an agent on this floor. `
          + 'Check the id against the roster and send again.',
        requires_reply: false
      }, 'harness'), msg.from);
    } catch { /* best-effort notice */ }
  }

  /** True while an outbox file was modified within the settle window of this pass's start (either side: a write
   *  landing mid-pass, or a coarse mtime a few ms ahead of the clock, still counts as being written). */
  private outboxStillWriting(file: string, passAt: number): boolean {
    try {
      const age = passAt - statSync(file).mtimeMs;
      return age > -OUTBOX_SETTLE_MS && age < OUTBOX_SETTLE_MS;
    } catch { return false; }
  }

  private drainOutboxes(agentsDir: string): number {
    const passAt = Date.now();
    let routed = 0;
    const doneMsgs: Array<{ msg: HiveMessage; partial: Partial<HiveMessage>; writtenAtMs: number; full: string; archived: string }> = [];
    for (const id of readdirSync(agentsDir)) {
      const outbox = join(agentsDir, id, 'outbox');
      if (!existsSync(outbox)) continue;
      for (const f of readdirSync(outbox)) {
        if (!f.endsWith('.json')) continue;
        const full = join(outbox, f);
        if (this.campSuiteOutbox.get(full) === null) continue;
        this.loadGateHolds();
        if (this.gateHoldWaits(full)) continue;
        const wait = this.typecheckWaits.get(full);
        if (wait && this.doneTypechecks.isPending(wait.worktree, wait.head)) continue;
        try {
          const raw = readFileSync(full, 'utf8');
          if (REVIEW_ACCEPTED_FILE.test(f) && this.replayFileHashes.get(full) !== sha256Hex(raw)) {
            this.appendLog({ kind: 'drop', reason: 'forged-review-accepted', from: id, file: f });
            try { renameSync(full, join(outbox, '.sent', `forged-${f}`)); } catch { /* noop */ }
            this.tellSenderOfDrop(id, f, 'forged-review-accepted', raw);
            continue;
          }
          let writtenAtMs = Date.now();
          try { writtenAtMs = statSync(full).mtimeMs; } catch { /* now */ }
          let partial: Partial<HiveMessage>;
          try {
            partial = JSON.parse(raw) as Partial<HiveMessage>;
          } catch {
            const repaired = repairLiteralLineBreaksInJsonStrings(raw);
            if (!repaired.changed) {
              if (this.outboxStillWriting(full, passAt)) continue; // retry on the next pass once settled
              this.appendLog({ kind: 'drop', reason: 'malformed-json', from: id, file: f });
              try { renameSync(full, join(outbox, '.sent', `bad-${f}`)); } catch { /* noop */ }
              this.tellSenderOfDrop(id, f, 'malformed-json', raw);
              continue;
            }
            try {
              partial = JSON.parse(repaired.text) as Partial<HiveMessage>;
            } catch {
              if (this.outboxStillWriting(full, passAt)) continue; // retry on the next pass once settled
              this.appendLog({ kind: 'drop', reason: 'malformed-json', from: id, file: f });
              try { renameSync(full, join(outbox, '.sent', `bad-${f}`)); } catch { /* noop */ }
              this.tellSenderOfDrop(id, f, 'malformed-json', raw);
              continue;
            }
            this.appendLog({
              kind: 'outbox-repair',
              from: id,
              file: f,
              repair: 'literal-line-break'
            });
          }
          if (this.isReviewerAgent(id) && !isTaskAct(partial.act)) {
            const mailError = reviewerMailError(partial.to, (to) => this.isGod(to));
            if (mailError) throw new Error(mailError);
          }
          if (isTaskAct(partial.act)) {
            this.openLedgerBatch();
            const receiptId = (partial as { receiptId?: unknown }).receiptId;
            const outcome = this.applyTaskMessage(id, partial.act, partial.body, isAwaitedReceiptId(receiptId));
            const receiptWritten = this.writeEditReceipt(id, receiptId, partial.act, partial.body, outcome);
            // The waiting tool answers the refusal from its receipt; mail it only when no receipt got written.
            if (!receiptWritten && outcome.refusalMail) this.deliverTaskRefusalMail(id, outcome.refusalMail);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === ARCHIVE_AGENT_ACT) {
            this.applyArchiveAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === UNARCHIVE_AGENT_ACT) {
            this.applyUnarchiveAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === REVIEW_VERDICTS_ACT) {
            this.applyReviewVerdictsMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === CLEAR_PIN_ACT) {
            this.applyClearPinMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === CAPTURE_PAGE_ACT) {
            renameSync(full, join(outbox, '.sent', f));
            this.applyCapturePageMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === RUN_CREDITS_CARD_ACT) {
            this.applyRunCreditsCardMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === RESTART_AGENT_ACT) {
            this.applyRestartAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === INTERRUPT_AGENT_ACT) {
            this.applyInterruptAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === BOSS_PUSH_ACT) {
            renameSync(full, join(outbox, '.sent', f));
            this.applyBossPushMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            routed++;
            continue;
          }
          if ((partial.act as string | undefined) === RESTART_CAMP_ACT) {
            renameSync(full, join(outbox, '.sent', f));
            this.applyRestartCampMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
            routed++;
            continue;
          }
          if (isAgentConfigAct(partial.act)) {
            this.applyAgentConfigMessage(id, partial.body);
            renameSync(full, join(outbox, '.sent', f));
            routed++;
            continue;
          }
          const escalateError = reworkEscalateError(partial.rework, partial.escalate);
          if (escalateError) throw new Error(escalateError);
          const msg = this.normalize(partial, id);
          msg.from = id; // sender is authoritative — the owning directory
          // Card 3045: a send-back records the card's work head; that git read runs as a child while the message waits.
          if (msg.rework && this.gitPends(writtenAtMs, () => this.reworkWorkHead(msg))) continue;
          // A WRAP-UP-ACK sent as a done reports parked work, not a finished card: it must not reach the card-done or auto-merge path.
          if (msg.act === 'done' && isWrapUpAck(msg.subject)) msg.act = 'inform';
          if (msg.act === 'done') {
            if (msg.rework) this.withGitReads(writtenAtMs, () => this.refuseRework(id, partial, msg));
            this.doneWrittenAtMs.set(msg, writtenAtMs);
            doneMsgs.push({ msg, partial, writtenAtMs, full, archived: join(outbox, '.sent', f) });
            continue;
          }
          if (msg.rework) {
            // A send-back is a card move: the fix list goes on the card and a fresh session starts from it; nothing is mailed.
            const reworked = this.withGitReads(writtenAtMs, () => { this.refuseRework(id, partial, msg); return this.applyRework(id, msg); });
            this.writeEditReceipt(id, (partial as { receiptId?: unknown }).receiptId, 'rework', { rework: msg.rework, to: msg.to, subject: msg.subject }, reworked);
          } else if (this.isWorkMailToCardWorker(msg)) {
            throw new Error(workMailRefusal(msg.to));
          } else {
            this.routeMessage(msg);
          }
          renameSync(full, join(outbox, '.sent', f)); // archive, don't reprocess
          routed++;
          this.fileRepliedInbox(id, partial, msg.to, writtenAtMs);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.appendLog({ kind: 'drop', reason, from: id, file: f });
          try {
            const rid = (JSON.parse(readFileSync(full, 'utf8')) as { receiptId?: unknown }).receiptId;
            if (!existsSync(join(outbox, '.receipts', `${String(rid)}.json`))) this.writeEditReceipt(id, rid, 'send', null, { ok: false, reason });
          } catch { /* unreadable: nothing names a receipt */ }
          try { renameSync(full, join(outbox, '.sent', `bad-${f}`)); } catch { /* noop */ }
          try {
            this.deliver(this.normalize({
              to: id,
              act: 'inform',
              subject: `outbox message refused (${f}): ${reason}`,
              body: `Quarantined outbox/${f} to outbox/.sent/bad-${f}: ${reason}`,
              requires_reply: false
            }, 'harness'), id);
          } catch { /* best-effort refusal */ }
        }
      }
    }
    // Fold in queued card edits, including the Boss's asks, before evaluating worker handoffs.
    for (const { msg, partial, writtenAtMs, full, archived } of doneMsgs) {
      // Card 2441: the reviewer's typed report on a review card is acted on here and never reaches the Boss.
      if (this.handleReviewerDone(msg, partial as Record<string, unknown>, full, archived)) { routed++; continue; }
      if (this.refuseDoneOnRequeuedCard(msg, partial, full, archived)) { routed++; continue; }
      this.stampDoneCard(msg, writtenAtMs);
      if (this.refuseDoneWithoutCard(msg, partial, writtenAtMs, full, archived)) { routed++; continue; }
      this.markLandedDone(msg, writtenAtMs);
      if (this.refuseDoneDuringBaseCheck(msg, partial, full, archived)) { routed++; continue; }
      if (this.refuseDoneWithoutTestsReady(msg, partial, writtenAtMs, full, archived)) { routed++; continue; }
      // The done stays in the outbox while its typecheck runs in the background; a later pass routes it.
      // Card 3045: the worktree head these checks read comes from a git child started after the done was written.
      let typeRefused = false as ReturnType<HiveManager['refuseDoneOnTypeError']>;
      if (this.gitPends(writtenAtMs, () => { typeRefused = this.refuseDoneOnTypeError(msg, partial, writtenAtMs, full, archived); })) continue;
      if (typeRefused === 'pending') continue;
      if (typeRefused) { routed++; continue; }
      let sentBack = false as boolean;
      if (this.gitPends(writtenAtMs, () => { sentBack = this.refuseDoneAtSentBackWorkHead(msg, partial, writtenAtMs, full, archived); })) continue;
      if (sentBack) { routed++; continue; }
      const tokensRefused = this.refuseDoneWithoutTokens(msg, partial, writtenAtMs, full, archived);
      if (tokensRefused === 'pending') continue;
      if (tokensRefused) { routed++; continue; }
      const evidence = this.campSuiteOutbox.get(full) ?? undefined;
      // Card 2441: a worker's done goes to the reviewer, not the Boss.
      const routedCard = this.reviewRoutedCard(msg);
      // An accept at the tip still merges with the reviewer archived since: the review is done (a restart replays it).
      const noReviewer = !this.reviewerId() && !this.reviewerPassedAtTip(routedCard?.id);
      // The reviewed branch's tip and worktree (read below and when the review card opens) come from git children too.
      let reviewSentBack = false as boolean;
      if (routedCard && this.gitPends(writtenAtMs, () => {
        this.reviewMergeInfo(routedCard, msg);
        if (!evidence) reviewSentBack = this.refuseDoneAtSentBackHead(routedCard);
      })) continue;
      if (routedCard && !evidence && (reviewSentBack || noReviewer)) {
        if (noReviewer) this.openReviewCard(routedCard.id, { done: this.storedDone(msg) });
        try { renameSync(full, archived); } catch { /* already archived */ }
        routed++;
        continue;
      }
      if (routedCard && !evidence && !routedCard.reviewPassed) {
        // No merge path before the review: an approval-gated card merges only after Lime's yes, and a card with no
        // typed branch has nothing to merge (an accept closes it; a needed merge is the reviewer's send-back).
        const info = this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard, msg));
        if (!info.branch || needsLimeApproval(routedCard as unknown as Record<string, unknown>)) {
          this.openReviewCard(routedCard.id, { ...info, done: this.storedDone(msg) });
          try { renameSync(full, archived); } catch { /* already archived */ }
          routed++;
          continue;
        }
      }
      if (routedCard && !evidence && !routedCard.reviewPassed) {
        const reviewer = this.reviewerId(routedCard.project) as string;
        const review = mergeReviewStamp(routedCard.review, reviewer, this.storedDone(msg), writtenAtMs, new Date().toISOString());
        if (review) this.patchTask(routedCard.id, { review });
      }
      let pending = false;
      try {
        this.wakeCardsForDone(msg.from, msg, writtenAtMs);
        // A small-lane done is triaged first (card 2195): the done stays in place until each card's commit is checked.
        if (!evidence && this.smallTriageWait(msg, full, writtenAtMs)) { pending = true; continue; }
        if (!evidence && this.smallTriageBlocked.has(full)) { this.holdSmallUntriaged(msg, full, writtenAtMs); continue; }
        // Card 3045: the merge evaluation's git runs in the merge child; the done waits here until it answers.
        if (this.ffMergeGate(full, msg, evidence) === 'pending') { pending = true; continue; }
        if (!evidence && !routedCard) this.autoBlockOnDone(msg.from, msg);
        this.lastAwaitsReview = null;
        this.lastApprovalHeld = false;
        this.lastPendingCard = null;
        this.lastMergeFlowStarted = false;
        let instruction: ReturnType<HiveManager['autoFfMergeOnDone']>;
        try { instruction = this.autoFfMergeOnDone(msg.from, msg, undefined, false, evidence); } finally { this.presetFfResult = null; }
        const pendingCard = this.lastPendingCard;
        this.lastPendingCard = null;
        if (routedCard && this.lastAwaitsReview) {
          this.openReviewCard(this.lastAwaitsReview, { ...this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard, msg)), done: this.storedDone(msg) });
        } else if (routedCard && this.lastApprovalHeld && !routedCard.reviewPassed) {
          // An approval hold (token net higher, measured prompt growth) is Lime's gate; the code review is a separate gate and still opens at this head.
          this.openReviewCard(routedCard.id, { ...this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard, msg)), done: this.storedDone(msg) });
        } else if (routedCard && instruction === undefined && !this.lastMergeFlowStarted && !this.reviewerPassedAtTip(routedCard.id)) {
          // Nothing to merge (no branch): the reviewer still reviews the done; an accept closes the card.
          this.openReviewCard(routedCard.id, { done: this.storedDone(msg) });
        } else if (this.lastAwaitsReview) {
          this.reviewHeldDones.set(this.lastAwaitsReview, { from: msg.from, full, archived, cardId: this.lastAwaitsReview });
          const held = this.cardRecord(this.lastAwaitsReview) as HiveTask | null;
          if (held && held.status !== 'done' && !held.review) this.patchTask(held.id, { review: { requestedAt: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
        }
        this.lastAwaitsReview = null;
        if (typeof instruction === 'string') msg.body = `${msg.body ?? ''}\n\n${instruction}`;
        if (instruction && typeof instruction !== 'string') {
          const retries = evidence ? (this.campSuiteRetries.get(full) ?? 0) + 1 : 0;
          if (retries > MAX_CAMP_SUITE_RETRIES) {
            const reason = 'The target or worker commit kept moving during the full Camp suite. Send a fresh done for the current commits.';
            const doneCard = msg.cardId ?? pendingCard ?? this.wakeCardsForDone(msg.from, msg, writtenAtMs)[0];
            const mail = declineMail({ cause: 'camp-suite', branch: instruction.branch, target: instruction.target, reason, cardId: doneCard });
            if (doneCard && !this.returnDeclinedToPool({ branch: instruction.branch, reason, cardId: doneCard }, msg.from)) this.cardMove(doneCard, `${mail.subject}: ${mail.body}`);
            msg.body = `${msg.body ?? ''}\n\nAuto-merge declined: ${reason}`;
          } else {
            if (retries > 0) this.campSuiteRetries.set(full, retries);
            pending = true;
            this.campSuiteOutbox.set(full, null);
            if (pendingCard) this.markVerifying(full, pendingCard, instruction.branch);
            if (!evidence) try { this.doneReportedObserver?.(msg.from); } catch { /* observer error */ }
            const root = this.root();
            this.queueCampSuite(instruction, () => {
              if (this.root() !== root || !existsSync(full)) {
                this.campSuiteOutbox.delete(full);
                this.campSuiteRetries.delete(full);
                this.clearVerifying(full);
                return false;
              }
              return true;
            }, (result) => {
              if (this.root() !== root || !existsSync(full)) {
                this.campSuiteOutbox.delete(full);
                this.campSuiteRetries.delete(full);
                this.clearVerifying(full);
                return;
              }
              this.campSuiteOutbox.set(full, result);
              this.routeOnce();
            }, undefined, { agentId: msg.from, ...(pendingCard ? { cardId: pendingCard } : {}) }, evidence, (message) => {
              if (this.root() !== root || !existsSync(full)) {
                this.campSuiteOutbox.delete(full);
                this.campSuiteRetries.delete(full);
                this.clearVerifying(full);
                return;
              }
              this.loadGateHolds();
              const cardId = pendingCard ?? msg.cardId;
              const state = this.gateHolds.fail(full, { ...(cardId ? { cardId } : {}), branch: instruction.branch, reason: message }, Date.now());
              this.saveGateHolds();
              if (state === 'dropped') {
                // The gate stayed broken for every retry: decline as a failed suite, as before.
                this.appendLog({ kind: 'gate-hold', state: 'dropped', path: full, ...(cardId ? { id: cardId } : {}), branch: instruction.branch, reason: message });
                this.campSuiteOutbox.set(full, { ...instruction, rebaseFailure: `Camp suite preparation failed: ${message}` });
              } else {
                const row = this.gateHolds.get(full);
                this.appendLog({ kind: 'gate-hold', state: 'held', path: full, ...(cardId ? { id: cardId } : {}), branch: instruction.branch, attempts: row?.attempts ?? 1, reason: message });
                // Out of the pending set so the next pass routes it once the wait ends; the card keeps its review and its verifying wait.
                this.campSuiteOutbox.delete(full);
                this.campSuiteRetries.delete(full);
              }
              this.routeOnce();
            });
          }
        }
      } finally {
        if (!pending) {
          this.ffEvals.delete(full);
          this.smallTriage.delete(full);
          this.smallTriageBlocked.delete(full);
          this.campSuiteOutbox.delete(full);
          this.campSuiteRetries.delete(full);
          this.clearVerifying(full);
          this.endGateHold(full, 'released');
          if (routedCard) this.appendLog({ kind: 'done-to-reviewer', from: msg.from, id: routedCard.id, subject: msg.subject ?? '' });
          else this.routeMessage(msg, evidence ? { doneAlreadyReported: true } : undefined);
          if (msg.rework) {
            const reworked = this.withGitReads(writtenAtMs, () => this.applyRework(msg.from, msg));
            this.writeEditReceipt(msg.from, (partial as { receiptId?: unknown }).receiptId, 'rework', { rework: msg.rework, to: msg.to, subject: msg.subject }, reworked);
          }
          renameSync(full, archived);
          routed++;
          this.fileRepliedInbox(msg.from, partial, msg.to, writtenAtMs);
        }
      }
      if (pending) continue;
      this.retryApprovedMergeOnDone(msg.from, msg);
      this.mergeReviewPassedOnDone(msg.from, msg);
    }
    this.autoUnblockDependents();
    return routed;
  }

  // — read helpers (for IPC / UI) —

  /** One-time migration: drops the retired per-agent `network` key from every registry entry
   *  (card needs are the only network source) and returns the ids changed. */
  dropInertNetworkFlags(): string[] {
    const root = this.root();
    if (!root) return [];
    const reg = this.registry();
    const ids = Object.keys(reg.agents).filter((id) => 'network' in (reg.agents[id] as object));
    if (!ids.length) return [];
    for (const id of ids) delete (reg.agents[id] as { network?: unknown }).network;
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.appendLog({ kind: 'registry-network-dropped', agents: ids });
    this.commit('hive: drop inert network flags');
    return ids;
  }

  /** Moves every worker recorded inside a merge target to its scratch folder (created here)
   *  and returns the ids moved. The spawn refuses such a cwd, so an unmigrated worker could not start. */
  migrateWorkerCwds(repos: string[], scratchRoot: string = hiveScratchRoot()): string[] {
    const root = this.root();
    if (!root) return [];
    const { registry, moved } = migrateRegistryWorkerCwds(this.registry(), { repos, scratchRoot });
    if (!moved.length) return [];
    for (const id of moved) mkdirSync(join(scratchRoot, id), { recursive: true });
    this.atomicWriteJson(join(root, 'registry.json'), registry);
    this.appendLog({ kind: 'worker-cwd-migrated', agents: moved, scratchRoot });
    this.commit(`hive: move ${moved.join(', ')} out of merge targets`);
    return moved;
  }

  registry(): Registry {
    const memo = this.passMemo;
    if (memo?.registry) return memo.registry;
    const root = this.root();
    if (!root) return { godId: null, agents: {} };
    const registry = this.readJson<Registry>(join(root, 'registry.json'), { godId: null, agents: {} });
    if (memo) memo.registry = registry;
    return registry;
  }
  board(): string {
    const root = this.root();
    return root && existsSync(join(root, 'board.md')) ? readFileSync(join(root, 'board.md'), 'utf8') : '';
  }
  /** The ledger, or a short reply when the caller already holds this version (mtime and size of tasks.json). */
  tasksSince(knownVersion: unknown): TasksReply {
    const root = this.root();
    let version = 'none';
    try { const s = statSync(join(root ?? '', 'tasks.json')); version = `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { /* no ledger yet */ }
    if (knownVersion === version) return { version, unchanged: true };
    return { version, ledger: this.tasks() };
  }
  tasks(): unknown {
    if (this.ledgerBatch) return { tasks: this.ledgerBatch.tasks };
    const root = this.root();
    return root ? this.readJsonCached(join(root, 'tasks.json'), { tasks: [] }) : { tasks: [] };
  }

  /** Persist the task ledger to hive/tasks.json and commit it. Mirrors the
   *  board/message persist pattern: write JSON (tmp + rename, so a reader never
   *  parses half a file), log the change, single-commit. Writes nothing while the
   *  on-disk ledger does not parse.
   *
   *  MERGES by card id instead of clobbering. Callers hold PARTIAL models of a
   *  card — the renderer's kanban parser knows nine fields, the god writes as
   *  many as the work needs (`result`, the verbatim Slack reply posted back to
   *  the user; `repo`; `scope`; `origin`; `commit`; …). A wholesale write meant
   *  one small edit through the UI deleted every unmodelled field on EVERY card
   *  on the board. Now an unmentioned field keeps its on-disk value.
   *
   *  Deleting a card still works: the incoming list IS the membership, so a card
   *  dropped from it (TasksKanban dismiss, the voice delete_task action) is
   *  gone. Merging protects fields, never card membership. */
  writeTasks(tasks: HiveTask[]): boolean {
    const root = this.root();
    if (!root) return false;
    this.ensureHiveOnce();
    const path = join(root, 'tasks.json');
    const current = this.readLedger();
    if (!current) {
      this.appendLog({ kind: 'tasks-unreadable', count: tasks.length });
      return false;
    }
    const now = new Date().toISOString();
    const merged = applyDependsOnHolds(mergeTaskLedger(current, tasks).map((t) => withClaudeConfigDifficulty(withPriorityLevel(retireSupersededAsks(t, now).card) as HiveTask))) as HiveTask[];
    const { cards, notices } = noteRelatedChanges(current, merged);
    if (this.ledgerBatch) {
      this.ledgerBatch.tasks = cards;
      this.ledgerBatch.dirty = true;
      if (notices.length) (this.ledgerBatch.relationNotices ??= []).push(...notices);
      return true;
    }
    this.atomicWriteLedgerKeep(path, { tasks: cards });
    this.poolLedgerChanged?.();
    this.appendLog({ kind: 'tasks', count: cards.length });
    this.mailRelatedChanges(notices);
    this.commit(`hive: tasks (${cards.length})`);
    return true;
  }

  private mailRelatedChanges(notices: RelatedNotice[]): void {
    if (!notices.length) return;
    const boss = this.registry().godId ?? 'god';
    for (const { source, changes, asks } of notices) {
      this.routeMessage(this.normalize({
        to: boss,
        act: 'inform',
        subject: `Related card changed: ${source}`,
        digest: true,
        body: `${source} -> ${changes.join(' / ')}. Open asks that may need rewording: ${asks.join(', ')}.`
      }, 'harness'));
    }
  }

  /** Route a human answer already recorded on card `taskId`: a blocked worker card goes
   *  to todo and its assignee gets the answer. The Boss is mailed only when the answer
   *  reads like a scope or model change, is an approval (the Boss merges), or when the
   *  harness cannot route it (no live worker assignee, or the ledger refused the unblock).
   *  A card whose open question carries an approve action (ask_lime on_approve) is merged
   *  by the harness itself on a bare approve; see approvedMerge.ts. Returns who was mailed. */
  routeHumanAnswer(taskId: string, q: string, a: string): { assignee: string | null; boss: boolean } {
    const ledger = this.readLedger() ?? [];
    const task = ledger.find((t) => !!t && typeof t === 'object' && (t as { id?: unknown }).id === taskId) as HiveTask | undefined;
    const reg = this.registry();
    const godId = reg.godId ?? 'god';
    // routed: the harness already acted on the answer (held, re-queued, released), so the Boss reads it as a digest line.
    const toBoss = (extra?: string, workerMailed = !!extra, routed = false): { assignee: string | null; boss: boolean } => {
      this.mailBossAnswer(task ?? { id: taskId }, q, a, extra, routed);
      return { assignee: workerMailed ? (task?.assignee ?? null) : null, boss: true };
    };
    // Lime's approve is recorded on the card before any route, including the Boss-only ones below.
    const askedAction = askedApproveAction(task, q);
    if (task && approveAsked(task, q) && classifyApproveAnswer(a, !!askedAction) === 'approve' && task.status !== 'done') {
      // Lime approves the tokens he was shown: a card whose tokens moved since the ask is not approved, the Boss hears.
      if (askedAction && tokensMovedSinceAsk(askedAction.tokensAtAsk, (task as { tokens?: unknown }).tokens)) return toBoss(TOKENS_MOVED_NOTE, false);
      this.recordApprovalFromAnswer(task, a, askedAction);
    }
    const assignee = typeof task?.assignee === 'string' ? task.assignee : '';
    const agent = assignee ? reg.agents[assignee] : undefined;
    if (!task || !agent || agent.isGod || assignee === godId || isBacklogged(task)) return toBoss();
    // An archived worker still has its approved merge run: a rebase it cannot do moves the card to a free worker (settleApprovedMerge).
    if (agent.archived && !(task.approveAction && task.approveAction.q === q && !task.approveAction.pendingRebase && classifyApproveAnswer(a, true) === 'approve')) return toBoss();
    // The Boss's pick between options names a winner the assignee may not be; the Boss dispatches it.
    if (bossAskedOptions(task, q, godId)) return toBoss(`The harness did not mail ${assignee} or move the card: this answer picks between options you offered. Dispatch the chosen option yourself.`, false);
    const action = task.approveAction && task.approveAction.q === q && !task.approveAction.pendingRebase ? task.approveAction : undefined;
    if (action) {
      const kind = classifyApproveAnswer(a, true);
      if (kind === 'ambiguous') {
        if (!task.review) this.patchTask(task.id, { review: { requestedAt: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
        return toBoss(AMBIGUOUS_NOTE, false);
      }
      if (kind === 'approve') {
        if (task.status === 'done' || isBacklogged(task)) return toBoss(bossExceptionNote(action, `the card is ${isBacklogged(task) ? 'backlogged' : task.status}, not open`), false);
        return this.mergeApprovedCard(task, action, a);
      }
    }
    // A card in merge review (typed review) without on_approve stays with the Boss and notifies the Boss only.
    if (APPROVAL_ANSWER.test(a) || (!action && inReview(task))) {
      if (!task.review) this.patchTask(task.id, { review: { requestedAt: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
      return toBoss();
    }
    const spent: Partial<HiveTask> = action ? { approveAction: undefined } : {};
    // A change request on a merge ask for a single-card spawned worker's card releases the card to the pool
    // and retires that worker, so the request is never mailed to a worker spawned for this card alone (card 2009).
    const release = action ? singleCardChangeRequestRelease(task, this.spawnedWorkersList()) : undefined;
    if (release) {
      const line = `Change request from Lime, answered on a single-card worker's card: "${a}". Released to the pool; ${release.archive} archived.`;
      const notes = joinNote((task as { notes?: unknown }).notes, line) ?? (task as { notes?: unknown }).notes;
      const next = (ledger as HiveTask[]).map((t) => t?.id === taskId ? { ...t, ...release.patch, ...spent, notes, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined } as HiveTask : t);
      if (this.writeTasks(next)) {
        this.setArchived(release.archive, true);
        return toBoss(`The change request on ${taskId} released the card to the pool and archived ${release.archive}; the next pool worker takes it with the answer in its notes.`, false, true);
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
    const boss = !pickedOfferedOption(task, q, a) && answerNeedsBoss(a);
    this.appendLog({ kind: 'human-answer-routed', id: taskId, assignee, unblocked, boss });
    if (unblocked && this.isLive(assignee)) this.startFresh(assignee, taskId);
    if (boss) return toBoss(bossAnswerNote(task, unblocked));
    return { assignee, boss: false };
  }

  private isLive(agentId: string): boolean {
    return !!this.liveAgentSource?.().includes(agentId);
  }

  /** Card 2478: harness work for a worker is a card move, never mail into a live session. The card goes to todo with the
   *  instructions in its notes, its review and gate waits end, and a fresh session (or the pool) takes it from there. */
  private cardMove(cardId: string, instructions: string, extra: Partial<HiveTask> = {}): boolean {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const card = ledger.find((t) => !!t && t.id === cardId);
    if (!card || card.status === 'done' || !card.assignee) return false;
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, status: 'todo', notesAppend: oneLine(instructions, REWORK_NOTE_MAX) } });
    if (!plan.ok || plan.kind !== 'patch') return false;
    const patch: Partial<HiveTask> = { ...(plan.patch as Partial<HiveTask>), ...extra };
    if (card.review !== undefined) patch.review = undefined;
    if (card.verifying !== undefined) patch.verifying = undefined;
    if (!this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
    const owner = typeof extra.assignee === 'string' && extra.assignee ? extra.assignee : card.assignee;
    this.appendLog({ kind: 'card-move', id: cardId, assignee: owner, ...(owner !== card.assignee ? { from: card.assignee } : {}), note: oneLine(instructions, 160) });
    this.startOrRequeueTodoCard(cardId, owner);
    return true;
  }

  /** A worker that can take over a card whose own worker is unavailable: not the Boss or an assistant, switched on, and on no doing card. */
  private freeWorkerFor(ledger: HiveTask[], exceptId: string): { id: string; live: boolean } | undefined {
    const live = new Set(this.liveAgentSource?.() ?? []);
    const free = [...this.knownPoolWorkers()].filter((id) => !this.isAgentUnavailableOrOff(id)
      && !ledger.some((t) => !!t && t.assignee === id && t.status === 'doing' && t.id !== exceptId));
    const id = free.find((x) => live.has(x)) ?? free[0];
    return id ? { id, live: live.has(id) } : undefined;
  }

  private startFresh(agentId: string, cardId: string, repick?: boolean): void {
    try { this.freshStartHook?.(agentId, cardId, repick); } catch (e) { console.error('[answer-hold] fresh start failed:', e); }
  }

  /** Restart a live worker fresh on a newly assigned or returned card if it is free. */
  private startFreshIfFree(agentId: string, cardId: string, repick?: boolean): void {
    if (!this.isLive(agentId)) return;
    // A doing card only holds a session that is mid-turn: a session that ended its turn is not working on it.
    const busyOn = this.busyCardOf(agentId, cardId, (this.readLedger() ?? []) as HiveTask[]);
    if (busyOn && this.agentIdleSource?.(agentId) !== true) {
      this.appendLog({ kind: 'fresh-start-deferred', agentId, card: cardId, busyOn });
      return;
    }
    this.startFresh(agentId, cardId, repick);
  }

  /** Start a worker fresh on a todo card, or re-queue a pool card when its assignee isn't free
   *  (never one whose done awaits the Boss, card 2428). */
  private startOrRequeueTodoCard(cardId: string, assignee: string): void {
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
  private buildReworkPatch(sender: string, msg: HiveMessage, ledger: HiveTask[]):
    | { ok: false; id: string; reason: string }
    | { ok: true; id: string; card: HiveTask; assignee: string; reopen: boolean; poolRequeue: boolean; escalated: boolean; target: ReturnType<HiveManager['escalationTargetFor']> | undefined; patch: Partial<HiveTask> } {
    const cardId = msg.rework as string;
    const card = ledger.find((t) => !!t && t.id === cardId);
    const assignee = card?.assignee;
    if (!card || !assignee || assignee !== msg.to || sender === assignee || card.status === 'done') {
      return { ok: false, id: cardId, reason: !card ? 'no such card' : card.status === 'done' ? 'card is done' : 'card is not the recipient\'s' };
    }
    const now = new Date().toISOString();
    const depsBlocked = isBlockedByDeps(card as TaskLike, ledger as TaskLike[]);
    // A send-back returns a pool card to the pool every time, busy worker or free: the fixes are on the card, so the
    // next free eligible worker takes it from the brief and branch (Lime 12-08, card 2409). A directly assigned card
    // keeps its assignee.
    const poolRequeue = card.assignment === 'pool';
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
    const reworkText = [oneLine(msg.subject, 200), oneLine(msg.body, REWORK_NOTE_MAX)].filter(Boolean).join(': ');
    const plan = planTaskMessage({
      act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now,
      closingTime: this.closingTimeSource?.() ?? false,
      poolWorkers: this.poolWorkerCountSource?.(),
      body: { id: cardId, ...(reopen ? { status: 'todo' } : {}), ...(msg.body ? { briefAppend: review ? `Review send-back ${reviewSendBacks}: ${msg.subject}\n${msg.body}` : `Send-back ${sendBacks} from ${sender}: ${msg.subject}\n${msg.body}` } : {}), notesAppend: `rework from ${sender}: ${reworkText}${escalate ? `\n${target ? escalationLine(sender, oneLine(escalate.reason, 200), target, true) : `escalated to top by ${sender} on send-back: ${oneLine(escalate.reason, 200)}`}` : ''}` }
    });
    if (!plan.ok || plan.kind !== 'patch') return { ok: false, id: cardId, reason: String(plan.ok ? 'not a patch' : plan.reason) };
    const answer = [oneLine(msg.subject, 200), oneLine(msg.body, 600)].filter(Boolean).join(': ');
    const patch: Partial<HiveTask> = {
      ...(plan.patch as Partial<HiveTask>),
      ...(design ? {} : { sendBacks }),
      ...(review ? { reviewSendBacks } : {}),
      sendBackHistory: [...(Array.isArray(card.sendBackHistory) ? card.sendBackHistory : []), { answer, when: now }]
    };
    const rejected = this.cardWorkHead(card);
    if (rejected) patch.sentBackHead = { head: rejected, at: now, by: sender };
    const landed = landedTestsStep(card as unknown as StepsCard & Record<string, unknown>, sender, now);
    if (landed) patch.stepsDone = [...(Array.isArray(card.stepsDone) ? card.stepsDone : []), landed] as HiveTask['stepsDone'];
    // The rework ends the done's Boss review and Camp gate waits, as a Boss todo/doing patch does (taskPatch).
    if (card.review !== undefined) patch.review = undefined;
    if (card.verifying !== undefined) patch.verifying = undefined;
    // An escalation lasts one round: a send-back without escalate ends the one on the card.
    if (!escalate && card.escalation) patch.escalation = null;
    if (escalate) {
      const reason = escalate.reason.trim();
      patch.escalation = { reason, by: sender, at: now, source: 'send-back', step: currentStep(card).number, ...(target ? { tier: target.tier, ...(target.from ? { from: target.from } : {}) } : {}) };
      patch.escalationHistory = [...(Array.isArray(card.escalationHistory) ? card.escalationHistory : []), { who: sender, when: now, reason }];
    }
    return { ok: true, id: cardId, card, assignee, reopen, poolRequeue, escalated: !!escalate, target, patch };
  }

  /** The Boss's note when Camp's own send-back moved a card up a model (reviewEscalation). */
  private reviewEscalatedNote(cardId: string | undefined): string {
    const card = cardId ? ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === cardId) : undefined;
    return card?.escalation?.by === 'harness' && card.escalation.source === 'send-back'
      ? `\nThis is review send-back ${card.reviewSendBacks ?? card.sendBacks}: Camp moved the card up one model. If the approach keeps failing, rethink the card rather than its edges.`
      : '';
  }

  /** Refuse a rework send before delivery: receipt written, log kept, the sender told by the quarantine mail. */
  /** The work head a rework of `msg.rework` records (see buildReworkPatch), read so gitPends can warm it. */
  private reworkWorkHead(msg: HiveMessage): void {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const card = ledger.find((t) => !!t && t.id === msg.rework);
    if (card) this.cardWorkHead(card);
  }

  private refuseRework(sender: string, partial: Partial<HiveMessage>, msg: HiveMessage): void {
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
   *  buildReworkPatch before delivery, so a refused rework delivers nothing; only a ledger
   *  change between that check and this write can still refuse here. */
  private applyRework(sender: string, msg: HiveMessage): TaskEditOutcome {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const built = this.buildReworkPatch(sender, msg, ledger);
    if (!built.ok) {
      this.appendLog({ kind: 'rework-ignored', from: sender, to: msg.to, id: built.id, reason: built.reason });
      return { ok: false, id: built.id, reason: built.reason };
    }
    // escalated, not msg.escalate: Camp's own review send-back escalates with escalate:false on the message (card 2409).
    const { id: cardId, assignee, reopen, poolRequeue, escalated, target, patch } = built;
    const escalateLog = { escalate: escalated, ...(target ? { escalateTo: target.to, escalateTier: target.tier, ...(target.from ? { escalateFrom: target.from } : {}) } : {}) };
    if (poolRequeue) {
      // The approve action and passed review were for the old head: left on, the pool would refuse the card (2400).
      if (!this.requeuePoolCard(cardId, '', { ...patch, requeuedFrom: assignee, approveAction: undefined, reviewPassed: undefined })) return { ok: false, id: cardId, reason: 'the ledger changed under the rework; send it again' };
      this.appendLog({ kind: 'rework', from: sender, id: cardId, assignee, reopened: true, requeued: true, ...escalateLog });
      return { ok: true, id: cardId, applied: patch, requeued: true };
    }
    if (!this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return { ok: false, id: cardId, reason: 'the ledger changed under the rework; send it again' };
    this.appendLog({ kind: 'rework', from: sender, id: cardId, assignee, reopened: reopen, ...escalateLog });
    this.startFreshIfFree(assignee, cardId, escalated);
    return { ok: true, id: cardId, applied: patch };
  }

  /** The id of another card of `agentId` in doing while its session is live, else null. */
  private busyCardOf(agentId: string, exceptId: string, ledger: HiveTask[]): string | null {
    if (!this.isLive(agentId)) return null;
    return ledger.find((t) => !!t && t.id !== exceptId && t.assignee === agentId && t.status === 'doing' && !isCardBlocked(t, ledger))?.id ?? null;
  }

  /** Deliver the oldest answer held for `agentId` if it is free now: card to todo, answer mailed, and a live idle session handed to the fresh-start hook. */
  private releaseHeldAnswer(agentId: string): boolean {
    const ledger = (this.readLedger() ?? []) as HiveTask[];
    const held = ledger
      .filter((t) => !!t && t.heldAnswer?.for === agentId && t.status !== 'done')
      .sort((x, y) => String(x.heldAnswer?.since).localeCompare(String(y.heldAnswer?.since)))[0];
    if (!held || this.busyCardOf(agentId, held.id, ledger)) return false;
    const latest = Array.isArray(held.humanQA) ? [...held.humanQA].reverse().find((i) => i && typeof i === 'object' && (i as { a?: unknown }).a && !(i as { dismissedAt?: unknown }).dismissedAt) as { q?: string; a?: string } | undefined : undefined;
    const depsOpen = isBlockedByDeps(held as TaskLike, ledger as TaskLike[]);
    const plan = planTaskMessage({
      act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(),
      closingTime: this.closingTimeSource?.() ?? false,
      body: { id: held.id, ...(depsOpen ? {} : { status: 'todo' }), notesAppend: `Held answer released: ${agentId} is free; harness mailed it` }
    });
    if (!plan.ok || plan.kind !== 'patch' || !this.patchTask(held.id, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), heldAnswer: undefined })) return false;
    this.send({ to: agentId, act: 'inform', subject: `HUMAN ANSWER on ${held.id}`, body: assigneeAnswerBody(held, latest?.q ?? '', latest?.a ?? '', !depsOpen) }, 'human');
    this.appendLog({ kind: 'human-answer-released', id: held.id, assignee: agentId });
    if (!depsOpen && this.isLive(agentId)) this.startFresh(agentId, held.id);
    return true;
  }

  /** Every desktop and phone dismissal lands in patchTask, so the Boss mail lives here. */
  private mailDismissedAsks(before: HiveTask, after: HiveTask): void {
    for (const ask of newlyDismissedAsks(before, after)) {
      let ends: LooseEnds = { branches: [], worktrees: [], folders: [] };
      try { ends = looseEnds(after, { repos: this.ffMergeDeps?.repos, git: this.ffMergeDeps?.git, hiveRoot: this.root() }); } catch { /* the mail still goes, without the list */ }
      this.send({ to: 'god', act: 'inform', subject: `ASK DISMISSED on card ${after.id}: "${after.title ?? after.id}"`, body: dismissMailBody(after, ask, ends) }, 'human');
    }
  }

  /** The card `cardId` and its result stamped `resultAt`, from the on-disk ledger. */
  private findResult(cardId: string, resultAt: string): { task: HiveTask; result: CardResult } | null {
    const task = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as { id?: unknown }).id === cardId) as HiveTask | undefined;
    const result = Array.isArray(task?.results) ? task.results.find((r) => isCardResult(r) && r.at === resultAt) : undefined;
    return task && result ? { task, result } : null;
  }

  /** Lime's reply to a result: mailed to the card's worker (when it has one and the card is not done) and the Boss with the
   *  result quoted, and recorded in the card notes. The card's status is left alone. */
  replyToResult(cardId: string, resultAt: string, reply: string): { ok: boolean; assignee: string | null; boss: boolean; error?: string } {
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
    if (worker) this.send({ to: worker, act: 'inform', subject, body }, 'human');
    this.send({ to: godId, act: 'inform', subject, body: worker ? `${body}\n\n(also mailed ${worker})` : body }, 'human');
    this.appendLog({ kind: 'result-reply', id: cardId, at: result.at, assignee: worker });
    return { ok: true, assignee: worker, boss: true };
  }

  /** File a todo card for the Boss to route, linked to `cardId` by followUpOf: Lime's note first, then the
   *  result quoted. A follow-up without a note is refused, since the result alone does not say what he wants. */
  followUpFromResult(cardId: string, resultAt: string, note: string): { ok: boolean; cardId?: string; error?: string } {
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
  followUpFromDesignReview(cardId: string, findings: string[]): { ok: boolean; cardId?: string; reason?: string } {
    const task = (this.readLedger() ?? []).find((t) => !!t && (t as HiveTask).id === cardId) as HiveTask | undefined;
    if (!task) return { ok: false, reason: `no card ${cardId}` };
    const godId = this.registry().godId ?? 'god';
    const taken = new Set((this.readLedger() ?? []).map((t) => (t as { id?: unknown })?.id));
    let id = `followup-${cardId}`;
    for (let n = 2; taken.has(id); n++) id = `followup-${cardId}-${n}`;
    const title = `Design follow-up to ${task.title ?? cardId}`;
    const description = [`Camp's design review of ${cardId} found these gaps outside its fix's scope (or new after round 2), so they did not send the design back:`, ...findings.map((f, i) => `${i + 1}. ${f}`)].join('\n');
    const card = { id, title, description, followUpOf: cardId, assignee: godId, project: task.project, status: 'todo', dependsOn: [], priority: DEFAULT_PRIORITY, createdAt: new Date().toISOString() } as HiveTask;
    if (!this.addTask(card)) return { ok: false, reason: `could not add card ${id} to tasks.json` };
    this.appendCardNote(cardId, `design review filed follow-up ${id} (${findings.length} finding${findings.length === 1 ? '' : 's'} outside this card's scope)`);
    this.send({ to: godId, act: 'inform', subject: `Design follow-up filed as ${id}`, body: `${id} holds ${findings.length} design-review finding(s) from ${cardId}; set its assignee and priority, then route it.`, digest: true } as Partial<HiveMessage>, 'design-review');
    this.appendLog({ kind: 'design-review-follow-up', id, from: cardId, findings: findings.length });
    return { ok: true, cardId: id };
  }

  /** Answers already mailed to the Boss, by card id + the answer's answeredAt: the held merge's later steps (review wait,
   *  send-back, rebase request, retry) route the same answer again and must not mail it again. */
  private readonly bossMailedAnswers = new Set<string>();

  private mailBossAnswer(card: { id: string; title?: string; assignee?: string }, q: string, a: string, extra?: string, routed = false, needsBoss = false): void {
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
    this.send({ to: 'god', act: 'inform', subject: `HUMAN ANSWER on task "${card.title ?? card.id}"`, body: full, ...(routed ? { digest: true } : {}) }, 'human');
  }

  private approvedMergeDeps: { scratchRoot?: string; cleanup?: () => boolean; rebaseTimeoutMs?: number } = {};
  /** `cleanup` turns on the post-merge worktree removal (config harnessMergeCleanup, on by default). */
  setApprovedMergeDeps(deps?: { scratchRoot?: string; cleanup?: () => boolean; rebaseTimeoutMs?: number }): void {
    this.approvedMergeDeps = deps ?? {};
  }

  /** Card id -> the timer that hands a held approved merge to the Boss when no done follows. */
  private readonly rebaseTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private armRebaseTimeout(cardId: string, requestedAt: string): void {
    this.clearRebaseTimeout(cardId);
    const wait = this.approvedMergeDeps.rebaseTimeoutMs ?? APPROVED_REBASE_TIMEOUT_MS;
    const since = Date.parse(requestedAt);
    const left = Number.isFinite(since) ? Math.max(0, since + wait - Date.now()) : wait;
    const timer = setTimeout(() => {
      this.rebaseTimers.delete(cardId);
      try { this.expireApprovedRebase(cardId, requestedAt, wait); } catch { /* keep the process alive */ }
    }, left);
    timer.unref?.();
    this.rebaseTimers.set(cardId, timer);
  }

  private clearRebaseTimeout(cardId: string): void {
    const timer = this.rebaseTimers.get(cardId);
    if (timer) clearTimeout(timer);
    this.rebaseTimers.delete(cardId);
  }

  /** Re-arms the rebase timeouts of held approved merges recorded in the ledger, from
   *  their request time, so an app restart does not leave one waiting forever. */
  resumeApprovedRebaseTimers(): void {
    for (const t of this.readLedger() ?? []) {
      const card = t as HiveTask;
      const held = card && typeof card === 'object' && card.status !== 'done' ? card.approveAction?.pendingRebase : undefined;
      if (held) this.armRebaseTimeout(card.id, held.requestedAt ?? held.approvedAt);
    }
  }

  /** The wait for the worker's rebase done ran out: the Boss takes the merge over. A
   *  request made since (a later round) or a settled card leaves it alone. */
  private expireApprovedRebase(cardId: string, requestedAt: string, waitedMs: number): void {
    const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
    const action = card?.approveAction;
    const held = action?.pendingRebase;
    if (!card || !action || !held || card.status === 'done' || (held.requestedAt ?? held.approvedAt) !== requestedAt) return;
    this.settleApprovedMerge(card, action, held.answer, { kind: 'exception', reason: rebaseTimeoutReason(card.assignee ?? '', waitedMs) });
  }

  /** Approved merges whose cherry-picked scoped tests are still running, keyed by target repo: the repo is held
   *  until each settles, so no other approved merge touches it meanwhile. */
  private approvedRuns = new Map<string, { cardId: string; settled: Promise<void> }>();

  /** Resolves once no approved-merge test run is in flight (tests and the Boss's fixtures wait on it). */
  async approvedRunsIdle(): Promise<void> {
    while (this.approvedRuns.size) await Promise.all([...this.approvedRuns.values()].map((r) => r.settled));
  }

  private mergeApprovedCard(task: HiveTask, action: ApproveAction, answer: string): { assignee: string | null; boss: boolean } {
    task = this.recordLimeApproval(task, answer, action);
    // The code review is its own gate: Lime's yes is recorded, and the accept's replay lands the merge (limeApprovalCovers).
    if (this.reviewFlowOn() && !task.reviewPassed && this.openReviewCardsOf(task.id).length) {
      this.appendLog({ kind: 'approved-merge-awaits-review', id: task.id, branch: action.branch });
      return { assignee: null, boss: false };
    }
    const busy = this.approvedRuns.get(action.repo);
    if (busy) {
      this.mailBossAnswer(task, action.q ?? '', answer, `${action.target} is busy: the scoped tests for ${busy.cardId} are still running after a cherry-pick. ${task.id} stays as it is; approve again once that run settles.`);
      return { assignee: null, boss: true };
    }
    const tokensErr = task.project === 'PokeCamp' ? tokensError((task as { tokens?: unknown }).tokens) : undefined;
    const review = task.project === 'PokeCamp' && !tokensErr ? tokensReviewText((task as { tokens?: unknown }).tokens) : undefined;
    const attempt: MergeAttempt = task.project === 'PokeCamp' && !review
      ? { kind: 'exception', reason: `send the typed tokens field (patch_card tokens) before asking Lime for merge approval: ${tokensErr}` }
      : attemptApprovedMerge(action, action.pendingRebase?.patchIds, this.mergeReviewLookup(action.repo), gateResolutionsOf(task));
    if (attempt.kind === 'review-wait') return this.holdForMergeReview(task, action, answer, attempt.head);
    if (attempt.kind === 'review-blocked') return this.sendBackForMergeReview(task, action, answer, attempt.head, attempt.blocking);
    if (attempt.kind === 'tests-pending') return this.holdApprovedRun(task, action, answer, attempt.done, review);
    return this.settleApprovedMerge(task, action, answer, attempt, review);
  }

  private mergeReviewLookup(repo: string): ReviewLookup | undefined {
    const reviewer = this.mergeReviewer;
    return reviewer ? (head) => reviewer.reviewStatus(repo, head) : undefined;
  }

  /** Approved merges waiting on a merge review, by card, with the head each waits for: a second approve of the same
   *  head neither mails the Boss nor starts a second review. */
  private reviewWaits = new Map<string, string>();

  /** Lime approved a head whose merge review has not landed: nothing merges, the Boss hears once, and the merge
   *  is tried again when the review ends. */
  private holdForMergeReview(task: HiveTask, action: ApproveAction, answer: string, head: string): { assignee: string | null; boss: boolean } {
    const reviewer = this.mergeReviewer;
    if (!reviewer || this.reviewWaits.get(task.id) === head) return { assignee: null, boss: false };
    this.reviewWaits.set(task.id, head);
    this.appendLog({ kind: 'approved-merge-review-wait', id: task.id, branch: action.branch, head });
    this.mailBossAnswer(task, action.q ?? '', answer, `waiting on merge review of ${head.slice(0, 8)}: Lime approved ${action.branch}, but the harness lands a head only after its merge review has no unresolved blocking finding. The merge retries when the review lands.`);
    const retry = (): void => {
      if (this.reviewWaits.get(task.id) !== head) return;
      this.reviewWaits.delete(task.id);
      try {
        const card = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined;
        const held = card?.approveAction;
        if (!card || card.status === 'done' || !held || held.q !== action.q) return;
        // A review that settled with no stored run and no skip leaves nothing to merge on: re-holding would
        // start review after review, so it goes to the Boss as a failed review.
        if (reviewer.reviewStatus(action.repo, head).state === 'none') {
          this.settleApprovedMerge(card, held, answer, { kind: 'exception', reason: `the merge review of ${head.slice(0, 8)} ended without a recorded result, so the harness did not merge ${action.branch}` });
          return;
        }
        this.mergeApprovedCard(card, held, answer);
      } catch (e) {
        this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: `retrying after the merge review threw: ${e instanceof Error ? e.message : String(e)}` });
      }
    };
    void reviewer.reviewBranch({ repo: action.repo, branch: action.branch, head, base: action.target, card: reviewCardBrief(task), ...(task && typeof task.id === 'string' ? { cardId: task.id } : {}) }).then(retry, retry);
    return { assignee: null, boss: true };
  }

  /** The approved head has unresolved blocking merge review findings: nothing merges, and the card goes back to its worker. */
  private sendBackForMergeReview(task: HiveTask, action: ApproveAction, answer: string, head: string, blocking: string[]): { assignee: string | null; boss: boolean } {
    const worker = task.assignee ?? '';
    const subject = `Rework ${task.id}: blocking merge review findings`;
    const body = `Lime approved ${action.branch}, but its merge review found blocking issue(s) @ ${head.slice(0, 8)}, so the harness did not merge it:\n${blocking.join('\n')}`;
    const out = this.applyRework('harness', { id: 'merge-review', from: 'harness', to: worker, act: 'request', subject, body, rework: task.id, escalate: false, timestamp: new Date().toISOString() } as unknown as HiveMessage);
    if (!out.ok) {
      return this.settleApprovedMerge(task, action, answer, { kind: 'exception', reason: `blocking merge review finding(s) on ${head.slice(0, 8)} (${blocking.join('; ')}), but the send-back was refused: ${out.reason}` });
    }
    const requeued = !!out.requeued;
    const approved = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined;
    this.patchTask(task.id, { approveAction: undefined, ...(approved?.limeApproval ? { limeApproval: { ...approved.limeApproval, findingFixFrom: head } } : {}) } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'approved-merge-review-blocked', id: task.id, branch: action.branch, head, findings: blocking.length, ...(requeued ? { requeued: true } : {}) });
    this.mailBossAnswer(task, action.q ?? '', answer, `The merge review of ${head.slice(0, 8)} has ${blocking.length} blocking finding(s), so the harness did not merge and ${requeued ? 're-queued the card to the pool' : `sent the card back to ${worker || 'its worker'}`}: ${blocking.join('; ')}`);
    return { assignee: requeued ? null : worker, boss: true };
  }

  /** The cherry-picked commits are on the target and their tests run off the main thread: the repo is held, and
   *  the outcome settles the card when the run ends (a red run has already put the target back). */
  private holdApprovedRun(task: HiveTask, action: ApproveAction, answer: string, done: Promise<SettledAttempt>, review?: string): { assignee: string | null; boss: boolean } {
    const repo = action.repo;
    const finish = (attempt: SettledAttempt): void => {
      // Settle against the card as it is now: the ledger may have moved while the run was going.
      const now = ((this.readLedger() ?? []) as unknown[]).find((t) => (t as HiveTask | null)?.id === task.id) as HiveTask | undefined ?? task;
      try {
        this.settleApprovedMerge(now, action, answer, attempt, review);
      } catch (e) {
        this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: `settling the test run threw: ${e instanceof Error ? e.message : String(e)}` });
      }
    };
    const settled = done
      .catch((e): SettledAttempt => ({ kind: 'exception', reason: `the scoped test run could not finish: ${e instanceof Error ? e.message : String(e)}` }))
      .then((attempt) => { this.approvedRuns.delete(repo); finish(attempt); });
    this.approvedRuns.set(repo, { cardId: task.id, settled });
    return { assignee: task.assignee ?? null, boss: true };
  }

  /** Writes Lime's approve of an ask onto the card: the top-level limeApproval of the asked merge action and the tokens one. */
  private recordApprovalFromAnswer(task: HiveTask, a: string, askedAction?: ApproveAction): void {
    if (askedAction) {
      const answeredAt = new Date().toISOString();
      // A hold that predates approvalHeldAt is dated by the answer it is answered with, so approval lifts it; a later Boss re-hold stamps later and beats it.
      this.patchTask(task.id, { limeApproval: limeApprovalFor(askedAction, answeredAt), ...(task.approvalRequired === true && !task.approvalHeldAt ? { approvalHeldAt: answeredAt } : {}) } as Partial<Omit<HiveTask, 'id'>>);
    }
    this.recordLimeApproval(task, a, askedAction);
  }

  /** Re-records Lime's good on every open net higher PokeCamp card that has it in humanQA but no tokens.limeApproval
   *  (his answer was dropped before the snapshot rule: cards 2409, 2961, 2067). Writes only; no worker is mailed. */
  replayRecordedApprovals(): string[] {
    const replayed: string[] = [];
    for (const t of (this.readLedger() ?? []) as HiveTask[]) {
      if (!t || typeof t !== 'object' || t.project !== 'PokeCamp' || t.status === 'done') continue;
      const tokens = (t as { tokens?: unknown }).tokens;
      if (!tokensNetHigher(tokens) || tokensHasApproval(tokens)) continue;
      const qa = Array.isArray(t.humanQA) ? t.humanQA : [];
      for (let i = qa.length - 1; i >= 0; i--) {
        const e = qa[i] as { q?: unknown; a?: unknown };
        if (typeof e?.q !== 'string' || typeof e.a !== 'string' || !approveAsked(t, e.q)) continue;
        const asked = askedApproveAction(t, e.q);
        // Same rule as the live answer route: a good on an ask whose tokens moved since it was posted is not recorded.
        if (asked && tokensMovedSinceAsk(asked.tokensAtAsk, tokens)) break;
        if (classifyApproveAnswer(e.a, !!asked) === 'approve') {
          this.recordApprovalFromAnswer(t, e.a, asked);
          replayed.push(t.id);
        }
        break;
      }
    }
    if (replayed.length) this.appendLog({ kind: 'approval-replayed', ids: replayed });
    return replayed;
  }

  /** Lime approved this merge ask: the one place tokens.limeApproval is written, and only for a net higher card whose
   *  tokens still match the ones the approve action's ask showed him (its tokensAtAsk).
   *  The same write ends the net-higher hold (card 2181), so the close goes through on this answer. */
  private recordLimeApproval(task: HiveTask, answer: string, action?: ApproveAction): HiveTask {
    const tokens = (task as { tokens?: unknown }).tokens;
    if (task.project !== 'PokeCamp' || tokensError(tokens) || !tokensNetHigher(tokens) || tokensHasApproval(tokens)) return task;
    if (action && tokensMovedSinceAsk(action.tokensAtAsk, tokens)) return task;
    const next = { ...(tokens as Record<string, unknown>), limeApproval: `Lime approved the merge ask on ${new Date().toISOString().slice(0, 10)}: ${answer.trim().slice(0, 80)}` };
    const patch = { tokens: next, ...(task.netHigherHeld === true && task.approvalRequired === true ? { approvalRequired: false } : {}) } as Partial<Omit<HiveTask, 'id'>>;
    return this.patchTask(task.id, patch) ? { ...task, ...patch } as HiveTask : task;
  }

  /** Writes the outcome of one approved-merge attempt to the card and mails whoever it
   *  concerns: the worker on a merge or a rebase request, the Boss on anything else. */
  private settleApprovedMerge(task: HiveTask, action: ApproveAction, answer: string, attempt: SettledAttempt, review?: string): { assignee: string | null; boss: boolean } {
    const assignee = task.assignee ?? '';
    const q = action.q ?? '';
    const now = new Date().toISOString();
    const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
    const plan = (body: Record<string, unknown>): Partial<Omit<HiveTask, 'id'>> | null => {
      const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: task.id, ...body } });
      return p.ok && p.kind === 'patch' ? (p.patch as Partial<Omit<HiveTask, 'id'>>) : null;
    };
    this.clearRebaseTimeout(task.id);
    const exception = (reason: string): { assignee: string | null; boss: boolean } => {
      this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason });
      const p = plan({ notesAppend: `Lime approved; harness did not merge: ${reason}` });
      if (p) this.patchTask(task.id, { ...p, approveAction: undefined, review: { requestedAt: now } });
      this.mailBossAnswer(task, q, answer, bossExceptionNote(action, reason), false, true);
      return { assignee: null, boss: true };
    };

    if (attempt.kind === 'exception') return exception(attempt.reason);
    if (attempt.kind === 'needs-rebase') {
      const attempts = (action.pendingRebase?.attempts ?? 0) + 1;
      if (attempts > MAX_REBASE_ROUNDS) return exception(`${action.branch} still does not fast-forward onto ${action.target} after ${MAX_REBASE_ROUNDS} rebase request(s)`);
      const pendingRebase = { approvedAt: action.pendingRebase?.approvedAt ?? now, requestedAt: now, answer, approvedHead: action.pendingRebase?.approvedHead ?? attempt.approvedHead, patchIds: attempt.patchIds, attempts };
      const why = attempt.why;
      // Card 2478: the rebase is a card move. The held approval stays on the card and no review is set (a card awaiting
      // review is derived-blocked and would not seed the fresh session); the done retries the merge.
      // An archived, held or switched-off worker cannot rebase: the card moves to a free worker (a held approval keeps the card out of the pool).
      // Card 2178: a worker busy on another card is not waited on either; the rebase stays with it only when nobody is free.
      const unavailable = this.isAgentUnavailableOrOff(assignee);
      const busyOn = unavailable ? null : this.busyCardOf(assignee, task.id, ledger as HiveTask[]);
      const free = unavailable || busyOn ? this.freeWorkerFor(ledger as HiveTask[], task.id) : undefined;
      const owner = unavailable ? free?.id : busyOn ? free?.id ?? assignee : assignee;
      const notLive = free !== undefined && owner === free.id && !free.live;
      if (!owner) return exception(`${assignee} is unavailable and no free worker could take the rebase of ${action.branch} onto ${action.target}`);
      const lead = `Lime approved; the harness could not land ${action.branch} (${why}), so ${owner} rebases${owner !== assignee ? ` (moved from ${assignee}, who is ${busyOn ? `busy on ${busyOn}` : 'unavailable'})` : ''} and the harness retries the merge on the done`;
      if (!this.cardMove(task.id, `${lead}. Rebase ${action.branch} onto ${action.target} for ${task.id}: ${rebaseRequestBody(task, action, why)}`, { approveAction: { ...action, pendingRebase }, ...(owner !== assignee ? { assignee: owner, assignment: 'manual' } : {}) })) return exception('the ledger refused the rebase bookkeeping');
      this.armRebaseTimeout(task.id, now);
      this.appendLog({ kind: 'approved-merge-rebase', id: task.id, branch: action.branch, target: action.target, attempts, why });
      this.mailBossAnswer(task, q, answer, `The harness could not land ${action.branch} on ${action.target}: ${why}. ${owner || 'The worker'} was asked to rebase${notLive ? ' but is not live, so it starts only when it next wakes' : ''}; the held merge retries on its done.`);
      return { assignee: owner, boss: true };
    }

    const sha = attempt.head.slice(0, 8);
    const picked = attempt.kind === 'merged' && attempt.mode === 'cherry-pick';
    const verb = picked ? `cherry-picked ${action.branch} onto ${action.target} (now ${sha}), scoped tests green`
      : attempt.kind === 'merged' ? `fast-forwarded ${action.target} to ${sha}` : `found ${action.branch} already in ${action.target} (${sha})`;
    const broken = attempt.worktreeProblem?.broken ? ` Worker worktree broken: ${attempt.worktreeProblem.detail}` : '';
    // The landed target goes to its upstream, never forced; a failure or a missing upstream is reported, not retried.
    const pushed = this.pushApprovedTarget(task.id, action, attempt.kind === 'merged' ? attempt.head : attempt.tip);
    const pushNote = ` ${pushedText(pushed, action.target).replace(/^./, (c) => c.toUpperCase())}.`;
    const result = `Lime approved ("${answer}"); harness ${verb} from ${action.branch}.${pushNote}${broken}`;
    const p = plan({ status: 'done', result: review ? `${result}\n${review}` : result, notesAppend: result });
    const closed = !!p && this.patchTask(task.id, { ...p, approveAction: undefined });
    this.flushDeferredAsks();
    if (!closed) {
      this.appendLog({ kind: 'approved-merge-exception', id: task.id, branch: action.branch, target: action.target, reason: 'merged, but the ledger refused to close the card' });
      this.mailBossAnswer(task, q, answer, `The harness ${verb} on Lime's approve, but the ledger refused to close the card; close it yourself.`, false, true);
      return { assignee: null, boss: true };
    }
    this.appendLog({ kind: 'approved-merge', id: task.id, branch: action.branch, target: action.target, head: attempt.head, mode: attempt.kind === 'merged' && picked ? 'cherry-pick' : attempt.kind });
    const cleanup = this.postMergeCloseout({
      repo: action.repo, worktree: action.worktree, branch: action.branch, target: action.target,
      head: attempt.kind === 'merged' ? attempt.head : attempt.tip,
      ...(attempt.kind === 'merged' ? { before: attempt.before } : {}), workerId: assignee, picked
    }, 'approved-merge-cleanup', task.id);
    if (mergedWorkerMailNeeded(cleanup, attempt.worktreeProblem)) this.send({ to: assignee, act: 'inform', subject: `MERGED ${task.id}: ${action.branch} into ${action.target} (${sha})`, body: mergedWorkerBody(task, action, answer, attempt.head, cleanup, attempt.worktreeProblem, picked ? 'cherry-pick' : 'fast-forward', pushed) }, 'harness');
    if (picked) {
      // The harness landed commits the worker did not rebase: the Boss hears it; the worker only learns it merged.
      this.mailBossAnswer(task, q, answer, `The harness ${verb} from ${action.branch}.${pushNote}`);
      return { assignee, boss: true };
    }
    // Lime's approve led the answer and a note followed it: the merge stood on the approve word, so the Boss gets the note.
    const note = approveLeadNote(answer);
    if (note) {
      this.mailBossAnswer(task, q, answer, `Lime approved "${answer.trim().split(/\s+/)[0]}" and added a note, which the merge did not wait on: "${note}". The harness ${verb} from ${action.branch}.${pushNote}`);
      return { assignee, boss: true };
    }
    return { assignee, boss: false };
  }

  /** Pushes the approved target (never forced) through the shared land helper; a failure files the ASK ME. */
  private pushApprovedTarget(id: string, action: ApproveAction, head: string): PushOutcome {
    const out = this.landPush('approved-merge', action.repo, action.target, head, id, true);
    return { push: out.state === 'push-failed' ? 'failed' : out.state, ...(out.pushError ? { pushError: out.pushError } : {}) };
  }

  /** The land deps of the done and close merge routes: the ASK ME waits for the caller's own card patch (flushDeferredAsks), so a stale-ledger patch cannot overwrite it. */
  private ffLandDeps(): LandDeps {
    return { ...this.landDeps(), ask: (q, c) => { this.deferredAsks.push(q, c); } };
  }

  /** The merge deps with the repo map read from projects.json when setFfMergeDeps pinned none (card 2427). */
  private ffRepoDeps(): HarnessFfMergeDeps {
    return { ...this.ffMergeDeps, repos: this.ffMergeDeps?.repos ?? mergeRepos(this.root()) };
  }

  /** The deps every handleHarnessFfMerge call takes: always carries land deps, even when setFfMergeDeps was never called. */
  private ffDeps(): HarnessFfMergeDeps {
    return { ...this.ffRepoDeps(), land: this.ffMergeDeps?.land ?? this.ffLandDeps() } as HarnessFfMergeDeps;
  }

  /** Card 3045: the merge evaluation's git runs in this child, never on Camp's main thread. */
  private readonly mergeEval = new MergeEvalHost();
  /** A done's merge evaluation in the child, by outbox file; the done stays in the outbox until it settles. */
  private readonly ffEvals = new Map<string, FfEvalRun>();
  /** The settled evaluation the next autoFfMergeOnDone of a routed done takes in place of evaluating in place. */
  private presetFfResult: { result: HarnessFfMergeOutcome | null } | null = null;

  /** In place only with a fake git (tests) or no child entry; a real git runs in the child. */
  private ffEvalInPlace(): boolean {
    return !!this.ffMergeDeps?.git || !this.mergeEval.available();
  }

  private ffMergeInput(sender: string, msg: HiveMessage, tasks: readonly unknown[], closing: boolean, evidence: CampSuiteEvidence | undefined, dryRun: boolean, expectedHead?: string): FfMergeInput {
    const deps = this.ffRepoDeps();
    const local = deps.localOnlyAgents;
    return {
      sender, msg, tasks, repos: deps.repos ?? {},
      ...(local ? { localOnlyAgents: typeof local === 'function' ? local() : local } : {}),
      roster: Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name })),
      closing, ...(evidence ? { campSuite: evidence } : {}), dryRun, ...(expectedHead ? { expectedHead } : {}),
      wakeCardIds: this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg))
    };
  }

  /** The child's ASK ME and log calls from landAndPush, filed here in the order it made them. */
  private replayLand(calls: FfMergeEval['land']): void {
    const land = this.ffDeps().land;
    for (const c of calls) {
      try { if (c.kind === 'ask') land?.ask(c.question, c.cardId); else land?.log(c.entry); } catch (e) { console.error('[merge eval] land replay', e); }
    }
  }

  /** handleHarnessFfMerge for an async caller: in the child, in place when the child cannot run it. */
  private async ffMergeOffMain(sender: string, msg: HiveMessage, tasks: readonly unknown[], closing: boolean, evidence: CampSuiteEvidence | undefined, dryRun: boolean, expectedHead?: string): Promise<HarnessFfMergeOutcome | null> {
    const inPlace = (): HarnessFfMergeOutcome | null => {
      const roster = Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name }));
      return handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, closing, evidence, dryRun, expectedHead, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
    };
    if (this.ffEvalInPlace()) return inPlace();
    try {
      const v = await this.mergeEval.ffMerge(this.ffMergeInput(sender, msg, tasks, closing, evidence, dryRun, expectedHead));
      this.replayLand(v.land);
      return v.result;
    } catch (e) {
      this.appendLog({ kind: 'merge-eval-child-failed', branch: null, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) });
      return inPlace();
    }
  }

  /** prepareQueuedCampSuite in the child; in place with a fake git or when the child cannot run it. */
  private async prepareSuiteOffMain(plan: QueuedCampSuite, workerIdle?: () => boolean, prior?: CampSuiteEvidence): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
    if (this.ffEvalInPlace()) return prepareQueuedCampSuite(plan, this.ffMergeDeps?.git, workerIdle, prior);
    try {
      return await this.mergeEval.prepareSuite({ plan, ...(workerIdle ? { workerIdle: workerIdle() } : {}), ...(prior ? { prior } : {}) });
    } catch (e) {
      this.appendLog({ kind: 'merge-eval-child-failed', branch: plan.branch, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) });
      return prepareQueuedCampSuite(plan, this.ffMergeDeps?.git, workerIdle, prior);
    }
  }

  /** The router's gate for a done bound for autoFfMergeOnDone: 'pending' while its evaluation runs in the child (the
   *  done stays in the outbox, as a done's typecheck does), 'ready' once it settled (the next autoFfMergeOnDone takes
   *  it), 'inline' when autoFfMergeOnDone evaluates in place (a fake git, no child, or not a worker's done). */
  private ffMergeGate(full: string, msg: HiveMessage, evidence: CampSuiteEvidence | undefined): 'pending' | 'ready' | 'inline' {
    const reg = this.registry();
    if (msg.act !== 'done' || msg.from === reg.godId || reg.agents[msg.from]?.isGod || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return 'inline';
    const run = this.ffEvals.get(full);
    if (run && !run.settled) return 'pending';
    if (run) {
      this.ffEvals.delete(full);
      if (!run.value) {
        this.appendLog({ kind: 'merge-eval-child-failed', branch: null, reason: run.error ?? 'no result' });
        return 'inline';
      }
      this.replayLand(run.value.land);
      this.presetFfResult = { result: run.value.result };
      return 'ready';
    }
    if (this.ffEvalInPlace()) return 'inline';
    this.openLedgerBatch();
    if (!ffMergeRunsGit(msg.from, msg, this.ledgerBatch?.tasks ?? [], this.ffRepoDeps(), this.wakeCardsForDone(msg.from, msg, this.writtenAtOf(msg)))) return 'inline';
    // Each queued request holds the whole ledger until the child reads it; a done past the limit starts on the pass a settle triggers.
    if ([...this.ffEvals.values()].filter((e) => !e.settled).length >= FF_EVALS_IN_FLIGHT) return 'pending';
    const entry: FfEvalRun = { settled: false, done: Promise.resolve() };
    this.ffEvals.set(full, entry);
    const root = this.root();
    entry.done = this.mergeEval.ffMerge(this.ffMergeInput(msg.from, msg, this.ledgerBatch?.tasks ?? [], false, evidence, !!this.mergeReviewer))
      .then((v) => { entry.value = v; }, (e: unknown) => { entry.error = e instanceof Error ? e.message.split('\n')[0] : String(e); })
      .finally(() => {
        entry.settled = true;
        if (this.root() === root && this.ffEvals.get(full) === entry) try { this.routeOnce(); } catch (e) { console.error('[merge eval] route', e); }
      });
    return 'pending';
  }

  /** Card 2235: Camp files the weekly engine ledger ask itself, one card per week (id
   *  engine-ledger-<date>) for the Boss: a decision lands derived-blocked on ASK ME, a result
   *  lands closed on the Results tab, so neither wakes anyone. Skips while an earlier one is open. */
  fileEngineLedgerAsk(text: string, nowMs: number, input: Omit<EngineLedgerAskInput, 'openAskExists'>): EngineLedgerAsk['action'] {
    const ledger = (this.readLedger() ?? []) as HiveTask[];
    const openAskExists = ledger.some((t) => typeof t?.id === 'string' && t.id.startsWith(ENGINE_LEDGER_CARD_PREFIX) && hasOpenAsk(t));
    const ask = engineLedgerAsk(text, nowMs, { ...input, openAskExists });
    if (ask.action === 'skip') { this.appendLog({ kind: 'engine-ledger-ask', action: 'skip' }); return 'skip'; }
    const now = new Date(nowMs).toISOString();
    let id = `${ENGINE_LEDGER_CARD_PREFIX}${now.slice(0, 10)}`;
    for (let n = 2; ledger.some((t) => t?.id === id); n++) id = `${ENGINE_LEDGER_CARD_PREFIX}${now.slice(0, 10)}-${n}`;
    const card = {
      id, title: 'Weekly engine ledger', assignee: this.registry().godId ?? 'god', project: 'PokeCamp',
      status: 'todo', dependsOn: [], priority: DEFAULT_PRIORITY, createdAt: now
    } as HiveTask;
    const body = ask.action === 'decision'
      ? { id, humanQAAppend: { q: ask.questionMd, answers: ask.answers } }
      : { id, resultsAppend: { text: ask.questionMd, label: 'check' }, status: 'done', merge: false };
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [card], now, body });
    const ok = p.ok && p.kind === 'patch' && this.addTask({ ...card, ...(p.patch as Partial<HiveTask>) });
    this.appendLog({ kind: 'engine-ledger-ask', action: ask.action, id, ...(ok ? {} : { error: p.ok ? 'could not add the card' : p.reason }) });
    return ask.action;
  }

  private askedPushes = new Set<string>();
  /** Card 2232: the ASK ME and log sinks of every merge route's landAndPush. One ASK ME per target and head. */
  landDeps(): LandDeps {
    return {
      log: (e) => this.appendLog({ ...e }),
      ask: (question, cardId) => {
        const key = `${cardId ?? ''}|${question.split('\n')[0]}`;
        if (this.askedPushes.has(key)) return;
        this.askedPushes.add(key);
        const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
        const card = cardId ? ledger.find((t) => (t as HiveTask | null)?.id === cardId) : undefined;
        if (!cardId || !card) { this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: 'Push failed after a merge', body: question }, 'harness'); return; }
        const q = `${question}\n\nAnswer "Pushed" once the upstream is fixed and pushed, or "Leave local" to keep it unpushed.`;
        const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, humanQAAppend: { q, answers: ['Pushed', 'Leave local'] } } });
        if (!p.ok || p.kind !== 'patch' || !this.patchTask(cardId, p.patch as Partial<Omit<HiveTask, 'id'>>)) {
          this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: 'Push failed after a merge', body: question }, 'harness');
        }
      }
    };
  }

  /** Lands a merged target on every route: push (never forced), log, ASK ME on failure. */
  landPush(route: Parameters<typeof landAndPush>[0]['route'], repo: string, target: string, head: string, cardId?: string, deferAsk = false): LandOutcome {
    const deps = this.landDeps();
    return landAndPush({ route, repo, target, head, cardId }, deferAsk ? { ...deps, ask: (q, c) => { this.deferredAsks.push(q, c); } } : deps);
  }

  private deferredAsks = new DeferredAskQueue(() => { const r = this.root(); return r ? join(r, 'deferred-asks.json') : null; });
  /** True while a Boss close patch is mid-flight: its merge's ASK ME is flushed by that patch's own path, after its last card write. */
  private closeRouteOpen = false;
  /** The ASK ME of a push that failed while its card was still closing: filed after the close patch lands, so it is not overwritten. */
  private flushDeferredAsks(): void {
    const asks = this.deferredAsks.drain();
    for (const [q, c] of asks) this.landDeps().ask(q, c);
  }

  /** The shared post-merge closeout with this floor's flag, ledger and agents; the outcome
   *  (removed, refused or switched off) is always logged under `kind`. */
  private mergeListener?: (m: { repo: string; branch: string; target: string; head: string; before?: string }) => void;
  /** Called once per merge that reaches the post-merge closeout (every merge path). `before` is the target tip
   *  just before the merge, when the merge path recorded it. */
  setMergeListener(fn?: (m: { repo: string; branch: string; target: string; head: string; before?: string }) => void): void { this.mergeListener = fn; }

  /** The typed merge link: every harness merge path (auto-merge on done, at close, approved merge,
   *  review-passed) lands the merged commit on the card's merges[] so its close can find the review findings. */
  /** Records a finished headless wake on the card the agent is working (its doing card), with the step it was on.
   *  The models are what the session ran on; one run row per model. Nothing is written when the agent has no doing card. */
  recordCardModelRun(r: { agentId: string; models: string[]; requestedOnly?: boolean; effort?: string; start: string; end: string }): void {
    try {
      const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
      const card = ledger.find((t) => t && typeof t === 'object' && t.assignee === r.agentId && t.status === 'doing');
      if (!card) return;
      const provider = this.registry().agents[r.agentId]?.provider ?? 'claude';
      let step: number | undefined;
      try { step = currentStep(card as unknown as StepsCard).number; } catch { /* a card with no steps has none */ }
      let models = card.models;
      for (const model of r.models) models = recordModelRun(models, { agent: r.agentId, provider, model, ...(r.effort ? { effort: r.effort } : {}), ...(step ? { step } : {}), start: r.start, end: r.end, ...(r.requestedOnly ? { requestedOnly: true } : {}) });
      // A headless wake is one turn: its whole run is focused time, charged once to the first model.
      const focus = r.models[0] ? this.focusWith(card, { agent: r.agentId, model: r.models[0], effort: r.effort, ms: Date.parse(r.end) - Date.parse(r.start) }) : card.focus;
      this.patchTask(card.id, { models, ...(focus !== card.focus ? { focus } : {}) });
    } catch { /* a missing model record never fails a wake */ }
  }

  /** A PTY session showed the model it runs on (the inference-confirmed event): opens its run on the agent's doing card,
   *  with the effort the spawn passed and the step the card is on. Safe to call every beat: it does nothing while this session's run for the model is open on the card. */
  openPtyModelRun(r: { agentId: string; sessionId: string; model: string; effort?: string; start: string }): boolean {
    try {
      const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
      const card = ledger.find((t) => t && typeof t === 'object' && t.assignee === r.agentId && t.status === 'doing');
      if (!card) return false;
      const provider = this.registry().agents[r.agentId]?.provider ?? 'claude';
      let step: number | undefined;
      try { step = currentStep(card as unknown as StepsCard).number; } catch { /* a card with no steps has none */ }
      if ((card.models ?? []).some((m) => m.session === r.sessionId && m.model === r.model.trim() && m.end === m.start)) return true; // already open here
      // A new session, model or card on the same PTY replaces the earlier run: it ends where this one starts, with the
      // calls made since it opened (one session moving between cards splits its calls by card).
      const openOf = (t: HiveTask): boolean => !!t.models?.some((m) => m.agent === r.agentId && m.session && m.end === m.start);
      const calls = ledger.some((t) => t && typeof t === 'object' && openOf(t)) ? this.drainAgentCalls(r.agentId) : undefined;
      for (const t of ledger) {
        if (!t || typeof t !== 'object' || t.id === card.id || !openOf(t)) continue;
        this.patchTask(t.id, { models: closeAgentOpenRuns(t.models, r.agentId, r.start, calls) });
      }
      this.callSessionOfAgent.set(r.agentId, r.sessionId);
      const models = openSessionRun(closeAgentOpenRuns(card.models, r.agentId, r.start, openOf(card) ? calls : undefined), { agent: r.agentId, provider, model: r.model, session: r.sessionId, ...(r.effort ? { effort: r.effort } : {}), ...(step ? { step } : {}), start: r.start, end: r.start });
      this.patchTask(card.id, { models });
      return true;
    } catch { return false; /* a missing model record never fails a session */ }
  }

  /** Tool calls seen per PTY session since its run opened (each is one model call); flushed onto the run when it closes. */
  private sessionCalls = new Map<string, number>();
  private callSessionOfAgent = new Map<string, string>();

  /** One PostToolUse from the agent: counted against the session its open run named. */
  noteToolCall(agentId: string): void {
    const s = this.callSessionOfAgent.get(agentId);
    if (s) this.sessionCalls.set(s, (this.sessionCalls.get(s) ?? 0) + 1);
  }

  /** The calls counted for the agent's current session since its run opened, reset to zero for the run that follows. */
  private drainAgentCalls(agentId: string): number | undefined {
    const s = this.callSessionOfAgent.get(agentId);
    const n = s ? this.sessionCalls.get(s) : undefined;
    if (s) this.sessionCalls.delete(s);
    return n;
  }

  private takeSessionCalls(sessionId: string): number | undefined {
    const n = this.sessionCalls.get(sessionId);
    this.sessionCalls.delete(sessionId);
    for (const [agent, s] of this.callSessionOfAgent) if (s === sessionId) this.callSessionOfAgent.delete(agent);
    return n;
  }

  /** Card 2393: live turn timing from the same rows log.jsonl gets (model-pick, spawn, hook-event, stall-ladder). */
  private turnTracker = new TurnTracker();

  /** The card's focus with one more turn added, stamped with the card's current step and its difficulty. */
  private focusWith(card: HiveTask, seg: { agent: string; model: string; effort?: string; ms: number }): CardFocus | undefined {
    let step: number | undefined;
    let difficulty: string | undefined = typeof card.difficulty === 'string' ? card.difficulty : undefined;
    try {
      const cur = currentStep(card as unknown as StepsCard);
      step = cur.number;
      difficulty = cur.difficulty ?? difficulty;
    } catch { /* a malformed step list has no step */ }
    return addFocusSegment(card.focus, { ...seg, difficulty, step });
  }

  /** A PTY turn ended (card 2393): its time goes to the card the session was started on (or the card holding the
   *  session's open run), with the model and effort of that run. Nothing is charged when neither is known. */
  recordFocusedTurn(t: { agentId: string; sessionId?: string; start: number; end: number; model?: string; effort?: string }): void {
    try {
      const ms = t.end - t.start;
      if (!(ms > 0)) return;
      const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
      const isOpenRun = (m: CardModelRun): boolean => !!t.sessionId && m.session === t.sessionId && m.end === m.start;
      const runCard = ledger.find((c) => c && typeof c === 'object' && c.models?.some(isOpenRun));
      const run = runCard?.models?.filter(isOpenRun).pop();
      const cardId = this.sessionCardOf(t.agentId) ?? runCard?.id;
      const card = cardId ? ledger.find((c) => c?.id === cardId) : undefined;
      if (!card) return;
      const lastOwn = card.models?.filter((m) => m.agent === t.agentId).pop();
      const model = run?.model ?? t.model ?? lastOwn?.model;
      if (!model) return;
      const effort = run ? run.effort : t.effort ?? lastOwn?.effort;
      const focus = this.focusWith(card, { agent: t.agentId, model, effort, ms });
      if (focus !== card.focus) this.patchTask(card.id, { focus });
    } catch { /* focused time never fails a hook */ }
  }

  /** Fills focused time from log.jsonl turn events (estimated) on open and recently closed cards that have none. */
  backfillFocusFromLog(logText: string, nowMs = Date.now()): number {
    try {
      const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
      const empty = ledger.filter((c) => c && typeof c === 'object' && !c.focus);
      const filled = backfillFocus(logText, empty, nowMs);
      let n = 0;
      for (const [id, focus] of Object.entries(filled)) if (this.patchTask(id, { focus })) n++;
      return n;
    } catch { return 0; }
  }

  /** Startup backfill (card 2393): the last FOCUS_BACKFILL_TAIL_BYTES of log.jsonl, which cover the recently closed window. */
  backfillFocusOnStartup(): number {
    const root = this.root();
    if (!root) return 0;
    let fd: number | undefined;
    try {
      fd = openSync(join(root, 'log.jsonl'), 'r');
      const size = fstatSync(fd).size;
      const len = Math.min(size, FOCUS_BACKFILL_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const text = buf.toString('utf8');
      // The first line of a tail read is usually cut mid-row; the backfill skips it as bad JSON.
      return this.backfillFocusFromLog(text);
    } catch { return 0; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
  }

  /** The PTY session ended: its runs, on whichever card holds them, end now. */
  closePtyModelRun(sessionId: string, end: string): void {
    try {
      const calls = this.takeSessionCalls(sessionId);
      const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
      for (const card of ledger) {
        if (!card || typeof card !== 'object' || !card.models?.some((m) => m.session === sessionId)) continue;
        this.patchTask(card.id, { models: closeSessionRuns(card.models, sessionId, end, calls) });
      }
    } catch { /* a missing model record never fails a teardown */ }
  }

  /** Writes review findings onto a card (card.mergeReview.findings) so the Boss sees the ids it owes a verdict on. */
  recordOwedFindings(cardId: string, findings: ReadonlyArray<{ id: string; text: string }>): void {
    const card = (this.tasks() as { tasks?: HiveTask[] }).tasks?.find((t) => t?.id === cardId) as Record<string, unknown> | undefined;
    if (!card || !findings?.length) return;
    const prior = owedFindingsOf(card);
    const next = withOwedFindings(prior, owedFindings(findings));
    if (next.length === prior.length && next.every((f, i) => f.text === prior[i].text)) return;
    this.patchTask(cardId, { mergeReview: { findings: next } } as Partial<Omit<HiveTask, 'id'>>);
  }

  /** A post-merge review's findings reach every card whose typed merges name their commit, in the same step that
   *  publishes them. Blocking ones send a card the Boss has not closed back to its worker, once per review (card 2409).
   *  Returns the ids of the cards sent back. */
  recordLandedFindings(fresh: ReadonlyArray<{ id: string; text: string; severity?: string }>): string[] {
    const sentBack: string[] = [];
    if (!fresh.length) return sentBack;
    const root = this.root() ?? undefined;
    for (const c of (this.tasks() as { tasks?: HiveTask[] }).tasks ?? []) {
      const card = c as unknown as Record<string, unknown>;
      if (!c || !mergesOf(card).length) continue;
      const ids = new Set(findingIdsForCard(root, card));
      const mine = fresh.filter((f) => ids.has(f.id));
      if (!mine.length) continue;
      this.recordOwedFindings(c.id, mine);
      // Card 2441: findings on a card under review join its open review card for the reviewer's verdicts.
      for (const rc of this.openReviewCardsOf(c.id)) {
        const have = new Set((rc.reviewOf?.findings ?? []).map((f) => f.id));
        const add = mine.filter((f) => !have.has(f.id));
        if (add.length && rc.reviewOf) this.patchTask(rc.id, { reviewOf: { ...rc.reviewOf, findings: [...rc.reviewOf.findings, ...add] } });
      }
      const blocking = mine.filter((f) => f.severity === 'blocking');
      if (blocking.length && c.status !== 'done' && this.sendBackForLandedFindings(c, blocking)) sentBack.push(c.id);
    }
    return sentBack;
  }

  /** Blocking findings on a merged card still in review go back to its worker on the same card, with the findings in
   *  its brief, through the same rework path as a pre-merge review; the Boss judges them "fixed" at close. */
  private sendBackForLandedFindings(card: HiveTask, blocking: ReadonlyArray<{ id: string; text: string }>): boolean {
    const worker = card.assignee;
    if (!worker) return false;
    const subject = `Rework ${card.id}: blocking merge review findings`;
    const body = `The merge review of this card's merged commit found blocking issue(s). Fix them on this card's branch and hand it back; the Boss judges each "fixed" at close:\n${blocking.map((f) => `${f.id}: ${f.text}`).join('\n')}`;
    const out = this.applyRework('harness', { id: 'merge-review', from: 'harness', to: worker, act: 'request', subject, body, rework: card.id, escalate: false, timestamp: new Date().toISOString() } as unknown as HiveMessage);
    if (!out.ok) return false;
    this.appendLog({ kind: 'review-send-back', id: card.id, assignee: worker, findings: blocking.map((f) => f.id), ...(out.requeued ? { requeued: true } : {}) });
    return true;
  }

  /** The Boss mail block naming the verdicts a card still owes, or '' when it owes none. */
  private owedMailBlock(card: HiveTask | undefined): string {
    const owed = owedVerdictFindings(card ?? {}, judgedFindingIds(this.root() ?? undefined));
    return owed.length ? "\n" + verdictsOwedLine(owed.map((f) => f.id)) + "\n" + ownedFindingLines(owed) : '';
  }

  private recordCardMerge(cardId: string, link: MergeLink): void {
    try {
      const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
      const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: mergeLinkPatch(cardId, link) });
      if (p.ok && p.kind === 'patch') this.patchTask(cardId, p.patch as Partial<Omit<HiveTask, 'id'>>);
    } catch { /* a missing link only means the close cannot see the findings */ }
  }

  private postMergeCloseout(o: { repo: string; worktree: string; branch: string; target: string; head: string; before?: string; review?: boolean; workerId: string; picked?: boolean }, kind: string, id: string | null): CleanupResult {
    // `review: false`: the merge was already handed to the listener when it happened (a closing re-run of an earlier merge).
    if (o.review !== false) {
      try { this.mergeListener?.({ repo: o.repo, branch: o.branch, target: o.target, head: o.head, ...(o.before ? { before: o.before } : {}) }); } catch { /* a listener never blocks a merge */ }
    }
    if (id) this.recordCardMerge(id, { sha: o.head, repo: o.repo, target: o.target });
    const ledger = this.ledgerBatch?.tasks ?? (this.tasks() as { tasks?: unknown[] })?.tasks ?? [];
    const agents = Object.entries(this.registry().agents ?? {}).map(([aid, a]) => ({ id: aid, cwd: a.cwd }));
    const cleanup = cleanupMergedWorktree({
      ...o, enabled: this.approvedMergeDeps.cleanup?.() === true,
      scratchRoot: this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot(), tasks: ledger, agents
    });
    this.appendLog({ kind, id, worktree: o.worktree, removed: cleanup.removed, reason: cleanup.reason });
    // The card's tests-first handoff tree was copied onto this branch, never merged itself.
    const card = id ? ledger.find((t) => (t as { id?: unknown } | null)?.id === id) : undefined;
    const scratchRoot = this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot();
    const handoff = cleanup.disabled ? null : handoffWorktreeOf(card, o.worktree, scratchRoot);
    if (handoff) {
      const h = cleanupMergedWorktree({
        repo: o.repo, worktree: handoff.worktree, branch: handoff.branch, target: o.target, head: '', workerId: handoff.workerId,
        enabled: true, handoff: true, scratchRoot, tasks: ledger, agents
      });
      this.appendLog({ kind: 'handoff-closeout', id, worktree: handoff.worktree, removed: h.removed, reason: h.reason });
    }
    return cleanup;
  }

  /** A worker's done after the harness asked it to rebase an approved branch: retry the
   *  held merge for the card the done names (or the worker's only held card). */
  private retryApprovedMergeOnDone(sender: string, msg: HiveMessage): void {
    const reg = this.registry();
    if (sender === reg.godId || reg.agents[sender]?.isGod) return;
    this.openLedgerBatch();
    const ledger = this.ledgerBatch?.tasks ?? [];
    const held = ledger.filter((t): t is HiveTask =>
      !!t && typeof t === 'object' && (t as HiveTask).assignee === sender && (t as HiveTask).status !== 'done' && !!(t as HiveTask).approveAction?.pendingRebase);
    const card = resolveHeldDoneCard(msg, ledger, held);
    const action = card?.approveAction;
    if (!card || !action?.pendingRebase) return;
    this.mergeApprovedCard(card, action, action.pendingRebase.answer);
  }

  /** A worker's done on a card whose review the Boss already passed: when the rebased branch
   *  carries the same changes (patch ids) and the done quotes a green suite, merge and close it
   *  with the Boss's Tokens/Coverage lines, log a row and tell the Boss in one line. Anything
   *  else stays for a normal Boss review. */
  private mergeReviewPassedOnDone(sender: string, msg: HiveMessage): void {
    const reg = this.registry();
    if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return;
    const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
    const held = ledger.filter((t): t is HiveTask =>
      !!t && typeof t === 'object' && (t as HiveTask).assignee === sender && (t as HiveTask).status === 'blocked' && !!(t as HiveTask).reviewPassed);
    const card = resolveHeldDoneCard(msg, ledger, held);
    const rp = card?.reviewPassed;
    if (!card || !rp) return;
    const busy = this.approvedRuns.get(rp.repo);
    if (busy) {
      this.appendLog({ kind: 'review-passed-fallback', id: card.id, branch: rp.branch, reviewedHead: rp.head, reason: `${rp.target} is busy with the scoped tests for ${busy.cardId}` });
      return;
    }
    const text = `${msg.subject ?? ''}\n${msg.body ?? ''}`;
    const attempt = attemptReviewPassedMerge(rp, text, cardSteps(card), gateResolutionsOf(card));
    if (attempt.kind === 'fallback') {
      this.appendLog({ kind: 'review-passed-fallback', id: card.id, branch: rp.branch, reviewedHead: rp.head, reason: attempt.reason });
      return;
    }
    if (attempt.kind === 'tests-pending') {
      this.holdReviewPassedRun(card.id, rp, sender, attempt.done);
      return;
    }
    this.finishReviewPassed(card.id, rp, sender, attempt);
  }

  /** A cherry-picked passed review: the repo is held while its tests run off the main thread; the outcome closes the card. */
  private holdReviewPassedRun(cardId: string, rp: ReviewPassed, sender: string, done: Promise<ReviewPassedAttempt>): void {
    const fallback = (reason: string): void => this.appendLog({ kind: 'review-passed-fallback', id: cardId, branch: rp.branch, reviewedHead: rp.head, reason });
    const settled = done
      .catch((e): ReviewPassedAttempt => ({ kind: 'fallback', reason: `the scoped test run could not finish: ${e instanceof Error ? e.message : String(e)}` }))
      .then((attempt) => {
        this.approvedRuns.delete(rp.repo);
        try {
          if (attempt.kind === 'merged') this.finishReviewPassed(cardId, rp, sender, attempt);
          else if (attempt.kind === 'fallback') fallback(attempt.reason);
        } catch (e) {
          fallback(`settling the test run threw: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
    this.approvedRuns.set(rp.repo, { cardId, settled });
  }

  /** A passed review's merge landed (at once, or after its cherry-picked tests): close the card and tell the Boss. */
  private finishReviewPassed(cardId: string, rp: ReviewPassed, sender: string, attempt: Extract<ReviewPassedAttempt, { kind: 'merged' }>): void {
    const reg = this.registry();
    const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
    const card = ledger.find((t) => (t as HiveTask | null)?.id === cardId) as HiveTask | undefined;
    if (!card) return;
    const godId = reg.godId ?? 'god';
    const sha = attempt.head.slice(0, 8);
    const landed = this.landPush('review-passed', rp.repo, rp.target, attempt.head, cardId, true);
    const note = `Review passed at ${rp.head.slice(0, 8)}; the rebase changed nothing else (same patch ids), so the harness fast-forwarded ${rp.target} to ${sha} from ${rp.branch}. ${landNote(landed, rp.target)}`;
    const result = [note, tokensReviewText(rp.tokens), ...(rp.coverage ?? []).map((c) => `Coverage ${c.step}: ${coverageText(c)}`)].filter((l): l is string => !!l && l.trim().length > 0).join('\n');
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: card.id, status: 'done', result, notesAppend: note, ...(rp.tokens ? { tokens: rp.tokens } : {}), ...(rp.coverage ? { coverage: rp.coverage } : {}) } });
    const closed = p.ok && p.kind === 'patch' && this.patchTask(card.id, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), reviewPassed: undefined });
    this.flushDeferredAsks();
    if (!closed) {
      this.appendLog({ kind: 'review-passed-fallback', id: card.id, branch: rp.branch, reviewedHead: rp.head, reason: `merged to ${sha}, but the ledger refused to close the card${p.ok ? '' : `: ${p.reason}`}` });
      this.send({ to: godId, act: 'inform', subject: `${card.id} merged to ${sha} but not closed`, body: `The harness fast-forwarded ${rp.target} to ${sha} on the passed review, but the ledger refused to close ${card.id}; close it yourself.` }, 'harness');
      return;
    }
    this.appendLog({ kind: 'review-passed-merge', id: card.id, branch: rp.branch, target: rp.target, head: attempt.head, reviewedHead: rp.head, mode: attempt.mode });
    this.postMergeCloseout({ repo: rp.repo, worktree: rp.worktree, branch: rp.branch, target: rp.target, head: attempt.head, before: attempt.before, workerId: sender, picked: attempt.picked }, 'review-passed-cleanup', card.id);
    if (landed.state === 'push-failed') this.send({ to: godId, act: 'inform', subject: `${card.id} auto-merged: rebase-only after your passed review`, body: `${card.id}: ${rp.branch} @ ${sha} merged into ${rp.target} (review passed at ${rp.head.slice(0, 8)}, patch ids unchanged, suite green); card closed.` }, 'harness');
  }

  /** File the inbox mail `sender` just answered into inbox/.done. */
  private fileRepliedInbox(sender: string, partial: Partial<HiveMessage>, to: string, atMs: number): void {
    const godId = this.registry().godId ?? 'god';
    const target = isBossMailTarget(to, godId) ? godId : to;
    const moved = fileHandledInbox(this.agentDir(sender), { in_reply_to: partial.in_reply_to, conversation: partial.conversation, to: target, atMs });
    if (moved.length) this.appendLog({ kind: 'inbox-auto-filed', agentId: sender, files: moved });
  }

  /** The cards a done was sent from: the sender's SDK wake cards, snapshotted when the done is first routed, so the
   *  auto-block and every auto-merge step (some run later, after the wake ended) resolve the same card. */
  /** A done's file time, set once at intake: every routing step of that done reads this, never a routing-time clock. */
  private readonly doneWrittenAtMs = new WeakMap<HiveMessage, number>();
  private writtenAtOf(msg: HiveMessage): number {
    const known = this.doneWrittenAtMs.get(msg);
    if (known !== undefined) return known;
    // A done that reached routing without an intake time: fall back to the message's own created_at (once, then remembered).
    const created = typeof msg.created_at === 'string' ? Date.parse(msg.created_at) : NaN;
    const at = Number.isFinite(created) ? created : Date.now();
    this.appendLog({ kind: 'done-written-at-fallback', from: msg.from ?? null, to: msg.to ?? null, createdAt: msg.created_at ?? null, usedNow: !Number.isFinite(created) });
    this.doneWrittenAtMs.set(msg, at);
    return at;
  }
  private wakeCardsForDone(sender: string, msg: HiveMessage, writtenAtMs: number): readonly string[] {
    const known = this.doneWakeCards.get(msg);
    if (known) return known;
    const cards = [...(this.wakeCardsOf?.(sender, writtenAtMs) ?? [])];
    const started = this.sessionCardIds.get(sender);
    if (!cards.length && started && this.isOpenCard(started)) cards.push(started);
    this.doneWakeCards.set(msg, cards);
    return cards;
  }
  private readonly doneWakeCards = new WeakMap<HiveMessage, readonly string[]>();
  /** Worker done typechecks run off the main thread; the router polls them (see refuseDoneOnTypeError). */
  private readonly doneTypechecks = new DoneTypechecks();
  /** Outbox dones whose typecheck is still running, by file: the drain skips them until it settles. */
  private readonly typecheckWaits = new Map<string, { worktree: string; head: string }>();
  /** Card 3045: the router's git reads run as async children; a backlog of dones on one worktree shares one read. */
  private readonly gitReads = new AsyncGitReads(() => {
    if (this.root()) try { this.routeOnce(); } catch (e) { console.error('[git read] route', e); }
  });
  /** Set while a router step reads git through gitReads: results no older than notBefore; on a miss 'pend' throws
   *  GitReadPending (the step leaves its done for a later pass) and 'sync' reads in place. */
  private gitScope: { notBefore: number; onMiss: 'pend' | 'sync'; wake: boolean } | null = null;
  private passStartedAt = 0;
  private heldReadsSince = 0;

  /** git -C cwd ...args: through gitReads inside a router step's scope, else in place (callers off the router). */
  private gitRead(cwd: string, args: string[]): GitReadResult {
    // git -C on a missing directory only fails: answer that without a child.
    if (!existsSync(cwd)) return { status: GIT_NO_DIR_STATUS, stdout: '', stderr: `no such directory: ${cwd}` };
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

  private withGitScope<T>(scope: NonNullable<HiveManager['gitScope']>, fn: () => T): T {
    const prior = this.gitScope;
    this.gitScope = scope;
    try { return fn(); } finally { this.gitScope = prior; }
  }

  /** Runs a router step whose git reads must be no older than notBefore. True when a read is still in flight: the
   *  step did nothing and its done waits for the pass the read's answer starts. */
  private gitPends(notBefore: number, fn: () => void, wake = true): boolean {
    try {
      this.withGitScope({ notBefore, onMiss: 'pend', wake }, fn);
      return false;
    } catch (e) {
      if (e instanceof GitReadPending) return true;
      throw e;
    }
  }

  /** A router step after gitPends warmed its reads: answered from them, or read in place if they were dropped. */
  private withGitReads<T>(notBefore: number, fn: () => T): T {
    return this.withGitScope({ notBefore, onMiss: 'sync', wake: false }, fn);
  }

  private isOpenCard(cardId: string): boolean {
    const card = cardWithId(this.ledgerBatch?.tasks ?? this.readLedger() ?? [], cardId);
    return card?.status === 'todo' || card?.status === 'doing';
  }

  /** The card a worker's done to the Boss resolves to is stamped on the delivered message as its typed cardId. */
  private stampDoneCard(msg: HiveMessage, writtenAtMs: number): void {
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
  private refuseDoneWithoutTokens(msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
    const sender = msg.from;
    const reg = this.registry();
    if (sender === reg.godId || reg.agents[sender]?.isGod) return false;
    this.openLedgerBatch();
    const godId = reg.godId ?? 'god';
    const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
    const wakeCards = this.wakeCardsForDone(sender, msg, writtenAtMs);
    const tasks = this.ledgerBatch?.tasks ?? [];
    const refusal = doneTokensRefusal(sender, msg, tasks, isBossTarget, wakeCards);
    if (!refusal) return false;
    // The harness prices the diff itself (card 2183); only wake, mail or nudge code, or an unmeasurable branch, needs the worker.
    const roster = Object.entries(reg.agents).map(([id, a]) => ({ id, name: a.name }));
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
    this.appendLog({ kind: 'done-refused-tokens', from: sender, id: refusal.id, reason: refusal.reason });
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason: refusal.reason });
    this.send({ to: sender, act: 'inform', subject: `Done held on ${refusal.id}: send the typed tokens`, body: `${refusal.reason}\n${PIECE_HOLD_NOTE}` }, 'harness');
    this.holdDoneForPiece(refusal.id, 'tokens', { from: sender, full, archived });
    renameSync(full, archived);
    return true;
  }

  /** A newer done replaced an earlier held one: say so on the card, so a reader sees which done the replay used. A note that cannot be written never blocks the hold. */
  private noteSupersededHeldDone(cardId: string, from: string, why: string): void {
    try {
      this.appendCardNote(cardId, `A newer done from ${from} replaced an earlier held done (${why}); only the newer one is replayed.`);
    } catch (e) {
      console.error(`[held-done] could not note the superseded done on ${cardId}:`, e);
    }
  }

  /** The done is held for `cardId`'s missing piece; a newer done for the card replaces the one held. */
  private holdDoneForPiece(cardId: string, piece: PieceHeldDone['piece'], done: HeldDone, head?: string): void {
    this.loadPieceHeldDones();
    const prior = this.pieceHeldDones.get(cardId);
    if (prior) this.appendLog({ kind: 'held-done-superseded', id: cardId, from: prior.from, file: prior.archived });
    if (prior) this.noteSupersededHeldDone(cardId, prior.from, `waiting on ${prior.piece}`);
    this.pieceHeldDones.set(cardId, { ...done, piece, head });
    this.savePieceHeldDones();
    // A resent done on the same piece replaces the held one: the card already says it waits, so it is noted once.
    if (prior?.piece !== piece) try { this.appendCardNote(cardId, `done held: waiting on ${PIECE_LABEL[piece]} from ${done.from}; replays itself when it lands`); } catch { /* the hold stands; the worker mail says it */ }
  }

  /** The worker was told not to resend a held done, so the holds outlive a Camp restart. */
  private pieceHeldFile(): string | null {
    const root = this.root();
    return root ? join(root, 'held-dones.json') : null;
  }

  private loadPieceHeldDones(): void {
    if (this.pieceHeldLoaded) return;
    this.pieceHeldLoaded = true;
    const file = this.pieceHeldFile();
    if (!file || !existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, PieceHeldDone>;
      for (const [cardId, held] of Object.entries(saved)) if (!this.pieceHeldDones.has(cardId)) this.pieceHeldDones.set(cardId, held);
    } catch (e) {
      this.appendLog({ kind: 'held-done-load-failed', file, reason: String(e) });
    }
  }

  private savePieceHeldDones(): void {
    const file = this.pieceHeldFile();
    if (file) this.atomicWriteJson(file, Object.fromEntries(this.pieceHeldDones));
  }

  /** The live head of the work a card's done reports (shared with the status send-back in taskPatch). */
  private cardWorkHead(card: HiveTask): string | undefined {
    return sentBackWorkHead(card as unknown as Record<string, unknown>, (w, b) => this.worktreeHead(w, b)) ?? this.reviewMergeInfo(card).head;
  }

  /** Whether `head` is `sent` or an ancestor of it in the repo at `worktree`. */
  private headAtOrBefore(worktree: string, head: string, sent: string): boolean {
    if (head === sent) return true;
    return this.gitRead(worktree, ['merge-base', '--is-ancestor', head, sent]).status === 0;
  }

  /** Card 2450: a worker's done at a head the Boss or reviewer already sent back (or an ancestor of it) cites no new
   *  commits, so it is refused, not merged, with one mail naming the send-back. True when it refused the done. */
  private refuseDoneAtSentBackWorkHead(msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean {
    const sender = msg.from;
    const reg = this.registry();
    if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return false;
    this.openLedgerBatch();
    const godId = reg.godId ?? 'god';
    if (typeof msg.to !== 'string' || !isBossMailTarget(msg.to, godId)) return false;
    const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], this.ledgerBatch?.tasks ?? [], this.wakeCardsForDone(sender, msg, writtenAtMs));
    const card = r.card as unknown as HiveTask | undefined;
    const sent = card?.sentBackHead;
    if (!card || !sent || card.merge === false || card.status === 'done') return false;
    // A card with no testsReady/approveAction worktree still has its branch: find its worktree (or the repo) from that.
    const recorded = card.testsReady?.worktree ?? (card.approveAction as { worktree?: unknown } | undefined)?.worktree;
    const info = typeof recorded === 'string' ? {} : this.reviewMergeInfo(card);
    const worktree = typeof recorded === 'string' ? recorded : info.worktree ?? info.repo;
    if (!worktree) return false;
    const recordedBranch = card.testsReady?.branch ?? (card.approveAction as { branch?: unknown } | undefined)?.branch;
    const head = typeof recorded === 'string' ? this.worktreeHead(worktree, typeof recordedBranch === 'string' ? recordedBranch : undefined) : info.head ?? this.worktreeHead(worktree);
    if (!head || !this.headAtOrBefore(worktree, head, sent.head)) return false;
    const id = String(card.id);
    const reason = `card ${id}: this head was sent back at ${sent.at}; send a done with the fixes. This done cites no commit past ${sent.head.slice(0, 9)}, so nothing was merged and the Boss was not told.`;
    this.appendLog({ kind: 'done-refused-sent-back', from: sender, id, head, sentBackHead: sent.head, sentBackAt: sent.at, reason });
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
    this.send({ to: sender, act: 'inform', subject: `Done refused on ${id}: head was sent back`, body: reason }, 'harness');
    renameSync(full, archived);
    return true;
  }

  private worktreeHead(worktree: string, branch?: string): string | undefined {
    const r = this.gitRead(worktree, ['rev-parse', branch ? 'refs/heads/' + branch : 'HEAD']);
    return r.status === 0 ? r.stdout.trim() : undefined;
  }

  /** Whether the piece a held done waits for is on the card now. A typecheck hold re-runs the check only on a new worktree head. */
  private pieceLanded(held: PieceHeldDone, card: HiveTask, ledger: readonly unknown[]): boolean {
    const godId = this.registry().godId ?? 'god';
    const probe = { act: 'done', to: godId, subject: '', cardId: card.id };
    const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
    if (held.piece === 'tokens') return !doneTokensRefusal(held.from, probe, ledger, isBossTarget, []);
    if (held.piece === 'testsReady') return !doneTestsReadyRefusal(held.from, probe, ledger, isBossTarget, []);
    const worktree = card.testsReady?.worktree;
    if (typeof worktree !== 'string') return true;
    const head = this.worktreeHead(worktree);
    if (!head || head === held.head) return false;
    const verdict = this.doneTypechecks.take(worktree, head);
    if (verdict.pending) return false;
    held.head = head;
    return !verdict.refusal;
  }

  /** Card 2186: put back every held done whose piece has landed, as if the worker had just sent it. Returns how many. */
  private replayPieceHeldDones(): number {
    this.loadPieceHeldDones();
    if (!this.pieceHeldDones.size) return 0;
    const ledger = this.readLedger();
    if (!ledger) return 0;
    let replayed = 0;
    const before = this.pieceHeldDones.size;
    for (const [cardId, held] of [...this.pieceHeldDones]) {
      const card = cardWithId(ledger, cardId) as HiveTask | undefined;
      if (!card || card.status === 'done' || card.merge === false) {
        this.pieceHeldDones.delete(cardId);
        this.appendLog({ kind: 'held-done-piece-dropped', id: cardId, from: held.from, file: held.archived });
        continue;
      }
      // The head read runs as a child; an unchanged answer starts no extra pass (the interval's next pass reads it).
      let landed = false as boolean;
      if (this.gitPends(this.heldReadsSince, () => { landed = this.pieceLanded(held, card, ledger); }, false) || !landed) continue;
      this.pieceHeldDones.delete(cardId);
      try {
        renameSync(held.archived, held.full);
      } catch (e) {
        this.appendLog({ kind: 'held-done-replay-failed', id: cardId, from: held.from, file: held.archived, reason: String(e) });
        continue;
      }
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
  private refuseDoneOnRequeuedCard(msg: HiveMessage, partial: Partial<HiveMessage>, full: string, archived: string): boolean {
    const sender = msg.from;
    if (msg.act !== 'done') return false;
    const tasks = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const typed = doneTypedCardId(msg);
    const subject = typeof msg.subject === 'string' ? msg.subject : '';
    const card = (cardsRequeuedFrom(tasks, sender) as readonly unknown[] as readonly HiveTask[]).find((t) => t.assignee !== sender && t.status !== 'done'
      && (typed !== undefined ? t.id === typed : mentionsCardId(subject, t.id)));
    if (!card) return false;
    const holder = card.assignee ? `${card.assignee} holds it now` : 'no worker has claimed it yet';
    const reason = `card ${card.id} went back to the pool on a send-back and is no longer yours (${holder}); the fixes are in its brief for whoever holds it, so drop this done`;
    this.appendLog({ kind: 'done-refused-requeued', from: sender, id: card.id, reason });
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
    this.send({ to: sender, act: 'inform', subject: `Done refused on ${card.id}: the card went back to the pool`, body: reason }, 'harness');
    renameSync(full, archived);
    return true;
  }

  private refuseDoneWithoutCard(msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean {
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
    renameSync(full, archived);
    return true;
  }

  /** Card 2345: a worker's done saying "landed at <sha>", where <sha> is on the card's target branch, closes the card as landed:
   *  the card gets merge: false, which every later done check (tests-first, typecheck, tokens, merge) already skips, so the done
   *  reaches the Boss instead of being held behind a testsReady the base check refused. An unverifiable claim changes nothing. */
  private markLandedDone(msg: HiveMessage, writtenAtMs: number): void {
    const sha = msg.act === 'done' ? landedClaim(msg) : undefined;
    if (!sha) return;
    const reg = this.registry();
    if (msg.from === reg.godId || reg.agents[msg.from]?.isGod || typeof msg.to !== 'string' || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return;
    const tasks = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
    const card = resolveDoneCardCached(msg.from, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, this.wakeCardsForDone(msg.from, msg, writtenAtMs)).card as unknown as HiveTask | undefined;
    if (!card || card.status === 'done' || card.merge === false) return;
    const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '');
    const repo = kind ? this.ffRepoDeps()?.repos?.[kind] : undefined;
    if (!kind || !repo) return;
    const r = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', sha, `refs/heads/${targetBranch(kind)}`], { encoding: 'utf8' });
    if (r.status !== 0) return;
    // The claimed commit must name this card: a sha that is merely on the base closes nothing.
    const body = spawnSync('git', ['-C', repo, 'log', '-1', '--format=%B', sha], { encoding: 'utf8' });
    if (body.status !== 0 || !messageNamesCard(body.stdout, card.id)) return;
    this.patchTask(card.id, { merge: false } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'done-landed', id: card.id, from: msg.from, sha });
  }

  /** A worker's done while its testsReady is still being run against the merge base is held; the harness delivers it when the check settles (card 2050). */
  private refuseDoneDuringBaseCheck(msg: HiveMessage, partial: Partial<HiveMessage>, full: string, archived: string): boolean {
    // Card 2762: only the card the done names is held; a check hung on one card must not hold the worker's other cards.
    const cardId = msg.cardId;
    const hold = cardId ? this.baseCheckHold(msg.from, cardId) : null;
    if (!hold || !cardId) return false;
    const before = this.heldDones.get(cardId) ?? [];
    const repeat = before.some((h) => h.from === msg.from);
    this.heldDones.set(cardId, [...before, { from: msg.from, full, archived }]);
    const body = `Your done on ${cardId} is held, not lost: its testsReady is still being run against the merge base. The harness delivers this done itself when the check settles red on an open card, so send nothing more for it. If the tests pass on the base you get "testsReady refused on ${cardId}" and the done is dropped.`;
    this.appendLog({ kind: 'done-held-base-check', from: msg.from, id: cardId, ...(repeat ? { repeat } : {}) });
    this.writeEditReceipt(msg.from, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: true, id: cardId, note: body });
    const replayed = this.pieceReplayedFiles.delete(full);
    if (!replayed && !repeat) this.send({ to: msg.from, act: 'inform', subject: `Done held on ${cardId}: testsReady is being checked against the merge base`, body }, 'harness');
    renameSync(full, archived);
    return true;
  }

  /** A worker's done on a card with a tests step and no testsReady is refused back to the worker at once: the done is
   *  not routed to the Boss, the card is not parked, nothing merges. True when it refused the done. */
  private refuseDoneWithoutTestsReady(msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean {
    const sender = msg.from;
    const reg = this.registry();
    if (sender === reg.godId || reg.agents[sender]?.isGod) return false;
    this.openLedgerBatch();
    const godId = reg.godId ?? 'god';
    const isBossTarget = (to: string): boolean => isBossMailTarget(to, godId);
    const refusal = doneTestsReadyRefusal(sender, msg, this.ledgerBatch?.tasks ?? [], isBossTarget, this.wakeCardsForDone(sender, msg, writtenAtMs));
    if (!refusal) return false;
    this.appendLog({ kind: 'done-refused-tests-ready', from: sender, id: refusal.id, reason: refusal.reason });
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason: refusal.reason });
    this.send({ to: sender, act: 'inform', subject: `Done held on ${refusal.id}: send testsReady`, body: `${refusal.reason}\n${PIECE_HOLD_NOTE}` }, 'harness');
    this.holdDoneForPiece(refusal.id, 'testsReady', { from: sender, full, archived });
    renameSync(full, archived);
    return true;
  }

  /** A worker's done on a card whose declared worktree does not typecheck is refused back to the worker at once, with the
   *  tsc output: the done is not routed to the Boss, the card is not parked, nothing merges. True when it refused the done. */
  private refuseDoneOnTypeError(msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean | 'pending' {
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
    const verdict = this.doneTypechecks.take(worktree, head ?? '');
    if (verdict.pending) { this.typecheckWaits.set(full, { worktree, head: head ?? '' }); return 'pending'; }
    this.typecheckWaits.delete(full);
    const detail = verdict.refusal;
    if (!detail) return false;
    const id = String(r.card.id);
    const reason = `card ${id}: this done is refused because the worktree ${worktree} does not typecheck, so nothing was merged or parked and the Boss was not told. Fix the type errors and commit.\n${detail}\n${PIECE_HOLD_NOTE}`;
    this.appendLog({ kind: 'done-refused-typecheck', from: sender, id, reason });
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
    this.send({ to: sender, act: 'inform', subject: `Done held on ${id}: typecheck fails`, body: reason }, 'harness');
    this.holdDoneForPiece(id, 'typecheck', { from: sender, full, archived }, head);
    renameSync(full, archived);
    return true;
  }

  // ---- Card 2441: the reviewer agent owns close-out review; the harness acts on its typed verdict. ----

  /** The live reviewer agent (registry role Code Reviewer) for a card of `project`, or undefined. */
  reviewerId(project?: string): string | undefined {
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

  private pickReviewerNow(project?: string): string | undefined {
    return pickReviewer(this.registry().agents as never, { load: (id) => this.reviewerLoad(id), off: (id) => this.agentOff?.(id) === true, project });
  }

  /** Whether the agent holds the Code Reviewer role (live or not): the reviewer guard and mail rules bind every one. */
  isReviewerAgent(id: string): boolean {
    return isReviewerRole(this.registry().agents[id]?.role);
  }

  private reviewerLive(id: string | undefined): boolean {
    const a = id ? this.registry().agents[id] : undefined;
    return !!a && isReviewerRole(a.role) && a.archived !== true && this.agentOff?.(id as string) !== true;
  }

  /** Review cards a reviewer holds open (not done): the load a new review card is balanced on. */
  private reviewerLoad(id: string): number {
    const cards = this.reviewLedger();
    let loads = this.reviewLoads.get(cards);
    if (!loads) {
      loads = new Map();
      for (const t of cards) if (t.reviewOf && t.status !== 'done' && typeof t.assignee === 'string') loads.set(t.assignee, (loads.get(t.assignee) ?? 0) + 1);
      this.reviewLoads.set(cards, loads);
    }
    return loads.get(id) ?? 0;
  }

  /** How index.ts runs the merge-review credits job: its cost-ledger row is the owning reviewer's (Camp's with none). */
  mergeReviewRunOptions(cardId?: string): { kind: 'merge-review'; agentId: string; cardId?: string } {
    const owner = cardId ? this.reviewLedger().find((t) => t.id === cardId)?.review?.by : undefined;
    const agentId = (this.reviewerLive(owner) ? owner : undefined) ?? this.reviewerId() ?? 'camp';
    return { kind: 'merge-review', agentId, ...(cardId ? { cardId } : {}) };
  }

  /** A reviewer that went archived or OFF hands its todo review cards to the remaining reviewers. With none left
   *  the cards stay put and wait for one. Returns the review cards moved. */
  requeueReviewCards(): string[] {
    const moved: string[] = [];
    try {
      const agents = this.registry().agents;
      for (const rc of this.reviewLedger()) {
        if (!rc.reviewOf || rc.status !== 'todo' || !rc.assignee) continue;
        if (!isReviewerRole(agents[rc.assignee]?.role) || this.reviewerLive(rc.assignee)) continue;
        const src = this.reviewLedger().find((t) => t.id === rc.reviewOf?.card);
        const to = this.reviewerId(src?.project);
        if (!to) continue;
        this.patchTask(rc.id, { assignee: to });
        if (src?.review?.reviewCard === rc.id) this.patchTask(src.id, { review: { ...src.review, by: to } });
        this.appendLog({ kind: 'review-requeue', reviewCard: rc.id, from: rc.assignee, to });
        moved.push(rc.id);
      }
    } catch { /* best-effort: a lifecycle handler must not crash */ }
    return moved;
  }

  /** A floor with a reviewer seat (live or archived) sends worker dones to it instead of to the Boss. */
  private reviewFlowOn(): boolean {
    return hasReviewerSeat(this.registry().agents as never);
  }

  private reviewLedger(): HiveTask[] {
    const src = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as Array<HiveTask | null>;
    let cards = this.reviewLedgers.get(src);
    if (!cards) { cards = src.filter((t): t is HiveTask => !!t); this.reviewLedgers.set(src, cards); }
    return cards;
  }
  /** Per ledger array: writes replace the array, so an entry never outlives the ledger it was filtered from. */
  private readonly reviewLedgers = new WeakMap<object, HiveTask[]>();
  private readonly reviewLoads = new WeakMap<object, Map<string, number>>();

  private openReviewCardsOf(cardId: string): HiveTask[] {
    return this.reviewLedger().filter((t) => t.reviewOf?.card === cardId && t.status !== 'done');
  }

  /** The card a worker's done goes to the reviewer for, or undefined when the done keeps today's path (no reviewer seat,
   *  the Boss or the reviewer sending, a small-lane card, a partial or needsBossDecision done). */
  private reviewRoutedCard(msg: HiveMessage): HiveTask | undefined {
    if (msg.act !== 'done' || !this.reviewFlowOn()) return undefined;
    const reg = this.registry();
    const godId = reg.godId ?? 'god';
    if (msg.from === godId || reg.agents[msg.from]?.isGod || isReviewerRole(reg.agents[msg.from]?.role)) return undefined;
    if (!isBossMailTarget(msg.to, godId)) return undefined;
    const m = msg as HiveMessage & { partial?: unknown; needsBossDecision?: unknown };
    if (m.partial === true || (m.needsBossDecision && typeof m.needsBossDecision === 'object')) return undefined;
    const tasks = this.reviewLedger();
    const card = resolveDoneCardCached(msg.from, msg, tasks, this.wakeCardsForDone(msg.from, msg, this.writtenAtOf(msg))).card as unknown as HiveTask | undefined;
    if (!card || card.status === 'done' || card.reviewOf || isSmallCard(card as { lane?: unknown })) return undefined;
    return card;
  }

  /** The done text kept on the card so an accept can replay it (bounded: the merge gates read its test line). */
  private storedDone(msg: HiveMessage): { from: string; subject: string; body: string } {
    return { from: msg.from, subject: String(msg.subject ?? '').slice(0, 300), body: String(msg.body ?? '').slice(0, 6000) };
  }

  /** One Boss mail per card and key, recorded on the card so a replayed report or a restart never mails twice. */
  private bossException(cardId: string, kind: string, key: string, subject: string, body: string): void {
    const card = this.reviewLedger().find((t) => t.id === cardId);
    const seen = Array.isArray(card?.bossExceptions) ? card.bossExceptions : [];
    if (seen.some((e) => e.key === key)) return;
    if (card) this.patchTask(cardId, { bossExceptions: [...seen, { kind, key, at: new Date().toISOString() }] });
    this.appendLog({ kind: 'review-boss-exception', id: cardId, exception: kind, key });
    this.send({ to: this.bossId(), act: 'inform', subject, body }, 'harness');
  }

  private noReviewerMailed = false;

  private harnessCardId(suffix: string): string {
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    return `task-${stamp}-${suffix}${Math.random().toString(36).slice(2, 6)}`;
  }

  /** Opens a review card for the reviewer on a worker's done (an open one for the same card on a live reviewer is kept and moved to the newer done), or, with
   *  the reviewer archived, leaves the card in a typed review wait and mails the Boss once per Camp run. */
  private openReviewCard(cardId: string, info: { repo?: string; branch?: string; head?: string; worktree?: string; target?: string; findings?: ReadonlyArray<{ id?: string; text: string }>; note?: string; done?: { from: string; subject: string; body: string } }): string | undefined {
    const tasks = this.reviewLedger();
    const src = tasks.find((t) => t.id === cardId);
    if (!src || src.status === 'done') return undefined;
    const now = new Date().toISOString();
    const done = info.done ?? src.review?.done;
    const open = this.openReviewCardsOf(cardId);
    const kept = open.find((t) => typeof t.assignee === 'string' && this.reviewerLive(t.assignee));
    for (const old of open) {
      if (old === kept) continue;
      this.patchTask(old.id, { status: 'done', merge: false, result: `superseded: a newer done on ${cardId} opened another review` });
      this.appendLog({ kind: 'review-stale', id: cardId, reviewCard: old.id });
    }
    const staged = src.review?.stage === 'merge-review' ? src.review.by : undefined;
    const reviewer = (kept?.assignee as string | undefined) ?? (this.reviewerLive(staged) ? staged : undefined) ?? this.reviewerId(src.project);
    if (!reviewer) {
      const seat = reviewerSeatIdOf(this.registry().agents as never) ?? 'reviewer';
      this.patchTask(cardId, { review: { by: seat, requestedAt: now, stage: 'no-reviewer', ...(info.head ? { head: info.head } : {}), ...(done ? { done } : {}) } });
      if (!this.noReviewerMailed) {
        this.noReviewerMailed = true;
        this.send({ to: this.bossId(), act: 'inform', subject: `${cardId}: no live reviewer, done waits for review`, body: `The reviewer seat (${seat}) is archived, so ${cardId}'s done waits in a review wait and nothing merges. Restore the reviewer; its review cards open then. Further dones wait the same way without another mail this run.` }, 'harness');
      }
      return undefined;
    }
    const round = (Array.isArray(src.reviewHistory) ? src.reviewHistory.length : 0) + 1;
    const id = kept?.id ?? this.harnessCardId('rv');
    const sha = info.head ? info.head.slice(0, 7) : 'no code';
    const findings = (info.findings ?? []).map((f) => ({ ...(f.id ? { id: f.id } : {}), text: f.text }));
    const description = [
      `Review ${cardId} (${src.title ?? ''}) at ${sha}, round ${round}. Read-only: report with a typed done on this card (cardId ${id}).`,
      reviewReportShape(id, cardId, cardSteps(src as never)),
      info.branch ? `Repo ${info.repo ?? '?'}; branch ${info.branch} @ ${info.head ?? '?'} into ${info.target ?? '?'}; worktree ${info.worktree ?? '?'}.` : 'No branch to merge: review the done and its evidence.',
      ...(findings.length ? ['Merge-review findings to judge (reviewVerdicts):', ...findings.map((f) => `- ${f.id ? `${f.id}: ` : ''}${f.text}`)] : []),
      ...(info.note ? [info.note] : []),
      ...(done ? ['Worker done:', `${done.subject}`, done.body.slice(0, 3000)] : [])
    ].join('\n');
    const title = `Review ${cardId} @ ${sha}`;
    const reviewOf = { card: cardId, ...(info.repo ? { repo: info.repo } : {}), ...(info.branch ? { branch: info.branch } : {}), ...(info.head ? { head: info.head } : {}), ...(info.worktree ? { worktree: info.worktree } : {}), ...(info.target ? { target: info.target } : {}), round, findings };
    if (kept) {
      // The open review card keeps its id, reviewer and place in the queue; only what it reviews moves to the newer done.
      const headMoved = kept.reviewOf?.head !== info.head;
      const moved = headMoved || (kept as unknown as { description?: string }).description !== description;
      if (moved) this.patchTask(kept.id, { title, description, reviewOf } as unknown as Partial<Omit<HiveTask, 'id'>>);
      if (headMoved && kept.status === 'doing') {
        this.send({ to: reviewer, act: 'inform', subject: `${kept.id}: ${cardId} moved to ${sha}`, body: `The worker sent a newer done on ${cardId}. ${kept.id} now reviews ${info.head ?? 'the done with no code'}; a report naming the old head is refused. Its description holds the newer done.` }, 'harness');
      }
      this.patchTask(cardId, { review: { by: reviewer, requestedAt: src.review?.reviewCard === kept.id && src.review.requestedAt ? src.review.requestedAt : now, stage: 'reviewer', round, reviewCard: id, ...(info.head ? { head: info.head } : {}), ...(done ? { done } : {}) } });
      this.appendLog({ kind: 'review-kept', id: cardId, reviewCard: id, reviewer, head: info.head ?? null, round, moved });
      return id;
    }
    const card = {
      id, title, assignee: reviewer, status: 'todo', project: src.project, priority: inheritedPriority(src.priority),
      kind: 'review', steps: [{ title: 'review', kind: 'code' }], merge: false, related: [cardId], dependsOn: [], createdAt: now, description, reviewOf
    } as unknown as HiveTask;
    this.writeTasks([...this.reviewLedger(), card]);
    this.patchTask(cardId, { review: { by: reviewer, requestedAt: now, stage: 'reviewer', round, reviewCard: id, ...(info.head ? { head: info.head } : {}), ...(done ? { done } : {}) } });
    this.appendLog({ kind: 'review-open', id: cardId, reviewCard: id, reviewer, head: info.head ?? null, round });
    return id;
  }

  /** True when the reviewer accepted the card at its branch's current tip: the merge path merges without asking again. */
  private reviewerPassedAtTip(cardId: string | undefined): boolean {
    if (!cardId) return false;
    const card = this.reviewLedger().find((t) => t.id === cardId);
    return !!card && !!card.reviewPassed && cardReviewPassedAtTip(card as unknown as Record<string, unknown>, this.ffRepoDeps());
  }

  /** A reviewer's typed report on one of its review cards; true when it was handled here (it never goes to the Boss). */
  private handleReviewerDone(msg: HiveMessage, partial: Record<string, unknown>, full: string, archived: string): boolean {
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
    if (!rc?.reviewOf) {
      // A done on the reviewer's own (non-review) card takes the normal path; a typed review it carries never does.
      if (reviewField === undefined) return false;
      try { renameSync(full, archived); } catch { /* already archived */ }
      const about = partial.review && typeof partial.review === 'object' ? (partial.review as { card?: unknown }).card : undefined;
      const open = typeof about === 'string' ? this.openReviewCardsOf(about).map((t) => t.id) : [];
      const why = `a typed review needs cardId set to its open review card${open.length ? ` (${open.join(', ')})` : ''}; ${typed ? `${typed} is not one` : 'none was given'}, so nothing was changed.`;
      this.appendLog({ kind: 'review-report', id: typeof about === 'string' ? about : null, reviewCard: typed ?? null, ok: false, reason: why });
      this.send({ to: msg.from, act: 'inform', subject: 'review not acted on: no review card', body: why }, 'harness');
      return true;
    }
    try { renameSync(full, archived); } catch { /* already archived */ }
    const refuse = (why: string): true => {
      this.appendLog({ kind: 'review-report', id: rc.reviewOf?.card ?? null, reviewCard: rc.id, ok: false, reason: why });
      this.send({ to: msg.from, act: 'inform', subject: `review ${rc.id} not acted on`, body: why }, 'harness');
      return true;
    };
    if (rc.status === 'done') return refuse(`review card ${rc.id} is closed (${String(rc.result ?? 'superseded or dropped')}); nothing was changed.`);
    const src = this.reviewLedger().find((t) => t.id === rc.reviewOf?.card);
    if (!src || src.status === 'done') {
      this.patchTask(rc.id, { status: 'done', merge: false, result: 'the reviewed card is closed' });
      return refuse(`${rc.reviewOf.card} is closed, so the review is moot; nothing merged.`);
    }
    const parsed = parseReviewReport({ review: reviewField, body: msg.body }, { steps: cardSteps(src as never).length });
    if (!parsed.ok) return refuse(`${parsed.error}. The review card stays open: send a corrected typed review on ${rc.id}.`);
    const r = parsed.report;
    if (r.card !== src.id) return refuse(`review.card is ${r.card}, but ${rc.id} reviews ${src.id}.`);
    const head = rc.reviewOf.head;
    if (head && r.head !== head) return refuse(`${rc.id} reviews ${src.id} at ${head}; your report names ${r.head}. review.head must be that full SHA: review ${head.slice(0, 7)} and report again.`);
    const verdicts = this.reportVerdicts(src, rc, r);
    if (!verdicts.ok) return refuse(`review.reviewVerdicts: ${verdicts.error}. The review card stays open: send a corrected typed review on ${rc.id}.`);
    const now = new Date().toISOString();
    const leftoverCards = this.fileReviewLeftovers(src, r.leftovers);
    const entry = { round: rc.reviewOf.round, ...(head ? { head } : {}), verdict: r.needs_boss ? 'needs_boss' : r.verdict, by: msg.from, at: now, ...(rc.reviewOf.repo ? { repo: rc.reviewOf.repo } : {}), ...(rc.reviewOf.branch ? { branch: rc.reviewOf.branch } : {}), leftoverCards };
    this.patchTask(src.id, { reviewReport: { ...r, by: msg.from, round: rc.reviewOf.round, at: now } as unknown as Record<string, unknown>, reviewHistory: [...(Array.isArray(src.reviewHistory) ? src.reviewHistory : []), entry] });
    this.patchTask(rc.id, { status: 'done', merge: false, result: `${entry.verdict} at ${head ? head.slice(0, 7) : 'no code'}` });
    this.appendLog({ kind: 'review-report', id: src.id, reviewCard: rc.id, ok: true, verdict: entry.verdict, by: msg.from, head: head ?? null });
    if (verdicts.verdicts) this.recordReviewerVerdicts(src, verdicts.verdicts, msg.from);
    if (r.needs_boss) {
      this.patchTask(src.id, { review: undefined, bossTriage: { at: now, reason: r.needs_boss.reason } });
      this.bossException(src.id, 'needs_boss', `needs_boss:${rc.id}`, `${src.id}: the reviewer needs your decision`, `The reviewer (${msg.from}) held ${src.id} at ${head ? head.slice(0, 7) : 'no code'} for you: ${r.needs_boss.reason}\nIts verdict was ${r.verdict}; nothing merged. Decide, then close, rework or re-open the card.`);
      return true;
    }
    if (r.verdict === 'send_back') { this.reviewSendBack(src, r, msg.from, head); return true; }
    this.reviewAccept(src, rc, r, msg.from);
    return true;
  }

  /** A report's reviewVerdicts checked as the review-verdicts act checks them, against the scorecard and the findings the
   *  card and its review card list. Absent or empty: none to record. */
  private reportVerdicts(src: HiveTask, rc: HiveTask, r: ReviewReport): { ok: true; verdicts?: Record<string, unknown> } | { ok: false; error: string } {
    const given: unknown = r.reviewVerdicts;
    if (given === undefined || (given && typeof given === 'object' && !Array.isArray(given) && Object.keys(given).length === 0)) return { ok: true };
    const ids = new Set([
      ...scorecardFindingIds(this.root() ?? undefined),
      ...owedFindingsOf(src).map((f) => f.id),
      ...(rc.reviewOf?.findings ?? []).flatMap((f) => (f.id ? [f.id] : []))
    ]);
    const check = reviewVerdictsRequest({ verdicts: given }, [...ids]);
    return check.ok ? { ok: true, verdicts: check.verdicts } : check;
  }

  /** The reviewer's verdicts: on the card for the close gate (merged with its earlier rounds) and in
   *  merge-review-verdicts.json, so the scorecard counts them judged and no verdict line stays owed. */
  private recordReviewerVerdicts(src: HiveTask, verdicts: Record<string, unknown>, by: string): void {
    const prior = (src as { reviewVerdicts?: unknown }).reviewVerdicts;
    const kept = src.reviewVerdictsBy === by && prior && typeof prior === 'object' && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
    this.patchTask(src.id, { reviewVerdicts: { ...kept, ...verdicts }, reviewVerdictsBy: by } as Partial<HiveTask>);
    const root = this.root();
    if (!root) return;
    let reason: string | undefined;
    try { writeReviewVerdicts(root, verdicts); } catch (e) { reason = (e as Error).message; }
    this.appendLog({ kind: REVIEW_VERDICTS_ACT, from: by, cardId: src.id, ok: !reason, ...(reason ? { reason } : {}) });
  }

  /** Each leftover becomes its own pool card related to the reviewed card; a title already filed for it is not filed again. */
  private fileReviewLeftovers(src: HiveTask, leftovers: readonly ReviewLeftover[]): string[] {
    const ids: string[] = [];
    if (src.leftoverOf) {
      // A leftover card's own review files nothing: the titles go onto its notes.
      if (leftovers.length) {
        const note = `review leftovers not filed (a leftover card spawns none): ${leftovers.map((l) => `${l.title} (${l.scenario})`).join('; ')}`;
        const prior = (src as { notes?: unknown }).notes;
        this.patchTask(src.id, { notes: joinNote(prior, note) ?? prior } as Partial<Omit<HiveTask, 'id'>>);
      }
      return ids;
    }
    for (const { title, scenario } of leftovers) {
      const t = title.trim();
      const existing = this.reviewLedger().find((c) => c.title === t && Array.isArray(c.related) && c.related.includes(src.id));
      if (existing) { ids.push(existing.id); continue; }
      const id = this.harnessCardId('lo');
      const card = {
        id, title: t, status: 'todo', assignment: 'pool', project: src.project, priority: 'low', kind: 'code', leftoverOf: src.id, ...(isPinTitle(t) ? { lane: PIN_LANE } : {}),
        related: [src.id], dependsOn: [], createdAt: new Date().toISOString(),
        description: `Leftover from the review of ${src.id} (${src.title ?? ''}): ${t}\n\nScenario: ${scenario.trim()}`
      } as unknown as HiveTask;
      this.writeTasks([...this.reviewLedger(), card]);
      this.appendLog({ kind: 'review-leftover', id: src.id, card: id, title: t });
      ids.push(id);
    }
    return ids;
  }

  /** A send_back goes through the rework path a Boss rework takes: the fix list, the reviewer's escalate; a pool card returns to the pool. */
  private reviewSendBack(src: HiveTask, r: ReviewReport, by: string, head: string | undefined): void {
    const assignee = src.assignee;
    const n = (typeof src.reviewSendBacks === 'number' ? src.reviewSendBacks : 0) + 1;
    this.patchTask(src.id, { reviewSendBacks: n });
    const fixList = r.fixes.map((f, i) => `${i + 1}. ${f.where}: ${f.scenario}; expected: ${f.expected}`).join('\n');
    if (!assignee) {
      // No worker to send it to: the review wait ends and the Boss decides who takes the fix list.
      const reason = 'the reviewer sent it back, but the card has no assignee to take the fixes';
      this.patchTask(src.id, { review: undefined, bossTriage: { at: new Date().toISOString(), reason } });
      this.bossException(src.id, 'send-back', `send-back-unassigned:${n}`, `${src.id}: reviewer send-back with no assignee`, `The reviewer (${by}) sent ${src.id}${head ? ` @ ${head.slice(0, 7)}` : ''} back, but the card has no assignee, so nothing was sent. Assign it or rework it to a worker with this fix list:\n${fixList}`);
      return;
    }
    const msg = this.normalize({
      to: assignee, act: 'request', subject: `Rework ${src.id}: review send-back ${n}`,
      body: `The reviewer sent back ${src.branch ?? src.id}${head ? ` @ ${head.slice(0, 7)}` : ''}. Fix each, commit, and send a new done:\n${fixList}`,
      rework: src.id, escalate: r.escalate
    } as Partial<HiveMessage>, by);
    this.applyRework(by, msg); // card 2478: the fix list goes on the card, nothing is mailed
    if (n >= REVIEW_SEND_BACK_BOSS_AT) {
      this.bossException(src.id, 'send-back', `send-back:${n}`, `${src.id}: send-back ${n} from the reviewer`, `The reviewer sent ${src.id} back for the ${n === 3 ? 'third' : `${n}th`} time (${assignee}). Fix list:\n${fixList}\nIf the approach keeps failing, rethink the card rather than its edges.`);
    }
  }

  /** An accept: Lime's gates hold it with one Boss mail; otherwise the worker's done is replayed through the merge path,
   *  which merges the accepted head and closes the card (closeReplayedReviewDone). A head the branch has moved past merges nothing. */
  private reviewAccept(src: HiveTask, rc: HiveTask, r: ReviewReport, by: string): void {
    const of = rc.reviewOf!;
    const tip = of.repo && of.branch ? this.resolveBranchHead(of.repo, of.branch) : undefined;
    if (of.branch && of.head && tip && tip !== of.head) {
      this.patchTask(src.id, { review: undefined });
      if (src.assignee) this.cardMove(src.id, `${src.id}: send a done at ${tip.slice(0, 7)}. The reviewer accepted ${of.head.slice(0, 7)}, but ${of.branch} has moved to ${tip.slice(0, 7)} since, so nothing merged. Send a done for ${tip.slice(0, 7)} so the reviewer sees what merges.`);
      return;
    }
    // parseReviewReport refused invalid tokens back to the reviewer, so a present value is a valid one.
    const tokens = r.tokens !== undefined ? keepApproval(r.tokens, src.tokens) : undefined;
    const patch: Partial<HiveTask> = {
      coverage: r.coverage as HiveTask['coverage'],
      ...(tokens ? { tokens: tokens as HiveTask['tokens'] } : {}),
      ...(of.branch && of.head && of.repo ? { reviewPassed: { repo: of.repo, worktree: of.worktree ?? '', branch: of.branch, target: of.target ?? '', head: of.head, ...(tokens ? { tokens: tokens as never } : {}), coverage: r.coverage as never } } : {})
    };
    this.patchTask(src.id, patch);
    const card = this.reviewLedger().find((t) => t.id === src.id);
    if (!card) return;
    const raw = card as unknown as Record<string, unknown>;
    // Lime's yes may have landed before the accept: it covers this head, so the accept's replay merges.
    const limeCovered = !!(of.repo && of.branch) && limeApprovalCovers(card, of.repo as string, of.target ?? '', `refs/heads/${of.branch}`) && !needsLimeApproval({ ...raw, approvalRequired: false });
    if (!limeCovered && (needsLimeApproval(raw) || declaresNetHigher(raw))) {
      const reason = declaresNetHigher(raw) ? 'tokens.net is higher, so the merge needs Lime\'s approval' : 'the card needs Lime\'s approval';
      this.patchTask(src.id, { review: undefined, bossTriage: { at: new Date().toISOString(), reason }, ...(declaresNetHigher(raw) ? { approvalRequired: true } : {}) });
      this.bossException(src.id, 'lime', `lime:${of.head ?? rc.id}`, `${src.id}: reviewer accepted, ${reason}`, `The reviewer (${by}) accepted ${src.id}${of.head ? ` at ${of.head.slice(0, 7)}` : ''}; ${reason}. Nothing merged. ${approvalHoldInstruction(card as never)}`);
      return;
    }
    const claimed = of.branch ? undefined : this.doneNamesUnmergedBranch(src, rc);
    if (!of.branch && !claimed) {
      const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: this.reviewLedger(), now: new Date().toISOString(), body: { id: src.id, status: 'done', result: `The reviewer (${by}) accepted; nothing to merge.`, ...(tokens ? { tokens } : {}), coverage: r.coverage } });
      if (p.ok && p.kind === 'patch' && this.patchTask(src.id, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined })) {
        this.appendLog({ kind: 'review-closed', id: src.id, by });
        return;
      }
      this.bossException(src.id, 'close', `close:${rc.id}`, `${src.id}: reviewer accepted, close refused`, `The reviewer (${by}) accepted ${src.id}, but the close was refused: ${p.ok ? 'the ledger changed' : p.reason}`);
      return;
    }
    if (claimed) {
      // The typed branch was never set: the branch the done named is the accepted work, so the replay merges it (no second review).
      const worktree = findWorktree(claimed.repo, claimed.branch);
      this.patchTask(src.id, { branch: claimed.branch, reviewPassed: { repo: claimed.repo, worktree: worktree ?? '', branch: claimed.branch, target: claimed.target, head: claimed.head, ...(tokens ? { tokens: tokens as never } : {}), coverage: r.coverage as never } });
    }
    this.replayReviewedDone(src.id);
  }

  /** Builds before 69553452f wrote a replay per Camp start as review-accepted-<card>-<ms>.json; each copy queued its own
   *  Camp suite. Move them to .sent so the single review-accepted-<card>.json is the card's one queued done. */
  private archiveStaleReplays(outbox: string, cardId: string): void {
    const prefix = `review-accepted-${cardId}-`;
    const stale = readdirSync(outbox).filter((f) => f.startsWith(prefix) && STALE_REPLAY_SUFFIX.test(f.slice(prefix.length)));
    if (!stale.length) return;
    mkdirSync(join(outbox, '.sent'), { recursive: true });
    for (const f of stale) {
      const full = join(outbox, f);
      try { renameSync(full, join(outbox, '.sent', `superseded-${f}`)); } catch { continue; }
      this.campSuiteOutbox.delete(full);
      this.campSuiteRetries.delete(full);
    }
    this.appendLog({ kind: 'review-replay-leftovers-archived', id: cardId, count: stale.length });
  }

  /** True when the card's kept done names a branch that exists in the card's repo and is not yet on the target: an accept
   *  must replay that done through the merge path, never close the card over it as "nothing to merge". */
  private doneNamesUnmergedBranch(src: HiveTask, rc: HiveTask): { repo: string; branch: string; head: string; target: string } | undefined {
    const card = this.reviewLedger().find((t) => t.id === src.id) ?? src;
    const done = card.review?.done ?? rc.review?.done;
    const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '');
    const repo = kind ? this.ffRepoDeps()?.repos?.[kind] : undefined;
    if (!done || !kind || !repo) return undefined;
    const target = targetBranch(kind);
    const git = (args: string[]) => this.ffMergeDeps?.git ? this.ffMergeDeps.git(repo, args) : (() => { const x = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); return { status: x.status ?? 1, stdout: x.stdout ?? '' }; })();
    for (const b of doneBranchClaims(done as never)) {
      if (b === target) continue;
      const head = this.resolveBranchHead(repo, b);
      if (head && git(['merge-base', '--is-ancestor', head, target]).status !== 0) return { repo, branch: b, head, target };
    }
    return undefined;
  }

  /** The accepted card's done goes through the merge path again, from the copy kept on the card (restart-safe). */
  private replayReviewedDone(cardId: string): void {
    const root = this.root();
    const card = this.reviewLedger().find((t) => t.id === cardId);
    if (!root || !card || card.status === 'done' || !card.assignee) return;
    const done = card.review?.done ?? { from: card.assignee, subject: `${cardId} done`, body: '' };
    const outbox = join(root, 'agents', card.assignee, 'outbox');
    try {
      mkdirSync(outbox, { recursive: true });
      this.archiveStaleReplays(outbox, cardId);
      // One file per card: a replay at every Camp start replaces the queued one instead of piling up beside it.
      const file = join(outbox, `review-accepted-${cardId}.json`);
      const text = JSON.stringify({ to: 'boss', act: 'done', cardId, subject: done.subject || `${cardId} done`, body: done.body });
      this.replayFileHashes.set(file, sha256Hex(text));
      writeFileSync(file, text);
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
  async resumeReviewWaits(): Promise<void> {
    for (const card of this.reviewLedger()) {
      if (card.status === 'done' || card.reviewOf) continue;
      if (card.reviewPassed && card.review?.by) {
        // The worker was already told what its done lacks; the same stored done would only be declined again.
        if (card.replayDecline?.head === card.reviewPassed.head) this.appendLog({ kind: 'review-accept-replay-skipped', id: card.id, reason: card.replayDecline.reason });
        else this.replayReviewedDone(card.id);
        continue;
      }
      if (card.review?.by && card.review.stage === 'merge-review' && !this.openReviewCardsOf(card.id).length) this.replayReviewedDone(card.id);
    }
    // A replayed merge-review stage must run its review: the accept marker is only for accepted cards.
    for (const card of this.reviewLedger()) if (card.review?.stage === 'merge-review' && !card.reviewPassed) this.replayedReviewDones.delete(card.id);
  }

  /** True when the card's done went to the reviewer and waits on its merge review (card 2441). */
  private reviewWaitingOnMerge(cardId: string | undefined): boolean {
    if (!cardId || !this.reviewFlowOn()) return false;
    const card = this.reviewLedger().find((t) => t.id === cardId);
    return !!card && card.status !== 'done' && !!card.review?.by;
  }

  /** The review card's merge facts from a merge-path result: the worker's branch tip, not a rebased candidate. */
  private reviewInfoOf(initial: { repo: string; branch: string; head: string; target: string; worktree?: string }): { repo: string; branch: string; head: string; target: string; worktree?: string } {
    const tip = this.resolveBranchHead(initial.repo, initial.branch) ?? initial.head;
    const worktree = initial.worktree || findWorktree(initial.repo, initial.branch);
    return { repo: initial.repo, branch: initial.branch, head: tip, target: initial.target, ...(worktree ? { worktree } : {}) };
  }

  /** The merge facts of a card held before its merge path (a tests-first handoff at its testsReady head). */
  private reviewMergeInfo(card: HiveTask, done?: { from?: string; subject?: string; body?: string }): { repo?: string; branch?: string; head?: string; target?: string; worktree?: string } {
    const ready = (card.testsReady ?? {}) as { branch?: unknown; worktree?: unknown; head?: unknown };
    let kind = resolveRepoKind(card as unknown as Record<string, unknown>, '');
    let repo = kind ? this.ffRepoDeps()?.repos?.[kind] : undefined;
    // A card with no repo kind still reviews at the branch its done names: the first repo that holds one.
    if (!repo && done?.from) {
      const named = doneBranchClaims(done as { subject?: string; body?: string }).find((c) => c.toLowerCase().startsWith(`${senderWorkerName(done.from as string)}/`));
      const repos = Object.entries(this.ffRepoDeps()?.repos ?? {}) as Array<[string, string]>;
      const hit = named ? repos.find(([, r]) => !!r && !!this.resolveBranchHead(r, named)) : undefined;
      if (hit) { kind = hit[0] as typeof kind; repo = hit[1]; }
    }
    // The review head comes from the branch the worker's done names (a taken-over card still points at the old worker's branch).
    const prefix = done?.from ? `${senderWorkerName(done.from)}/` : undefined;
    const typed = [card.branch, ready.branch].find((b): b is string => typeof b === 'string' && b.length > 0);
    const claimed = typed && prefix && repo ? doneBranchClaims(done as { subject?: string; body?: string }).find((c) => c.toLowerCase().startsWith(prefix) && this.resolveBranchHead(repo, c)) : undefined;
    const branch = claimed ?? typed;
    if (!branch || !kind || !repo) return {};
    const head = this.resolveBranchHead(repo, branch);
    // The recorded worktree belongs to the recorded branch only; a different claimed branch gets its own.
    const worktree = typeof ready.worktree === 'string' && ready.worktree && branch === ready.branch ? ready.worktree : findWorktree(repo, branch, undefined, (cwd, args) => this.gitRead(cwd, args));
    return { repo, branch, target: targetBranch(kind), ...(head ? { head } : {}), ...(worktree ? { worktree } : {}) };
  }

  /** Card lo9a1s: true (and logged) when the card was sent back at `head` or at a descendant of it (the merge head is `head` or an ancestor of the sent-back head) after the merge began. An explicit Boss close still merges. */
  private cancelMergeForSendBack(initial: { branch: string; cardId?: string; worktree?: string }, head: string, closing: boolean): boolean {
    if (closing || !initial.cardId) return false;
    const card = this.cardRecord(initial.cardId) as HiveTask | null;
    const sent = card?.sentBackHead;
    if (!card || !sent) return false;
    const worktree = initial.worktree ?? card.testsReady?.worktree;
    const covered = typeof worktree === 'string' ? this.headAtOrBefore(worktree, head, sent.head) : head === sent.head;
    if (!covered) return false;
    this.appendLog({ kind: 'auto-merge-cancelled-sent-back', id: card.id, branch: initial.branch, head, sentBackHead: sent.head, sentBackAt: sent.at, by: sent.by });
    return true;
  }

  /** A worker done at a head the reviewer sent back: no new review; the worker is told. True when refused. */
  private refuseDoneAtSentBackHead(card: HiveTask): boolean {
    const last = Array.isArray(card.reviewHistory) ? card.reviewHistory[card.reviewHistory.length - 1] : undefined;
    if (!last || last.verdict !== 'send_back' || !last.head || !last.repo || !last.branch || !card.assignee) return false;
    const tip = this.resolveBranchHead(last.repo, last.branch);
    if (tip !== last.head) return false;
    this.appendLog({ kind: 'review-done-refused', id: card.id, head: tip, reason: 'head already sent back' });
    this.send({ to: card.assignee, act: 'inform', subject: `${card.id}: ${tip.slice(0, 7)} was sent back by the reviewer`, body: `The reviewer sent back ${last.branch} @ ${tip.slice(0, 7)}; this done names the same head, so no new review opened. Commit the fixes from the send-back, then send a new done.` }, 'harness');
    return true;
  }

  /** A worker's done message to the Boss parks its card in merge review (typed `review`, MERGE_WAIT_NOTE)
   *  through the same task-patch path the worker would use, flagged as the harness's done park. */
  private autoBlockOnDone(sender: string, msg: HiveMessage): void {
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
  }

  private resolveBranchHead(repo: string, branch: string): string | undefined {
    const ref = `refs/heads/${branch}`;
    const r = this.ffMergeDeps?.git ? this.ffMergeDeps.git(repo, ['rev-parse', ref]) : this.gitRead(repo, ['rev-parse', ref]);
    return r.status === 0 ? r.stdout.trim() : undefined;
  }

  private recordAutoMergeSuccess(sender: string, godId: string, result: Parameters<HiveManager['recordAutoMergeSuccessInner']>[2], closing = false): void {
    try { this.recordAutoMergeSuccessInner(sender, godId, result, closing); } finally {
      // The card's own patch is done by here, so the push-failure ASK ME lands on the fresh ledger. A Boss close still
      // writes the card after this returns: applyTaskMessage flushes it after its last write, with no timer.
      if (!(closing && this.closeRouteOpen)) this.flushDeferredAsks();
    }
  }

  private recordAutoMergeSuccessInner(
    sender: string,
    godId: string,
    result: { repo: string; branch: string; head: string; target: string; testLine: string; cardId?: string; worktree?: string; before?: string; land?: LandOutcome },
    closing = false
  ): void {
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
    if (closing) this.lastCloseMerged = { sha: result.head };
    if (result.cardId) this.markCardMerged(result.cardId, result.head, result.target);
    if (!closing && result.cardId && this.replayedReviewDones.delete(result.cardId) && this.closeReplayedReviewDone(result.cardId, result.head, result.target)) return;
    // A merge on the Boss's close path needs no notice: the Boss is closing that card now (card 1847).
    if (closing) return;
    const mergedCard = result.cardId ? (this.tasks() as { tasks?: HiveTask[] }).tasks?.find((t) => t?.id === result.cardId) : undefined;
    // A small card (card 2195) merged green closes with no Boss turn; anything else falls through to the Boss's notice.
    if (mergedCard && (isSmallCard(mergedCard as { lane?: unknown }) || this.smallBatchGreen.has(mergedCard.id))) {
      if (result.worktree) this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, before: result.before, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
      void this.closeSmallAfterMerge(sender, godId, mergedCard, result);
      return;
    }
    // The worker's own paperwork closes a merged card (card 2231): no Boss turn unless Lime's approval is pending.
    const closeBy = mergedCard ? this.closeAfterMerge(sender, mergedCard, true, true) : 'skipped';
    if (closeBy === 'closed') {
      if (result.worktree) this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, before: result.before, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
      return;
    }
    // The done mail the Boss reads says nothing about a merge that lands a moment later; this says what landed, where.
    const card = result.cardId ? (this.tasks() as { tasks?: HiveTask[] }).tasks?.find((t) => t?.id === result.cardId) : undefined;
    // Card 2189: the notice says who closes the card; a close waiting on the worker's paperwork needs no Boss turn.
    const open = !!card && card.status !== 'done';
    const stillBlocked = !open ? ''
      : closeBy === 'worker' ? ` Camp closes the card when ${sender} sends the paperwork it was mailed for; nothing for you to do.`
        : closeBy === 'lime' ? ' The card closes once Lime approves it.'
          : closeBy === 'boss' ? ' The card stays blocked until you close it: the harness cannot close it (see what is owed below).'
            : card.status === 'blocked' || isCardBlocked(card, []) ? ' The card stays blocked until you close it.' : '';
    this.send({
      to: godId,
      act: 'inform',
      ...(open && closeBy === 'worker' ? { digest: true } : {}),
      subject: `${result.cardId ?? result.branch} auto-merged ${result.head.slice(0, 8)} into ${result.target}`,
      body: `${sender}'s done was auto-merged: ${result.branch} @ ${result.head} merged into ${result.target} (auto-merge path).${stillBlocked}${this.owedMailBlock(card)}`
    }, 'harness');
    if (result.worktree) {
      // Logged only: a mail here would wake the worker for a turn with nothing to do.
      this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, before: result.before, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
    }
  }

  /** Card 2182: the replayed done merged on the Boss's passed review, so the review already covers the close: mark the card done. True when it closed. */
  private closeReplayedReviewDone(cardId: string, head: string, target: string, alreadyOnTarget = false): boolean {
    const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
    const card = ledger.find((t) => (t as HiveTask | null)?.id === cardId) as HiveTask | undefined;
    if (!card || card.status === 'done' || !card.reviewPassed) return false;
    const landed = this.landPush('held-done', card.reviewPassed.repo, target, head, cardId, true);
    const how = alreadyOnTarget ? `${card.reviewPassed.branch} @ ${head.slice(0, 8)} was already on ${target}` : `the harness merged ${card.reviewPassed.branch} @ ${head.slice(0, 8)} into ${target} from the held done`;
    const note = `Review passed at ${card.reviewPassed.head.slice(0, 8)}; ${how}. ${landNote(landed, target)}`;
    const tokens = (card as { tokens?: unknown }).tokens ?? card.reviewPassed.tokens;
    const result = [note, tokensReviewText(card.reviewPassed.tokens)].filter((l): l is string => !!l && l.trim().length > 0).join('\n');
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, status: 'done', result, notesAppend: note, ...(tokens ? { tokens } : {}), ...(card.reviewPassed.coverage ? { coverage: card.reviewPassed.coverage } : {}) } });
    const closed = p.ok && p.kind === 'patch' && this.patchTask(cardId, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), reviewPassed: undefined });
    this.flushDeferredAsks();
    if (!closed) {
      this.appendLog({ kind: 'review-held-done-close-refused', id: cardId, reason: p.ok ? 'the ledger changed under the close' : p.reason });
      return false;
    }
    this.appendLog({ kind: 'review-held-done-closed', id: cardId, head, target });
    return true;
  }

  /** The small cards of the lead's batch (the pool gives a batch one claimId), the lead first. */
  private smallBatchOf(lead: HiveTask, ledger: readonly unknown[]): HiveTask[] {
    const claim = (lead as unknown as { claimId?: unknown }).claimId;
    // A member escalated out of the lane still has its commit on the batch branch, so it is triaged with the rest.
    const rest = claim ? (ledger as HiveTask[]).filter((c) => c && c.id !== lead.id &&
      (c as unknown as { claimId?: unknown }).claimId === claim && c.assignee === lead.assignee && (c.status === 'todo' || c.status === 'doing')) : [];
    return [lead, ...rest];
  }

  /** True while a small done waits for triage; the first call starts it. Triage checks each card's commit is red on its
   *  parent, rebases a failing card out of the batch branch and sends only that card back, then replays the done. */
  private smallTriageWait(msg: HiveMessage, full: string, writtenAtMs: number): boolean {
    const state = this.smallTriage.get(full);
    if (state === 'running') return true;
    if (state === 'done') return false;
    const ledger = this.readLedger() ?? [];
    const lead = resolveDoneCardCached(msg.from, msg as Parameters<typeof resolveDoneCardCached>[1], ledger, this.wakeCardsForDone(msg.from, msg, writtenAtMs)).card as HiveTask | null;
    // A lead escalated out of the lane still has small members on its batch branch: they are triaged all the same.
    if (!lead || lead.status === 'done' || !this.smallBatchOf(lead, ledger).some((c) => isSmallCard(c as { lane?: unknown }))) return false;
    this.smallTriage.set(full, 'running');
    void this.triageSmallDone(msg, lead, ledger).then((blocked) => { if (blocked) this.smallTriageBlocked.set(full, blocked); })
      .catch((e) => { this.appendLog({ kind: 'small-triage-failed', id: lead.id, reason: String(e) }); this.smallTriageBlocked.set(full, `triage threw: ${String(e)}`); })
      .finally(() => { this.smallTriage.set(full, 'done'); this.routeOnce(); });
    return true;
  }

  /** Tells the Boss a small done was not merged because its triage did not finish; the done itself is delivered as usual. */
  private holdSmallUntriaged(msg: HiveMessage, full: string, writtenAtMs: number): void {
    const reason = this.smallTriageBlocked.get(full) ?? 'triage did not finish';
    const godId = this.registry().godId ?? 'god';
    const cardId = this.wakeCardsForDone(msg.from, msg, writtenAtMs)[0];
    this.smallBatchGreen.delete(cardId ?? '');
    this.smallBatchHead.delete(cardId ?? '');
    this.appendLog({ kind: 'small-triage-held', from: msg.from, id: cardId ?? null, reason });
    this.send({ to: godId, act: 'inform', subject: `${cardId ?? msg.from} small batch not merged: triage did not finish`, body: `${msg.from}'s small done was not auto-merged: ${reason}. Nothing was merged or closed; review the done and merge by hand.` }, 'harness');
  }

  /** Resolves to why the batch must not merge (triage could not finish), or null once triage is complete. */
  private async triageSmallDone(msg: HiveMessage, lead: HiveTask, ledger: readonly unknown[]): Promise<string | null> {
    const sender = msg.from;
    const godId = this.registry().godId ?? 'god';
    const leadRaw = lead as unknown as Record<string, unknown>;
    const kind = resolveRepoKind(leadRaw, doneMessageText(msg));
    const repo = kind ? this.ffRepoDeps().repos?.[kind] : undefined;
    if (!kind || !repo) return 'the repo of the batch could not be resolved';
    const git = this.ffMergeDeps?.git;
    const roster = Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name }));
    const branch = typedMergeBranch(repo, leadRaw, sender, roster, git);
    if (!branch) return 'the batch branch could not be resolved';
    const target = targetBranch(kind);
    const read = (args: string[]): string => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).stdout.trim();
    const base = read(['merge-base', target, branch]);
    const head = read(['rev-parse', branch]);
    if (!base || !head) return 'the merge base or head of the batch branch could not be read';
    const members = this.smallBatchOf(lead, ledger);
    const triage = await triageBatch({ worktree: repo, base, head, ids: members.map((c) => c.id) });
    this.appendLog({ kind: 'small-triage', lead: lead.id, branch, green: triage.green, unstarted: triage.unstarted, red: triage.red.map((r) => r.id) });
    // A check that could not run is infrastructure, not a verdict on the card: nothing is dropped and nothing merges.
    if (triage.unknown.length) return `the red-on-base check could not run for ${triage.unknown.join(', ')} (a git or worktree failure, or a commit that names several batch cards); no commit was dropped`;
    if (triage.red.length) {
      const worktree = findWorktree(repo, branch, undefined, git);
      // dropCardCommits leaves the branch as it was when it fails, so nothing has changed yet and nothing merges.
      if (worktree === '.' || !dropCardCommits(worktree, base, triage.red.map((r) => r.id))) {
        return `cards whose test is not red on base (${triage.red.map((r) => `${r.id}: ${r.reason}`).join('; ')}) could not be rebased out of ${branch}`;
      }
      // Card 2478: each red card is a card move (todo, the reason and the fix rule on it); nothing is mailed.
      for (const r of triage.red) {
        this.cardMove(r.id, `small batch: sent back, commit dropped from ${branch}, ${r.reason}. Fix it (a test that fails on base plus the fix, one commit naming the card id) and send a fresh done.`);
      }
    }
    // The worker stopped at its context limit: cards it never started go back to the pool unclaimed for the next batch.
    for (const id of triage.unstarted.filter((u) => u !== lead.id)) {
      const prior = this.cardRecord(id)?.notes as unknown;
      this.patchTask(id, { status: 'todo', assignee: '', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, notes: joinNote(prior, 'small batch: not started before the batch done, back to the pool') ?? prior } as Partial<Omit<HiveTask, 'id'>>);
    }
    this.smallBatchGreen.set(lead.id, triage.green);
    this.smallBatchHead.set(lead.id, read(['rev-parse', branch]));
    return null;
  }

  /** The ids of the merge-review findings on the card's merged commits. */
  reviewFindingIdsOf(card: HiveTask): string[] {
    return findingIdsForCard(this.root() ?? undefined, card as unknown as Record<string, unknown>);
  }

  /** Card 2231: a merged card closes from the worker's typed paperwork through the same close gates, with no Boss turn.
   *  A missing or wrong field is mailed to the worker once; a pending approval or net-higher stays with Lime and the Boss. */
  private closeVerdictOf(card: HiveTask): ReturnType<typeof autoCloseVerdict> {
    const ledger = (this.readLedger() ?? []) as Record<string, unknown>[];
    return autoCloseVerdict(card as unknown as Record<string, unknown>, ledger, { findingIds: this.reviewFindingIdsOf(card), reviewerId: reviewerSeatIdsOf(this.registry().agents as never), exists: (p) => existsSync(p), branchFiles: (w, b, h2, m) => branchChangedFiles(w, b, h2, m) });
  }

  closeAfterMerge(sender: string, card: HiveTask, landed = true, mailWorker = false): 'closed' | 'worker' | 'lime' | 'boss' | 'skipped' {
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
        this.send({ to: sender, act: 'inform', subject: `${card.id} is merged but not closed`, body: `Your branch merged, but the card cannot close yet: ${verdict.reason}. Fix it with a task-patch on ${card.id} (coverage, tokens). Camp closes the card when the paperwork passes.` }, 'harness');
      }
      return 'worker';
    }
    const c = card as unknown as { coverage?: { step: number; evidence: string }[]; tokens?: unknown };
    const result = ['Closed by the harness from the worker\'s paperwork, no Boss turn.', tokensReviewText(c.tokens), ...(c.coverage ?? []).map((e) => `Coverage ${e.step}: ${coverageText(e)}`)].filter((l): l is string => !!l).join('\n');
    const ledger = (this.readLedger() ?? []) as Record<string, unknown>[];
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: card.id, status: 'done', result, notesAppend: 'closed by the harness from the worker\'s paperwork' }, reviewFindingIds: (c2) => this.reviewFindingIdsOf(c2 as unknown as HiveTask) });
    if (!p.ok || p.kind !== 'patch' || !this.patchTask(card.id, { ...p.patch, closeHeld: undefined } as Partial<Omit<HiveTask, 'id'>>)) return 'worker';
    this.appendLog({ kind: 'paperwork-auto-close', id: card.id });
    return 'closed';
  }

  /** Card 2195: after the batch's one merge, every card that passed triage closes when its token net is not higher; the Boss hears only about the rest. */
  private async closeSmallAfterMerge(sender: string, godId: string, lead: HiveTask, result: { repo: string; branch: string; head: string; target: string }): Promise<void> {
    const ledger = this.readLedger() ?? [];
    const verdictHead = this.smallBatchHead.get(lead.id);
    const triaged = verdictHead === result.head ? this.smallBatchGreen.get(lead.id) : undefined;
    this.smallBatchGreen.delete(lead.id);
    this.smallBatchHead.delete(lead.id);
    const sha = result.head.slice(0, 8);
    const held: string[] = [];
    // No triage verdict (a restart, say) means red-on-base was never checked: close nothing.
    if (!triaged) held.push(`${lead.id}: the batch was not triaged, so red on base is unchecked`);
    for (const id of triaged ?? []) {
      const card = (ledger as HiveTask[]).find((c) => c?.id === id);
      if (!card || card.status === 'done') continue;
      // The gates the lead passed before its merge apply to each member: Lime's approval, an open ask, a net-higher hold.
      if (needsLimeApproval(card as unknown as Record<string, unknown>) || (card as { netHigherHeld?: unknown }).netHigherHeld === true) { held.push(`${id}: needs Lime's approval (approvalRequired, an open ask or a net-higher hold), left open`); continue; }
      if (!isSmallCard(card as { lane?: unknown })) { held.push(`${id}: no longer in the small lane (escalated), left open for review`); continue; }
      const net = (card as unknown as { tokens?: { net?: unknown } }).tokens?.net;
      const decision = smallAutoMerge(card as { lane?: unknown }, { preflightGreen: true, redOnBasePassed: true, tokensNet: typeof net === 'string' ? net : undefined });
      if (!decision.merge) { held.push(`${id}: ${decision.reason}`); continue; }
      const note = `Small card: ${result.branch} @ ${sha} auto-merged into ${result.target}; merge preflight green, test red on base, token net ${String(net)}. Closed by the harness with no Boss turn.`;
      const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id, status: 'done', result: note, notesAppend: note } });
      if (!p.ok || p.kind !== 'patch' || !this.patchTask(id, p.patch as Partial<Omit<HiveTask, 'id'>>)) { held.push(`${id}: the ledger refused the close${p.ok ? '' : `: ${p.reason}`}`); continue; }
      this.appendLog({ kind: 'small-auto-close', id, head: result.head, target: result.target });
    }
    if (held.length) {
      this.appendLog({ kind: 'small-close-held', id: lead.id, head: result.head, reason: held.join('; ') });
      this.send({ to: godId, act: 'inform', subject: `${lead.id} small batch merged ${sha} into ${result.target}; ${held.length} not closed`, body: `${sender}'s small batch was merged (${result.branch} @ ${result.head}) but these cards were not closed: ${held.join('; ')}. Review and close them.` }, 'harness');
    }
  }

  /** One review in flight per repo+branch: a second done or the Boss's close while it runs starts nothing. */
  private readonly preMergeInFlight = new Set<string>();
  /** A Boss close that arrived during a review: the review then merges its reviewed head instead of sending a rework. */
  private readonly preMergeCloseRequested = new Set<string>();

  /** The Boss gets exactly one line and the card waits for a hand merge: nothing is merged or dropped silently. */
  private holdForBoss(sender: string, godId: string, initial: { branch: string; cardId?: string }, subject: string, reason: string): void {
    if (initial.cardId) {
      const existing = this.cardRecord(initial.cardId);
      const nextStatus = existing?.status === 'doing' ? 'doing' : 'todo';
      this.patchTask(initial.cardId, { status: nextStatus, review: { requestedAt: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
      try { this.appendCardNote(initial.cardId, `${HAND_MERGE_NOTE} (${reason})`); } catch { /* the Boss mail still says it */ }
    }
    this.appendLog({ kind: 'auto-merge-held', from: sender, branch: initial.branch, id: initial.cardId ?? null, reason });
    this.send({ to: godId, act: 'inform', subject: `${initial.cardId ?? initial.branch}: ${subject}`, body: `${reason}. Left in review for your hand merge.` }, 'harness');
  }

  private async runPreMergeReviewAndFinish(
    sender: string,
    godId: string,
    msg: HiveMessage,
    initial: { repo: string; branch: string; head: string; target: string; testLine: string; cardId?: string; worktree?: string },
    tasks: readonly unknown[],
    roster: readonly { id: string; name?: string }[],
    closing: boolean,
    initialEvidence?: CampSuiteEvidence,
    abandoned: { value: boolean } = { value: false }
  ): Promise<void> {
    const reviewer = this.mergeReviewer;
    if (!reviewer) return;
    let evidence = initialEvidence;
    let head = initial.head;
    // The worker tip a scratch-rebased (or gate-resolved) `head` was made from: the probe below always names the worker's own tip.
    let headFrom = initialEvidence && !('rebaseFailure' in initialEvidence) && initialEvidence.candidate === initial.head ? initialEvidence.rebasedFrom : undefined;
    const key = `${initial.repo}\0${initial.branch}`;
    const reviewedCard = initial.cardId ? ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === initial.cardId) ?? undefined : undefined;
    for (let round = 1; ; round++) {
      if (round > MAX_PRE_MERGE_REVIEWS) {
        return this.holdForBoss(sender, godId, initial, 'merge review kept chasing a moving branch', `${initial.branch} moved during each of ${MAX_PRE_MERGE_REVIEWS} merge reviews`);
      }
      // Card 2441: a head the reviewer accepted was merge-reviewed before its review card opened.
      const accepted = this.reviewerPassedAtTip(initial.cardId);
      const rev = accepted
        ? { ok: true, skipped: true, skipReason: 'the reviewer accepted this head', blocking: [], nonBlocking: [], findings: [] } as unknown as Awaited<ReturnType<MergeReviewer['reviewBranch']>>
        : await reviewer.reviewBranch({ repo: initial.repo, branch: initial.branch, head, base: initial.target, card: reviewCardBrief(reviewedCard), ...(initial.cardId ? { cardId: initial.cardId } : {}) });
      // Past its time bound the card is already held for the Boss: a late review must not merge or send rework.
      if (abandoned.value) return;
      // Card lo9a1s: a send-back that landed while the review ran cancels this merge; the sent-back head must not land.
      if (this.cancelMergeForSendBack(initial, head, closing || this.preMergeCloseRequested.has(key))) return;
      if (initial.cardId) this.recordOwedFindings(initial.cardId, rev.findings);
      if (!rev.ok && this.reviewWaitingOnMerge(initial.cardId) && !closing) {
        this.openReviewCard(initial.cardId as string, { ...this.reviewInfoOf(initial), note: rev.infra ? 'The merge review could not run (review service unavailable); review without its findings.' : 'The merge review failed or timed out; review without its findings.' });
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
      const probe = await this.ffMergeOffMain(sender, msg, tasks, closing, undefined, true);
      const plan = probe && 'pendingSuite' in probe ? probe.pendingSuite : undefined;
      const current = plan?.candidate ?? (probe && probe.ok ? probe.head : undefined);
      if (!current) {
        const why = probe && 'reason' in probe ? probe.reason : 'the merge was declined';
        return this.holdForBoss(sender, godId, initial, 'not merged after review', `${initial.branch} could not be merged after the review: ${why}`);
      }
      if ((current !== head && current !== headFrom) || (plan && evidence && plan.base !== evidence.base)) {
        // The branch or the target moved: the suite evidence and the review belong to the old commits. This runs
        // inside the suite queue's hold, so the suite is run here instead of being queued behind it.
        if (plan) {
          try {
            const fresh = await this.resolveConflictAtGate(plan, await this.prepareSuiteOffMain(plan), initial.cardId, sender);
            evidence = 'rebaseFailure' in fresh || 'result' in fresh ? fresh : plan.kind === 'GT' ? { ...fresh, result: await this.runGtGate(fresh) } : { ...fresh, result: await runCampMergeSuite(fresh, { onCoreBareRestored: (info) => this.appendLog({ kind: 'camp-suite-core-bare-restored', ...info }), onSuiteFlake: (flake) => this.appendLog({ kind: 'suite-flake', card: initial.cardId ?? null, ...flake }), onSuiteLock: (lock) => this.logSuiteLock(initial.cardId ?? null, lock) }) };
            if (abandoned.value) return;
            head = 'candidate' in fresh ? fresh.candidate : current;
            headFrom = 'candidate' in fresh ? fresh.rebasedFrom : undefined;
          } catch (error) {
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
        const closed = await this.ffMergeOffMain(sender, msg, tasks, true, evidence, false, head);
        if (closed && closed.ok) {
          this.recordAutoMergeSuccess(sender, godId, closed, true);
          this.send({ to: godId, act: 'inform', subject: `${initial.cardId ?? initial.branch}: closed during merge review, merged anyway`, body: `You closed ${initial.cardId ?? initial.branch} while its merge review ran. The review found ${rev.blocking.length} blocking finding(s), not sent back: ${rev.blocking.map((f) => f.text).join('; ')}. Merged ${head.slice(0, 8)} as you closed it.` }, 'harness');
          return;
        }
        return this.holdForBoss(sender, godId, initial, 'closed during merge review; merge refused', `You closed it during the merge review (${rev.blocking.length} blocking finding(s), no rework sent) but the merge was refused: ${closed && 'reason' in closed ? closed.reason : 'declined'}`);
      }
      if (rev.blocking.length > 0) {
        const fixList = rev.blocking.map((f) => f.text).join('\n');
        const subject = `Rework ${initial.cardId ?? initial.branch}: blocking merge review findings`;
        const body = `Merge review found blocking issue(s) on ${initial.branch} @ ${head.slice(0, 8)}:\n${fixList}`;
        const reworkOutcome = initial.cardId
          ? this.applyRework('harness', { id: 'merge-review', from: 'harness', to: sender, act: 'request', subject, body, rework: initial.cardId, escalate: false, timestamp: new Date().toISOString() } as unknown as HiveMessage)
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
          subject: `${initial.cardId ?? initial.branch}: blocking merge review finding(s), ${requeued ? 're-queued to pool' : `sent back to ${sender}`}`,
          body: `${sender}'s ${initial.branch} @ ${head.slice(0, 8)} had ${rev.blocking.length} blocking finding(s): ${rev.blocking.map((f) => f.text).join('; ')}${this.reviewEscalatedNote(initial.cardId)}`
        }, 'harness');
        return;
      }
      if (rev.nonBlocking.length > 0 && initial.cardId) {
        try { this.appendCardNote(initial.cardId, `Merge review (non-blocking): ${rev.nonBlocking.map((f) => f.text).join('; ')}`); } catch { /* a missing card has nothing to annotate */ }
      }
      if (!accepted && !closing && !this.preMergeCloseRequested.has(key) && this.reviewWaitingOnMerge(initial.cardId)) {
        this.openReviewCard(initial.cardId as string, { ...this.reviewInfoOf(initial), findings: rev.nonBlocking });
        return;
      }
      // Card lorbp5: the suite re-run above can outlast a send-back that landed after the first check; look again just before merging.
      if (this.cancelMergeForSendBack(initial, head, closing || this.preMergeCloseRequested.has(key))) return;
      const finalRes = handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, closing || this.preMergeCloseRequested.has(key), evidence, false, head, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
      if (finalRes && finalRes.ok) return this.recordAutoMergeSuccess(sender, godId, finalRes, closing || this.preMergeCloseRequested.has(key));
      const why = !finalRes ? 'the merge was declined' : 'reason' in finalRes ? finalRes.reason : 'the target moved during the review';
      return this.holdForBoss(sender, godId, initial, 'reviewed but not merged', `${initial.branch} @ ${head.slice(0, 8)} passed the merge review but the merge was refused: ${why}`);
    }
  }

  /** A reassigned card keeps the former assignee's branch in its fields. When the merged branch is the current sender's own
   *  and the card names another worker's, the field follows the done and a reviewPassed for another branch is cleared (card 4940). */
  private followDoneBranch(cardId: string, merged: string, sender: string, card: unknown): void {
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
    this.appendLog({ kind: 'card-branch-followed-done', cardId, from: c.branch, to: merged, sender, clearedReviewPassed: 'reviewPassed' in patch });
  }

  /** A PokeCamp done records the branch it resolved on its card (`resolvedBranch`), but only when that branch is one the
   *  card declares in a typed field. A branch read from the done's prose is never recorded, so a later close cannot
   *  merge it (card 1902). */
  private recordResolvedCampBranch(result: { branch: string; target: string; cardId?: string }, sender: string, msg: HiveMessage, tasks: readonly unknown[], wakeCards: readonly string[]): void {
    if (!result.cardId || !result.branch || result.branch === result.target || result.target !== targetBranch('Camp')) return;
    const card = resolveDoneCardCached(sender, msg, tasks, wakeCards).card;
    this.followDoneBranch(result.cardId, result.branch, sender, card);
    if (!typedCardBranches(card).includes(result.branch)) return;
    this.patchTask(result.cardId, { resolvedBranch: result.branch } as Partial<Omit<HiveTask, 'id'>>);
  }

  /** A worker's done message naming a GT or HoHo branch head is fast-forward merged
   *  into that repo's main tree if all 3 gates hold, or declined and mailed back to the
   *  worker with what to do for the gate that declined it. */
  private autoFfMergeOnDone(sender: string, msg: HiveMessage, tasksOverride?: readonly unknown[], closing = false, evidence?: CampSuiteEvidence, rebased = false): string | QueuedCampSuite | undefined {
    const reg = this.registry();
    if (sender === reg.godId || reg.agents[sender]?.isGod) return;
    const godId = reg.godId ?? 'god';
    const isBossTarget = isBossMailTarget(msg.to, godId);
    if (!isBossTarget || msg.act !== 'done') return;

    if (!tasksOverride) this.openLedgerBatch();
    const tasks = tasksOverride ?? this.ledgerBatch?.tasks ?? [];

    const roster = Object.entries(this.registry().agents).map(([id, a]) => ({ id, name: a.name }));
    const dryRun = !!this.mergeReviewer;
    // A routed done's evaluation already ran in the merge child (ffMergeGate); a close evaluates here.
    const preset = !tasksOverride && !closing ? this.presetFfResult : null;
    this.presetFfResult = null;
    const result = preset ? preset.result : handleHarnessFfMerge(sender, msg, tasks, this.ffDeps(), roster, closing, evidence, dryRun, undefined, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
    if (!result) return;
    if (!closing) this.recordResolvedCampBranch(result, sender, msg, tasks, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
    if ('pendingSuite' in result) {
      // A Boss close would wait behind the review in the suite queue and arrive after its rework: record it now.
      const plan = result.pendingSuite;
      if (!closing) this.lastPendingCard = result.cardId ?? null;
      const pendingKey = `${plan.repo}\0${plan.branch}`;
      if (closing && dryRun && this.preMergeInFlight.has(pendingKey)) {
        this.appendLog({ kind: 'auto-merge-review-inflight', repo: plan.repo, branch: plan.branch, id: null, closing });
        this.preMergeCloseRequested.add(pendingKey);
        return;
      }
      return plan;
    }

    if (result.ok) {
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
          if (closed && closed.ok) this.recordAutoMergeSuccess(sender, godId, closed, true);
          else {
            const why = closed && 'reason' in closed ? closed.reason : 'declined';
            this.lastCloseRefusal = { reason: why };
            this.holdForBoss(sender, godId, result, 'close merge refused', `closing merge of ${result.branch} refused: ${why}`);
          }
          return;
        }
        this.preMergeInFlight.add(key);
        const reviewStarted = Date.now();
        this.appendLog({ kind: 'suite-started', branch: result.branch, target: result.target, job: 'merge-review', agentId: sender });
        let reviewOutcome = 'finished';
        const abandoned = { value: false };
        const run = raceDeadline(this.runPreMergeReviewAndFinish(sender, godId, msg, result, tasks, roster, closing, evidence, abandoned), this.campSuiteJobBoundMs, 'Merge review')
          .catch((error) => {
            if (/timed out after/.test(error instanceof Error ? error.message : '')) {
              abandoned.value = true;
              reviewOutcome = 'timeout';
              try { this.holdForBoss(sender, godId, result, 'merge review timed out; not merged', `${error.message} for ${result.branch}; the review was abandoned so the suite queue can move on`); } catch (holdError) { console.error('[pre-merge review] hold failed', holdError); }
              return;
            }
            reviewOutcome = 'crashed';
            console.error('[pre-merge review]', error);
            // A throw here would reject the chain and stall every later Camp suite.
            try { this.holdForBoss(sender, godId, result, 'merge review crashed; not merged', `Merge review crashed: ${error instanceof Error ? error.message : String(error)}`); }
            catch (holdError) { console.error('[pre-merge review] hold failed', holdError); }
          })
          .finally(() => {
            this.preMergeInFlight.delete(key); this.preMergeCloseRequested.delete(key);
            this.appendLog({ kind: 'suite-finished', branch: result.branch, target: result.target, job: 'merge-review', durationMs: Date.now() - reviewStarted, outcome: reviewOutcome, agentId: sender });
          });
        // A Camp merge stays inside the suite queue: no later suite starts, or rebases onto the target, until it lands.
        if (evidence) this.campSuiteQueue = this.campSuiteQueue.then(() => run);
        return;
      }
      this.recordAutoMergeSuccess(sender, godId, result, closing);
    } else if ('refused' in result && result.configError) {
      if (closing) this.lastCloseRefusal = { reason: result.reason };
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
        subject: `MERGE CONFIG ERROR for ${result.cardId ?? result.branch}: ${result.project} repo missing`,
        body: `${sender}'s done is fine, but nothing can merge: ${result.reason}. Fix the ${result.project} entry in ${join(this.root() ?? '', PROJECTS_FILE)}, then merge ${branch} into ${result.target} by hand.`
      }, 'harness');
    } else if ('refused' in result) {
      if (closing) this.lastCloseRefusal = { reason: result.reason };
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
      this.send({
        to: godId,
        act: 'inform',
        subject: `AUTO-MERGE REFUSED ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: ${result.target} not advanced`,
        body: `${sender}'s done picked ${result.branch}, but ${result.reason}. Merge the worker's branch by hand, or ask ${sender} to name it in a fresh done.`
      }, 'harness');
    } else if ('skipped' in result) {
      if (!closing && result.awaitsReview && result.cardId) this.lastAwaitsReview = result.cardId;
      const approval = result.reason === APPROVAL_PENDING;
      if (approval && !closing) this.lastApprovalHeld = true;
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
      if (!closing && !approval && 'cause' in result && result.cause === 'tests' && result.cardId) {
        const declined = tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined;
        if (declined?.reviewPassed) this.patchTask(declined.id, { replayDecline: { head: declined.reviewPassed.head, reason: result.reason } });
      }
      // A tree kept at merge time because this card was still open goes once the card closes.
      if (closing && 'alreadyMerged' in result && result.alreadyMerged && result.head) this.lastCloseMerged = { sha: result.head };
      if (closing && result.alreadyMerged && result.worktree && result.head) {
        this.postMergeCloseout({ repo: result.repo, worktree: result.worktree, branch: result.branch, target: result.target, head: result.head, review: false, workerId: sender }, 'auto-merge-closeout', result.cardId ?? null);
      }
      // An accepted card whose reviewed head is already on the target is finished: it closes here, so a replay at the next Camp start has nothing to reopen.
      if (!closing && 'alreadyMerged' in result && result.alreadyMerged && result.cardId && result.head && this.reviewerPassedAtTip(result.cardId)) {
        this.replayedReviewDones.delete(result.cardId);
        this.markCardMerged(result.cardId, result.head, result.target);
        this.closeReplayedReviewDone(result.cardId, result.head, result.target, true);
      }
      if (approval) {
        const card = tasks.find((t) => (t as HiveTask | null)?.id === result.cardId) as HiveTask | undefined;
        const measured = 'promptDelta' in result && typeof result.promptDelta === 'number' ? result.promptDelta : 0;
        // The merge re-derived the tokens at the head it held (card 2200): the card carries what that head costs.
        if (card && 'tokens' in result && result.tokens) this.patchTask(card.id, { tokens: result.tokens } as Partial<Omit<HiveTask, 'id'>>);
        if (card && card.approvalRequired !== true && (measured > 0 || declaresNetHigher(card as unknown as Record<string, unknown>))) {
          this.patchTask(card.id, { approvalRequired: true, netHigherHeld: true });
          this.mailNetHigherHold(card.id, sender, measured);
        }
        const measuredText = measured > 0 ? ` Measured prompt and tool-description text delta against the merge base: +${measured} characters on every turn that carries it.` : '';
        // A cardId the harness stamped reports how it was bound, not "typed".
        const bound = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, this.wakeCardsForDone(sender, msg, this.writtenAtOf(msg)));
        const binding = describeDoneBinding(bound.card && bound.via === 'typed' && msg.cardBoundBy ? { card: bound.card, via: msg.cardBoundBy } : bound);
        return `Auto-merge held for ${result.branch} on ${binding}: ${APPROVAL_PENDING}.${measuredText} ${approvalHoldInstruction(card ?? {})}${approvalNewCommitsNote(card, result.repo, result.target, `refs/heads/${result.branch}`)}`;
      }
      if ('partialHold' in result && result.partialHold) {
        const q = 'decisionQuestion' in result && typeof result.decisionQuestion === 'string' && result.decisionQuestion
          ? ` Decision needed: ${result.decisionQuestion}`
          : '';
        this.send({
          to: godId,
          act: 'inform',
          subject: `AUTO-MERGE HELD ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: Boss decision needed`,
          body: `${sender}'s done on ${result.branch} was not merged into ${result.target}: ${result.reason}.${q} Decide whether to merge this slice or send the card back for the rest.`
        }, 'harness');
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
    } else {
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
      const recorded = result.cause === 'camp-suite' && this.recordSuiteDecline(result, sender);
      if (closing) {
        // A Boss close never reopens the card or mails its worker: the decline holds the card for the Boss with the reason (card 1962).
        this.lastCloseDecline = { id: result.cardId, reason: result.reason, cause: result.cause };
        this.send({
          to: godId,
          act: 'inform',
          subject: `AUTO-MERGE AT CLOSE declined ${result.branch}${result.cardId ? ` for ${result.cardId}` : ''}: ${result.target} not advanced`,
          body: `Closing ${result.cardId ?? 'the card'} re-ran the merge gates on ${result.branch}, which could not be fast-forward merged into ${result.target}: ${result.reason}. ${result.cause === 'diverged' ? `Only ${sender} can resolve this: patch the card back to todo for ${sender} to rebase the branch onto ${result.target} (they were not mailed)` : `Merge it by hand; ${sender} was not mailed`}.`
        }, 'harness');
        return;
      }
      if (result.cause === 'camp-suite') {
        const detail = recorded && result.head ? suiteDeclineDetail(result.head, result.failing ?? []) : '';
        const moved = this.declineToCard(result, sender, detail);
        return recorded && moved ? `${declineMail(result).body}\nThe card is back to todo with the failing tests recorded; fix them and send a fresh done.` : declineMail(result).body;
      }
      this.declineToCard(result, sender, '');
    }
  }

  /** The branch's state in the repo that judged it: its head sha, gone (the ref is deleted), or unreadable (the repo or
   *  git cannot say). Exit 1 from show-ref is the one answer that means gone; any other failure is unreadable. */
  private suiteDeclineBranchHead(repo: string, branch: string): BranchHeadRead {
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
  private declineToCard(result: Parameters<typeof declineMail>[0], worker: string, detail: string): boolean {
    const mail = declineMail(result);
    const card = result.cardId ? ((this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === result.cardId) : undefined;
    if (card && card.assignee === worker && this.cardMove(card.id, `${mail.subject}: ${mail.body}${detail}`)) return true;
    this.send({ to: worker, act: 'inform', subject: mail.subject, body: `${mail.body}${detail}` }, 'harness');
    return false;
  }

  private recordSuiteDecline(result: { repo: string; branch: string; reason: string; cardId?: string; head?: string; failing?: readonly string[] }, worker: string): boolean {
    const failing = (result.failing ?? []).filter((f) => f.length > 0);
    if (!result.cardId || !result.head || failing.length === 0) return false;
    const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === result.cardId);
    if (!card || card.assignee !== worker) return false;
    const suiteDecline = { repo: result.repo, branch: result.branch, head: result.head, failing, reason: result.reason, at: new Date().toISOString() };
    const note = `suite declined ${result.head.slice(0, 8)}: ${failing.join('; ')}`;
    const rawNotes = (card as unknown as { notes?: unknown }).notes;
    const patch = { suiteDecline, notes: joinNote(rawNotes, note) ?? rawNotes };
    if (!this.patchTask(card.id, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
    this.appendLog({ kind: 'suite-decline-recorded', id: card.id, branch: result.branch, head: result.head, failing });
    return true;
  }

  /** Rewrites a card's merge-wait note (MERGE_WAIT_NOTE, or the older phrase) to "merged <sha> into <target>" once the
   *  harness has fast-forwarded its branch, so the card stops counting as merge backlog. */
  private markCardMerged(cardId: string, head: string, target: string): void {
    const card = ((this.tasks() as { tasks?: HiveTask[] }).tasks ?? []).find((t) => t?.id === cardId) as (HiveTask & { notes?: unknown }) | undefined;
    // Any status: a card whose latest note still says it waits on the Boss must not keep that note once its branch is in the target.
    if (!card) return;
    // The open review records the merge, so a merged card waiting for its close is not merge backlog; a fresh done replaces it.
    if (inReview(card)) this.patchTask(cardId, { review: { ...card.review!, merged: { head, target } } });
    const isList = Array.isArray(card.notes);
    const prior = typeof card.notes === 'string' ? card.notes : isList ? (card.notes as string[]).join('\n') : '';
    const waiting = MERGE_WAIT_LINE;
    if (!waiting.test(prior)) return;
    const merged = `merged ${head.slice(0, 8)} into ${target}`;
    const lines = prior.split('\n').map((line) => (waiting.test(line) ? line.replace(waiting, merged) : line));
    // A list of notes stays a list: one entry per line it had (an entry with embedded newlines is split, content kept).
    const notes = isList ? lines : lines.join('\n');
    this.patchTask(cardId, { notes } as Partial<Omit<HiveTask, 'id'>>);
  }

  /** Uncommitted and untracked files in the worktrees a worker's card lives in: its repo clone
   *  and the testsReady worktree. Ignored files do not count; unreadable folders count as clean. */
  private dirtyCardFiles(sender: string, card: Record<string, unknown>): string[] {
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
  setRedOnBaseDeps(deps: Partial<{ run: (worktree: string, head: string, cardId?: string) => Promise<RedOnBaseResult | null>; deadlineMs: number }>): void {
    this.redOnBaseDeps = { ...this.redOnBaseDeps, ...deps };
  }

  /** Card 2033: a worker's testsReady runs the branch's new tests against the merge base off the patch path. Green reopens the tests step with the reason; red or an unrunnable check changes nothing. */
  private checkRedOnBase(sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>): void {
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
    const check = Promise.race([this.redOnBaseDeps.run(ready.worktree, ready.head, cardId), deadline]).finally(() => clearTimeout(timer));
    const run = check.then((outcome) => {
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
      const reopen = card ? redOnBaseReopen(card, ready.head, verdict) : null;
      if (reopen) {
        // A green verdict refused this testsReady: its held dones are dropped whether or not the reopen lands.
        const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: reopen.body });
        if (plan.ok && plan.kind === 'patch' && this.patchTask(plan.id, plan.patch as Partial<Omit<HiveTask, 'id'>>)) {
          this.send({ to: sender, act: 'inform', subject: reopen.subject, body: reopen.reason }, 'harness');
        } else {
          this.dropHeldDones(held, cardId, reopen.dropReason);
        }
        return;
      }
      // The checkpoint (fresh implement session) starts only on a testsReady that survived the base check and is still the card's.
      const live = card?.status !== 'done' && (card?.testsReady as { head?: unknown } | undefined)?.head === ready.head;
      if (live) this.notifyTestsReady(sender, cardId, ready);
      this.replayHeldDones(held, cardId, card, ready.head);
    }).catch((e) => {
      this.endBaseCheck(cardId);
      const held = this.takeHeldDones(cardId);
      console.error('[red-on-base] check failed:', e);
      const ledger = this.readLedger();
      const card = ledger ? (ledger as HiveTask[]).find((t) => t?.id === cardId) : null;
      this.replayHeldDones(held, cardId, card, ready.head);
    });
    this.redOnBaseRuns.add(run);
    void run.finally(() => this.redOnBaseRuns.delete(run));
  }

  /** The base check settled: the card loses its harness-check wait before the checkpoint reads it. */
  private endBaseCheck(cardId: string): void {
    this.redOnBasePending.delete(cardId);
    this.patchTask(cardId, { baseCheck: undefined });
  }

  /** At a Camp start no base check is running, so a baseCheck left by the last run would hold its card forever. */
  clearStaleBaseChecks(): string[] {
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
  private replayReviewHeldDone(cardId: string): void {
    const held = this.reviewHeldDones.get(cardId);
    if (!held) return;
    const card = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []).find((t) => (t as HiveTask | null)?.id === cardId) as HiveTask | undefined;
    if (!card || card.status === 'done' || !cardReviewPassedAtTip(card as unknown as Record<string, unknown>, this.ffRepoDeps())) return;
    this.reviewHeldDones.delete(cardId);
    try {
      renameSync(held.archived, held.full);
    } catch (e) {
      this.appendLog({ kind: 'review-held-done-replay-failed', id: cardId, from: held.from, file: held.archived, reason: String(e) });
      return;
    }
    this.replayedReviewDones.add(cardId);
    this.appendLog({ kind: 'review-held-done-replayed', id: cardId, from: held.from });
    setTimeout(() => this.routeOnce(), 0);
  }

  /** Card 2090 / held-done-autoaccept: the done held for a card is taken off the hold. */
  private takeHeldDones(cardId: string): HeldDone[] {
    const held = this.heldDones.get(cardId) ?? [];
    this.heldDones.delete(cardId);
    return held;
  }

  /** Card held-done-autoaccept: a done held during a base check is replayed as if it had just arrived when the check settles on a card still open at the same testsReady head. Only the newest held done for the card is replayed; the others stay archived. Otherwise it is dropped and its sender is mailed why. A green verdict that refused the testsReady drops them (see checkRedOnBase). `card` is undefined when the card is not on the board and null when the ledger could not be read. */
  private replayHeldDones(held: HeldDone[], cardId: string, card: HiveTask | undefined | null, head: string): void {
    if (held.length === 0) return;
    const headChanged = (card?.testsReady as { head?: unknown } | undefined)?.head !== head;
    if (card && card.status !== 'done' && !headChanged) {
      const stale = held.filter((h) => card.assignee !== h.from);
      if (stale.length > 0) {
        this.dropHeldDones(stale, cardId, 'the card was reassigned while the check ran');
        held = held.filter((h) => !stale.includes(h));
        if (held.length === 0) return;
      }
      // Newest first: a rename that fails falls through to the next older done.
      for (let i = held.length - 1; i >= 0; i--) {
        const cand = held[i];
        try {
          renameSync(cand.archived, cand.full);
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
  private dropHeldDones(held: HeldDone[], cardId: string, why: string): void {
    for (const from of new Set(held.map((h) => h.from))) {
      this.send({ to: from, act: 'inform', subject: `held done dropped on ${cardId}: ${why}`, body: `Your done for ${cardId} was held while its testsReady was checked against the merge base, and the harness did not apply it: ${why}. Send done for ${cardId} again only if the card still needs it.` }, 'harness');
    }
  }

  /** Resolves once every base check started so far has settled (a test seam). */
  async redOnBaseSettled(): Promise<void> {
    await Promise.all([...this.redOnBaseRuns]);
    await this.childrenSettled();
  }

  /** Until no merge evaluation or router git read is in flight; each one's answer routes again as it settles. */
  private async childrenSettled(): Promise<void> {
    for (;;) {
      const open = [...[...this.ffEvals.values()].filter((e) => !e.settled).map((e) => e.done), ...this.gitReads.inFlight()];
      if (!open.length) return;
      await Promise.all(open);
    }
  }

  /** A card closed without a merge: its worktree goes once it is clean and its local branch holds the tip. The branch is kept. */
  private closeDroppedWorktree(card: HiveTask): void {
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

  private notifyTestsReady(sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>): void {
    try { this.testsReadyObserver?.(sender, cardId, ready); } catch (e) { console.error('[checkpoint] observer failed:', e); }
  }

  /** Why a worker's stepDone or done must wait: its testsReady is still being checked against the merge base. */
  private baseCheckHold(sender: string, cardId?: string): string | null {
    const held = cardId === undefined ? [...this.redOnBasePending.values()].includes(sender) : this.redOnBasePending.get(cardId) === sender;
    if (!held) return null;
    const card = cardId ?? [...this.redOnBasePending].find(([, who]) => who === sender)?.[0] ?? 'your card';
    return `your testsReady on ${card} is still being run against the merge base; send this again once the check settles.`;
  }

  private mailNetHigherHold(cardId: string, worker: string, measuredDelta = 0): void {
    this.send({
      to: this.registry().godId ?? 'boss',
      act: 'inform',
      subject: `Net: higher token verdict holds ${cardId}`,
      body: measuredDelta > 0
        ? `${worker}'s diff on ${cardId} adds +${measuredDelta} characters of prompt or tool-description text against the merge base, whatever its Token cost says, so the harness set approvalRequired and will not auto-merge it. Needs Lime's approval on the card before merge (ask_lime on_approve).`
        : `${worker}'s Token cost on ${cardId} says net: higher, so the harness set approvalRequired and will not auto-merge it. Needs Lime's approval on the card before merge (ask_lime on_approve).`
    }, 'harness');
  }

  /** The Boss's agent id; the same fallback every other site in this file uses when no god is registered. */
  private bossId(): string {
    return this.registry().godId ?? 'god';
  }

  private isBossActor(actor: string | undefined): boolean {
    if (!actor) return false;
    const reg = this.registry();
    return actor === reg.godId || !!reg.agents[actor]?.isGod;
  }

  /** Card 2396: what the harness would do with this task edit, with no ledger change and no mail. The Boss's
   *  PreToolUse guard asks this before an outbox edit is written, so a refusal costs no later wake. */
  previewTaskMessage(sender: string, act: TaskAct, body: unknown): { ok: boolean; reason?: string } {
    const { plan } = this.planTaskEdit(sender, act, body);
    return plan.ok ? { ok: true } : { ok: false, reason: plan.reason };
  }

  /** A task-create's fromProposal (as create_card takes it): a backlog proposal's card is born shelved. */
  private withProposalShelving(act: TaskAct, body: unknown): { body: unknown; error?: string } {
    if (act !== 'task-create' || !body || typeof body !== 'object' || Array.isArray(body)) return { body };
    const named = (body as Record<string, unknown>).fromProposal;
    const root = this.root();
    if (typeof named !== 'string' || !named.trim() || !root) return { body };
    const when = readProposalWhen(root, named.trim());
    if (!when) return { body, error: `no card proposal ${named.trim()}` };
    return { body: when === 'backlog' ? { ...(body as Record<string, unknown>), ...backlogPatch(new Date().toISOString()) } : body };
  }

  /** Every check of a task edit that changes nothing: the plan, then the holds that can refuse it. */
  private planTaskEdit(sender: string, act: TaskAct, rawBody: unknown, doneAutoBlock = false): { plan: TaskPlan; ledger: unknown[] | null; isBoss: boolean; before: HiveTask | undefined; dependentsBefore: HiveTask[] } {
    const reg = this.registry();
    const isBoss = sender === reg.godId || !!reg.agents[sender]?.isGod;
    const closingTime = this.closingTimeSource?.() ?? false;
    const ledger = this.readLedger();
    const shelved = this.withProposalShelving(act, rawBody);
    const body = shelved.body;
    let plan: TaskPlan = shelved.error ? { ok: false, reason: shelved.error } : ledger
      ? planTaskMessage({ act, body, sender, senderRole: reg.agents[sender]?.role, isBoss, doneAutoBlock, tasks: ledger, now: new Date().toISOString(), closingTime, knownAgentIds: this.knownPoolWorkers(), workerNeeds: this.poolWorkerNeedsSource, poolOwnerSettled: this.poolOwnerSettled, ownerQuotaBlocked: this.ownerQuotaBlocked, agentOff: this.agentOff, bossId: this.bossId(), poolWorkers: this.poolWorkerCountSource?.(), spawnedWorkers: this.spawnedWorkersList(), escalationTarget: (card) => this.escalationTargetFor(card.assignee), dirtyFiles: (card) => this.dirtyCardFiles(sender, card), reviewFindingIds: (card) => findingIdsForCard(this.root() ?? undefined, card), reviewerId: reviewerSeatIdsOf(reg.agents as never), branchHead: (d) => this.suiteDeclineBranchHead(d.repo, d.branch), unityInFlight: (agentId, cardId) => unityWaitingCardIds(this.root(), agentId).has(cardId) })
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
      if (needsLimeApproval(card) && !cardBranchIntegrated(card, this.ffRepoDeps())) plan = { ok: false, id: plan.id, reason: approvalPendingReason(card as unknown as Record<string, unknown>) };
    }
    return { plan, ledger, isBoss, before, dependentsBefore };
  }

  /** A task-patch or task-create from `sender`'s outbox. A refusal is logged and, unless
   *  `awaited` (a camp tool is waiting on its receipt and returns the refusal itself), mailed
   *  back to the sender, since its edit did not land. */
  /** Card 2478: patch_card rework is a send-back: the same card move as a rework message (fix list on the card,
   *  sendBacks, escalation, todo, fresh session). Null when the body carries no rework. */
  private reworkFromPatch(sender: string, act: TaskAct, rawBody: unknown): TaskEditOutcome | null {
    if (act !== 'task-patch') return null;
    const body = typeof rawBody === 'string' ? (() => { try { return JSON.parse(rawBody) as unknown; } catch { return null; } })() : rawBody;
    if (!body || typeof body !== 'object' || !('rework' in body)) return null;
    const { id, rework } = body as { id?: unknown; rework?: { fixes?: unknown; escalate?: unknown } | null };
    const cardId = typeof id === 'string' ? id.trim() : '';
    const fixes = typeof rework?.fixes === 'string' ? rework.fixes.trim() : '';
    const error = !cardId ? 'id is required' : !fixes ? 'rework needs fixes: the fix list the fresh session works from' : reworkEscalateError(cardId, rework?.escalate);
    if (error) return { ok: false, id: cardId, reason: error };
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const assignee = ledger.find((t) => !!t && t.id === cardId)?.assignee ?? '';
    return this.applyRework(sender, this.normalize({ to: assignee, act: 'inform', subject: `Rework ${cardId}`, body: fixes, rework: cardId, escalate: rework?.escalate } as Partial<HiveMessage>, sender));
  }

  private applyTaskMessage(sender: string, act: TaskAct, rawBody: unknown, awaited = false, doneAutoBlock = false): TaskEditOutcome {
    const rework = this.reworkFromPatch(sender, act, rawBody);
    if (rework) return rework;
    const edit = this.planTaskEdit(sender, act, rawBody, doneAutoBlock);
    let plan = edit.plan;
    const { ledger, isBoss, before, dependentsBefore } = edit;
    const closingTime = this.closingTimeSource?.() ?? false;
    const body = rawBody;
    const newNetHigherHold = plan.ok && plan.kind === 'patch' && plan.patch.approvalRequired === true && before?.approvalRequired !== true && !isBoss;
    let applied = false;
    let closeOutcome: TaskEditOutcome | null = null;
    let closeNote = '';
    if (plan.ok) {
      applied = plan.kind === 'create'
        ? this.addTask(plan.card as unknown as HiveTask)
        : this.patchTask(plan.id, plan.patch as Partial<Omit<HiveTask, 'id'>>, isBoss ? { actor: sender, note: sentNotesAppend(body) } : undefined);
    }
    if (plan.ok && plan.kind === 'patch' && applied) this.cardPatchedObserver?.(sender, String(plan.id));
    if (plan.ok && applied && plan.difficultyRaised) this.appendLog({ kind: 'claude-config-difficulty-raised', from: sender, cardId: String(plan.id), sent: plan.difficultyRaised.from, to: 'hard' });
    if (plan.ok && plan.kind === 'patch' && applied && plan.thenIgnored) this.appendLog({ kind: 'testsready-then-ignored', from: sender, cardId: String(plan.id), sent: plan.thenIgnored.sent, kept: plan.thenIgnored.kept });
    const verdictsToWrite = plan.ok && plan.kind === 'patch' ? (plan.patch.reviewVerdicts ?? (before as { reviewVerdicts?: unknown } | undefined)?.reviewVerdicts) : undefined;
    if (plan.ok && plan.kind === 'patch' && applied && isBoss && plan.patch.status === 'done' && this.root()
      && verdictsToWrite && typeof verdictsToWrite === 'object') {
      try { writeReviewVerdicts(this.root() as string, verdictsToWrite as Record<string, unknown>); } catch (e) { this.appendLog({ kind: 'review-verdicts', from: sender, cardId: String(plan.id), ok: false, reason: (e as Error).message }); }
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
    if (plan.ok && plan.kind === 'patch' && applied && isBoss && plan.patch.reviewPassed) this.replayReviewHeldDone(String(plan.id));
    if (plan.ok && plan.kind === 'patch' && applied && before) {
      // A body sent as a JSON string is applied as its parsed object, so the mail reads the same fields.
      const sentBody = (() => { if (typeof body !== 'string') return body; try { return JSON.parse(body) as unknown; } catch { return undefined; } })();
      const addition = bossAdditionMail({ ...before, ...plan.patch }, { sender, isBoss, godId: this.registry().godId ?? 'god', before }, sentBody);
      if (addition) this.send({ to: addition.to, act: 'inform', subject: addition.subject, body: addition.body }, 'harness');
    }
    const reason = plan.ok ? (applied ? undefined : 'the ledger changed under the edit; send it again') : plan.reason;
    if (plan.ok && plan.kind === 'patch' && applied && before?.status === 'doing' && before.assignee
      && ((plan.patch.status && plan.patch.status !== 'doing') || plan.patch.review || plan.patch.humanQA || plan.patch.backloggedAt || plan.patch.parkedAt || plan.patch.unityBroker)) {
      this.releaseHeldAnswer(before.assignee);
    }
    if (plan.ok && plan.kind === 'patch' && applied && before && plan.patch.status === 'todo') {
      const assignee = (plan.patch as Partial<HiveTask>).assignee ?? before.assignee;
      const returningToTodo = before.status === 'blocked' || before.status === 'doing';
      const reassigningTodo = before.status === 'todo' && before.assignee !== assignee;
      if (assignee && sender !== assignee && (returningToTodo || reassigningTodo)) {
        if (this.ledgerBatch) {
          (this.ledgerBatch.todoStarts ??= new Map()).set(plan.id, assignee);
        } else {
          this.startOrRequeueTodoCard(plan.id, assignee);
        }
      }
    }
    if (plan.ok && plan.kind === 'patch' && applied && plan.patch.testsReady) {
      const ready = plan.patch.testsReady as NonNullable<HiveTask['testsReady']>;
      if (isBoss) this.notifyTestsReady(sender, plan.id, ready);
      else this.checkRedOnBase(sender, String(plan.id), ready);
    }
    if (isBoss && plan.ok && plan.kind === 'patch' && applied && before && before.status !== 'done' && plan.patch.status === 'done' && (plan.patch.merge === false || before.merge === false)) {
      this.closeDroppedWorktree({ ...before, ...(plan.patch as Partial<HiveTask>) } as HiveTask);
    }
    if (plan.ok && plan.kind === 'patch' && applied && plan.patch.stepsDone && before) {
      const change = stepChange(before, { ...before, ...(plan.patch as Partial<HiveTask>) });
      if (change) try { this.stepObserver?.(sender, plan.id, change.from, change.to); } catch (e) { console.error('[step] observer failed:', e); }
    }
    if (plan.ok && plan.kind === 'patch' && applied && (plan.patch as { designReview?: { state?: unknown } }).designReview?.state === 'pending') {
      try { this.designReviewObserver?.(String(plan.id)); } catch (e) { console.error('[design-review] observer failed:', e); }
    }
    // A worker's own escalation only takes effect in a fresh session on the stronger model; without one it waits for good.
    if (!isBoss && plan.ok && plan.kind === 'patch' && applied && plan.patch.escalation && before?.assignee === sender && this.isLive(sender)) {
      this.appendLog({ kind: 'self-escalation-restart', agentId: sender, card: plan.id });
      this.startFresh(sender, String(plan.id), true);
    }
    if (isBoss && plan.ok && plan.kind === 'patch' && applied && before?.status !== 'done' && plan.patch.status === 'done' && plan.patch.merge !== false && before?.merge !== false && before?.assignee) {
      const openStatus = before?.status === 'doing' ? 'doing' as const : 'todo' as const;
      // The merge links this close patch adds (mergesAppend) attest where the work landed; earlier links do not.
      const priorShas = new Set(mergesOf(before as unknown as Record<string, unknown>).map((m) => m.sha));
      const closeAttestedMerges = mergesOf(plan.patch as Record<string, unknown>).filter((m) => !priorShas.has(m.sha));
      const mergedCard = { ...before, ...(plan.patch as Partial<HiveTask>), status: openStatus, ...(closeAttestedMerges.length ? { closeAttestedMerges } : {}) };
      const notes = (mergedCard as { notes?: unknown }).notes;
      const bodyText = [mergedCard.brief, notes, mergedCard.result].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join('\n');
      const assignee = before.assignee;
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
      const declined = this.lastCloseDecline as { id?: string; reason: string; cause: string } | null;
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
        this.patchTask(plan.id, { status: openStatus, review: { requestedAt: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
        try { this.appendCardNote(plan.id, `close refused, card left open: ${declined.reason}`); } catch { /* the close answer carries the reason */ }
      }
      if (suite && typeof suite !== 'string') {
        const root = this.root();
        const queueCloseSuite = (plan: QueuedCampSuite, retries: number, prior?: CampSuiteEvidence): void => {
          this.queueCampSuite(plan, () => this.root() === root, (evidence) => {
            if (this.root() !== root) return;
            const card = (this.readLedger() as HiveTask[] | null)?.find((task) => task.id === cardId);
            if (card?.status !== 'done' || card.merge === false || card.assignee !== assignee) return;
            this.lastCloseRefusal = null;
            this.lastCloseDecline = null;
            this.lastCloseMerged = null;
            this.closeRouteOpen = true;
            let next: ReturnType<HiveManager['autoFfMergeOnDone']>;
            try { next = this.autoFfMergeOnDone(assignee, msg, [{ ...card, status: openStatus }], true, evidence); } finally { this.closeRouteOpen = false; }
            if (next && typeof next !== 'string' && retries < MAX_CAMP_SUITE_RETRIES) {
              queueCloseSuite(next, retries + 1, evidence);
              return;
            }
            const landed = this.lastCloseMerged as { sha: string } | null;
            this.lastCloseMerged = null;
            // The close answered before its queued merge ran: a refused or declined merge reopens the card to open, not done.
            const late = this.lastCloseRefusal as { reason: string } | null;
            let lateDecline = this.lastCloseDecline as { reason: string; cause: string } | null;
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
            if (leftOpen && late && !lateDecline) { this.restoreCard(cardId, before as HiveTask); this.patchTask(cardId, { status: openStatus, review: { requestedAt: at } } as Partial<Omit<HiveTask, 'id'>>); }
            this.patchTask(cardId, { closeMerge } as Partial<Omit<HiveTask, 'id'>>);
            if (leftOpen) {
              this.patchTask(cardId, { status: openStatus, review: { requestedAt: at } } as Partial<Omit<HiveTask, 'id'>>);
              try { this.appendCardNote(cardId, `queued close merge refused, card left open: ${lateDecline?.reason ?? late?.reason ?? ''}`); } catch { /* the Boss mail says it */ }
            }
            this.flushDeferredAsks();
          }, () => !this.busyCardOf(assignee, cardId, (this.readLedger() ?? []) as HiveTask[]), { agentId: assignee, cardId }, prior);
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
    if (!reason) return closeNote ? { ...outcome, note: closeNote } : outcome;
    const refusalMail = { subject: `${act} refused${plan.id ? ` for ${plan.id}` : ''}: ${reason}`, body: taskRefusalBody(act, body, reason) };
    if (!awaited) this.deliverTaskRefusalMail(sender, refusalMail);
    return awaited ? { ...outcome, refusalMail } : outcome;
  }

  private deliverTaskRefusalMail(to: string, mail: { subject: string; body: string }): void {
    this.deliver(this.normalize({ to, act: 'inform', subject: mail.subject, body: mail.body, requires_reply: false, wake: true }, 'harness'), to);
  }

  /** The tool that wrote a task edit waits on this receipt: applied (with the real card id and
   *  applied fields) or refused (with the reason). Only edits that name a receiptId get one. */
  private writeEditReceipt(sender: string, receiptId: unknown, act: unknown, body: unknown, outcome: TaskEditOutcome): boolean {
    if (!isAwaitedReceiptId(receiptId)) return false;
    const dir = join(this.agentDir(sender), 'outbox', '.receipts');
    try {
      mkdirSync(dir, { recursive: true });
      const receipt = outcome.ok
        ? { receiptId, outcome: 'applied', act, id: outcome.id ?? null, ...(outcome.card ? { card: outcome.card } : {}), ...(outcome.applied ? { applied: outcome.applied } : {}), ...(outcome.note ? { note: outcome.note } : {}) }
        : { receiptId, outcome: 'refused', act, id: outcome.id ?? null, reason: outcome.reason, payload: body };
      writeFileSync(join(dir, `${receiptId}.json`), JSON.stringify(receipt), 'utf8');
      return true;
    } catch { /* the waiting tool reports a timeout */ return false; }
  }

  /** Build the current per-agent balancer state map from RosterStore + registry.json
   *  (merged with any custom adapter supplied by main). */
  private currentAgentBalancerStates(): Record<string, AgentBalancerState> {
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
  private applyArchiveAgentMessage(sender: string, body: unknown, receiptId?: unknown): void {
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
    const veto = check.ok ? this.archiveAgentGuard?.(check.request.agentId) ?? null : null;
    if (!check.ok || veto) {
      const error = check.ok ? `${check.request.agentId}: ${veto}` : check.error;
      this.appendLog({ kind: ARCHIVE_AGENT_ACT, from: sender, ok: false, reason: error });
      tell(false, `${ARCHIVE_AGENT_ACT} refused: ${error}`, typeof body === 'string' ? body : JSON.stringify(body ?? null));
      return;
    }
    const { agentId, reason } = check.request;
    this.setArchived(agentId, true);
    this.appendLog({ kind: ARCHIVE_AGENT_ACT, from: sender, agentId, ok: true, ...(reason ? { reason } : {}) });
    try { this.emit?.('hive:agentArchived', { id: agentId }); } catch { /* window torn down */ }
    tell(true, `${ARCHIVE_AGENT_ACT}: ${agentId} archived`, 'Kept on disk and in the registry; Lime can reopen it from the Archived list.');
  }

  /** An `unarchive-agent` message from the Boss: re-checked, then the agent returns dormant (a card or mail wakes it). */
  private applyUnarchiveAgentMessage(sender: string, body: unknown, receiptId?: unknown): void {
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
    this.setDormancy({ dormant: [agentId], archived: [] });
    this.appendLog({ kind: 'agent-unarchived', from: sender, agentId, ok: true });
    try { this.emit?.('hive:agentUnarchived', { id: agentId }); } catch { /* window torn down */ }
    tell(true, `${UNARCHIVE_AGENT_ACT}: ${agentId} restored`, 'Dormant; an assigned card or mail wakes it.');
  }

  /** A `review-verdicts` outbox message from a worker's scorer: checked against the published scorecard,
   *  then written to merge-review-verdicts.json by the harness. A refusal is logged and mailed to `sender`. */
  private applyReviewVerdictsMessage(sender: string, body: unknown, receiptId?: unknown): void {
    const root = this.root() ?? null;
    const check = reviewVerdictsRequest(body, scorecardFindingIds(root ?? undefined));
    let error: string | undefined = check.ok ? undefined : check.error;
    // Card 2441: merge-review verdicts are the reviewer's to set once the floor has one.
    const seats = reviewerSeatIdsOf(this.registry().agents as never);
    if (!error && seats.length && !seats.includes(sender)) error = `only the reviewer (${seats.join(' or ')}) sets merge-review verdicts`;
    else if (!error && !seats.length && !mayScoreReviewVerdicts(sender, this.registry().godId ?? null, (this.readLedger() ?? []) as unknown[])) error = `${sender} may not record verdicts: only the Boss and agents holding an open merge review card can`;
    if (check.ok && !error) {
      if (!root) error = 'the hive root is not set';
      else { try { writeReviewVerdicts(root, check.verdicts); } catch (e) { error = (e as Error).message; } }
    }
    this.writeEditReceipt(sender, receiptId, REVIEW_VERDICTS_ACT, body, error ? { ok: false, reason: error } : { ok: true, note: 'verdicts recorded' });
    this.appendLog({ kind: REVIEW_VERDICTS_ACT, from: sender, ok: !error, ...(error ? { reason: error } : {}) });
    if (error) {
      try { this.deliver(this.normalize({ to: sender, act: 'inform', subject: `${REVIEW_VERDICTS_ACT} refused: ${error}`, body: error, requires_reply: false }, 'harness'), sender); } catch { /* sender folder gone */ }
    }
  }

  /** A `clear-pin` outbox message from `sender`: re-checked against the registry, then routed
   *  through main's pin-clearing hook; every outcome is logged to log.jsonl and mailed to `sender`. */
  private applyClearPinMessage(sender: string, body: unknown, receiptId?: unknown): void {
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
  private applyCapturePageMessage(sender: string, body: unknown, receiptId?: unknown): void {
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

  private captureRunning = 0;
  private captureWaiting: Array<() => void> = [];
  /** Runs a page capture once fewer than CAPTURE_MAX_CONCURRENT are open; the rest queue in order. */
  private async runCaptureQueued(hook: (request: CapturePageRequest) => Promise<CaptureResult>, request: CapturePageRequest): Promise<CaptureResult> {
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

  private applyRunCreditsCardMessage(sender: string, body: unknown, receiptId?: unknown): void {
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

  private applyBossPushMessage(sender: string, body: unknown, receiptId?: unknown): void {
    const check = validateBossPush(sender, this.registry().godId, body);
    let result: BossPushResult;
    if (!check.ok) result = check;
    else {
      try { result = this.bossPushHook?.(check.request) ?? { ok: false, error: 'Camp push is unavailable.' }; }
      catch (error) { result = { ok: false, error: String(error) }; }
    }
    this.appendLog({ kind: BOSS_PUSH_ACT, from: sender, ...(check.ok ? check.request : {}), ...(result.ok ? { ok: true, push: result.push } : { ok: false, error: result.error }) });
    this.writeEditReceipt(sender, receiptId, BOSS_PUSH_ACT, body, result.ok ? { ok: true, note: `push-branch: ${result.push}` } : { ok: false, reason: result.error });
    if (!result.ok) this.send({ to: sender, act: 'inform', subject: 'Camp push refused or failed', body: result.error, digest: true }, 'harness');
  }

  private applyRestartCampMessage(sender: string, body: unknown, receiptId?: unknown): void {
    const check = validateCampRestart(sender, this.registry().godId, body);
    const report = (result: RestartResult): void => {
      this.appendLog({ kind: RESTART_CAMP_ACT, from: sender, ...result });
      this.writeEditReceipt(sender, receiptId, RESTART_CAMP_ACT, body, result.ok ? { ok: true, note: 'camp restart accepted' } : { ok: false, reason: result.error });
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
  private applyRestartAgentMessage(sender: string, body: unknown, receiptId?: unknown): void {
    const reg = this.registry();
    const check = validateRestartRequest(sender, body, {
      godId: reg.godId ?? null,
      known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id),
      isGod: (id) => reg.agents[id]?.isGod === true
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
  private applyInterruptAgentMessage(sender: string, body: unknown, receiptId?: unknown): void {
    const reg = this.registry();
    const check = validateInterruptRequest(sender, body, {
      godId: reg.godId ?? null,
      known: (id) => Object.prototype.hasOwnProperty.call(reg.agents, id) && reg.agents[id]?.archived !== true,
      isGod: (id) => reg.agents[id]?.isGod === true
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
  private applyAgentConfigMessage(sender: string, body: unknown): void {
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
      if (this.snapshots.latest(fleetPath) !== undefined || existsSync(fleetPath)) {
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
  private readLedger(): unknown[] | null {
    if (this.ledgerBatch) return this.ledgerBatch.tasks;
    const root = this.root();
    if (!root) return null;
    const path = join(root, 'tasks.json');
    if (!existsSync(path)) return [];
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
  /** The card list of each parsed tasks.json: one array per file version, so the caches keyed on the ledger array
   *  (ledgerIndex, reviewLoads, the clean batch copy) hold until the file changes. Read-only, as the cards in it are. */
  private readonly ledgerLists = new WeakMap<object, unknown[]>();
  /** Cards whose every value survives a JSON round trip unchanged: parsed from tasks.json, or cleaned on a write. */
  private readonly jsonCleanCards = new WeakSet<object>();

  /** Publish the owner before the ordinary dormant wake can see this card. */
  claimPoolTask(expected: HiveTask, assignee: string, state: PoolState): boolean {
    if (this.ledgerBatch || this.closingTimeSource?.()) return false;
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!ledger) return false;
    const planned = planPoolClaim(ledger, state);
    if (!planned || planned.assignee !== assignee || !isDeepStrictEqual(planned.card, expected)) return false;
    const claimId = randomBytes(16).toString('hex');
    const claimedAt = new Date().toISOString();
    // A small-lane batch (card 2195) is claimed whole: every card of it goes to the same worker in one write.
    const members = new Set<unknown>(planned.batch);
    const claim = { ...planned.card, assignee, claimId, claimedAt };
    try {
      return this.writeTasks(ledger.map((card) => card === planned.card ? claim : members.has(card) ? { ...card, assignee, claimId, claimedAt } : card));
    } catch {
      // A diagnostic can fail after the atomic rename. Recover by claim identity.
      return (this.readLedger() as HiveTask[] | null)?.some((card) =>
        card.id === claim.id && card.assignee === assignee && card.claimId === claimId) ?? false;
    }
  }

  /** Append one card against the latest on-disk ledger. Renderer callers must
   *  use this instead of re-writing a collection they read before another
   *  source (webhook, Slack, god, voice) added work. Idempotent by task id. */
  addTask(task: HiveTask): boolean {
    if (task.assignment !== undefined || task.preferredAssignee !== undefined) {
      task = { ...task };
      if (normalizePoolEdit({}, task as unknown as Record<string, unknown>, this.knownPoolWorkers())) return false;
    }
    const ledger = this.tasks() as { tasks?: HiveTask[] };
    const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
    if (tasks.some((current) => current?.id === task.id)) return false;
    const next = [...tasks, task];
    if (task.related === undefined && task.supersededBy === undefined) return this.writeTasks(next);
    if (cardRelationError(tasks, task.id, task.related, task.supersededBy)) return false;
    return this.writeTasks(editCardRelations(next, { ...task }, undefined, new Date().toISOString()) as HiveTask[]);
  }

  /** One card as the ledger holds it, or null (the Unity broker reads a worker's blocked card here). */
  cardRecord(id: string): Record<string, unknown> | null {
    const ledger = this.tasks() as { tasks?: unknown[] } | null;
    const found = (Array.isArray(ledger?.tasks) ? ledger.tasks : []).find((t) => (t as { id?: unknown } | null)?.id === id);
    return found && typeof found === 'object' ? found as Record<string, unknown> : null;
  }

  /** The one card assigned to this agent that is doing or derived-blocked; undefined when it has none or several. */
  activeCardsOf(agentId: string): string[] {
    const ledger = this.tasks() as { tasks?: unknown[] } | null;
    const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
    const active = tasks.filter((t) => {
      const c = t as { assignee?: unknown; status?: unknown } | null;
      return c?.assignee === agentId && (c.status === 'doing' || c.status === 'blocked' || isCardBlocked(c, tasks));
    }) as Array<{ id?: unknown }>;
    return active.flatMap((c) => (typeof c.id === 'string' ? [c.id] : []));
  }

  /** Card 2493: a long job of the assignee's now holds this card, so the worker can end its turn. True when marked. */
  markJobWaiting(cardId: string, agentId: string, note: string): boolean {
    return this.blockCardWithNote(cardId, `${agentStamp(new Date())} ${note}`, { assignee: agentId, statuses: ['todo', 'doing'] });
  }

  /** Card 2493: a long job's result lands on its card. With move, the wait ends and the card moves to todo (a fresh
   *  session starts from it, 2478); without, the entry is only recorded (another job still holds the card). A card
   *  that is done, someone else's, or already holds this result is not touched. */
  recordJobResult(o: { agentId: string; cardId: string; entry: JobResult; move: boolean }): 'moved' | 'recorded' | 'not-applied' {
    const card = this.cardRecord(o.cardId) as (HiveTask & { notes?: unknown }) | null;
    if (!card || card.assignee !== o.agentId || card.status === 'done') return 'not-applied';
    const jobResults = appendJobResult(card.jobResults, o.entry);
    if (!jobResults) return 'not-applied';
    if (!o.move) return this.patchTask(o.cardId, { jobResults } as Partial<Omit<HiveTask, 'id'>>) ? 'recorded' : 'not-applied';
    const line = `${o.entry.kind} ${o.entry.id} ${o.entry.ok ? 'passed' : 'failed'}: the result is on the card (jobResults)`;
    return this.cardMove(o.cardId, line, { jobResults, unityBroker: undefined }) ? 'moved' : 'not-applied';
  }

  /** Records a Unity wait on a card, keeping its notes and status. */
  recordUnityWait(id: string): boolean {
    return this.patchTask(id, { unityBroker: { at: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
  }

  /** A worker's session has started on a card: the card it was woken for (cardId, an SDK wake's lead card),
   *  or else its first open card (a PTY fresh start names that card). A todo card assigned to the agent moves
   *  to doing, so the Doing column counts the agents that run a card. Blocked, done and dependency-held cards
   *  are never moved, and a named card that is not startable moves nothing. Returns the id moved, or null. */
  startedSessionOn(agentId: string, cardId?: string): string | null {
    const next = sessionCardOf(agentId, this.ledgerTasks() as NudgeCard[], cardId);
    if (!next || next.status !== 'todo' || typeof next.id !== 'string') return null;
    return this.patchTask(next.id, { status: 'doing' }) ? next.id : null;
  }

  /** Mark a card waiting on the Unity broker and append one note line, reading the notes from the ledger at write time so a concurrent notes write is kept. */
  blockCardWithNote(id: string, note: string, expected?: { assignee?: string; statuses?: string[] }): boolean {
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
  patchTask(id: string, patch: Partial<Omit<HiveTask, 'id'>>, opts: { actor?: string; note?: string } = {}): boolean {
    const ledger = this.tasks() as { tasks?: HiveTask[] };
    const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
    const index = tasks.findIndex((task) => task?.id === id);
    if (index < 0) return false;
    const before = tasks[index];
    if (isNextPriority(patch.priority) && opts.actor !== 'lime' && !this.isBossActor(opts.actor)) return false;
    if (before.supersededBy && (patch.humanQA || patch.merge === true || (patch.status && patch.status !== 'done'))) return false;
    if (before.assignment === 'pool' || patch.assignment !== undefined || patch.preferredAssignee !== undefined) {
      patch = { ...patch };
      if (normalizePoolEdit({ ...before }, patch, this.knownPoolWorkers(), this.poolOwnerSettled, this.bossId())) return false;
    }
    const next = tasks.slice();
    const card: HiveTask = { ...before, ...patch, id };
    // A takeover moves the card's branch with it: a branch typed in the previous worker's namespace would otherwise
    // outrank the new worker's own branch at the merge.
    if (typeof patch.assignee === 'string' && patch.assignee && before.assignee && patch.assignee !== before.assignee) {
      const prior = this.registry().agents[before.assignee];
      const stale = (b: unknown): boolean => typeof b === 'string' && branchInWorkerNamespace(b, before.assignee as string, prior?.name);
      const mine = (b: unknown): boolean => typeof b === 'string' && branchInWorkerNamespace(b, patch.assignee as string, this.registry().agents[patch.assignee as string]?.name);
      const raw = card as unknown as Record<string, unknown>;
      for (const key of ['branch', 'resolvedBranch']) {
        if (patch[key as keyof typeof patch] === undefined && stale(raw[key]) && !mine(raw[key])) {
          this.appendLog({ kind: 'card-branch-follows-takeover', id, field: key, branch: raw[key], from: before.assignee, to: patch.assignee });
          raw[key] = undefined;
        }
      }
      for (const key of ['approveAction', 'testsReady']) {
        const nested = raw[key] as Record<string, unknown> | undefined;
        if (patch[key as keyof typeof patch] === undefined && nested && typeof nested === 'object' && stale(nested.branch) && !mine(nested.branch)) {
          this.appendLog({ kind: 'card-branch-follows-takeover', id, field: key + '.branch', branch: nested.branch, from: before.assignee, to: patch.assignee });
          raw[key] = { ...nested, branch: undefined };
        }
      }
    }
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
    next[index] = card;
    const editsRelations = patch.related !== undefined || patch.supersededBy !== undefined;
    if (editsRelations && cardRelationError(tasks, id, patch.related, patch.supersededBy)) return false;
    const saved = editsRelations ? editCardRelations(next, { ...card }, { ...before }, now) as HiveTask[] : next;
    const ok = this.writeTasks(saved);
    if (ok && before.status !== 'done' && saved[index].status === 'done') {
      this.autoUnblockDependents();
      this.archiveSpawnedOnClose(id, saved);
      // Card 2441: a card closed or dropped mid-review closes its open review card, so a late accept merges nothing.
      if (!before.reviewOf) {
        for (const rc of this.openReviewCardsOf(id)) {
          this.patchTask(rc.id, { status: 'done', merge: false, result: `${id} closed during the review` });
          this.appendLog({ kind: 'review-stale', id, reviewCard: rc.id, reason: 'reviewed card closed' });
        }
      }
    }
    if (ok && patch.humanQA && before.status !== 'done' && !patch.supersededBy) this.mailDismissedAsks(before, card);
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
  private restoreCard(id: string, snapshot: HiveTask): void {
    const ledger = this.tasks() as { tasks?: HiveTask[] };
    const now = (Array.isArray(ledger?.tasks) ? ledger.tasks : []).find((t) => t?.id === id);
    if (!now) return;
    const patch: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(now), ...Object.keys(snapshot)])) if (key !== 'id') patch[key] = (snapshot as unknown as Record<string, unknown>)[key];
    this.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>);
  }

  /** One timestamped line appended to a card's notes. Throws when the card is missing or the ledger cannot be written. */
  appendCardNote(id: string, note: string): void {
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
  parkAgentCards(agentId: string, note: string): string[] {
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
  unparkClosingTimeCards(): string[] {
    const ledger = this.readLedger();
    if (!ledger) return [];
    const plan = unparkPlan(ledger);
    if (!plan.length) return [];
    const byId = new Map(plan.map((p) => [p.id, p.patch]));
    const next = (ledger as HiveTask[]).map((t) => (byId.has(t?.id) ? { ...t, ...byId.get(t.id) } as HiveTask : t));
    if (!this.writeTasks(next)) return [];
    const restored = plan.filter((p) => p.restored).map((p) => p.id);
    this.appendLog({ kind: 'unpark', restored, kept: plan.filter((p) => !p.restored).map((p) => p.id) });
    return restored;
  }

  /** Lifts the worker waits that ended (card 2400): restart waits at a Camp start (appStart), a date wait once
   *  `now` reaches it, a card wait once that card is done. Each card gets a note saying what changed; returns the ids. */
  releaseWorkerWaits(opts: { now: string; appStart?: boolean }): string[] {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger()) as HiveTask[] | null;
    if (!ledger) return [];
    const plan = releaseWorkerWaitsPlan(ledger, opts);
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
  sweepOpenAskCards(): string[] {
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
  autoUnblockDependents(): string[] {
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

  /** One-time cleanup for cards that piled up open asks before writeTasks retired
   *  them: copies tasks.json aside first, then rewrites it. Writes nothing (and no
   *  backup) when every card already has at most one open ask. */
  retireSupersededAsks(): { retired: { id: string; count: number }[]; backup?: string } {
    const root = this.root();
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!root || !ledger) return { retired: [] };
    const now = new Date().toISOString();
    const retired = ledger
      .map((t) => ({ id: String(t?.id ?? ''), count: retireSupersededAsks(t, now).retired }))
      .filter((r) => r.count > 0);
    if (!retired.length) return { retired };
    const backup = join(root, `tasks.json.bak-supersede-${now.replace(/[:.]/g, '-')}`);
    copyFileSync(join(root, 'tasks.json'), backup);
    if (!this.writeTasks(ledger)) return { retired: [], backup };
    this.appendLog({ kind: 'retire-superseded-asks', retired, backup });
    return { retired, backup };
  }

  /** One-time migration: convert every open card with stored status 'blocked' to 'todo'
   *  (or parkedFrom), deriving typed waits or adding `bossTriage` when unexplained.
   *  Backs up tasks.json first and reports counts before writing. Idempotent. */
  migrateBlockedCardsToWaitingOn(nowIso = new Date().toISOString()): {
    migrated: string[];
    unexplained: Array<{ id: string; title?: string; reason?: string }>;
    backup?: string;
  } {
    const root = this.root();
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!root || !ledger) return { migrated: [], unexplained: [] };
    const blockedIds = ledger.filter((t) => t && (t.status as string) === 'blocked' && typeof t.id === 'string').map((t) => t.id);
    if (!blockedIds.length) return { migrated: [], unexplained: [] };
    const next = migrateBlockedCards(ledger, nowIso) as Array<HiveTask & { bossTriage?: { reason?: string } }>;
    const unexplained = next
      .filter((t) => blockedIds.includes(t.id) && t.bossTriage !== undefined)
      .map((t) => ({ id: t.id, ...(typeof t.title === 'string' ? { title: t.title } : {}), ...(typeof t.bossTriage?.reason === 'string' ? { reason: t.bossTriage.reason } : {}) }));
    const backup = join(root, `tasks.json.bak-waiting-on-${nowIso.replace(/[:.]/g, '-')}`);
    copyFileSync(join(root, 'tasks.json'), backup);
    if (!this.writeTasks(next as HiveTask[])) return { migrated: [], unexplained: [], backup };
    this.appendLog({ kind: 'migrate-waiting-on', migrated: blockedIds, unexplained, backup });
    return { migrated: blockedIds, unexplained, backup };
  }

  /** Startup migration (card 2292): move any card that is both `doing` and `backloggedAt`
   *  out of `doing` to `todo` while keeping `backloggedAt` intact. Idempotent. */
  migrateBackloggedDoingCards(): string[] {
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!ledger) return [];
    const migrated: string[] = [];
    const next = ledger.map((t) => {
      if (t && t.status === 'doing' && isBacklogged(t) && typeof t.id === 'string') {
        migrated.push(t.id);
        return { ...t, status: 'todo' as const };
      }
      return t;
    });
    if (!migrated.length) return [];
    if (!this.writeTasks(next)) return [];
    this.appendLog({ kind: 'migrate-backlogged-doing', migrated });
    return migrated;
  }

  /** Startup sweep: an unassigned, unclaimed pool card with a Boss hold (review with no reviewer) is waiting on nothing:
   *  clear the hold so the card leaves Review. Idempotent. */
  clearStaleReviewHolds(): string[] {
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!ledger) return [];
    const cleared: string[] = [];
    const next = ledger.map((t) => {
      if (!t || t.status === 'done' || typeof t.id !== 'string' || !t.review || t.review.by) return t;
      if (t.assignment !== 'pool' || t.assignee || t.claimId) return t;
      cleared.push(t.id);
      return { ...t, review: undefined };
    });
    if (!cleared.length || !this.writeTasks(next)) return [];
    this.appendLog({ kind: 'stale-review-hold-cleared', cleared });
    return cleared;
  }

  /** Stamps seenAt on every result Lime has not seen yet; returns how many. */
  markResultsSeen(now: string = new Date().toISOString()): number {
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!ledger) return 0;
    let count = 0;
    const next = ledger.map((t) => {
      const results = t.results;
      if (!Array.isArray(results) || !results.some((r) => isCardResult(r) && !r.seenAt)) return t;
      return { ...t, results: results.map((r) => (isCardResult(r) && !r.seenAt ? (count++, { ...r, seenAt: now }) : r)) };
    });
    if (!count) return 0;
    return this.writeTasks(next) ? count : 0;
  }

  /** One-time move of notices out of ASK ME. The boss names them in
   *  results-migration.json {"cards":[{"id","label":"answer|check"}]}; each listed
   *  card's open ask becomes a result. Nothing is guessed from wording. Backs up
   *  tasks.json first and consumes the list so it cannot move a later decision. */
  moveNoticesToResults(): { moved: string[]; skipped: string[]; backup?: string; error?: string } {
    const root = this.root();
    const listPath = root ? join(root, RESULTS_MIGRATION_FILE) : '';
    if (!root || !existsSync(listPath)) return { moved: [], skipped: [] };
    let entries: { id: string; label: ResultLabel }[];
    try {
      const raw = JSON.parse(readFileSync(listPath, 'utf8')) as { cards?: unknown };
      if (!Array.isArray(raw.cards)) return { moved: [], skipped: [], error: `${RESULTS_MIGRATION_FILE} must be {"cards":[{"id","label"}]}` };
      const bad = raw.cards.find((c) => !c || typeof (c as { id?: unknown }).id !== 'string' || !isResultLabel((c as { label?: unknown }).label));
      if (bad !== undefined) return { moved: [], skipped: [], error: `every ${RESULTS_MIGRATION_FILE} entry needs an id and a label (${RESULT_LABELS.join(' or ')}): ${JSON.stringify(bad)}` };
      entries = raw.cards as { id: string; label: ResultLabel }[];
    } catch (e) {
      return { moved: [], skipped: [], error: `${RESULTS_MIGRATION_FILE} unreadable: ${e instanceof Error ? e.message : String(e)}` };
    }
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!ledger) return { moved: [], skipped: entries.map((e) => e.id), error: 'tasks.json unreadable' };
    const now = new Date().toISOString();
    const labels = new Map(entries.map((e) => [e.id, e.label]));
    const moved: string[] = [];
    const next = ledger.map((t): HiveTask => {
      const label = labels.get(String(t?.id ?? ''));
      const qa = Array.isArray(t?.humanQA) ? t.humanQA : [];
      const open = label ? qa.filter((e) => e && typeof e.q === 'string' && !e.a && !e.dismissedAt) : [];
      if (!label || !open.length) return t;
      moved.push(String(t.id));
      const prior = Array.isArray(t.results) ? t.results : [];
      const added: CardResult[] = open.map((e) => ({ text: e.q, label, at: typeof e.askedAt === 'string' ? e.askedAt : now }));
      return {
        ...t,
        humanQA: qa.map((e) => (open.includes(e) ? { ...e, dismissedAt: now, movedToResultsAt: now } : e)),
        results: [...prior, ...added]
      };
    });
    const order = entries.map((e) => e.id);
    moved.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const skipped = order.filter((id) => !moved.includes(id));
    let backup: string | undefined;
    if (moved.length) {
      backup = join(root, `tasks.json.bak-results-${now.replace(/[:.]/g, '-')}`);
      copyFileSync(join(root, 'tasks.json'), backup);
      if (!this.writeTasks(next)) return { moved: [], skipped: order, backup, error: 'tasks.json write failed' };
    }
    renameSync(listPath, join(root, `${RESULTS_MIGRATION_FILE}.done-${now.replace(/[:.]/g, '-')}`));
    this.appendLog({ kind: 'move-notices-to-results', moved, skipped, backup: backup ?? null });
    return { moved, skipped, ...(backup ? { backup } : {}) };
  }

  /** Delete only the named card from the latest on-disk ledger. */
  deleteTask(id: string): boolean {
    const ledger = this.tasks() as { tasks?: HiveTask[] };
    const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
    const next = tasks.filter((task) => task?.id !== id);
    if (next.length === tasks.length) return false;
    return this.writeTasks(next);
  }
  memory(id: string): string {
    const p = join(this.agentDir(id), 'memory.md');
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  }
  inbox(id: string): HiveMessage[] {
    this.expireAgentShutdownOrders(id);
    return this.listMessages(join(this.agentDir(id), 'inbox'));
  }

  /**
   * Auto-file stale unread wrap-up orders for an agent to inbox/.done/.
   * Emits an `inbox-auto-filed` log event if any files were moved.
   */
  expireAgentShutdownOrders(agentId: string, forceAll = false): string[] {
    const root = this.root();
    if (!root) return [];
    const inboxDir = join(root, 'agents', agentId, 'inbox');
    if (!existsSync(inboxDir)) return [];
    const doneDir = join(inboxDir, '.done');

    let files: string[];
    try {
      files = readdirSync(inboxDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }

    const filed: string[] = [];
    const now = Date.now();
    const isClosing = this.isClosingActive();
    const sessionStart = this.getClosingSessionStartedAt();
    const sessionGen = this.getClosingGeneration();

    for (const f of files) {
      const p = join(inboxDir, f);
      const msg = this.readMessageFile(p);
      if (!msg) continue;
      if (!isShutdownOrder(msg)) continue;

      let isStale = forceAll;
      if (!isStale) {
        if (!isClosing) {
          isStale = true;
        } else {
          const created = typeof msg.created_at === 'string' ? Date.parse(msg.created_at) : NaN;
          if (isNaN(created) || (now - created) >= STALE_WRAPUP_MAX_AGE_MS) {
            isStale = true;
          } else if (msg.closingGeneration !== undefined && msg.closingGeneration !== null) {
            if (msg.closingGeneration !== sessionGen) isStale = true;
          } else if (sessionStart > 0 && created < sessionStart) {
            isStale = true;
          }
        }
      }

      if (isStale) {
        try {
          if (!existsSync(doneDir)) mkdirSync(doneDir, { recursive: true });
          renameSync(p, join(doneDir, f));
          filed.push(f);
        } catch (e) {
          console.warn(`[hive] failed to auto-file stale wrap-up ${f}:`, e);
        }
      }
    }

    if (filed.length > 0) {
      this.appendLog({ kind: 'inbox-auto-filed', agentId, files: filed });
    }

    return filed;
  }

  sweepAllInboxesStaleWrapup(): string[] {
    const root = this.root();
    if (!root) return [];
    const agentsDir = join(root, 'agents');
    if (!existsSync(agentsDir)) return [];
    const filed: string[] = [];
    try {
      const agentIds = readdirSync(agentsDir).filter((id) => !id.startsWith('.') && existsSync(join(agentsDir, id, 'inbox')));
      for (const id of agentIds) {
        filed.push(...this.expireAgentShutdownOrders(id));
      }
    } catch (e) {
      console.warn('[hive] sweepAllInboxesStaleWrapup failed:', e);
    }
    return filed;
  }
  /** Read an agent's OUTBOX (messages it has authored/sent). Symmetric with
   *  inbox(); the router drains live outbox files into recipients' inboxes and
   *  archives the original under outbox/.sent, so a sent message survives there. */
  outbox(id: string): HiveMessage[] {
    return this.listMessages(join(this.agentDir(id), 'outbox'));
  }

  /** Count undrained inbox messages for an agent (cheap — for the fleet snapshot). */
  inboxBacklog(id: string): number {
    const dir = join(this.agentDir(id), 'inbox');
    if (!existsSync(dir)) return 0;
    try { return readdirSync(dir).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
  }

  /** Card 2396: seconds the oldest undrained inbox message has waited (by file mtime), or undefined with none. */
  inboxOldestSecAgo(id: string, now = Date.now()): number | undefined {
    const dir = join(this.agentDir(id), 'inbox');
    let oldest = Infinity;
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try { oldest = Math.min(oldest, statSync(join(dir, f)).mtimeMs); } catch { /* drained meanwhile */ }
      }
    } catch { return undefined; }
    return Number.isFinite(oldest) ? Math.max(0, Math.round((now - oldest) / 1000)) : undefined;
  }
  /** Install the Antigravity (`agy`) lifecycle-hook bridge: write the normalizer
   *  shim and merge a `munder-hive` hook group into agy's global hooks.json so a
   *  Gemini worker reports PreToolUse/PostToolUse/Stop/PreInvocation/PostInvocation
   *  to this HookServer (live status + guarded idle delivery), reusing the Claude pipeline.
   *
   *  Two agy-isms handled: (1) antigravity-cli#49 — agy LOADS hooks from
   *  `~/.gemini/antigravity-cli/hooks.json` but TRIGGERS from `~/.gemini/config/
   *  hooks.json`, so we write BOTH; (2) on Windows commands go to cmd.exe and
   *  agy mangles embedded quotes, so that platform retains the legacy form.
   *  Runtime-scoped by AGENT_ID (the shim no-ops for non-hive agy sessions), so
   *  this global config never disturbs the user's own `agy` usage. Best-effort,
   *  idempotent (only our own group is overwritten). */
  private installAgyHooks(): void {
    const root = this.root();
    const home = this.userConfigHome;
    if (!root || !home) return;
    const shim = join(root, 'bin', 'agy-hook.cjs');
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(shim, AGY_HOOK_SHIM, 'utf8');
    // Bundled node, not bare `node` — agy's hooks run with a stripped PATH too.
    const command = (event: string) => process.platform === 'win32'
      ? this.nodeRunUnquoted(shim, event)
      : this.nodeRun(shim, event);
    // agy's PreInvocation/PostInvocation/Stop take handlers flat, not in Claude's
    // `{ hooks: [...] }` group; agy 1.2 rejects the whole file otherwise
    // ("command hook must specify 'command'") and no hook fires at all. No
    // `timeout`: agy documents only its 30s default, not what 0 means.
    const handler = (event: string) => ({ type: 'command', command: command(event) });
    const tool = (event: string) => ({ matcher: '*', hooks: [handler(event)] });
    const plain = handler;
    const group = {
      PreToolUse: [tool('PreToolUse')],
      PostToolUse: [tool('PostToolUse')],
      PreInvocation: [plain('PreInvocation')],
      PostInvocation: [plain('PostInvocation')],
      Stop: [plain('Stop')]
    };
    const gem = join(home, '.gemini');
    for (const p of [join(gem, 'config', 'hooks.json'), join(gem, 'antigravity-cli', 'hooks.json')]) {
      try {
        mkdirSync(dirname(p), { recursive: true });
        let existing: Record<string, unknown> = {};
        if (existsSync(p)) {
          try { existing = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { existing = {}; }
        }
        existing['munder-hive'] = group;
        writeFileSync(p, JSON.stringify(existing, null, 2), 'utf8');
      } catch { /* best-effort per file */ }
    }
  }

  /** Official Google Gemini CLI lifecycle bridge. Gemini's hook payload is
   *  already snake_case; the shim maps event names into HookServer's common
   *  vocabulary and translates deny/steering replies back to Gemini.
   *
   *  The system settings path is per agent. Gemini merges object and array
   *  settings across layers, so auth and user settings remain in their normal
   *  GEMINI_CLI_HOME while this trusted bridge stays isolated. */
  private installGeminiHooks(dir: string): string {
    const home = join(dir, '.gemini-hive');
    const settingsPath = join(home, 'system-settings.json');
    try {
      mkdirSync(home, { recursive: true });
      const shim = join(home, 'gemini-hook.cjs');
      writeFileSync(shim, GEMINI_HOOK_SHIM, 'utf8');
      const hook = (name: string, matcher?: string) => ({
        ...(matcher ? { matcher } : {}),
        sequential: true,
        hooks: [{
          name: `munder-hive-${name}`,
          type: 'command',
          command: process.platform === 'win32'
            ? this.nodeRunUnquoted(shim)
            : this.nodeRun(shim),
          timeout: 30000
        }]
      });
      const settings = {
        hooksConfig: { enabled: true, notifications: false },
        hooks: {
          SessionStart: [hook('session-start')],
          BeforeAgent: [hook('before-agent')],
          BeforeTool: [hook('before-tool', '.*')],
          AfterTool: [hook('after-tool', '.*')],
          AfterAgent: [hook('after-agent')]
        }
      };
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    } catch (e) { console.error('[hive] installGeminiHooks failed:', e); }
    return settingsPath;
  }

  /** Prepare a resident worker's next card clone/branch without spawning a new PTY. */
  async prepareResidentCard(agentId: string): Promise<{ ok: true; cwd: string; branch?: string } | { ok: false; error: string }> {
    const root = this.root();
    const meta = this.registry().agents[agentId];
    if (!root || !meta || meta.isGod || meta.isAssistant) {
      return { ok: false, error: 'agent or hive unavailable' };
    }
    try {
      const work = await this.workerContext(meta, root, false);
      return { ok: true, cwd: work.cwd, ...(work.branch ? { branch: work.branch } : {}) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** The worker's start folder and kind layer. Throws CardContextError when its card's project
   *  has no projects.json entry, so the spawn fails instead of starting in the home folder. */
  private workerContext(meta: AgentMeta, root: string, withLayer: boolean): Promise<WorkerContext> {
    const cards = openCards(meta.id, this.ledgerTasks() as NudgeCard[]) as Array<NudgeCard & StepsCard & Record<string, unknown>>;
    if (cards.length < 2) return this.workerContextFor(meta, root, withLayer, cards[0]); // no fallback to try: add no async hop
    return this.workerContextFallback(meta, root, withLayer, cards);
  }

  private async workerContextFallback(meta: AgentMeta, root: string, withLayer: boolean, cards: Array<NudgeCard & StepsCard & Record<string, unknown>>): Promise<WorkerContext> {
    // A card that cannot start here (refusal already mailed once) must not leave the agent with no session:
    // the next startable card takes the spawn. Only when every card is refused does the spawn fail.
    for (let i = 0; i < cards.length; i++) {
      try {
        const ctx = await this.workerContextFor(meta, root, withLayer, cards[i]);
        if (i > 0) this.cloneHolds.delete(meta.id);
        return ctx;
      } catch (e) {
        if (!(e instanceof CardContextError) || i === cards.length - 1) throw e;
      }
    }
    return this.workerContextFor(meta, root, withLayer, undefined);
  }

  private async workerContextFor(meta: AgentMeta, root: string, withLayer: boolean, card: (NudgeCard & StepsCard & Record<string, unknown>) | undefined): Promise<WorkerContext> {
    const own = join(hiveScratchRoot(), meta.id);
    let cwd = own;
    let preparedBranch: string | undefined;
    let prior: PriorAssignee | undefined;
    if (card) {
      const id = String(card.id ?? '');
      // Worktree setup can yield before the worker sends its doing patch.
      // Remember that a launch began so an interrupted start stays with its owner.
      if (card.assignment === 'pool' && card.claimId && !card.claimStartedAt &&
          !this.patchTask(id, { claimStartedAt: new Date().toISOString() })) {
        throw new CardContextError(`Cannot start ${meta.name} on card ${id}: its pool launch could not be recorded.`);
      }
      // The agent cannot start until the cause is dealt with, so every refusal is mailed (once).
      const refuse = (error: string, dirty?: { path: string; count: number; deadHolder?: boolean; files?: string[]; holder?: string; branch?: string; head?: string }, hold?: boolean): never => {
        const why = error.replace(/\.$/, '');
        if (hold) this.cloneHolds.set(meta.id, id);
        // A dirty prior-holder worktree is a typed wait on the card, so the pool skips it until something changes.
        if (dirty?.holder && !card.dirtyWorktreeWait) {
          this.patchTask(id, { dirtyWorktreeWait: { holder: dirty.holder, path: dirty.path, branch: dirty.branch ?? '', ...(dirty.head ? { head: dirty.head } : {}), count: dirty.count, deadHolder: dirty.deadHolder === true, since: new Date().toISOString() } });
        }
        this.appendLog({ kind: 'card-clone-failed', agentId: meta.id, card: id, error: why });
        const sig = dirty ? `${dirty.path}|${dirty.count}` : why;
        const key = `${meta.id}|${id}`;
        if (this.spawnRefusalSeen.get(key) !== sig) {
          this.spawnRefusalSeen.set(key, sig);
          if (dirty?.deadHolder) {
            const fileList = dirty.files?.length ? `\nDirty files:\n${dirty.files.map((f) => `  ${f}`).join('\n')}` : '';
            this.send({
              to: 'god', act: 'inform', card: id,
              subject: `${meta.name} cannot start card ${id}: dead holder left uncommitted work in ${dirty.path}`,
              body: `${why}. ${dirty.path} holds ${dirty.count} uncommitted files.${fileList}\nResolve it with patch_card id=${id} dirtyWorktreeResolution="keep" (leave the files) or "discard" (remove that worktree), so ${meta.name} can start.`
            });
          } else {
            this.send(dirty
            ? { to: 'god', act: 'inform', subject: `${meta.name} cannot start card ${id}: uncommitted work in ${dirty.path}`, body: `${why}. ${dirty.path} holds ${dirty.count} uncommitted files; commit or clear them, then the spawn can go ahead.` }
            : { to: 'god', act: 'inform', subject: `${meta.name} cannot start card ${id}`, body: `${why}.${hold ? ` A retry cannot fix this, so automatic wakes wait; once it is fixed, wake ${meta.name}.` : ''}` });
          }
        }
        throw new CardContextError(`Cannot start ${meta.name} on card ${id}: ${why}.`);
      };
      const project = typeof card.project === 'string' ? card.project.trim() : '';
      if (!project) return refuse('it has no project, so projects.json has no entry for it');
      const r = cardRepoEntry(root, project, card.fence);
      if (!r.ok) return refuse(r.error);
      if (r.entry.repo) {
        const ready = (card.testsReady && typeof card.testsReady === 'object' ? card.testsReady : {}) as { branch?: unknown };
        const text = ['brief', 'notes', 'result'].map((k) => (typeof card[k] === 'string' ? card[k] as string : '')).join('\n');
        let branch: string;
        try {
          branch = await cardBranch({
            repo: r.entry.repo, agentName: meta.name, cardId: id, base: r.entry.base,
            testsBranch: typeof ready.branch === 'string' ? ready.branch : undefined, text
          });
        } catch (e) {
          if (e instanceof CardContextError) return refuse(e.message);
          throw e;
        }
        const dirtyResolution = card.dirtyWorktreeResolution === 'keep' || card.dirtyWorktreeResolution === 'discard' ? card.dirtyWorktreeResolution : undefined;
        const clone = await ensureCardClone(cardCloneRequest({
          hiveRoot: this.root()!, repo: r.entry.repo, base: r.entry.base, own, dir: join(own, cloneFolder(r.entry.repo, id)), branch, cardId: id,
          scratchRoots: [...new Set([hiveScratchRoot(), join(homedir(), HIVE_SCRATCH_NAME)])],
          liveHolder: (agentId) => this.liveHolder(agentId),
          dirtyResolution
        }));
        if (!('cwd' in clone)) return refuse(clone.error, clone.dirty, clone.hold);
        cwd = clone.cwd;
        preparedBranch = branch;
        prior = clone.prior;
        const moved = movedTestsReady(card.testsReady as NonNullable<HiveTask['testsReady']> | undefined, branch, cwd);
        if (moved) this.patchTask(id, { testsReady: moved });
        this.spawnRefusalSeen.delete(`${meta.id}|${id}`);
        this.cloneHolds.delete(meta.id);
        if (card.dirtyWorktreeWait || card.dirtyWorktreeResolution) this.patchTask(id, { dirtyWorktreeWait: undefined, dirtyWorktreeResolution: undefined });
        if (this.submoduleWarned(`${meta.id}|${id}|${cwd}`, clone.warnings ?? [])) this.appendLog({ kind: 'card-clone-submodule-warning', agentId: meta.id, card: id, warnings: clone.warnings ?? [] });
        if (clone.parked) {
          // A parked clone is clean, so a retry cannot park again: one log line and one mail.
          const { branch: from, sha, count } = clone.parked;
          this.appendLog({ kind: 'card-clone-parked', agentId: meta.id, card: id, branch: from, sha, files: count });
          this.send({ to: 'god', act: 'inform', digest: true, subject: `${meta.name}: parked leftover work on ${from}`, body: `${cwd} held ${count} uncommitted files on ${from} when card ${id} started. The harness committed them there as ${sha.slice(0, 7)}; review or merge that branch if the work is wanted.` });
        }
        // A clone of a node repo runs its tests on the main checkout's node_modules.
        const deps = await linkWorktreeDeps(r.entry.repo, cwd);
        if (!deps.ok) console.error(`[hive] linking node_modules into ${cwd} failed: ${deps.error}`);
      }
    }
    if (cwd === own) mkdirSync(own, { recursive: true });
    let layer: KindLayer | null = null;
    // Only Claude and Codex workers start on a pack; other engines take the start folder alone.
    if (withLayer) try {
      const manifest = readContextManifest(root);
      this.lintManifestOnce(manifest);
      layer = kindLayer(manifest, card ? currentStep(card).kind : undefined);
    } catch (e) {
      // Shown, not returned as `degraded`: the spawn itself is whole, only its kind layer is missing.
      const message = `${(e as Error).message} ${meta.name} starts on the core alone.`;
      console.error(`[hive] ${message}`);
      this.appendLog({ kind: 'context-manifest-missing', agentId: meta.id, error: String(e) });
      this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'context-manifest', message });
    }
    return { cwd, ...(preparedBranch ? { branch: preparedBranch } : {}), ...(prior ? { prior } : {}), layer, skills: skillNames(join(claudeConfigDir(), 'skills')) };
  }

  /** Ends every dirty-worktree wait whose worktree is clean or whose branch head moved (card 2443); the pool pass calls it before it plans a claim. */
  async liftDirtyWaits(): Promise<void> {
    for (const card of (this.tasks() as { tasks?: HiveTask[] }).tasks ?? []) {
      const w = card.dirtyWorktreeWait;
      if (!w || card.status === 'done') continue;
      const [status, head] = await Promise.all([gitRun(w.path, ['status', '--porcelain']), gitRun(w.path, ['rev-parse', 'HEAD'])] as const);
      const clean = status.out !== null && status.out.trim() === '';
      const moved = head.out !== null && !!w.head && head.out.trim() !== w.head;
      const gone = status.out === null && !existsSync(w.path);
      if (clean || moved || gone) this.patchTask(card.id, { dirtyWorktreeWait: undefined });
    }
  }

  /** A live agent as a branch holder: the card it is on now and whether it is between turns. */
  private liveHolder(agentId: string): LiveHolder | null {
    if (!this.isLive(agentId)) return null;
    const card = openCards(agentId, this.ledgerTasks() as NudgeCard[])[0] as (NudgeCard & { testsReady?: unknown }) | undefined;
    const ready = card?.testsReady && typeof card.testsReady === 'object' ? (card.testsReady as { branch?: unknown }) : {};
    let atRest = false;
    try { atRest = this.agentAtRestSource?.(agentId) === true; } catch (e) { console.error('[hive] at-rest check failed:', e); }
    return {
      card: String(card?.id ?? '') || null,
      atRest,
      atRestKnown: !!this.agentAtRestSource,
      ...(typeof ready.branch === 'string' && ready.branch ? { testsBranch: ready.branch } : {})
    };
  }

  private manifestLinted = false;
  /** Logs, once per launch, every skill or memory file the manifest does not account for. */
  private lintManifestOnce(manifest: ContextManifest): void {
    if (this.manifestLinted) return;
    this.manifestLinted = true;
    const skills = [...new Set([...skillNames(join(claudeConfigDir(), 'skills')), ...skillNames(join(homedir(), '.codex', 'skills'))])];
    const problems = manifestLint(manifest, { skills, memory: memoryFileNames(join(claudeConfigDir(), 'memory')) });
    if (!problems.length) return;
    console.error(`[hive] context-manifest.json lint:\n${problems.join('\n')}`);
    this.appendLog({ kind: 'context-manifest-lint', problems });
  }

  private coreRatesCache: { at: number; rates: Partial<Record<string, number>> } | null = null;
  private coreRates(root: string): Partial<Record<string, number>> {
    const now = Date.now();
    if (!this.coreRatesCache || now - this.coreRatesCache.at > CORE_RATES_TTL_MS) {
      this.coreRatesCache = { at: now, rates: guardDenialRates(readGuardDenials(join(root, 'log.jsonl')), now) };
    }
    return this.coreRatesCache.rates;
  }

  /** A worker's whole starting context: core (protocol, firing guards, visual tiers), the kind
   *  layer's memory lines, then the volatile lines last so the cached prefix holds. */
  private workerPack(
    meta: AgentMeta, dir: string, root: string,
    opts: { semanticMemory?: boolean; knowledgeGraph?: boolean; kgCliPath?: string },
    toolsLine: string, work: WorkerContext
  ): string {
    const parts = this.injectedPromptParts(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath, toolsLine);
    // A prompt template is the user's whole prompt; the pack adds nothing to it.
    if (parts.custom) return parts.all;
    const core = buildCore({ rates: this.coreRates(root), protocol: parts.stable });
    if (core.length > CORE_CAP) {
      console.error(`[hive] ${meta.id} core is ${core.length} chars, over CORE_CAP ${CORE_CAP}`);
      this.appendLog({ kind: 'core-over-cap', agentId: meta.id, chars: core.length, cap: CORE_CAP });
    }
    const memoryDir = join(claudeConfigDir(), 'memory');
    let memoryIndex = '';
    try { memoryIndex = readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8'); } catch { /* no global memory */ }
    return buildPack({ core, layer: work.layer ?? { memory: [], skills: [] }, memoryIndex, memoryDir, volatile: [parts.volatile, priorAssigneeLine(work.prior)].filter(Boolean).join('\n') });
  }

  /** Per-session settings that keep the global CLAUDE.md, rules and auto-memory out of a worker
   *  (claudeMdExcludes reaches the user-level files: camp-card-keyed-context step 1) and turn off
   *  the skills its kind layer does not tag. */
  private workerClaudeSettings(work: WorkerContext): Record<string, unknown> {
    const claudeDir = claudeConfigDir();
    const overrides = work.layer ? claudeSkillOverrides(work.layer, work.skills) : {};
    return {
      claudeMdExcludes: [join(claudeDir, 'CLAUDE.md'), join(claudeDir, 'rules', '**')],
      autoMemoryEnabled: false,
      ...(Object.keys(overrides).length ? { skillOverrides: overrides } : {})
    };
  }

  /** The pack as a plain $CODEX_HOME/AGENTS.md, replacing any link to the user's file. False when
   *  the write failed: the worker would start with no protocol, so the spawn is refused. */
  private writeCodexAgentsMd(codexHome: string, pack: string): boolean {
    const p = join(codexHome, 'AGENTS.md');
    try {
      try { if (lstatSync(p).isSymbolicLink()) unlinkSync(p); } catch { /* none yet */ }
      writeFileSync(p, `${pack}\n`, 'utf8');
      return true;
    } catch (e) { console.error('[hive] writing the Codex pack failed:', e); return false; }
  }

  /** Codex lifecycle-hook bridge → full hive parity for a `codex` worker (live
   *  status + Stop→inbox-drain), the codex counterpart of installAgyHooks().
   *
   *  Codex's hook contract is already Claude-shaped: snake_case stdin
   *  (hook_event_name/tool_name/tool_input/session_id/cwd) and a matching response
   *  contract, where `Stop` honoring {decision:'block',reason} means "continue,
   *  using reason as the next prompt" — exactly what drainForStop() returns. So we
   *  reuse the Claude `cth-hook` shim VERBATIM (no translator, unlike agy) and let
   *  HookServer handle everything unchanged.
   *
   *  ISOLATION: rather than mutate the user's global Codex configuration (which
   *  also holds their login), we point this worker at a PER-AGENT CODEX_HOME
   *  (`<dir>/.codex`, alongside Claude's settings.json) holding our own config.toml
   *  with `[hooks]` tables — so the hooks fire ONLY for hive workers and a personal
   *  `codex` run is untouched. Rollout directories are linked into that isolated
   *  home from namespaced paths under the standard global scan roots. The user's
   *  ~/.codex/auth.json is linked in and their config.toml is copied + extended
   *  (login + model/provider/trust settings still apply).
   *  Returns the CODEX_HOME path for the caller to put in the worker's env.
   *  `layer` is set for a worker whose AGENTS.md is its pack (null when the manifest is
   *  unreadable): it links only the layer's skills and drops the SessionStart inject hooks. */
  private installCodexHooks(dir: string, agentId: string, writableRoots: string[] = [], network = false, mcp: AgentMcpId[] = [], cwd?: string, layer?: KindLayer | null, camp?: ReturnType<HiveManager['campMcpEntry']>): string {
    const home = join(dir, '.codex');
    try {
      mkdirSync(home, { recursive: true });
      const userHome = join(homedir(), '.codex');
      // Symlink the user's login so the isolated home authenticates as them.
      // (config.toml is NOT symlinked — we write our own below, seeded from theirs,
      // because it must carry our [hooks] tables.) Fall back to copy where symlinks
      // need privilege (Windows). Idempotent — skip if already linked.
      const authSrc = join(userHome, 'auth.json');
      const authDest = join(home, 'auth.json');
      if (existsSync(authSrc) && !existsSync(authDest)) {
        try { symlinkSync(authSrc, authDest); }
        catch { try { copyFileSync(authSrc, authDest); } catch { /* best-effort */ } }
      }
      // Codex reads global instructions from $CODEX_HOME/AGENTS.md, so without this
      // link a worker never sees the user's own ~/.codex/AGENTS.md.
      const agentsSrc = join(userHome, 'AGENTS.md');
      const agentsDest = join(home, 'AGENTS.md');
      if (layer === undefined && existsSync(agentsSrc) && !existsSync(agentsDest)) {
        try { symlinkSync(agentsSrc, agentsDest); }
        catch { try { copyFileSync(agentsSrc, agentsDest); } catch { /* best-effort */ } }
      }
      // Wire lifecycle hooks via config.toml `[hooks]` tables — the user-layer
      // discovery surface Codex actually scans. (A bare $CODEX_HOME/hooks.json is
      // plugin-scoped — referenced FROM a plugin manifest — and is NOT discovered
      // for a plain config dir; verified empirically that it never fires.) We seed
      // this config.toml from the user's (their model/provider/trust settings carry
      // over) and append a `[[hooks.<Event>]]` group per event, each pointing at the
      // SAME cth-hook shim — reused verbatim (Codex's hook payload + response are
      // already Claude-shaped, so HookServer/drainForStop run unchanged). Regenerated
      // each spawn (idempotent). Serialize the generated command as a TOML basic
      // string; JSON string escaping is compatible here and, on POSIX, preserves
      // the embedded quotes required when a user-selected hive path has spaces.
      // NOTE: hooks fire in INTERACTIVE codex sessions (how hive workers run),
      // not in headless `codex exec`.
      //
      // `timeout` IS SECONDS HERE — do NOT copy Claude's `timeout: 0` sentinel into
      // this file. Codex parses the key as `timeout_sec` and normalizes it with
      // `timeout_sec.unwrap_or(600).max(1)`, so 0 does not mean "no timeout": it is
      // floored to ONE SECOND, the shortest budget there is. That shipped through
      // v0.3.7 and made every codex worker log `SessionStart hook (failed) — hook
      // timed out after 1s` (same for UserPromptSubmit), because each hook cold-starts
      // the Electron binary via hive-node and then waits on hooks.sock — measured
      // 0.08-0.16s idle but 0.6-0.7s under 8 concurrent spawns, which is exactly what
      // session start and prompt dispatch look like. 30s clears that by two orders of
      // magnitude while still capping a wedged shim well before its own 5s internal
      // cap stops mattering; bare omission (600s) would leave a hang looking like a
      // freeze. Verify any change with codex's own resolver, no model spend:
      // `codex app-server` → initialize → `hooks/list` reports the normalized
      // timeoutSec per event.
      const shim = this.shimPath();
      let config = existsSync(join(userHome, 'config.toml'))
        ? readFileSync(join(userHome, 'config.toml'), 'utf8') : '';
      if (shim) {
        const events = ['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop',
          'SessionStart', 'UserPromptSubmit', 'PreCompact', 'PostCompact'];
        // Preserve the existing Windows .cmd shape: nested command quotes pass
        // through a different shell stack there (#350). The reported Codex bug
        // is POSIX, where ordinary shell quoting is both necessary and verified.
        const command = process.platform === 'win32'
          ? this.nodeRunUnquoted(shim)
          : this.nodeRun(shim);
        config += '\n# --- munder-hive lifecycle hooks (auto-generated; do not edit) ---\n';
        for (const ev of events) {
          config += `\n[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\ntimeout = 30\n`;
        }
      }
      // The user's Claude setup, read from ~/.claude at spawn and never written: the
      // context SessionStart hooks through the adapter (PreToolUse studio guards now
      // run centrally through HookServer so Codex does not double-fire them).
      if (process.platform !== 'win32') {
        for (const h of this.claudeHooksForCodex().filter((c) => c.event !== 'PreToolUse' && (layer === undefined || c.event !== 'SessionStart'))) {
          config += `\n[[hooks.${h.event}]]\n[[hooks.${h.event}.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(h.command)}\ntimeout = 60\n`;
        }
        this.linkSkillsForCodex(join(home, 'skills'), userHome, layer ? new Set(layer.skills) : undefined);
      }
      // A worker starts in its card's clone, whose CLAUDE.md is the project's instructions.
      if (layer !== undefined) config = setTopLevelTomlKey(config, 'project_doc_fallback_filenames', ['CLAUDE.md']);
      // A wake-up Enter on Codex's update screen would run "Update now" (a global npm
      // install), so workers never show it.
      config = setTopLevelTomlKey(config, 'check_for_update_on_startup', false);
      // Likewise its "switch to a cheaper model?" prompt after a usage limit: the Enter of
      // the next typed message picks "Switch", moving the worker off its allowed models.
      config = setTomlTableKey(config, 'notice', 'hide_rate_limit_model_nudge', true);
      config = setTopLevelTomlKey(config, 'model_reasoning_effort', CAMP_EFFORT);
      // The agent's network switch must override a network_access inherited from the
      // user's config.toml; the roots repeat the `--add-dir` flags.
      config = setSandboxWorkspaceWrite(config, writableRoots, network);
      config = setCodexMcpServers(config, mcp, camp ? { camp } : undefined);
      config = disableCodexSubagents(config, this.writeSubagentCatalog(home, userHome));
      config = this.withClaudeHelperServer(config, agentId, cwd ?? dir);
      if (!camp) config = this.withCampWorkerServer(config, agentId, cwd ?? dir);
      // Codex can resolve a linked checkout to the main repo when checking trust.
      // Set both paths before launch, while the hive can still write this file.
      if (cwd) {
        const checkout = enclosingRepo(cwd);
        const commonGitDir = checkout ? gitDirsOf(checkout).at(-1) : undefined;
        const mainRepo = commonGitDir && basename(commonGitDir) === '.git' ? dirname(commonGitDir) : null;
        const paths = new Set<string>();
        for (const path of [cwd, checkout, mainRepo]) {
          if (!path) continue;
          try { paths.add(realpathSync(path)); } catch { paths.add(resolve(path)); }
        }
        for (const path of paths) {
          config = setTomlTableKey(config, `projects.${JSON.stringify(path)}`, 'trust_level', 'trusted');
        }
      }
      const configPath = join(home, 'config.toml');
      config = mergeHookTrust(this.codexHookTrustSources(dirname(dir)), join(realpathSync(home), 'config.toml'), config);
      writeFileSync(configPath, config, 'utf8');

      // Keep each worker's CODEX_HOME isolated while putting its rollout data
      // below Codex's standard scan roots. External usage tools can then discover
      // the sessions without understanding the hive's private directory layout.
      this.exposeCodexDataDirs(home, userHome, agentId);
    } catch (e) { console.error('[hive] installCodexHooks failed:', e); }
    return home;
  }

  /** Writes the freshest models cache (the user's or the agent's own) with no multi-agent
   *  model into the agent's CODEX_HOME; returns its path, or null with no cache to copy. */
  private writeSubagentCatalog(home: string, userHome: string): string | null {
    const caches = [join(userHome, 'models_cache.json'), join(home, 'models_cache.json')]
      .map((p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } })
      .filter((t): t is string => t !== null)
      .sort((a, b) => catalogFetchedAt(b) - catalogFetchedAt(a));
    for (const text of caches) {
      const stripped = stripSubagentCatalog(text);
      if (!stripped) continue;
      const p = join(home, CODEX_SUBAGENT_CATALOG);
      writeFileSync(p, stripped, 'utf8');
      return p;
    }
    return null;
  }

  /** The camp_helper stdio server entry a Claude worker's mcp.json carries. */
  private helperMcpEntry(agentId: string): { command: string; args: string[]; env: Record<string, string> } {
    const root = this.root();
    const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', AGENT_ID: agentId, ...(root ? { AGENT_DIR: join(root, 'agents', agentId) } : {}) };
    const sock = this.sockPath();
    if (sock) env.CAMP_HOOK_SOCK = sock;
    return { command: process.execPath, args: [join(__dirname, 'claudeHelperMcpServer.js')], env };
  }

  /** The `[mcp_servers.camp_helper]` table: the Codex agent's Camp helper,
   *  in place of Codex's own subagents. A helper run lasts minutes, past Codex's 60 s default. */
  private withClaudeHelperServer(config: string, agentId: string, cwd: string): string {
    const kept = config.split('\n');
    const out: string[] = [];
    let dropping = false;
    for (const line of kept) {
      const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
      if (h) dropping = /^mcp_servers\.("camp_helper"|camp_helper)(\.|$)/.test(h[1]);
      if (!dropping) out.push(line);
    }
    const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', AGENT_ID: agentId };
    const sock = this.sockPath();
    if (sock) env.CAMP_HOOK_SOCK = sock;
    env.CODEX_HOME = join(this.agentDir(agentId), '.codex');
    // request_job files under the agent folder (card 2493), as the Claude worker's helper entry already gets it.
    env.AGENT_DIR = this.agentDir(agentId);
    const script = join(__dirname, 'claudeHelperMcpServer.js');
    const body = out.join('\n');
    return `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n[mcp_servers.camp_helper]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script])}\ncwd = ${JSON.stringify(cwd)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 1800\n\n[mcp_servers.camp_helper.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n`;
  }

  /** The `[mcp_servers.camp]` table: a Codex worker's finish_card, patch_my_card and inform (card 2480), the same server a Claude worker's mcp.json carries. */
  private withCampWorkerServer(config: string, agentId: string, cwd: string): string {
    const out: string[] = [];
    let dropping = false;
    for (const line of config.split('\n')) {
      const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
      if (h) dropping = /^mcp_servers\.("camp"|camp)(\.|$)/.test(h[1]);
      if (!dropping) out.push(line);
    }
    const entry = this.campMcpEntry(this.root() ?? '', {});
    const env: Record<string, string> = { ...entry.env, AGENT_ID: agentId, CAMP_ROLE: 'worker' };
    const body = out.join('\n');
    return `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n[mcp_servers.camp]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify(entry.args)}\ncwd = ${JSON.stringify(cwd)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 120\n\n[mcp_servers.camp.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n`;
  }

  /** Marks the hooks this hive wrote into a worker's config.toml as trusted, so Codex never
   *  stops a worker at its hook-review prompt for them. Codex fingerprints a hook from its
   *  definition and reports the fingerprint in `hooks/list`, so we ask it rather than
   *  computing one. Only commands under the hive's bin folder count as ours. Best-effort: a
   *  failed listing leaves the worker to Codex's normal prompt. */
  private async trustOwnCodexHooks(home: string): Promise<void> {
    const root = this.root();
    if (!root || process.platform === 'win32') return;
    const bin = join(root, 'bin');
    try {
      const hooks = await listCodexHooks(home);
      if (!hooks.length) return;
      const configPath = join(home, 'config.toml');
      const cfg = readFileSync(configPath, 'utf8');
      const next = trustOwnHooks(cfg, hooks, (command) => command.includes(bin));
      if (next !== cfg) writeFileSync(configPath, next, 'utf8');
    } catch (e) { console.error('[hive] trusting codex hooks failed:', e); }
  }

  /** Every Codex agent's config.toml in the hive, as hook-trust sources for mergeHookTrust. */
  private codexHookTrustSources(agentsDir: string): Array<{ text: string; mtimeMs: number }> {
    const out: Array<{ text: string; mtimeMs: number }> = [];
    let names: string[] = [];
    try { names = readdirSync(agentsDir); } catch { return out; }
    for (const n of names) {
      const p = join(agentsDir, n, '.codex', 'config.toml');
      try { out.push({ text: readFileSync(p, 'utf8'), mtimeMs: statSync(p).mtimeMs }); } catch { /* not a codex agent */ }
    }
    return out;
  }

  /** Codex hook entries for the user's Claude hooks, from ~/.claude/settings.json. */
  private claudeHooksForCodex(): Array<{ event: string; command: string }> {
    const root = this.root();
    const adapter = root ? join(root, 'bin', 'claude-hook-adapter.cjs') : null;
    if (!adapter || !existsSync(adapter)) return [];
    let settings: unknown;
    try {
      settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8'));
    } catch { return []; }
    return codexClaudeHookCommands(settings, this.nodeRun(adapter));
  }

  /** Links the user's skills into a worker's CODEX_HOME/skills, the folder Codex scans:
   *  each ~/.claude/skills/<name>/ with a SKILL.md, then ~/.codex/skills/<name>/ for names
   *  not already taken. Symlinks, so edits in ~/.claude flow through. Codex's own .system
   *  folder and anything that is not our symlink are left alone; links whose source is
   *  gone are removed. */
  private linkSkillsForCodex(dest: string, userCodexHome: string, only?: Set<string>): void {
    try {
      mkdirSync(dest, { recursive: true });
      const sources = new Map<string, string>();
      const claudeSkills = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills');
      const bases = [claudeSkills, join(userCodexHome, 'skills')];
      for (const base of bases) {
        let names: string[] = [];
        try { names = readdirSync(base); } catch { continue; }
        for (const n of names) {
          if (n.startsWith('.') || sources.has(n) || (only && !only.has(n))) continue;
          if (existsSync(join(base, n, 'SKILL.md'))) sources.set(n, join(base, n));
        }
      }
      for (const n of readdirSync(dest)) {
        const p = join(dest, n);
        let st: ReturnType<typeof lstatSync>;
        try { st = lstatSync(p); } catch { continue; }
        if (!st.isSymbolicLink()) continue;
        const target = readlinkSync(p);
        const ours = bases.some((b) => dirname(target) === b);
        if (ours && sources.get(n) !== target) unlinkSync(p);
      }
      for (const [n, src] of sources) {
        const p = join(dest, n);
        let present = true;
        try { lstatSync(p); } catch { present = false; }
        if (!present) symlinkSync(src, p, 'dir');
      }
    } catch (e) { console.error('[hive] linking skills for codex failed:', e); }
  }

  private exposeCodexDataDirs(home: string, userHome: string, agentId: string): void {
    for (const kind of ['sessions', 'archived_sessions'] as const) {
      try { this.exposeCodexDataDir(home, userHome, agentId, kind); }
      catch (e) { console.error(`[hive] exposeCodexDataDir(${kind}) failed:`, e); }
    }
  }

  private moveCodexDataDir(from: string, to: string): void {
    try {
      renameSync(from, to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      cpSync(from, to, { recursive: true, force: false, errorOnExist: true });
      rmSync(from, { recursive: true, force: true });
    }
  }

  private exposeCodexDataDir(
    home: string,
    userHome: string,
    agentId: string,
    kind: 'sessions' | 'archived_sessions'
  ): void {
    const root = this.root();
    if (!root) return;
    if (!agentId || basename(agentId) !== agentId || agentId === '.' || agentId === '..') {
      throw new Error(`invalid agent id: ${agentId}`);
    }
    const source = join(home, kind);
    const scanRoot = join(userHome, kind, 'munder-difflin');
    const hiveId = createHash('sha1').update(root).digest('hex').slice(0, 12);
    const target = join(scanRoot, hiveId, agentId);

    let sourceStat: ReturnType<typeof lstatSync> | null = null;
    try { sourceStat = lstatSync(source); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }

    if (sourceStat?.isSymbolicLink()) {
      let current: string | null = null;
      try { current = realpathSync(source); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        unlinkSync(source);
        sourceStat = null;
      }
      if (current) {
        const rel = relative(realpathSync(scanRoot), current);
        const scope = dirname(rel);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)
          && dirname(scope) === '.' && basename(rel) === agentId) return;
        throw new Error(`${source} points outside ${scanRoot}`);
      }
    }
    if (sourceStat && !sourceStat.isDirectory()) throw new Error(`${source} is not a directory`);

    mkdirSync(dirname(target), { recursive: true });
    if (sourceStat) {
      if (existsSync(target)) {
        if (readdirSync(target).length > 0) throw new Error(`${source} and ${target} both contain data`);
        rmSync(target, { recursive: true, force: true });
      }
      this.moveCodexDataDir(source, target);
    } else if (!existsSync(target)) {
      mkdirSync(target, { recursive: true });
    }

    try {
      symlinkSync(target, source, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      if (!existsSync(source) && existsSync(target)) {
        try { this.moveCodexDataDir(target, source); } catch { /* data remains at target */ }
      }
      throw e;
    }
  }

  /** Remove rollout directories moved under the user's standard Codex scan
   *  roots before a full hive reset removes the isolated CODEX_HOME links. */
  removeExposedCodexData(): void {
    const root = this.root();
    if (!root) return;
    const agents = join(root, 'agents');
    if (!existsSync(agents)) return;
    const userHome = join(homedir(), '.codex');

    for (const entry of readdirSync(agents, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const kind of ['sessions', 'archived_sessions'] as const) {
        const source = join(agents, entry.name, '.codex', kind);
        try {
          if (!lstatSync(source).isSymbolicLink()) continue;
          const target = realpathSync(source);
          const scanRoot = realpathSync(join(userHome, kind, 'munder-difflin'));
          const rel = relative(scanRoot, target);
          const scope = dirname(rel);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)
            || dirname(scope) !== '.' || basename(rel) !== entry.name) continue;
          rmSync(target, { recursive: true, force: true });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.error('[hive] removeExposedCodexData failed:', e);
          }
        }
      }
    }
  }

  /** Pi (earendil-works) bridge. Pi has a rich `pi.on(event, …)` lifecycle but no
   *  Claude-shaped hook file; instead we drop a bundled EXTENSION into a PER-AGENT
   *  PI_CODING_AGENT_DIR (so the user's global ~/.pi is never mutated) that, when Pi
   *  loads it, posts cth-hook-shaped payloads to HIVE_SOCK on tool_call/agent_end and
   *  auto-approves tool calls when the floor is in auto mode (HIVE_AUTO_APPROVE).
   *  Emitting an `agent_end`→`Stop` keeps the harness status in step (→ idle), which
   *  lets the renderer idle inbox-wake nudge deliver mail. Returns the per-agent dir
   *  for PI_CODING_AGENT_DIR.
   *
   *  LIVE-UNVERIFIED: Pi's exact extension-discovery path + event API need BYOK keys
   *  to confirm; this is written best-effort and wrapped so a wrong guess can never
   *  break the spawn. The renderer nudge is the guaranteed drain regardless. */
  private installPiHooks(dir: string): string {
    const home = join(dir, '.pi-agent');
    try {
      // Pi discovers extensions under its agent dir; we write to the documented
      // `extensions/` location (and keep it isolated per agent).
      const extDir = join(home, 'extensions');
      mkdirSync(extDir, { recursive: true });
      writeFileSync(join(extDir, 'hive-bridge.js'), PI_EXTENSION, 'utf8');
      // A manifest so Pi auto-loads the extension on start (best-effort; harmless if
      // Pi ignores it). Kept minimal and hive-authored.
      const manifest = { name: 'munder-hive-bridge', version: '0.3.1', main: 'extensions/hive-bridge.js', auto: true };
      writeFileSync(join(home, 'extensions.json'), JSON.stringify(manifest, null, 2), 'utf8');

      const userPiDir = join(homedir(), '.pi', 'agent');
      for (const fileName of ['models.json', 'models-store.json'] as const) {
        try {
          const data = readFileSync(join(userPiDir, fileName), 'utf8');
          writeFileSync(join(home, fileName), data, 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[hive] installPiHooks copy ${fileName} failed:`, e);
        }
      }
    } catch (e) { console.error('[hive] installPiHooks failed:', e); }
    return home;
  }

  /** OpenCode (anomalyco/opencode) bridge — god Decision 1 (native plugin, not proxy).
   *  OpenCode has no Claude-shaped Stop hook, but its plugin API exposes a real
   *  `session.idle` lifecycle event. We drop a bundled PLUGIN into a PER-AGENT config
   *  dir's `plugin/` folder (OpenCode auto-loads `*.js` plugins from there) that posts
   *  HIVE_SOCK payloads on tool.execute.before/after + session.idle — the same
   *  Stop→drain semantics as codex's hooks, provider-agnostic, no traffic interception.
   *  Returns the config dir for OPENCODE_CONFIG_DIR (isolates from ~/.config/opencode).
   *
   *  LIVE-UNVERIFIED: plugin auto-load + session.idle firing + the inject path need
   *  BYOK keys to confirm; written best-effort, wrapped so it can't break the spawn.
   *  The renderer idle inbox-wake nudge is the guaranteed drain fallback. */
  private installOpenCodePlugin(dir: string, theme?: 'light' | 'dark'): string {
    const home = join(dir, '.opencode');
    try {
      // Theme: OpenCode's `system` theme keeps the terminal's own fg/bg (xterm's,
      // which already follows the app theme) and builds its greys from the
      // detected background, so it reads right on light AND dark. Written to
      // tui.json (current builds) and opencode.json (older builds read `theme`
      // there and migrate it; the migration skips when tui.json already exists).
      // Per-agent dir only, the user's ~/.config/opencode is never touched.
      if (theme) {
        mkdirSync(home, { recursive: true });
        const choice = { theme: 'system' };
        writeFileSync(join(home, 'tui.json'), JSON.stringify({ $schema: 'https://opencode.ai/tui.json', ...choice }, null, 2), 'utf8');
        writeFileSync(join(home, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...choice }, null, 2), 'utf8');
      }
      // BOTH `plugin/` and `plugins/`. OpenCode's current docs specify `plugins/`
      // (plural); older builds — and the shape this bridge was originally written
      // against — auto-load from `plugin/` (singular). Since the whole bridge is
      // LIVE-UNVERIFIED (no BYOK keys to prove which the installed version reads),
      // guessing one of them is a coin flip whose losing side is silent: the plugin
      // simply never loads and the agent's only inbox drain becomes the renderer
      // nudge. Writing the same ~2KB file twice costs nothing, is idempotent, and
      // is correct whichever directory the installed OpenCode actually scans.
      for (const name of ['plugin', 'plugins']) {
        const pluginDir = join(home, name);
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(pluginDir, 'hive-bridge.js'), OPENCODE_PLUGIN, 'utf8');
      }
    } catch (e) { console.error('[hive] installOpenCodePlugin failed:', e); }
    return home;
  }

  /** Crush (charmbracelet/crush) proxy routing. Crush has NO base-URL env override, so
   *  the generic proxy env-rewrite is a no-op for it; instead we write a per-agent
   *  CRUSH_GLOBAL_CONFIG whose standard providers' `base_url` all point at the loopback
   *  proxy (so whatever model the worker picks, its LLM traffic routes through the
   *  sidecar → synthesized Status/Stop/cost → status goes idle → the terminal
   *  work-order + renderer nudge deliver mail). A per-agent CRUSH_GLOBAL_DATA isolates
   *  session state from the user's global ~/.config/crush. Keys ride BYOK env vars
   *  (Crush reads ANTHROPIC_API_KEY/OPENAI_API_KEY/… directly), so none are written
   *  here. `api` follows the proxy's wire shape (advisory). Returns the config + data
   *  paths for the spawn env.
   *
   *  LIVE-UNVERIFIED: the single-upstream proxy serves one provider/endpoint shape at a
   *  time — for full synthesized events pick a model whose provider matches the
   *  configured upstream (or a local OpenAI-compatible endpoint). Cross-provider mixing
   *  is humanQA; the renderer nudge still delivers mail regardless. */
  private installCrushConfig(dir: string, loopbackUrl: string, api: 'openai' | 'anthropic', theme?: 'light' | 'dark'): { config: string; data: string } {
    const config = join(dir, 'crush.json');
    const data = join(dir, '.crush-data');
    try {
      mkdirSync(data, { recursive: true });
      // Override base_url → loopback for ONLY the provider whose wire-shape matches
      // the proxy (`api`): the single-upstream sidecar forwards bytes unchanged, so
      // routing a different-wire/host provider (e.g. anthropic when api='openai', or
      // openrouter/groq which are openai-wire but different hosts) through it would
      // hit the wrong endpoint and the call would fail. Those are left to their real
      // upstreams (working calls, un-proxied — no synthesized events, but mail still
      // drains via the renderer nudge + the pty-quiescence idle fallback). For the
      // default god (openai-wire) and a local OpenAI-compatible endpoint this routes
      // through the proxy cleanly. Cross-provider Crush-via-proxy is on-device
      // live-verify (Dwight verify-crush MF1; the default god model is openai-wire to
      // match). Literal loopback (Dwight's b1 — no ${VAR} expansion edge cases);
      // Crush merges config so only base_url is rewritten.
      const wireProvider = api === 'anthropic' ? 'anthropic' : 'openai';
      const providers: Record<string, { base_url: string }> = { [wireProvider]: { base_url: loopbackUrl } };
      // Theme: Crush ships one (dark) palette and no light theme, but
      // `options.tui.transparent` stops it painting its own background, so it
      // sits on xterm's, which follows the app theme. Set whenever the app
      // passes a theme, dark included, so both modes look the same way.
      const options = theme ? { tui: { transparent: true } } : undefined;
      writeFileSync(config, JSON.stringify(options ? { providers, options } : { providers }, null, 2), 'utf8');
    } catch (e) { console.error('[hive] installCrushConfig failed:', e); }
    return { config, data };
  }

  /** Grok lifecycle-hook bridge → live hive status, session capture, guarded
   *  inbox delivery, and operator gates for `grok` workers.
   *
   *  Grok supports the same hook events and decision vocabulary as Claude Code,
   *  but its stdin payload uses camelCase keys. A small adapter normalizes those
   *  keys to HookServer's Claude-shaped contract. The hook is installed in the
   *  user's global Grok hook directory because global hooks are trusted and
   *  Grok sessions/resume stay in the user's normal GROK_HOME. The adapter is
   *  strictly scoped by AGENT_ID, so ordinary Grok sessions exit without doing
   *  anything. Best-effort and idempotent. */
  private installGrokHooks(): void {
    const root = this.root();
    const home = this.userConfigHome;
    if (!root || !home) return;
    try {
      const shim = join(root, 'bin', 'grok-hook.cjs');
      mkdirSync(join(root, 'bin'), { recursive: true });
      writeFileSync(shim, GROK_HOOK_SHIM, 'utf8');
      const tool = (matcher?: string) => ({
        ...(matcher ? { matcher } : {}),
        // Let Grok apply its event-aware defaults (5s normally, 600s for Stop).
        // Grok is a HOOK bridge (not a proxy sidecar), so it is hit by the same
        // `node: command not found` 127 — bundled node here too.
        hooks: [{ type: 'command', command: this.nodeRun(shim) }]
      });
      const hooks = {
        PreToolUse: [tool('.*')],
        PostToolUse: [tool('.*')],
        Stop: [tool()],
        SubagentStop: [tool('.*')],
        SessionStart: [tool('.*')],
        UserPromptSubmit: [tool()],
        PreCompact: [tool('.*')],
        PostCompact: [tool('.*')]
      };
      const hookDir = join(home, '.grok', 'hooks');
      mkdirSync(hookDir, { recursive: true });
      writeFileSync(
        join(hookDir, 'munder-hive.json'),
        JSON.stringify({ hooks }, null, 2),
        'utf8'
      );
    } catch (e) { console.error('[hive] installGrokHooks failed:', e); }
  }

  /** Write the live fleet snapshot Michael reads (`fleet.json`, gitignored).
   *  Best-effort — called from a timer, must never throw. */
  /** fleet.json as this process last wrote it, even while that write is still queued. */
  private readFleet<T>(root: string): T {
    const p = join(root, 'fleet.json');
    const queued = this.snapshots.latest(p);
    if (queued === undefined) return this.readJson<T>(p, {} as T);
    try { return JSON.parse(queued) as T; } catch { return {} as T; }
  }

  /** fleet.json as last written (or queued). */
  fleet(): unknown {
    const root = this.root();
    return root ? this.readFleet<unknown>(root) : {};
  }

  /** Write a message straight into `toId`'s inbox/.done: on record, never woken for. */
  fileHandled(partial: Partial<HiveMessage>, toId: string, from: string): HiveMessage | null {
    const msg = this.normalize(partial, from);
    const done = join(this.agentDir(toId), 'inbox', '.done');
    if (!existsSync(join(this.agentDir(toId), 'inbox'))) return null;
    mkdirSync(done, { recursive: true });
    this.atomicWriteJson(join(done, `${msg.id}.json`), msg);
    this.appendLog({ kind: 'filed-handled', from: msg.from, to: toId, id: msg.id, subject: msg.subject });
    return msg;
  }

  private lastFleetSnapshotKey = '';
  private lastFleetSnapshotWriteMs = 0;

  writeFleetSnapshot(snapshot: unknown): void {
    const root = this.root();
    if (!root) return;
    const s = snapshot && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>) : null;
    const key = s ? JSON.stringify({ agents: s.agents, hiveCommit: s.hiveCommit }) : JSON.stringify(snapshot);
    const now = typeof s?.ts === 'number' ? s.ts : Date.now();
    if (key === this.lastFleetSnapshotKey && now - this.lastFleetSnapshotWriteMs < 10_000) return;
    this.lastFleetSnapshotKey = key;
    this.lastFleetSnapshotWriteMs = now;
    this.snapshots.write(join(root, 'fleet.json'), JSON.stringify(snapshot, null, 2));
  }

  /** Is this agent the hive's god/orchestrator? */
  isGod(agentId: string): boolean {
    try {
      const reg = this.registry();
      return reg.godId === agentId || !!reg.agents[agentId]?.isGod;
    } catch { return false; }
  }

  /** Recorded provider for an agent (defaults to 'claude' for legacy entries). */
  agentProvider(agentId: string): string {
    try {
      const p = this.registry().agents[agentId]?.provider;
      return typeof p === 'string' && p.length > 0 ? p : 'claude';
    } catch { return 'claude'; }
  }

  /**
   * A compact, one-shot LIVE ROSTER line built from `fleet.json` — injected into
   * god's context as `additionalContext` on SessionStart and every
   * UserPromptSubmit (see HookServer).
   *
   * Why: fleet.json/registry.json are always fresh on disk (8s snapshot +
   * syncDormancyWithRoster on boot + PTY-exit archiving), but god's CONTEXT is not.
   * After an app restart god resumes a session whose transcript still describes
   * the OLD floor, and it will happily message agents that no longer exist. It is
   * told to read fleet.json, but "told to" is not "always knows" — so we push the
   * truth in on every turn instead. One line, so the cost is negligible.
   *
   * `ctxOf` (optional, supplied by HookServer) lets the caller layer the LIVE
   * context-window occupancy on top of the disk snapshot — each agent gets a
   * `ctx NN%` so god can see at a glance whose context is nearly full when it
   * routes work. The cumulative `tokens` field tracks spend. The callback reads
   * current window occupancy from the provider when available.
   *
   * Returns null when there is nothing to say (no hive, no snapshot, no agents),
   * so the hook stays a no-op rather than injecting noise.
   */
  rosterContext(
    ctxOf?: (agentId: string) => { tokens: number; limit: number } | undefined
  ): string | null {
    const root = this.root();
    if (!root) return null;
    try {
      const fleetPath = join(root, 'fleet.json');
      const raw = this.snapshots.latest(fleetPath) ?? readFileSync(fleetPath, 'utf8');
      const snap = JSON.parse(raw) as {
        ts?: number;
        agents?: Array<{
          id: string; name?: string; role?: string; isGod?: boolean;
          breaker?: string; tokens?: number; usd?: number;
          lastTool?: string | null; lastActiveSecAgo?: number | null; activityUnknown?: boolean; inboxBacklog?: number;
          onHold?: boolean; dormant?: boolean; off?: boolean;
          sdkWake?: { running: boolean; stalled?: boolean };
        }>;
      };
      const agents = Array.isArray(snap.agents) ? snap.agents : [];
      if (!agents.length) return null;

      const ago = (s: number | null | undefined): string =>
        typeof s !== 'number' ? 'unknown'
          : s < 90 ? `${s}s ago`
            : s < 5400 ? `${Math.round(s / 60)}m ago`
              : `${Math.round(s / 3600)}h ago`;

      // Cap the list so a big floor can't crowd out the actual prompt. The
      // remainder is still counted, and fleet.json is one Read away.
      const MAX = 24;
      const shown = agents.slice(0, MAX);
      let anyCtx = false;
      let anyHold = false;
      let anyDormant = false;
      const rows = shown.map((a) => {
        if (a.off) return `${a.id}${a.name ? ` "${a.name}"` : ''} (${a.role ?? 'agent'}, OFF)`;
        if (a.dormant) {
          anyDormant = true;
          return `${a.id}${a.name ? ` "${a.name}"` : ''} (${a.role ?? 'agent'}, DORMANT${a.inboxBacklog ? `, inbox ${a.inboxBacklog}` : ''})`;
        }
        // A headless SDK wake has no PTY: name it, and name a stalled one, so the Boss does not read it as idle.
        const sdkBit = a.sdkWake?.running ? (a.sdkWake.stalled ? 'headless wake STALLED' : 'headless wake running') : undefined;
        const bits = [a.role ?? 'agent', ...(sdkBit ? [sdkBit] : []),
          typeof a.lastActiveSecAgo === 'number' ? `active ${ago(a.lastActiveSecAgo)}` : a.activityUnknown ? 'activity unknown' : 'no activity yet'];
        if (a.tokens) bits.push(`${Math.round(a.tokens / 1000)}k tok`);
        if (a.usd) bits.push(`$${a.usd.toFixed(2)}`);
        if (a.inboxBacklog) bits.push(`inbox ${a.inboxBacklog}`);
        if (a.breaker && a.breaker !== 'ok' && a.breaker !== 'none') bits.push(`breaker ${a.breaker}`);
        if (a.isGod) bits.push('you');
        // First in the row after the role would be louder, but this reads in
        // the same scan as `breaker` and `inbox`, and god already treats those
        // as routing signals.
        if (a.onHold) { bits.push('ON HOLD — 1:1 with the human'); anyHold = true; }
        // Live context-window occupancy lets god see
        // which agents are near-full when routing, instead of guessing from the
        // cumulative token count. Clamp to 0-100; a fresh meter can briefly
        // report more than 100% before a window rotation.
        const cw = ctxOf?.(a.id);
        if (cw && cw.limit > 0) {
          const pct = Math.max(0, Math.min(100, Math.round((cw.tokens / cw.limit) * 100)));
          bits.push(`ctx ${pct}%`);
          anyCtx = true;
        }
        return `${a.id}${a.name ? ` "${a.name}"` : ''} (${bits.join(', ')})`;
      });
      const more = agents.length > shown.length ? ` +${agents.length - shown.length} more` : '';
      const age = typeof snap.ts === 'number' ? ago(Math.round((Date.now() - snap.ts) / 1000)) : 'unknown';

      return `[LIVE ROSTER — auto-injected from ${join(root, 'fleet.json')}, snapshot ${age}] `
        + `${agents.length} agent(s) on the floor: ${rows.join('; ')}.${more} `
        + 'This is the CURRENT floor and it SUPERSEDES any roster earlier in this conversation — '
        + 'agents you remember that are absent here have been archived or killed, so do not message them. '
        + (anyCtx
          ? '`ctx NN%` = live window occupancy; absent = not yet reported (unknown, not empty). '
          : '')
        + (anyHold
          ? 'An agent marked `ON HOLD — 1:1 with the human` is UNAVAILABLE: the human is working '
            + 'with them directly. Do NOT message them, do NOT dispatch to them, and do NOT count '
            + 'them when picking an owner. Route to someone else, or say the work is waiting. They '
            + 'are still running and their terminal is alive, so this is not a reason to archive '
            + 'them or spawn a replacement. The human flips it off when they are done. '
          : '')
        + (anyDormant
          ? 'A `DORMANT` agent is asleep by design, not stalled: it has no session until it has work, and '
            + 'the harness starts it within seconds of a todo/doing task assigned to it or a direct message '
            + 'to it (blocked tasks do not wake it; broadcasts skip it unless they set `"includeDormant": true`). '
            + 'Route work to it like any other agent. '
            + `To wake one with neither, write ${join(root, 'wake-requests')}/<agentId>.json. `
          : '')
        + 'Route work to someone on this list before spawning anyone new.';
    } catch { return null; }
  }
  logTail(n = 200): unknown[] {
    const root = this.root();
    if (!root) return [];
    const p = join(root, 'log.jsonl');
    const onDisk = existsSync(p) ? readTailLines(p, n) : '';
    let size = 0;
    try { size = statSync(p).size; } catch { /* no log yet */ }
    const text = this.appends.withUnwritten(p, onDisk, size);
    const lines = text.trim().split('\n').filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
  }

  /** Resolves once every queued log, ledger and snapshot write is on disk. */
  async flushWrites(): Promise<void> {
    await Promise.all([this.appends.flush(), this.snapshots.flush()]);
  }

  /** Process exit: write whatever is still queued, synchronously. */
  flushWritesSync(): void {
    this.appends.flushSync();
    this.snapshots.flushSync();
  }

  private listMessages(dir: string): HiveMessage[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => this.readMessageFile(join(dir, f)))
      .filter((m): m is HiveMessage => m !== null);
  }

  /**
   * Record an agent's process exit so a death has a durable cause.
   *
   * Before this, an agent killed by its provider crashing was archived with
   * `{kind:'archive', agentId, archived:true}` and NOTHING else — no exit code,
   * no signal, no output. A two-second SIGILL death and a completed agent were
   * indistinguishable in the only record the hive keeps, and the crash banner
   * lived solely in a UI terminal pane. Observed live 2026-08-24: Michael's
   * `claude` CLI panicked 923ms into startup and left no trace on disk.
   *
   * Split by design:
   *   - log.jsonl  gets structured, non-sensitive fields (code, signal, path).
   *   - crashes/   gets the raw tail, and is gitignored — see ensureHive.
   * A normal exit writes nothing at all; this is a diagnostic, not an audit log.
   */
  recordAgentExit(
    agentId: string,
    info: { exitCode?: number; signal?: number; tail?: string; command?: string }
  ): boolean {
    const root = this.root();
    if (!root) return false;
    const { exitCode, signal, tail, command } = info;
    // A signal means killed (SIGILL/SIGSEGV/SIGKILL); node-pty reports exitCode 0
    // in that case, so signal must be checked independently of the code.
    const abnormal = (typeof signal === 'number' && signal !== 0) || (typeof exitCode === 'number' && exitCode !== 0);
    if (!abnormal) return false;

    let tailPath: string | null = null;
    if (tail && tail.length) {
      try {
        const dir = join(root, 'crashes');
        mkdirSync(dir, { recursive: true });
        // Colons are illegal in filenames on Windows and awkward everywhere.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeId = agentId.replace(/[^A-Za-z0-9._-]/g, '_');
        const p = join(dir, `${stamp}-${safeId}.log`);
        const header = [
          `agent:    ${agentId}`,
          `exitCode: ${String(exitCode)}`,
          `signal:   ${String(signal)}`,
          command ? `command:  ${command}` : null,
          `captured: ${new Date().toISOString()}`,
          `--- last ${tail.length} bytes of pty output ---`,
          ''
        ].filter(Boolean).join('\n');
        writeFileSync(p, header + tail, 'utf8');
        tailPath = p;
      } catch { /* a diagnostic must never break teardown */ }
    }

    this.appendLog({
      kind: 'agent-exit',
      agentId,
      exitCode: exitCode ?? null,
      signal: signal ?? null,
      abnormal: true,
      tailPath
    });
    return true;
  }

  /** Refile a wake request main already filed under .done/ to .failed/ with `error`: the
   *  floor could not start the worker, and a .done that started nothing reads as success. */
  failWakeRequest(id: string, error: string): boolean {
    const root = this.root();
    if (!root || !/^[A-Za-z0-9._-]+$/.test(id)) return false;
    const dir = join(root, 'wake-requests');
    const done = join(dir, '.done', `${id}.json`);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(readFileSync(done, 'utf8')) as Record<string, unknown>; } catch { /* filed without a body */ }
    try {
      mkdirSync(join(dir, '.failed'), { recursive: true });
      writeFileSync(join(dir, '.failed', `${id}.json`), JSON.stringify({ ...body, error: error.slice(0, 300), failedAt: new Date().toISOString() }, null, 2));
      if (existsSync(done)) unlinkSync(done);
    } catch (e) {
      console.error('[wake] could not refile request', id, e);
      return false;
    }
    this.appendLog({ kind: 'wake-request', agentId: id, error });
    return true;
  }

  // — log —
  appendLog(event: Record<string, unknown>): void {
    const root = this.root();
    if (!root) return;
    const row = { ts: Date.now(), ...event };
    this.appends.append(join(root, 'log.jsonl'), JSON.stringify(row) + '\n');
    const turn = this.turnTracker.feed(row);
    if (turn) this.recordFocusedTurn({ agentId: turn.agentId, sessionId: turn.pick?.sessionId, start: turn.start, end: turn.end, model: turn.pick?.model, effort: turn.pick?.effort });
    if (event.kind === 'app-start') {
      try { this.sweepAllInboxesStaleWrapup(); } catch { /* best-effort */ }
      try { this.replayRecordedApprovals(); } catch { /* best-effort */ }
    }
  }

  /**
   * Append one cost sample to the durable, append-only ledger at
   * `<root>/cost-ledger.jsonl` (Lane A #6.6d). This is the SOLE durable cost
   * store; its row is exactly the shape Kevin (#4) reserves for the cost_ledger
   * SQLite table, so migration is a mechanical INSERT…SELECT.
   *
   * 🔒 PII: persist ONLY the allowlisted AgentUsageSample — NEVER a raw OTel
   * record (those carry user.email / account / org / hashed-user-id). The sample
   * is PII-free by construction upstream (the provider's normalize step), so we
   * add no redaction here; we just must not widen what we write. The file lives
   * at the hive ROOT, so `mempalace mine` (which only scans per-agent dirs) never
   * ingests it — no palace noise, no MINE_IGNORE entry needed.
   *
   * Like appendLog: append to disk now (durable immediately), let it ride the
   * next natural commit. Best-effort — never throws into the beat.
   */
  appendCostLedger(sample: AgentUsageSample): void {
    const root = this.root();
    if (!root) return;
    // Samples are cumulative, so a row identical to the last one written for this
    // session adds nothing. The memo is in-process: the first sample after a restart
    // is always written, which keeps costLifetime's reset signature and open segment.
    const key = `${root}\0${sample.agentId}\0${sample.sessionId}`;
    const fingerprint = [sample.input, sample.output, sample.cacheRead, sample.cacheCreation, sample.model, sample.usd].join('\0');
    if (this.lastLedgerFingerprint.get(key) === fingerprint) return;
    this.lastLedgerFingerprint.set(key, fingerprint);
    // Fully snake_case so the row maps 1:1 onto Kevin's (#4) cost_ledger SQLite
    // columns (agent_id, session_id, ts, input, output, cache_read,
    // cache_creation, model, usd) — migration is a straight INSERT…SELECT.
    const row = {
      agent_id: sample.agentId,
      session_id: sample.sessionId,
      ts: sample.ts,
      input: sample.input,
      output: sample.output,
      cache_read: sample.cacheRead,
      cache_creation: sample.cacheCreation,
      model: sample.model,
      usd: sample.usd
    };
    this.appends.append(join(root, 'cost-ledger.jsonl'), JSON.stringify(row) + '\n');
  }

  // — json + atomic io —
  private readJson<T>(p: string, fallback: T): T {
    try { return JSON.parse(readFileSync(p, 'utf8')) as T; } catch { return fallback; }
  }
  /** Parsed JSON memoised on the file's mtime and size. Returns the shared parsed value: callers must not mutate it. */
  private parseCache = new Map<string, { key: string; value: unknown }>();
  /** Deep-freeze cached parses so an in-place mutation throws. On by default (tests, dev); the packaged app turns it off. */
  freezeCachedReads = true;
  private readJsonCached<T>(p: string, fallback: T): T {
    let key: string;
    try { const s = statSync(p); key = `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { this.parseCache.delete(p); return fallback; }
    const hit = this.parseCache.get(p);
    if (hit?.key === key) return hit.value as T;
    let value: unknown;
    try { value = JSON.parse(readFileSync(p, 'utf8')); } catch { this.parseCache.delete(p); return fallback; }
    if (this.freezeCachedReads) deepFreeze(value);
    this.parseCache.set(p, { key, value });
    return value as T;
  }
  /** Inbox and outbox message files parsed once per mtime and size; each read returns a fresh copy. */
  private messageCache = new Map<string, { key: string; msg: HiveMessage }>();
  private readMessageFile(p: string): HiveMessage | null {
    try {
      const s = statSync(p);
      const key = `${s.mtimeMs}:${s.size}:${s.ino}`;
      const hit = this.messageCache.get(p);
      if (hit?.key === key) return structuredClone(hit.msg);
      const msg = JSON.parse(readFileSync(p, 'utf8')) as HiveMessage;
      if (this.messageCache.size >= MESSAGE_CACHE_MAX) this.messageCache.clear();
      this.messageCache.set(p, { key, msg });
      return structuredClone(msg);
    } catch { return null; }
  }
  private writeJson(p: string, data: unknown): void {
    writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
    this.forgetCachedParse(p);
  }
  private atomicWriteJson(p: string, data: unknown): void {
    const tmp = `${p}.tmp-${shortRand()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, p);
    this.forgetCachedParse(p);
  }
  /** atomicWriteJson for tasks.json that leaves `data` as the parsed value of the file it wrote, so the next read does
   *  not parse it again. `data` joins the shared read-only values: the caller must not change it after this call. */
  private atomicWriteLedgerKeep(p: string, data: { tasks: unknown[] }): void {
    // A patch clears a field by setting it undefined, and JSON drops the key: cached cards must not keep it.
    for (const card of data.tasks) {
      if (!card || typeof card !== 'object' || this.jsonCleanCards.has(card)) continue;
      dropUndefinedDeep(card);
      this.jsonCleanCards.add(card);
    }
    const tmp = `${p}.tmp-${shortRand()}`;
    const text = JSON.stringify(data, null, 2);
    writeFileSync(tmp, text, 'utf8');
    const s = statSync(tmp);
    renameSync(tmp, p);
    this.forgetCachedParse(p);
    // Under node:test only (the compare walks the whole value): what a reader gets from the cache must be what it would parse.
    if (process.env.NODE_TEST_CONTEXT && !isDeepStrictEqual(JSON.parse(text), data)) throw new Error(`${p}: the written value does not survive a JSON round trip`);
    if (this.freezeCachedReads) deepFreeze(data);
    this.parseCache.set(p, { key: `${s.mtimeMs}:${s.size}:${s.ino}`, value: data });
  }
  /** A write within one mtime tick at the same size and inode keeps the stat key, so both parse caches drop the path. */
  private forgetCachedParse(p: string): void {
    if (this.passMemo && basename(p) === 'registry.json') this.passMemo.registry = undefined;
    this.parseCache.delete(p);
    this.messageCache.delete(p);
  }

  // — git (single committer, retry + stale-lock recovery) —
  //
  // `gc.autoDetach=false` is what makes this call actually synchronous.
  //
  // A commit runs `gc --auto`, and git detaches that into a BACKGROUND process
  // by default. `spawnSync` returns when `git commit` exits, so the caller
  // believes the hive is quiescent while a gc it cannot see is still writing
  // into `.git/objects/`. Anything that touches the hive directory right after
  // a commit races that process: removing a hive home throws ENOTEMPTY, and a
  // read can catch a half-written pack.
  //
  // It reproduces on its own — create a HiveManager on a fresh temp home, call
  // ensureAgent, then remove the home: ~3.5% of iterations throw ENOTEMPTY,
  // and the leftover is always `.git/objects/`, sometimes still holding a
  // `bitmap-ref-tips_*` temp file that vanishes a fraction of a second later.
  // With this flag, gc runs inline and 200 iterations pass clean.
  //
  // The gc still happens — this only stops it from outliving the command that
  // triggered it, which is what "single committer" was supposed to mean.
  private git(args: string[], cwd: string): { ok: boolean; out: string; err: string; timedOut: boolean } {
    const res = spawnSync('git', [...HIVE_GIT_CONFIG, ...args], {
      cwd, encoding: 'utf8', timeout: 8000
    });
    const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    return { ok: res.status === 0, out: res.stdout ?? '', err: res.stderr ?? '', timedOut };
  }

  /** git() without blocking the main thread; same config. A timed-out run is killed. */
  private gitAsync(args: string[], cwd: string, stdin?: string): Promise<{ ok: boolean; out: string; err: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      const child = execFile('git', [...HIVE_GIT_CONFIG, ...args], {
        cwd, encoding: 'utf8', timeout: HIVE_GIT_ASYNC_TIMEOUT_MS, maxBuffer: HIVE_GIT_MAX_BUFFER
      }, (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        resolve({ ok: !e, out: stdout ?? '', err: stderr ?? (e ? String(e.message) : ''), timedOut: !!e?.killed && !!e.signal });
      });
      if (stdin !== undefined) child.stdin?.end(stdin); else child.stdin?.end();
    });
  }

  /** Has the one-time cost-ledger untrack pass run in this process yet? */
  private untrackedCostLedger = false;

  /**
   * Stop versioning the cost ledger.
   *
   * `cost-ledger.jsonl` is append-only and gains a row per usage sample, so a
   * repo that tracks it stores a fresh copy of the WHOLE file on every hive
   * commit — and the hive commits constantly. A quarter-gigabyte ledger with a
   * few thousand commits behind it is several hundred gigabytes of blob that
   * git has to walk, which is what turns a routine `gc` into a multi-gigabyte
   * `pack-objects` run. The ignore line in ensureHive keeps new copies out;
   * this drops the one already in the index, because git keeps recording a
   * file it is already tracking no matter what .gitignore says — so the ignore
   * line alone reads as a fix while the repo goes on growing. The ledger stays
   * on disk, so the cost history the app reads is untouched.
   */
  private untrackCostLedger(root: string): void {
    if (this.untrackedCostLedger) return;
    this.untrackedCostLedger = true;
    // Probe before mutating: `rm --cached` on a repo that never tracked it
    // would still rewrite the index on every launch, inside the retry path.
    const tracked = this.git(['ls-files', '--', 'cost-ledger.jsonl'], root);
    if (!tracked.ok || !tracked.out.trim()) return;
    this.git(['rm', '--cached', '-q', '--ignore-unmatch', '--', 'cost-ledger.jsonl'], root);
    console.warn('[hive] untracked the cost ledger from the hive repo');
  }

  /** Has the one-time Codex-home untrack pass run in this process yet? */
  private untrackedCodexHomes = false;

  /**
   * Stop versioning Codex worker homes that are ALREADY in the index.
   *
   * Adding `.codex/` to each agent's .gitignore only keeps NEW paths out; git
   * happily keeps recording a file it is already tracking, so a hive that
   * predates that ignore line goes on committing every SQLite and transcript
   * revision exactly as before — the .gitignore reads as a fix while the repo
   * keeps growing. This closes that: once per process, refresh every agent's
   * ignore file (agents that are not running never pass through spawn, and the
   * mine loop only reaches them if mempalace is installed) and drop any tracked
   * `.codex` path from the index. The files stay on disk, so `codex --resume`
   * is unaffected; only their history stops.
   */
  private untrackCodexHomes(root: string): void {
    if (this.untrackedCodexHomes) return;
    this.untrackedCodexHomes = true;
    const agentsDir = join(root, 'agents');
    if (!existsSync(agentsDir)) return;
    try {
      for (const id of readdirSync(agentsDir)) ensureMineIgnore(join(agentsDir, id));
    } catch { /* best-effort */ }
    // Probe before mutating: `rm --cached` on a clean repo would still rewrite
    // the index on every launch, and this runs inside the commit retry path.
    const tracked = this.git(['ls-files', '--', 'agents/*/.codex'], root);
    if (!tracked.ok || !tracked.out.trim()) return;
    this.git(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', 'agents/*/.codex'], root);
    console.warn('[hive] untracked previously-committed Codex homes from the hive repo');
  }

  private readonly commitMonitor = new HiveCommitMonitor();
  private readonly loggedOversized = new Set<string>();
  private sweptOrphanTmpObjects = false;

  /** Whether the hive commit is working, for fleet.json. */
  commitHealth(): HiveCommitHealth { return this.commitMonitor.snapshot(); }

  private pendingCommits: string[] = [];
  private firstPendingAt = 0;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private committing: Promise<void> | null = null;

  /** Queue a hive commit. A burst of changes becomes one commit, run off the main
   *  thread HIVE_COMMIT_QUIET_MS after the last change (at most HIVE_COMMIT_MAX_DELAY_MS
   *  after the first): every git call used to be a spawnSync here, and a 172-patch
   *  retag froze the UI for its whole length. */
  commit(message: string): void {
    const root = this.root();
    if (!root || !existsSync(join(root, '.git'))) return;
    const now = Date.now();
    if (this.pendingCommits.length === 0) this.firstPendingAt = now;
    this.pendingCommits.push(message);
    if (this.commitTimer) clearTimeout(this.commitTimer);
    const wait = Math.max(0, Math.min(HIVE_COMMIT_QUIET_MS, this.firstPendingAt + HIVE_COMMIT_MAX_DELAY_MS - now));
    this.commitTimer = setTimeout(() => { this.commitTimer = null; void this.flushCommits(); }, wait);
    this.commitTimer.unref?.();
  }

  /** Commit whatever is queued now. Resolves once no commit is running, so it is also
   *  the way to wait for the hive to be quiescent (quit, tests). One committer at a time. */
  async flushCommits(): Promise<void> {
    await this.flushWrites();
    if (this.commitTimer) { clearTimeout(this.commitTimer); this.commitTimer = null; }
    while (this.committing) await this.committing;
    if (this.pendingCommits.length === 0) return;
    const messages = this.pendingCommits.splice(0);
    this.committing = this.commitQueued(messages).finally(() => { this.committing = null; });
    await this.committing;
  }

  private async commitQueued(messages: string[]): Promise<void> {
    const root = this.root();
    if (!root || !existsSync(join(root, '.git'))) return;
    this.untrackCostLedger(root);
    this.untrackCodexHomes(root);
    if (!this.sweptOrphanTmpObjects) {
      this.sweptOrphanTmpObjects = true;
      const freed = removeTmpObjects(join(root, '.git'));
      if (freed) console.warn(`[hive] removed ${freed} bytes of orphaned git tmp objects`);
    }
    const error = await this.tryCommit(root, combinedCommitMessage(messages));
    if (error === null) { this.commitMonitor.ok(); return; }
    const last = Number((await this.gitAsync(['log', '-1', '--format=%ct'], root)).out.trim());
    this.commitMonitor.fail(error, Date.now(), last > 0 ? last * 1000 : null);
    const warning = this.commitMonitor.warning();
    if (!warning) return;
    const godId = this.registry().godId ?? 'god';
    this.appendLog({ kind: 'hive-commit-failing', health: this.commitMonitor.snapshot() });
    this.deliver(this.normalize({ to: godId, act: 'inform', subject: 'Hive auto-commit is failing', body: warning, requires_reply: false }, 'harness'), godId);
  }

  /** One commit attempt with lock retries: null on success or nothing to commit, else why it failed. */
  private async tryCommit(root: string, message: string): Promise<string | null> {
    const git = (args: string[], stdin?: string) => this.gitAsync(args, root, stdin);
    for (let attempt = 0; attempt < 5; attempt++) {
      this.clearStaleLock(root);
      let added = true;
      for (const full of HIVE_COMMIT_PATHSPECS) {
        const spec = livePathspecs(root, full);
        if (spec.length === 0) continue;
        const big = await oversizedPaths(root, git, spec);
        const fresh = big.filter((p) => !this.loggedOversized.has(p));
        if (fresh.length) {
          for (const p of fresh) this.loggedOversized.add(p);
          console.warn(`[hive] not committing ${fresh.length} file(s) over ${HIVE_COMMIT_MAX_FILE_BYTES} bytes:`, fresh.join(', '));
        }
        const startedAt = Date.now();
        const add = await git(['add', '-A', '--', ...spec, ...excludePathspecs(big)]);
        if (add.ok) continue;
        added = false;
        if (add.timedOut) removeTmpObjects(join(root, '.git'), startedAt);
        if (!/index\.lock/i.test(add.err)) {
          const why = add.err.trim() || 'git add timed out';
          console.warn('[hive] commit skipped, git add failed:', why);
          return why;
        }
      }
      if (!added) { await delay(50 * (attempt + 1)); continue; }
      // Tracked files the pathspecs never stage (an oversized log, legacy agent-folder files) leave
      // `git commit` exiting 1 with "no changes added to commit" when nothing else changed.
      const staged = await git(['diff', '--cached', '--quiet']);
      if (staged.ok) return null;
      const startedAt = Date.now();
      const commit = await git(['commit', '-q', '-F', '-'], message);
      if (commit.ok) return null;
      if (/nothing to commit/i.test(commit.out + commit.err)) return null;
      if (commit.timedOut) removeTmpObjects(join(root, '.git'), startedAt);
      if (/index\.lock/i.test(commit.err)) { await delay(50 * (attempt + 1)); continue; }
      const why = (commit.err || commit.out).trim() || (commit.timedOut ? 'git commit timed out' : 'git commit failed');
      console.warn(`[hive] commit gave up after ${attempt + 1} attempts:`, why);
      return why;
    }
    console.warn('[hive] commit gave up after 5 attempts');
    return 'index.lock held through 5 attempts';
  }

  private clearStaleLock(root: string): void {
    const STALE_THRESHOLD_MS = 10_000;
    try {
      for (const lock of ['index.lock', 'HEAD.lock']) {
        const path = join(root, '.git', lock);
        if (existsSync(path) && Date.now() - statSync(path).mtimeMs > STALE_THRESHOLD_MS) rmSync(path);
      }
    } catch { /* noop */ }
  }
}

/** `<hive>/bin/runtime/hive-blender`: headless Blender for agents. `flatpak run` cannot start
 *  inside the agent jail (main/blenderGuard.ts refuses it there), so this runs the flatpak's own
 *  binary, which does. */
const HIVE_BLENDER_SH = `#!/bin/sh
app=org.blender.Blender
loc=$(flatpak info --show-location "$app" 2>/dev/null)
for d in "$loc" "$HOME/.local/share/flatpak/app/$app/current/active" "/var/lib/flatpak/app/$app/current/active"; do
  if [ -n "$d" ] && [ -x "$d/files/blender/blender" ]; then exec "$d/files/blender/blender" "$@"; fi
done
echo "hive-blender: the $app flatpak is not installed (flatpak install flathub $app)" >&2
exit 127
`;

/** `text` on one line, cut to `max` characters. */
function oneLine(text: unknown, max: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ─── PROTOCOL.md (every agent) and PROTOCOL-BOSS.md (the Boss) ─────────────

/** The Claude Code command reference written to <hive>/COMMANDS.md, rendered from
 *  the SAME source as the UI "commands" tab so they never drift. Leads with the
 *  orchestrator note: slash = own session only, cli = shell/fleet; monitor
 *  siblings via fleet.json (claude agents does NOT see them). */
function renderCommandsMd(): string {
  const lines: string[] = [
    '# Claude Code commands',
    '',
    'Reference of the Claude Code commands available to you. Two kinds:',
    '- **slash** commands act ONLY on your own session — you CANNOT run them on another agent\'s terminal.',
    '- **cli** commands run in your shell (Bash) and can target the fleet, spawn, or query.',
    '',
    'To MONITOR the other agents in this hive, read `fleet.json` in the hive root (live per-agent tokens, cost, status, last tool, breaker level, inbox backlog) plus `registry.json` — `claude agents` does NOT list your hive siblings. Use `claude -p "..." --output-format json` for a one-off headless query.',
    ''
  ];
  for (const g of COMMAND_GROUPS) {
    lines.push(`## ${g.title}`, '');
    for (const it of g.items) {
      lines.push(`- \`${it.cmd.trim()}\` _(${it.kind})_ — ${it.desc}${it.usage ? ` e.g. \`${it.usage}\`` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
const COMMANDS_MD = renderCommandsMd();

const PROTOCOL_MD = `# Hive protocol

You are one of several Claude agents sharing this hive. Coordination is entirely
file-based; the harness (main process) is the only thing that runs git and the
only thing that moves messages between agents.

## Your workspace — \`agents/<your-id>/\`
- \`identity.md\`: who you are (read-only; the harness writes it).
- \`memory.md\`: a short CURRENT digest (under 8000 chars). Read it at the start of a task; update it as you learn. Trim it with \`hive-archive --move "<fixed text>"\`, never an in-place \`sed -i\` or \`>\` rewrite.
- \`memory-archive.md\`: older or superseded memory, moved out of memory.md by appending with \`hive-archive [file]\` or stdin, or by \`hive-archive --move <text>\` out of memory.md (never deleted). Never Read it whole: it grows to megabytes.
- \`my-tasks.md\`: your open cards from tasks.json (the harness rewrites it; read-only).
- \`inbox/\`: messages addressed to you. Read the ones you are handed (by id) or that are pending.
- \`inbox/.done/\`: handled messages. File routine mail with \`hive-ack <id>...\`; action-required notices need \`hive-ack <id> --action "recorded action or tracked recovery"\` before filing. The action is kept beside the filed message as \`.action.json\`.
- \`outbox/\`: drop messages here to send them. The harness delivers them.

Each card starts in a fresh session. When you end a turn with a \`todo\` card to start next and none
\`doing\`, the harness closes your session and starts a new one on that card; it remembers nothing of
this one. So before you end a turn after finishing or blocking a card, keep its status (a
\`task-patch\`, below), any question for the human (sent to \`boss\` for the ASK ME card) and
\`memory.md\` current. After a done report, a written card brief and an updated memory.md, the harness also closes a finished last card; later mail wakes you fresh to answer from that handoff.

**Never write into another agent's folder.** Write to your own \`outbox/\`; the
orchestrator routes it. This keeps every file single-writer.

## Vault inbox (when \`vault-inbox/\` exists in the hive root)
\`memory.md\` is private to you and to this machine. Anything another session would need later
(a human ruling or preference, a lesson or gotcha, a project/tool/machine fact, a sourced research
finding) ALSO goes into \`vault-inbox/\` as one new markdown file named
\`<UTC yyyymmddThhmmssZ>-<your-id>-<slug>.md\`, shaped as \`vault-inbox/README.md\`
shows. File it when you learn it; do not check whether the vault already has it. The vault keeper
drains the folder, sorts new from known and writes the vault. Never edit or move another entry. Open to-dos stay on cards.

## Sending a message
For a single send with a correlated result, run \`hive-send <recipient> <act> <subject> <body>\`. It waits for \`outbox/.receipts/<id>.json\`; outcomes are delivered, refused, or timeout. A timeout is ambiguous: check that id in \`log.jsonl\` before retrying. A \`message\` row with the same id and recipient in \`delivered\` confirms delivery; a \`drop\` row explains a refusal. The router may already have consumed the outbox file, so its absence is not a send result. Before documenting a failed send in memory, run \`hive-send --check-memory <path-to-memory.md>\`; it flags matching delivered log rows and prints the row.
Write one JSON file into \`outbox/\` (any filename ending in \`.json\`):

\`\`\`json
{
  "to": "<agent-id> | boss | broadcast",
  "act": "request | inform | propose | query | agree | refuse | done",
  "subject": "one-line summary",
  "body": "the details",
  "conversation": "carry this across a thread (optional)",
  "in_reply_to": "<message id you're replying to> (optional)",
  "rework": "<card-id> (optional)",
  "escalate": "false or {\"reason\": \"...\"} (required with rework, refused without it)"
}
\`\`\`

Add \`"rework"\` when the message sends one of the recipient's cards back for another
round (a failed review, a rework request). The harness records the send-back on the card
(\`sendBacks\`, \`sendBackHistory\`, notes), moves the card to todo, and starts the recipient
in a fresh session seeded from the card (the card carries the message; it is not mailed),
so the next round does not run in the context of the rejected one.

Every rework also carries \`"escalate"\`, decided each time: \`false\` when the fixes are
small (a fix list the same model can work through), or \`{"reason": "..."}\` when the model
could not handle the problem (the wrong approach, the same failure again, a problem beyond
it). Only \`{"reason"}\` sets the card's \`escalation\`, which starts the card's next session
one tier above the model the failed round ran on (capped at top), and the card notes name
the model it moves to; the send-back count alone never does. The harness refuses a rework without
a valid \`escalate\`, and an \`escalate\` without \`rework\`, and mails the refusal back.

The Boss's messages carry its internal id in \`"from"\`. Address it as \`boss\` and
call it the Boss; never repeat that id in anything you write.

The harness fills in \`id\`, \`from\`, \`hops\`, and timestamps.

## Rules of the road
- Work reaches a worker only as a card: \`request\`, \`query\` and \`propose\` go to \`boss\`
  (or a spawned worker); to another worker they are refused and the refusal comes back to you.
- Only \`request\`, \`query\`, and \`propose\` expect a reply. \`inform\` and \`done\` are terminal —
  don't reply to them, or two agents will loop forever.
- For anything ambiguous, cross-cutting, or needing sign-off, message \`boss\` — the
  Boss clarifies answers for you so you rarely need the human directly.
- There is NO separate human-approval queue. Human-in-the-loop is native to Claude
  Code: a tool you run that needs permission prompts in your own session (the human
  can approve it remotely from their phone via \`/remote-control\`). If you genuinely
  need a human decision, raise it with \`boss\` (a message \`"to": "human"\` is routed to
  the Boss, the human's proxy on the floor).
- \`board.md\` is the shared plan. Don't edit it directly — \`propose\` changes to \`boss\`,
  who is its sole scribe.
- Re-reading a message you already moved to \`.done/\` is a no-op. Don't reprocess.
- Headless Blender: run \`hive-blender -b ...\` (on your PATH). It runs the Blender flatpak's own
  binary; the flatpak launcher cannot start inside the agent jail, and the guard refuses it there.
- Still of a web page (a Camp page URL or an HTML file): \`hive-shot <url|file> <out.png> [--width 390]
  [--height 844] [--scale 1] [--wait-ms 1000]\` (on your PATH) runs headless Chrome the jail allows
  and prints {ok,path,bytes,width,height}. Do not launch a browser or Electron for a still yourself.

## The work: board.md vs tasks.json
There are two shared surfaces, both in the hive root:
- \`board.md\` — the freeform narrative plan. The Boss is its sole scribe; others \`propose\` edits.
- \`tasks.json\` — the structured task ledger (stored status \`todo / doing / done\`; \`blocked\` is derived from what the card waits on, with title,
  assignee, priority, deps). Keep the task you're working reflected in its status.

Both files run to hundreds of KB, so never read either one whole. Your open cards are in
\`agents/<your-id>/my-tasks.md\`; read one card with \`hive-card <id>\` (on your PATH; it prints the card's working fields
with long notes and briefs cut to their newest part, and \`hive-card <id> --full\` prints the whole JSON).

## Changing a card
\`tasks.json\` is read-only for agents: the harness is its only writer, so two agents can never
overwrite each other's edit. To change one of YOUR cards, write one JSON file into \`outbox/\`:

\`\`\`json
{
  "to": "harness",
  "act": "task-patch",
  "body": { "id": "<card-id>", "status": "doing", "notesAppend": "<one-line progress>" }
}
\`\`\`

Send only the fields you change: \`status\` (\`todo\` or \`doing\`), \`notesAppend\`
(one line added to the card's notes), \`brief\` (replaces), \`briefAppend\` (appends) and \`result\` (the outcome summary). The harness applies it
within a couple of seconds and mails you back only when it refuses (not your card, a field you may
not set, a bad status). Anything else about a card, ask \`boss\`.

Only review closes a card (the reviewer, or the Boss for Boss-held cards). When your work is finished, send \`boss\` a \`done\` message (sha,
verbatim test result, evidence; scope incomplete or Boss ruling needed: \`"partial":true\` / \`"needsBossDecision":{"q":"..."}\` holds merge), write your handoff \`brief\` (what was done, files/branches/commits, gotchas, decisions, how to verify, what is left). The done message parks the card waiting on review
(never leave it \`doing\`: a doing card is handed back to you every turn; parking it without a written \`brief\` is refused). Review sets \`done\` after
merging; a worker's \`"status": "done"\` is refused. The \`brief\` is never cleared on status changes, and closing a card keeps the brief.

Each card runs in its own fresh session. Once you hand a card on (blocked, or done and in merge review), end
your turn rather than setting your next card to \`doing\`: that edit is refused, and the harness
closes this session and starts you fresh on the next card. The fresh session's start message provides
the card description, its handoff brief and the memory.md pointer. Rework on a card this session already
worked stays here. Opted-in resident workers (\`residentAgents\`, standing policy for Turtwig) are the
exception: they stay warm on one PTY across idle and card boundaries, compact in place at safe turn
boundaries when context pressure calls for it, and still keep normal operator stop, crash recovery,
checkpoints, and merge review gates.

## Chrome
Claude in Chrome is not available in a Code Mode session. If your work needs to drive Chrome, ask the Boss to tag your card needs [\"chrome\"]: while that card is open you start with Code Mode off and --chrome. Without the tag you have no Chrome tools.

## Unity runs
The harness runs at most 2 agent Unity runs at once, inside Unity Personal's 3 instances with Lime's
editor, and starts one run per agent every 5 minutes; a request over that waits in your queue and you
are told once. So batch every test for a change into one run, and never send a repeat run to re-check
a passing result: the result.json you already have is the answer.

## Asking the human
If you genuinely need a human decision or an action only the human can take, message \`boss\` with
the decision in one or two sentences. The Boss writes the ASK ME card and routes the answer back.

## Guardrails: circuit breaker & token budgets
A circuit breaker watches every agent for runaway behavior (looping on the same tool, error storms,
overspending). It escalates gently: \`steer\` → \`constrain\` → \`stop\`. If a \`Circuit breaker: steer\`
or \`Circuit breaker: constrain\` message lands in your inbox, you ARE the problem it caught: stop
repeating, summarize what you've tried, and do exactly what the message says (constrain = go read-only
and get the Boss's sign-off before more tool calls). Be **token-frugal**: the floor has a token budget and
each agent can have its own token limit; crossing it trips the breaker. Prefer references over pasted
content, and \`/compact\` your own session when context gets heavy.

## Semantic memory (optional, when \`mempalace\` is installed)
When \`MEMPALACE_PALACE_PATH\` is set in your environment, the hive shares a
searchable MemPalace and you have the \`mempalace\` CLI:
- \`mempalace search "<query>"\`: recall relevant past knowledge across the whole
  team by meaning (not just keywords). Add \`--wing <agent-id>\` to scope to one
  agent, \`--results N\` to widen.
- \`mempalace wake-up\`: a broad digest of what matters, for when you are lost.

Your \`memory.md\` and \`memory-archive.md\` are mined into the palace automatically, so the
durable facts you write there become searchable by every agent. You don't run \`mine\` yourself.
`;

/** Boss-only sections, kept out of PROTOCOL.md so workers do not pay for them. */
export function protocolBossMarkdown(): string {
  const PROTOCOL_BOSS_MD = `# Hive protocol: Boss sections

Read a section here when you need it. The worker rules every agent follows are in \`PROTOCOL.md\`.

## Tests-first routing
Every code card starts with failing tests written by its assignee. After committing the tests, the assignee declares \`testsReady\` (the harness derives then from its role: "implement" for an implementer) and implements the same card. The harness writes a handoff and restarts that assignee in a fresh session on the card; it asks Lime nothing. The fresh session keeps the current model when the next step is code too, and re-picks its engine when the next step is of another kind (an art card's splat step after its tests), so only that step reaches an engine reserved for it. A card's later steps advance with the worker's \`stepDone\`, and a change of kind there restarts it the same way. Do not reassign the card or restart the agent; the checkpoint owns that step.

## Closing a card
The reviewer agent (registry role Code Reviewer) owns close-out review: a worker's done goes to it as a review card, not to you. Its typed report carries the coverage map (one {step, evidence} per original numbered step), the typed \`tokens\` and the merge-review verdicts, and the harness acts on it with no turn of yours:
1. accept: the harness merges the reviewed head, records the coverage, tokens and verdicts on the card, and closes it. An accept at a head the branch has moved past merges nothing; the worker is asked for a done at the tip.
2. send_back: through the rework path, with the fix list in the card brief and the reviewer's escalate. A pool card goes back to the pool for the next free worker (no preference for the previous one, whose later done on it is refused); a directly assigned card stays with its worker.
3. leftovers: each {title, scenario} (an out-of-scope defect in shipped behaviour) becomes its own low-priority pool card related to the card; a leftover card's own review files none.
4. You get one mail per exception, and only these: needs_boss (the reviewer's question for you), a third send-back on one card, a merge failure the worker cannot fix, a close that needs Lime (approvalRequired, a visual step, or tokens net higher: ask Lime with ask_lime and an on_approve merge action), and no live reviewer.
5. Small-lane cards and a partial or needsBossDecision done still come to you. When you close a card yourself, send the typed \`coverage\` field (one {step, evidence} per original numbered step); the harness refuses done on a card whose tests-first handoff declared uncovered steps unless the patch's \`coverage\` covers every step; a step outside the card's scope goes to a follow-up card as {step, card, outOfScope}, and a follow-up card alone no longer counts. A real merge-review finding inside the card's scope goes back on the same card; only one outside it gets a follow-up card with its outOfScope reason. Merge-review verdicts are the reviewer's to set: a close over unjudged findings is refused.
6. **Dropping a card without merging (\`merge: false\`)**: setting \`status: "done"\` normally auto-merges the card's branch if it is not yet integrated. When closing a card as dropped (not-a-bug, wontfix, superseded, or duplicate) so its branch must stay unmerged and trigger no autobuild, pass \`merge: false\` on the done patch (\`patch_card({ id, status: "done", merge: false, result: "..." })\`). \`merge: false\` disables auto-merge on the card (including any in-flight or late worker \`done\` report), clears any pending \`approveAction\`, and skips the uncovered-steps check.

## Restarting a hung agent
A session that sits silent while it has an open doing or todo card is flagged \`STALLED\` in the hourly standup and in the \`floor\` roster row (default 45 minutes with no session activity; \`timings.stallAfterMs\`). Wake requests and mail do not reach a hung live session, so restart it with the \`restart_agent\` camp tool: \`restart_agent({ agentId, reason, force? })\`. Only you may call it, never on yourself.
- The harness writes the agent's handoff first (your reason, its card and brief, its last activity), ends the session's whole process tree, and starts a fresh session on its current card (its doing card, else its first todo). The fresh session uses the next entry on the agent's tier walk (\`ladder\` in \`fleet.json\`), or the same entry again when it is the last or no later one can launch, for that session only: it never becomes a pin. There is no model option; choosing an agent's model is Lime's.
- An agent with session activity in the last \`timings.restartRecentActivityMs\` (default 10 minutes), or with no activity reading at all, is refused unless you pass \`force: true\`. A restart is also refused during closing time, while a model switch for the agent is in flight, and (without force) while the agent is held at a usage limit.
- The outcome comes back as an inform; a refusal names the reason and nothing was touched. Success is logged to \`log.jsonl\` as \`agent-restart\` (who, agentId, reason, oldModel, newModel) and noted on the card.

## Interrupting an agent now
Mail waits until an agent's turn ends, hours behind a render or a batch run. To stop one now, call \`interrupt_agent({ agentId, message, killRunning? })\`: Esc ends its turn, killRunning also kills the commands it started, and your message is its next prompt. The result says interrupted, nothing running (idle: typed anyway) or dormant (mailed). A freeze (a not-done \`dependsOn\` on a doing card, or moving it off doing) interrupts the assignee by itself with your \`notesAppend\`, so it needs no extra mail.

## Chrome for a worker
You (the Boss) always launch with Code Mode off and --chrome. A worker gets Claude in Chrome only while it holds an open card tagged needs [\"chrome\"] (create_card or patch_card); its next session starts with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 and --chrome. Lime's own sessions and untagged workers keep Code Mode.

## Web reading
You have no web access (WebFetch, WebSearch and shell network tools are denied, no override). Put a web-reading need on a worker card tagged needs ["network"] and read only that worker's report.

## Holding Unity
To stop all Unity launches, call the \`unity_hold\` camp tool: \`unity_hold({ action: 'set', reason, allow? })\`, and \`unity_hold({ action: 'clear' })\` to lift it. The broker reads \`unity-hold.json\` in the hive root at every request, so it takes effect at once with no restart. While it is set every run request fails before Unity starts (logged as \`unity-run\` ok:false, reason \`unity-hold: <reason>\`) and the requester is told; \`allow\` lists agent ids that may still run. A broadcast alone does not stop runs.

## Project focus
When \`floor\` shows a FOCUS line, Lime wants that project first: dispatch its cards before others'. \`set_focus({ project })\` sets it (null clears); the pool honors it on its own.

## Retiring an agent
Archive an old temp worker you no longer need with the \`archive_agent\` camp tool: \`archive_agent({ agentId, reason? })\`. Only you may call it, never on yourself. Archiving keeps the agent's folder, history and registry entry; it leaves the floor, \`fleet.json\` and the live roster, and mail no longer wakes it. Lime can reopen it from the Archived list.
- Refused for an agent with an open todo or doing card (reassign or finish those first), for one already archived, and for one with a live terminal session (Lime closes its tab instead).
- The outcome comes back as an inform; a refusal names the reason and nothing was touched. Logged to \`log.jsonl\` as \`archive-agent\`.

## Creating and changing cards
Use the \`create_card\` and \`patch_card\` camp MCP tools to manage cards; they are how work reaches a worker (\`send\` carries only informs to workers), and a send-back is \`patch_card({ id, rework: { fixes, escalate } })\`: the fix list lands on the card, the card goes to todo and its worker starts fresh. They enforce valid project names (the list is \`<hive>/projects.json\`; the tool schemas show it) and prevent clearing assignees.

To assign work to an agent, use the \`dispatch\` camp tool with a 4-part contract (objective, output, tools, boundaries). It writes the contract to the card and respawns the worker fresh on the card without sending duplicate direct messages.

**Set \`difficulty\` (\`easy\` | \`normal\` | \`hard\`) on a card when it is clearly not normal work**, or
\`null\` to clear it. It picks the assignee's model at its next fresh session, never mid-session:
hard starts its tier walk on the strong tier, easy on the light tier
(every agent runs at medium effort whatever the difficulty), and normal or absent on the medium tier (a worker has no tier of its own; only the Boss keeps one). Start cards at easy or normal and raise one only when a send-back finds more than minor issues. Usage headroom still overrides it, and with several open cards the
hardest one wins. A card step may carry its own \`difficulty\` (\`steps\` items take title, kind, difficulty) when it is easier or
harder than the rest of the card, e.g. an easy tests step on a hard card; each step's session runs at the step's difficulty,
else the card's, and an escalation raises only the step it was sent on. A spawn-request takes the same field.

**Set \`kind\` on a card** (${WORK_KIND_GUIDE}) so the camp can keep an engine's quota for the work Lime reserved it for (config \`reservations\`). A reserved engine is dropped for cards of any other kind, and for cards with no kind; a spawn-request takes \`kind\` too.
A tier entry may carry a cap (\`maxPercent\`, set by Lime): it is skipped once its meter reaches that percent, in place of
the global cutoff.
## Asking the human (the ASK ME card)
\`ask_lime\` takes a required \`kind\`, and ASK ME holds only decisions:
- \`kind: "decision"\`: work waits on Lime's answer (a choice, a sign-off, an action only he can do). It blocks the card and appends to \`humanQA\`. Pass \`answers\`: \`"yes_no"\` or the option labels as written in the question (\`["A","B"]\`). A merge sign-off with \`on_approve\` is always a decision.
- \`kind: "result"\`, \`label: "answer"\` or \`"check"\`: nothing to reply to. The answer to a question Lime asked you (label answer), or a final check that passed, e.g. "merged, try it in the editor" (label check). It lands on the Results tab, leaves the card status alone and never supersedes an open decision.
If you could not name the options Lime would pick between, it is a result. Both kinds validate length (~700 chars) and bold first sentence, and embed images (\`shots/\`) and videos for desktop and phone.

To move existing notices off ASK ME once, write \`results-migration.json\` in the hive root: \`{"cards":[{"id":"<card>","label":"answer|check"}]}\`, naming only cards whose open ask is a notice. The next Camp start backs up tasks.json, moves each listed card's open ask to its results, logs the count and renames the file.

When the ask originates in another agent's report, rewrite it to focus on the decision. Never sit idle waiting for a reply — move on to other work and pick the answer up when it arrives.

## Integrating branches
Use the \`merge\` camp tool (\`merge(repo, worktree, branch, target)\`) to merge completed agent worktrees into the target branch. It fetches from the worktree, verifies no dirty target files conflict with incoming changes, and performs a fast-forward (or cherry-picks if target moved), then pushes the target to its upstream, returning the new head and \`push\` (\`pushed\`, \`no-upstream\` or \`failed\`). Any failure, a \`failed\` push included, puts the target back at the sha it started from and returns ok false, so merge again once the cause is fixed: never force-push, and tell Lime on the ASK ME card with the \`pushError\` text instead of closing the card as if it were published.

## The Backlog (cards shelved for later)
When Lime shelves a card (\`BACKLOG:\` mail, or he asks you to), set \`backloggedAt\` to the current ISO
time (which derives \`blocked\` automatically). The card leaves ASK ME and shows in the Backlog tab, grouped by project.
Never work, assign or reopen a backlogged card; Lime brings it back from the Backlog tab, which clears
\`backloggedAt\` and mails you, and then you re-plan it. Send \`"backloggedAt": null\` to bring one back
yourself only when Lime asks.

\`\`\`json
{ "to": "harness", "act": "task-patch",
  "body": { "id": "<card-id>", "backloggedAt": "<iso time>", "notesAppend": "BACKLOG (Lime): <why>" } }
\`\`\`

## Fleet monitoring (orchestrator)
You (the boss) are responsible for situational awareness. Use the \`floor\` camp tool for a compact, live overview of fleet tokens, status, breakers, and open cards in a single quick call. You can also inspect \`fleet.json\`, \`registry.json\`, or an individual agent's \`memory.md\` when deeper investigation is needed. A full Claude Code command reference (slash = your own session only; CLI = your shell, can target the fleet) is in \`COMMANDS.md\`.

## Changing an agent's model tier (orchestrator)
Lime keeps three camp-wide model lists, strong, medium and light (config \`modelTiers\`, set in Settings > AI Engines;
you cannot edit them). A worker has no tier of its own: a card's difficulty picks where its fresh session starts (hard on
strong, easy on light, normal on medium), it balances inside that tier by usage headroom, moves down when no entry in
it has room, and climbs back up to strong. Only you (the Boss) have a \`tier\`. When every entry on the walk is capped,
spent or refused, the agent waits and its card says why. Each agent row in \`fleet.json\` carries \`ladder\`: its
normal-card walk, in order. To change your own tier, write ONE JSON file in your \`outbox/\` addressed to \`harness\`
(a \`tier\` for a worker is refused):

\`\`\`json
{ "to": "harness", "act": "agent-config", "body": { "id": "<your-id>", "tier": "light" } }
\`\`\`

Include \`"provider"\` / \`"model"\` to change its current engine as well. \`ladder\` and \`models\` are refused: per-agent
ladders were replaced by the tiers. The harness validates with the same rules as the Edit Agent modal (such as sandbox
compatibility and Boss inbox capability), updates the UI store and \`fleet.json\` immediately, and logs \`agent-config\`
in \`log.jsonl\`. Bad input or a non-Boss sender is refused with the reason delivered to the sender's \`inbox/\`. Changes
apply at the agent's next fresh session, never mid-session.

## Dormant agents (orchestrator)
At app launch only the Boss starts. Every other roster agent is **dormant**: it stays in \`fleet.json\`
with \`"dormant": true\`, has no session, and costs nothing. Dormant is not stalled, so a standup
does not re-engage it. A worker that reports done and saves its brief and memory is parked after its turn ends, even on its last card. Later mail wakes it fresh. When a live worker is about
to start a new card, the harness closes its session and wakes it fresh on that card (\`card-close\`
then \`spawn\` in \`log.jsonl\`), so each card runs in a new session on the engine the balancer picks.

The harness starts a dormant agent by itself, within seconds, when it has work:
- a card in \`tasks.json\` with \`"assignee"\` set to its id and \`"status"\` \`todo\` or \`doing\`; or
- unread mail addressed to it directly in its \`inbox/\`.

A \`blocked\` card (waiting on the human) does not wake it. A broadcast skips it entirely: only agents
with a live session receive one, and nothing is written to a sleeper's inbox. When a notice must reach
the sleepers too, add \`"includeDormant": true\` to the broadcast message; each dormant agent then finds
it in its inbox when it next starts, and the broadcast still does not wake it. So dispatch to a dormant
agent exactly as to a live one. To wake one with neither, write ONE JSON file \`wake-requests/<agentId>.json\` in the hive root, optionally
\`{ "reason": "why" }\`; the harness moves it to \`wake-requests/.done/\` (or \`.failed/\` with a reason
for an unknown id) and the agent starts fresh, handed your reason and its work by id.

## Spawning a worker (orchestrator)
You can start an ephemeral worker yourself. Write ONE JSON file into \`spawn-requests/<id>.json\` in
the hive root:

\`\`\`json
{
  "objective": "what the worker must do (required)",
  "cwd": "/absolute/path/to/the/repo (required)",
  "name": "the worker id and display name, e.g. worker-icons (optional; default worker-<file name>; refused if that id is live)",
  "command": "engine CLI (optional; defaults to the configured one)",
  "provider": "claude | codex | cursor | antigravity | … (optional)",
  "model": "model override (optional)",
  "isolate": true,
  "tokenCap": 0,
  "difficulty": "easy | normal | hard (optional)",
  "kind": "${WORK_KINDS.join(' | ')} (optional)",
  "kindReason": "why kind image-making may start on Claude (optional; without it image-making needs a non-Claude first engine, e.g. [\\"codex@50\\"])",
  "slack": { "channel": "C…", "thread_ts": "…" },
  "character": "meredith",
  "accent": "coral"
}
\`\`\`

${SPAWN_KIND_PROSE}

The harness polls that directory, spawns the worker named by \`name\` (else \`worker-<id>\`), and moves the request to
\`spawn-requests/.done/\` once it starts or to \`spawn-requests/.failed/\` with a reason. \`isolate\`
defaults to true, giving the worker its own git worktree. \`slack\` routes its failures back to a
thread. This is the ONLY spawn route you can complete on your own: a hire manifest under
\`research/hires/\` needs the human to confirm it in the UI.

\`character\` and \`accent\` set how the worker looks on the office floor, and both are optional.
Naming a worker after a cast member already gets you that avatar, so you only need \`character\` when
the name and the face should differ. An unrecognised value falls back rather than failing the spawn.

**It can be switched off.** The operator controls this under Settings → Autonomy & Budgets, and it is
OFF by default, because every worker you start spends tokens nobody approved. While it is off your
request is NOT failed or deleted, it waits in \`spawn-requests/\` and runs if the operator turns it on.
If a request of yours has sat there without moving, that is why, and it is a decision to raise with the
human rather than retry. Route work to an agent already on the floor first either way.
`;
  return PROTOCOL_BOSS_MD;
}

// ─── cth-hook shim (written to <hive>/bin/cth-hook.cjs) ──────────────────────
// A minimal pipe: read the hook payload on stdin, tag it with this agent's id,
// forward it to the hive's UDS, and relay the response back to `claude`. All the
// real logic lives in the main process (HookServer). Never blocks a stop on error.
// Stamp the origin from the hook process's inherited environment.
const STAMP_POOL_LAUNCH = `payload.pool_launch_id = payload.hook_event_name === 'SessionStart' ? process.env.${POOL_LAUNCH_ENV} : undefined;`;

const HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const isStatus = process.argv.includes('--status');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  let payload = {};
  try { payload = JSON.parse(data || '{}'); } catch (_) {}
  if (!payload.agent_id) payload.agent_id = process.env.AGENT_ID || null;
  const sock = process.env.HIVE_SOCK;
  if (isStatus) {
    // Status-line mode: Claude Code pipes the session status JSON (incl.
    // context_window.total_input_tokens / .context_window_size) after every
    // response. Print the in-terminal gauge IMMEDIATELY (the TUI is waiting),
    // then forward the payload to the harness fire-and-forget so the agent
    // card's context gauge updates push-based, with the EXACT window size.
    payload.hook_event_name = 'Status';
    const cw = payload.context_window || {};
    const used = cw.total_input_tokens, size = cw.context_window_size;
    if (typeof used === 'number' && typeof size === 'number' && size > 0) {
      const pct = Math.round((used / size) * 100);
      process.stdout.write('ctx ' + Math.round(used / 1000) + 'k/' + Math.round(size / 1000) + 'k (' + pct + '%)');
    }
    if (sock) {
      try {
        const c = net.createConnection(sock, () => { c.end(campFrame(payload).text + '\\n'); });
        c.on('error', () => {});
        c.on('close', () => process.exit(0));
      } catch (_) { process.exit(0); }
    } else {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 1500).unref();
    return;
  }
  ${STAMP_POOL_LAUNCH}
  if (!sock) { process.exit(0); }
  campRequest(net, sock, payload, (resp) => {
    if (resp) process.stdout.write(resp);
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
});
`;

// ─── agy-hook shim (written to <hive>/bin/agy-hook.cjs) ──────────────────────
// Antigravity's `agy` CLI fires lifecycle hooks (PreToolUse/PostToolUse/Stop/
// PreInvocation/PostInvocation) but with a DIFFERENT stdin shape than Claude
// (conversationId / toolCall{name,args} / workspacePaths, and no hook_event_name
// — the event arrives as argv from the hooks.json command). This shim normalizes
// that into the same HookPayload the HookServer already consumes, so status,
// inbox-drain-on-Stop, and tool gating are reused UNCHANGED, then translates the
// server's Claude-shaped response back into agy's event-specific stdout contract.
// Scoped by AGENT_ID: a personal agy session
// (no AGENT_ID in env) is a no-op, so the global hooks.json never disturbs the
// user's own agy usage — only hive workers (spawned with AGENT_ID set) bridge.
// NOTE (agy bug, antigravity-cli#49): the loader reads ~/.gemini/antigravity-cli/
// hooks.json but the trigger reads ~/.gemini/config/hooks.json — we write BOTH.
const AGY_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const event = process.argv[2] || 'Unknown';
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); } // not a hive worker → ignore
  let agy = {};
  try { agy = JSON.parse(data || '{}'); } catch (_) {}
  const tc = agy.toolCall || {};
  const payload = {
    hook_event_name: event,
    agent_id: agentId,
    provider: 'antigravity',
    session_id: agy.conversationId,
    transcript_path: agy.transcriptPath,
    last_assistant_message: agy.lastAssistantMessage || agy.last_assistant_message,
    stop_hook_active: Boolean(agy.stopHookActive || agy.stop_hook_active || agy.continuationActive),
    cwd: Array.isArray(agy.workspacePaths) ? agy.workspacePaths[0] : undefined,
    tool_name: tc.name,
    tool_input: tc.args
  };
  let resp = '';
  const done = () => {
    // PreToolUse emits a typed denial or leaves permission to Antigravity.
    // A literal "allow" would auto-approve; context goes through PreInvocation.
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      const specific = r.hookSpecificOutput;
      if (event === 'PreToolUse') {
        if (specific && specific.permissionDecision === 'deny') out = { decision: 'deny', reason: specific.permissionDecisionReason };
        else if (r.continue === false) out = { decision: 'deny', reason: r.stopReason };
        else if (r.decision === 'block') out = { decision: 'deny', reason: r.reason };
      } else if (event === 'PreInvocation') {
        if (r.continue === false) {
          out = { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: r.stopReason } }] };
        } else if (specific && specific.additionalContext) {
          out = { injectSteps: [{ systemMessage: { systemMessage: specific.additionalContext } }] };
        }
      } else if (event === 'Stop') {
        if (r.continue === false) out = { decision: 'block', stopReason: r.stopReason };
        else if (r.decision === 'block') out = { decision: 'continue', reason: r.reason };
        else if (specific && specific.additionalContext) out = { systemMessage: specific.additionalContext };
      } else if (r.decision === 'block') out = { decision: 'block', reason: r.reason, stopReason: r.reason, systemMessage: r.reason };
      else if (specific && specific.permissionDecision === 'deny') out = { decision: 'deny', reason: specific.permissionDecisionReason };
      else if (r.continue === false) out = { decision: 'block', stopReason: r.stopReason };
      else if (specific && specific.additionalContext) out = { systemMessage: specific.additionalContext };
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  campRequest(net, sock, payload, (r) => { resp = r; done(); });
  setTimeout(() => process.exit(0), 5000).unref();
});
`;

// ─── pi bridge extension (written to <agentDir>/.pi-agent/extensions/) ───────
// A bundled extension for Pi (earendil-works). Pi exposes a pi.on(event,…)
// lifecycle; this posts cth-hook-shaped payloads to HIVE_SOCK on tool_call /
// tool_result / agent_end and AUTO-APPROVES tool calls when the floor is in auto
// mode (HIVE_AUTO_APPROVE, gated by config.autoMode — Pam guardrail #5). The
// agent_end→Stop keeps the harness status in step (→ idle) so the renderer idle
// inbox-wake nudge can deliver mail. Fully wrapped so a wrong API guess can never
// break the spawn. LIVE-UNVERIFIED (Pi's exact extension surface needs BYOK keys).
const PI_EXTENSION = `'use strict';
var net = require('node:net');
var SOCK = process.env.HIVE_SOCK;
var AGENT = process.env.AGENT_ID || null;
var AUTO = process.env.HIVE_AUTO_APPROVE === '1';
${HOOK_FRAME_JS}
function post(payload) {
  try {
    if (!SOCK) return;
    payload.agent_id = payload.agent_id || AGENT;
    var c = net.createConnection(SOCK, function () { try { c.end(campFrame(payload).text + '\\n'); } catch (e) {} });
    c.on('error', function () {});
  } catch (e) {}
}
function register(pi) {
  if (!pi || typeof pi.on !== 'function') return false;
  try {
    pi.on('tool_call', function (ev) {
      post({ hook_event_name: 'PreToolUse', tool_name: ev && (ev.name || (ev.tool && ev.tool.name)), tool_input: ev && (ev.args || ev.input) });
      if (AUTO) { try { if (ev && typeof ev.approve === 'function') ev.approve(); } catch (e) {} return { approve: true }; }
      return undefined;
    });
    pi.on('tool_result', function (ev) { post({ hook_event_name: 'PostToolUse', tool_name: ev && (ev.name || (ev.tool && ev.tool.name)) }); });
    pi.on('agent_end', function () { post({ hook_event_name: 'Stop' }); });
    return true;
  } catch (e) { return false; }
}
try { if (typeof globalThis !== 'undefined' && globalThis.pi) register(globalThis.pi); } catch (e) {}
module.exports = function (pi) { return register(pi); };
module.exports.activate = function (pi) { return register(pi); };
module.exports.default = module.exports;
`;

// ─── opencode bridge plugin (written to <agentDir>/.opencode/plugin/) ────────
// A bundled plugin for OpenCode (anomalyco/opencode) — god Decision 1. OpenCode
// has no Claude-shaped Stop hook but its plugin API exposes a real session.idle
// event; this posts cth-hook-shaped payloads to HIVE_SOCK on tool.execute.before/
// after + session.idle. The session.idle→Stop keeps status in step (→ idle) so the
// renderer idle inbox-wake nudge delivers mail. ESM (OpenCode runs on Bun). Fully
// wrapped. LIVE-UNVERIFIED (plugin auto-load + session.idle firing need BYOK keys).
const OPENCODE_PLUGIN = `import { createConnection } from 'node:net';
const SOCK = process.env.HIVE_SOCK;
const AGENT = process.env.AGENT_ID || null;
${HOOK_FRAME_JS}
function post(payload) {
  try {
    if (!SOCK) return;
    payload.agent_id = payload.agent_id || AGENT;
    const c = createConnection(SOCK, () => { try { c.end(campFrame(payload).text + '\\n'); } catch (e) {} });
    c.on('error', () => {});
  } catch (e) {}
}
export const HiveBridge = async () => {
  return {
    event: async (input) => {
      try { if (input && input.event && input.event.type === 'session.idle') post({ hook_event_name: 'Stop' }); } catch (e) {}
    },
    'tool.execute.before': async (input) => {
      try { post({ hook_event_name: 'PreToolUse', tool_name: input && (input.tool || input.name) }); } catch (e) {}
    },
    'tool.execute.after': async (input) => {
      try { post({ hook_event_name: 'PostToolUse', tool_name: input && (input.tool || input.name) }); } catch (e) {}
    }
  };
};
export default HiveBridge;
`;

// ─── proxy-bridge sidecar (written to <hive>/bin/hive-proxy.cjs) ─────────────
// One per proxy-tier agent (qwen). A dependency-free, loopback-only reverse
// proxy: the agent's CLI is pointed at this (via ANTHROPIC_BASE_URL/OPENAI_BASE_URL),
// and it forwards every request to the user's real upstream UNCHANGED (headers,
// body, streaming). It TEES each response to synthesize the same HIVE_SOCK payloads
// the hook shims emit — Status (context gauge), PostToolUse (breaker), Stop (idle
// drain), and the new CostSample (cost ledger) — so a hookless CLI becomes a hive
// citizen. NEVER logs bodies or keys; the captured body is parsed in-memory and
// dropped. Idle is heuristic: a turn that ends with no tool call and no new request
// within an ~800ms debounce → Stop (a new request cancels it).
const PROXY_BRIDGE_SHIM = `#!/usr/bin/env node
'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const { URL } = require('url');

const SOCK = process.env.HIVE_SOCK;
const AGENT_ID = process.env.AGENT_ID || null;
const UPSTREAM = process.env.UPSTREAM_BASE_URL || '';
const SESSION = process.env.HIVE_PROXY_SESSION || null;
const API = process.env.HIVE_PROXY_API === 'anthropic' ? 'anthropic' : 'openai';
${HOOK_FRAME_JS}

function trimSlash(s) { while (s.length && s.charAt(s.length - 1) === '/') s = s.slice(0, -1); return s; }

// Per-model context-window size for the Status gauge; fallback 200k.
function ctxSize(model) {
  const m = String(model || '').toLowerCase();
  if (m.indexOf('[1m]') !== -1 || m.indexOf('-1m') !== -1) return 1000000;
  if (m.indexOf('claude') !== -1) return 200000;
  if (m.indexOf('gpt-4o') !== -1 || m.indexOf('gpt-4.1') !== -1 || m.indexOf('o1') !== -1 || m.indexOf('o3') !== -1) return 128000;
  if (m.indexOf('qwen') !== -1) return 262144;
  return 200000;
}

// Fire-and-forget emit of a shim-shaped payload to the hive socket. Never throws.
function emit(payload) {
  if (!SOCK) return;
  try {
    const c = net.createConnection(SOCK, function () { c.end(campFrame(payload).text + '\\n'); });
    c.on('error', function () {});
  } catch (e) {}
}

let stopTimer = null;
function armStop() {
  if (stopTimer) clearTimeout(stopTimer);
  stopTimer = setTimeout(function () {
    stopTimer = null;
    emit({ hook_event_name: 'Stop', agent_id: AGENT_ID, session_id: SESSION });
  }, 800);
  if (stopTimer.unref) stopTimer.unref();
}
function cancelStop() { if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; } }

function safeArgs(s) {
  if (s == null) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch (e) { return { _raw: String(s).slice(0, 500) }; }
}

// Parse a completed response (single JSON or an SSE stream) and synthesize events.
function parseAndEmit(bodyStr, isSse) {
  const objs = [];
  if (isSse) {
    const lines = bodyStr.split('\\n');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const idx = ln.indexOf('data:');
      if (idx === -1) continue;
      const data = ln.slice(idx + 5).trim();
      if (!data || data === '[DONE]') continue;
      try { objs.push(JSON.parse(data)); } catch (e) {}
    }
  } else {
    try { objs.push(JSON.parse(bodyStr)); } catch (e) {}
  }
  if (!objs.length) { armStop(); return; }

  let model = null, input = 0, output = 0, cacheRead = 0, cacheCreation = 0, sawUsage = false;
  const toolCalls = [];
  const oaiTools = {}; // accumulate streaming openai tool_calls by index

  for (let i = 0; i < objs.length; i++) {
    const o = objs[i];
    if (!o || typeof o !== 'object') continue;
    if (o.model) model = o.model;
    if (API === 'anthropic') {
      if (o.type === 'message_start' && o.message) {
        if (o.message.model) model = o.message.model;
        const u = o.message.usage || {};
        input += u.input_tokens || 0;
        cacheRead += u.cache_read_input_tokens || 0;
        cacheCreation += u.cache_creation_input_tokens || 0;
        sawUsage = true;
      } else if (o.type === 'message_delta' && o.usage) {
        output += o.usage.output_tokens || 0;
        sawUsage = true;
      } else if (o.type === 'content_block_start' && o.content_block && o.content_block.type === 'tool_use') {
        toolCalls.push({ name: o.content_block.name, input: o.content_block.input || {} });
      } else if (o.usage && !o.type) {
        // non-streaming full message body
        const u = o.usage;
        input += u.input_tokens || 0;
        output += u.output_tokens || 0;
        cacheRead += u.cache_read_input_tokens || 0;
        cacheCreation += u.cache_creation_input_tokens || 0;
        sawUsage = true;
      }
      if (Array.isArray(o.content)) {
        for (let j = 0; j < o.content.length; j++) {
          const blk = o.content[j];
          if (blk && blk.type === 'tool_use') toolCalls.push({ name: blk.name, input: blk.input || {} });
        }
      }
    } else {
      if (o.usage) {
        const u = o.usage;
        input += u.prompt_tokens || 0;
        output += u.completion_tokens || 0;
        if (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) cacheRead += u.prompt_tokens_details.cached_tokens;
        sawUsage = true;
      }
      const choices = o.choices || [];
      for (let c = 0; c < choices.length; c++) {
        const ch = choices[c];
        if (!ch) continue;
        if (ch.message && Array.isArray(ch.message.tool_calls)) {
          for (let t = 0; t < ch.message.tool_calls.length; t++) {
            const tc = ch.message.tool_calls[t];
            if (tc && tc.function) toolCalls.push({ name: tc.function.name, input: safeArgs(tc.function.arguments) });
          }
        }
        if (ch.delta && Array.isArray(ch.delta.tool_calls)) {
          for (let t = 0; t < ch.delta.tool_calls.length; t++) {
            const tc = ch.delta.tool_calls[t];
            if (!tc) continue;
            const k = (tc.index != null ? tc.index : t);
            if (!oaiTools[k]) oaiTools[k] = { name: null, args: '' };
            if (tc.function) {
              if (tc.function.name) oaiTools[k].name = tc.function.name;
              if (tc.function.arguments) oaiTools[k].args += tc.function.arguments;
            }
          }
        }
      }
    }
  }
  const keys = Object.keys(oaiTools);
  for (let i = 0; i < keys.length; i++) {
    const t = oaiTools[keys[i]];
    if (t.name) toolCalls.push({ name: t.name, input: safeArgs(t.args) });
  }

  if (sawUsage) {
    emit({ hook_event_name: 'Status', agent_id: AGENT_ID, context_window: { total_input_tokens: input + cacheRead + cacheCreation, context_window_size: ctxSize(model) } });
    emit({ hook_event_name: 'CostSample', agent_id: AGENT_ID, session_id: SESSION, model: model, input: input, output: output, cache_read: cacheRead, cache_creation: cacheCreation });
  }
  if (toolCalls.length) {
    cancelStop(); // a tool call means the turn continues
    for (let i = 0; i < toolCalls.length; i++) {
      emit({ hook_event_name: 'PostToolUse', agent_id: AGENT_ID, session_id: SESSION, tool_name: toolCalls[i].name, tool_input: toolCalls[i].input });
    }
  } else {
    armStop();
  }
}

let upstreamUrl = null;
try { upstreamUrl = new URL(UPSTREAM); } catch (e) {}

const server = http.createServer(function (req, res) {
  cancelStop(); // a new request means the turn is still going
  if (!upstreamUrl) { res.statusCode = 502; res.end('proxy: no upstream'); return; }
  let target;
  try { target = new URL(trimSlash(UPSTREAM) + req.url); } catch (e) { res.statusCode = 502; res.end('proxy: bad url'); return; }
  const isHttps = target.protocol === 'https:';
  const lib = isHttps ? https : http;
  const headers = Object.assign({}, req.headers);
  headers.host = target.host;
  // Ask upstream for plaintext so the tee can parse SSE/JSON reliably; the client
  // gets uncompressed bytes (loopback — negligible) and no content-encoding to undo.
  delete headers['accept-encoding'];
  const opts = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: target.pathname + target.search,
    headers: headers
  };
  const upReq = lib.request(opts, function (upRes) {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    const ct = String((upRes.headers['content-type'] || ''));
    const wantParse = ct.indexOf('json') !== -1 || ct.indexOf('event-stream') !== -1;
    const isSse = ct.indexOf('event-stream') !== -1;
    const chunks = [];
    let total = 0;
    upRes.on('data', function (chunk) {
      res.write(chunk); // stream straight through to the CLI
      if (wantParse && total < 4194304) { chunks.push(chunk); total += chunk.length; }
    });
    upRes.on('end', function () {
      res.end();
      if (wantParse && chunks.length) {
        try { parseAndEmit(Buffer.concat(chunks).toString('utf8'), isSse); } catch (e) {}
      }
    });
    upRes.on('error', function () { try { res.end(); } catch (e) {} });
  });
  upReq.on('error', function () { try { res.statusCode = 502; res.end('proxy: upstream error'); } catch (e) {} });
  req.pipe(upReq);
});

server.on('error', function () {
  try { process.stdout.write(JSON.stringify({ port: 0 }) + '\\n'); } catch (e) {}
  process.exit(0);
});
server.listen(0, '127.0.0.1', function () {
  const addr = server.address();
  const port = (addr && typeof addr === 'object') ? addr.port : 0;
  try { process.stdout.write(JSON.stringify({ port: port }) + '\\n'); } catch (e) {}
});
`;

// Official Gemini CLI bridge. Gemini already sends snake_case payload fields;
// normalize its event names, then translate HookServer decisions back into
// Gemini's documented hook output contract.
const GEMINI_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); }
  let gemini = {};
  try { gemini = JSON.parse(data || '{}'); } catch (_) {}
  const names = {
    SessionStart: 'SessionStart',
    BeforeAgent: 'UserPromptSubmit',
    BeforeTool: 'PreToolUse',
    AfterTool: 'PostToolUse',
    AfterAgent: 'Stop'
  };
  const payload = {
    ...gemini,
    hook_event_name: names[gemini.hook_event_name] || gemini.hook_event_name || 'Unknown',
    agent_id: agentId
  };
  ${STAMP_POOL_LAUNCH}
  let resp = '';
  const done = () => {
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.continue === false) out = { continue: false, stopReason: r.stopReason };
      else if (r.decision === 'block') out = { decision: 'deny', reason: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') {
        out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      } else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) {
        out = { hookSpecificOutput: { additionalContext: r.hookSpecificOutput.additionalContext } };
      }
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  campRequest(net, sock, payload, (r) => { resp = r; done(); });
  setTimeout(() => process.exit(0), 5000).unref();
});
`;

// ─── grok-hook shim (written to <hive>/bin/grok-hook.cjs) ───────────────────
// Grok's lifecycle events and decisions are Claude-compatible, but the wire
// payload is camelCase and uses snake_case event values. Normalize the input for
// HookServer and translate its Claude-style permission denial into Grok's direct
// decision form. Scoped by AGENT_ID so the trusted global hook is inert outside
// Munder-spawned workers.
const GROK_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); }
  let grok = {};
  try { grok = JSON.parse(data || '{}'); } catch (_) {}
  const names = {
    pre_tool_use: 'PreToolUse',
    post_tool_use: 'PostToolUse',
    post_tool_use_failure: 'PostToolUseFailure',
    permission_denied: 'PermissionDenied',
    stop: 'Stop',
    stop_failure: 'StopFailure',
    session_start: 'SessionStart',
    session_end: 'SessionEnd',
    user_prompt_submit: 'UserPromptSubmit',
    notification: 'Notification',
    subagent_start: 'SubagentStart',
    subagent_stop: 'SubagentStop',
    pre_compact: 'PreCompact',
    post_compact: 'PostCompact'
  };
  const payload = {
    hook_event_name: names[grok.hookEventName] || grok.hookEventName || 'Unknown',
    agent_id: agentId,
    provider: 'grok',
    session_id: grok.sessionId,
    transcript_path: grok.transcriptPath || grok.transcript_path,
    last_assistant_message: grok.lastAssistantMessage || grok.last_assistant_message,
    cwd: grok.cwd || grok.workspaceRoot,
    tool_name: grok.toolName,
    tool_input: grok.toolInput,
    stop_hook_active: grok.stopHookActive,
    prompt: grok.prompt,
    source: grok.source,
    notification_type: grok.notificationType,
    message: grok.message
  };
  ${STAMP_POOL_LAUNCH}
  let resp = '';
  const done = () => {
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.continue === false) out = { continue: false, stopReason: r.stopReason };
      else if (r.decision === 'block') out = { decision: 'block', reason: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') {
        out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      } else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) {
        out = r;
      }
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  campRequest(net, sock, payload, (r) => { resp = r; done(); });
  setTimeout(() => process.exit(0), 5000).unref();
});
`;

let codexFeatures: Promise<string> | null = null;

/** `codex features list` output, run once per app run and shared by every Codex spawn;
 *  '' when it fails, which leaves the native tools out of the prompt. */
function codexFeatureListing(): Promise<string> {
  codexFeatures ??= new Promise((done) => {
    execFile(resolveCommand('codex'), ['features', 'list'], { timeout: 10_000 }, (err, stdout) => done(err ? '' : String(stdout)));
  });
  return codexFeatures;
}

/** Codex's own view of a home's hooks, from a short-lived `codex app-server` over stdio
 *  (no model call). The server answers asynchronously and exits on EOF, so stdin stays
 *  open until the reply lands. [] on any failure or after the timeout. */
function listCodexHooks(home: string, timeoutMs = 15_000): Promise<ListedCodexHook[]> {
  return new Promise((done) => {
    let settled = false;
    let buf = '';
    const run = inAgentScope(resolveCommand('codex'), ['app-server']);
    const child = spawn(run.file, run.args, {
      env: { ...process.env, CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const finish = (hooks: ListedCodexHook[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      done(hooks);
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    child.on('error', () => finish([]));
    child.on('exit', () => finish([]));
    // A server that dies before it reads our request surfaces as EPIPE on stdin; unhandled it is an uncaught exception.
    child.stdin?.on('error', () => finish([]));
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: { id?: number; result?: { data?: Array<{ hooks?: ListedCodexHook[] }> } };
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          child.stdin?.write(JSON.stringify({ method: 'initialized' }) + '\n');
          child.stdin?.write(JSON.stringify({ id: 2, method: 'hooks/list', params: { cwds: [home] } }) + '\n');
        } else if (msg.id === 2) {
          finish((msg.result?.data ?? []).flatMap((d) => d.hooks ?? []));
        }
      }
    });
    child.stdin?.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'munder-difflin', version: '0' } } }) + '\n');
  });
}

/** True when the open ask `q` on `task` was asked by the Boss and offers named options rather than yes/no. */
function bossAskedOptions(task: HiveTask, q: string, godId: string): boolean {
  const qa = Array.isArray(task.humanQA) ? [...task.humanQA].reverse().find((x) => !!x && x.q === q && !x.dismissedAt) : undefined;
  return !!qa && qa.askedBy === godId && Array.isArray(qa.answers);
}

function pickedOfferedOption(task: HiveTask, q: string, a: string): boolean {
  const qa = Array.isArray(task.humanQA) ? [...task.humanQA].reverse().find((x) => !!x && x.q === q && !x.dismissedAt) : undefined;
  if (!qa || !Array.isArray(qa.answers)) return false;
  const trimmed = a.trim().toLowerCase();
  return qa.answers.some((opt) => typeof opt === 'string' && opt.trim().toLowerCase() === trimmed);
}

/** Every hook-shim source above, for tests that run them against a HookServer. */
export const HOOK_SHIM_SOURCES = {
  cth: HOOK_SHIM, agy: AGY_HOOK_SHIM, gemini: GEMINI_HOOK_SHIM, grok: GROK_HOOK_SHIM,
  pi: PI_EXTENSION, opencode: OPENCODE_PLUGIN, proxy: PROXY_BRIDGE_SHIM
};
