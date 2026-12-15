/**
 * Poke Camp MCP tools for the Boss:
 * - ask_lime / ask_human: Ask Lime a question with embedded images and backticked video paths
 * - create_card: Create a task card with a project and manual or pool assignment
 * - patch_card: Patch card fields (project validated, assignee cannot be cleared)
 * - dispatch: Write contract into card description/brief with no direct message
 * - send: Send message to agent/broadcast (refuses scheduler and replies to inform/done)
 * - floor: Compact roster and open cards summary
 * - merge: Git fetch and merge from worktree (ff-only or cherry-pick, checks dirty target), then push target to its upstream
 * - unity_hold: Boss only, set or clear <hive>/unity-hold.json, which the Unity broker enforces
 * - capture_page: PNG of Camp's phone page at phone or desktop size, rendered in-process (no token leaves Camp)
 */

import * as fs from 'node:fs';
import { TOKENS_SHAPE, stripLimeApproval, tokensError, tokensHasApproval } from '../shared/closeFields';
import { closeFieldsReason, netHigherApproved } from './taskPatch';
import { approvalPendingReason, declaresNetHigher, harnessDerivedTokens, liftStaleHold, needsLimeApproval, promptTextDelta } from './harnessFfMerge';
import { normalizeClaudeConfigFence } from './claudeConfigFence';
import { findingIdsForCard, mergeLinkPatch } from './reviewVerdicts';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { RESTART_AGENT_ACT, validateRestartRequest } from './agentRestart';
import { INTERRUPT_AGENT_ACT, validateInterruptRequest } from './agentInterrupt';
import { RESTART_CAMP_ACT, validateCampRestart } from './campRestart';
import { readRestartPending, restartPendingLines } from './restartPending';
import { beginCampActivity, campActivityInProgress } from './campActivity';
import { ARCHIVE_AGENT_ACT, UNARCHIVE_AGENT_ACT, openCardsFor, validateArchiveRequest, validateUnarchiveRequest } from '../shared/agentArchive';
import { CLEAR_PIN_ACT, validateClearPinRequest } from '../shared/agentClearPin';
import { CREDITS_CARD_MODES, RUN_CREDITS_CARD_ACT, validateCreditsCardRunRequest } from '../shared/creditsCardRun';
import { stalledAgents } from './standupGate';
import { cardColumnsOf, computeWaitingOn, waitLabel } from '../shared/waitingOn';
import { liveTimings } from './timings';
import { pushTarget } from './pushTarget';
import { BOSS_PUSH_ACT, validateBossPush } from './bossPush';
import { mergePreflight, mergePreflightAsync, resolveTargetRef } from './mergePreflight';
import { approveReplyLine, cleanupMergedWorktree, headOnBranch, approvalNewCommitsNote, limeApprovalCovers, resolveBranchTip, validateApproveAction, type ApproveAction, type CleanupResult } from './approvedMerge';
import { inReview } from './mergeNote';
import { UNITY_HOLD_FILE } from './unityBroker';
import { hiveScratchRoot } from './workspacePaths';
import { projectEntry, projectNames } from './projects';
import { readProjectFocus, validateProjectFocus, writeProjectFocus } from './projectFocus';
import { workedByLine, type CardModelRun } from '../shared/cardModels';
import { ASK_KINDS, RESULT_LABELS, isResultLabel, questionShapedResult } from '../shared/resultsFeed';
import { CARD_NEEDS, isCardNeeds } from '../shared/cardNeeds';
import { reworkEscalateError } from '../shared/reworkEscalate';
import { asksForWork, isSpawnWorkerId, workMailRefusal } from '../shared/workMail';
import { isBossMailAlias } from './bossMail';
import { imageReadabilityError } from './askImageReadability';
import { WORK_KIND_GUIDE, WORK_KINDS, artCodeKindError, imageMakingEngineError } from '../shared/workKind';
import { stepsError } from '../shared/cardSteps';
import { DIFFICULTIES } from '../shared/difficulty';
import { BOSS_PATCH_FIELDS, BACKLOG_PROPOSAL_REFUSAL } from './taskPatch';
import { openBacklogProposals, proposalTitleKey, readProposalWhen } from './proposalWhen';
import { validateDependencies, type TaskLike } from '../shared/taskDeps';
import { secretSlotBackend } from './backendKeys';
import { cardRelationError } from '../shared/cardRelations';
import { ambiguousCardRefReason, resolveCardRef, resolveCardRefList } from '../shared/cardRef';
import { BOSS_CHAT_VIA, writeAskAnswer } from './askRelay';
import { laneError } from '../shared/smallLane';
import { CAPTURE_PAGE_ACT, CAPTURE_ROUTES, CAPTURE_UI_KEYS, CAPTURE_VIEWS, validateCapturePageRequest } from '../shared/pageCapture';
import { CAPTURE_WAIT_MS } from './pageCapture';
import { runThroughWorktreeRace } from './gitWorktreeRace';

const YES_NO = 'yes_no';

const MAX_ASK_CHARS = 700;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;

export const VALID_PROJECTS = [
  'HoverboardHostile',
  'WWR',
  'ChillSeekers',
  'ChillSeekersDemake',
  'PokeCamp',
  'Studio',
  'CCT',
  'DoggosInDungeon',
  'HomeTodo',
  'Rulings',
  'Vault',
  'Catalog'
] as const;

export type ValidProject = typeof VALID_PROJECTS[number];

/** Project names from `<hive>/projects.json` (bare names or {name, repo} entries), or the bundled list when the file is missing or invalid. */
export function getValidProjects(hiveRoot?: string): readonly string[] {
  const root = hiveRoot || process.env.HIVE_ROOT || '';
  return (root && projectNames(root)) || VALID_PROJECTS;
}

/** The tool list with each `project` enum read from `<hive>/projects.json`. */
export function getCampMcpTools(hiveRoot?: string): McpToolDefinition[] {
  const projects = [...getValidProjects(hiveRoot)];
  return CAMP_MCP_TOOLS.map((tool) => {
    const props = tool.inputSchema.properties;
    if (!props.project) return tool;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...props, project: { ...(props.project as object), enum: projects } } } };
  });
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    anyOf?: Array<{ required: string[]; properties?: Record<string, unknown> }>;
  };
}

const ON_APPROVE_SCHEMA = {
  type: 'object',
  description: 'Merge sign-off: on "good", harness preflights, fast-forwards branch into target, pushes it unforced (target moved: cherry-pick or worker rebase), closes card, mails worker; other answers go to worker or you',
  properties: {
    type: { type: 'string', enum: ['merge'] },
    repo: { type: 'string', description: 'Absolute path of the target repository (main tree)' },
    worktree: { type: 'string', description: 'Absolute path of the worker worktree' },
    branch: { type: 'string', description: 'Source branch name' },
    target: { type: 'string', description: 'Target branch name; must be checked out in repo' },
    head: { type: 'string', description: 'Sha Lime is approving; defaults to the branch tip now. A branch that moves after the ask goes back to you' }
  },
  required: ['type', 'repo', 'worktree', 'branch', 'target']
};

const ASK_KIND_SCHEMA = {
  type: 'string',
  enum: [...ASK_KINDS],
  description: 'decision: blocks the card until Lime answers (ASK ME). result: nothing to answer, listed on the Results tab, card status untouched'
};

const CREATE_STATUSES = ['todo', 'doing', 'done'] as const;

const ANSWERS_SCHEMA = {
  description: 'Decision only: "yes_no", or the option labels (two or more) exactly as they appear in question_md, e.g. ["A","B"]. Not needed with on_approve',
  oneOf: [{ type: 'string', enum: [YES_NO] }, { type: 'array', items: { type: 'string' }, minItems: 2 }]
};

const RESULT_LABEL_SCHEMA = {
  type: 'string',
  enum: [...RESULT_LABELS],
  description: 'Result only: answer (replies to a question Lime asked) or check (a final check that passed)'
};

const STEPS_SCHEMA = {
  type: ['array', 'null'],
  items: {
    type: 'object',
    properties: { title: { type: 'string' }, kind: { type: 'string', enum: [...WORK_KINDS] }, difficulty: { type: 'string', enum: [...DIFFICULTIES] } },
    required: ['title', 'kind'],
    additionalProperties: false
  },
  description: 'Ordered steps when one card holds work of more than one kind (e.g. [{"title":"measure and capture","kind":"visual-judgment"},{"title":"implement","kind":"code"}]); the assignee\'s engine follows the current step. A step may carry its own difficulty (easy|normal|hard) for its session\'s model, e.g. an easy tests step on a hard card; without it the card\'s difficulty applies, and an escalation raises only the step it is sent on. A step titled "tests" (kind code) finishes with testsReady, any other with the worker\'s stepDone. Without steps a card runs its own kind, with tests (code) first when tests is on. null clears'
};

const LANE_SCHEMA = { type: ['string', 'null'], enum: ['small', null], description: 'small: one objective, no design choice, a few lines. Skips the tests step and the Boss review; held and started in a batch with other small cards of the repo; null clears' };
const TESTS_SCHEMA = { type: 'boolean', description: 'Card has a tests step (default: code only)' };

const APPROVAL_REQUIRED_SCHEMA = {
  type: 'boolean',
  description: 'Set true for work that needs Lime’s approval before merge'
};

const CARD_RELATION_FIELDS = {
  related: { type: 'array', items: { type: 'string' }, description: 'Related card IDs. Replaces the list and updates both sides.' },
  supersededBy: { type: 'string', description: 'Replacement card ID. Drops this card without merging and moves its open ask when possible.' }
};

export const CAMP_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'ask_lime',
    description: 'Put something in front of Lime. kind "decision": work waits on his answer; it blocks the card and shows on ASK ME, and needs answers (option labels or "yes_no") or on_approve. kind "result": an answer to his own question or a final check that passed; it goes to the Results tab, needs no reply and never blocks the card',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'ID of the card to ask question on' },
        kind: ASK_KIND_SCHEMA,
        question_md: { type: 'string', description: 'Markdown (starts with bold sentence, under ~700 chars): the question for a decision, the report for a result' },
        answers: ANSWERS_SCHEMA,
        label: RESULT_LABEL_SCHEMA,
        images: { type: 'array', items: { type: 'string' }, description: 'Image file paths to copy and embed' },
        videos: { type: 'array', items: { type: 'string' }, description: 'Video file paths to copy and embed as backticked paths' },
        on_approve: ON_APPROVE_SCHEMA,
        tokens: { type: 'object', description: 'Decision on a PokeCamp card: the typed Token cost the merge or the answer is judged on (' + TOKENS_SHAPE + ')' },
        secret: { type: 'string', description: 'Decision only, instead of answers: "apikey:<backend>" shows Lime a masked key field that saves to Backend keys' }
      },
      required: ['card_id', 'kind', 'question_md']
    }
  },
  {
    name: 'ask_human',
    description: 'Alias for ask_lime (kind decision or result)',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'ID of the card to ask question on' },
        kind: ASK_KIND_SCHEMA,
        question_md: { type: 'string', description: 'Markdown (starts with bold sentence, under ~700 chars): the question for a decision, the report for a result' },
        answers: ANSWERS_SCHEMA,
        label: RESULT_LABEL_SCHEMA,
        images: { type: 'array', items: { type: 'string' }, description: 'Image file paths to copy and embed' },
        videos: { type: 'array', items: { type: 'string' }, description: 'Video file paths to copy and embed as backticked paths' },
        on_approve: ON_APPROVE_SCHEMA
      },
      required: ['card_id', 'kind', 'question_md']
    }
  },
  {
    name: 'create_card',
    description: 'Create a new task card on the Poke Camp kanban board. Returns only after the harness applied or refused the edit: ok:true with the real id and applied fields, or ok:false with the reason and the refused payload (fix and resend in the same turn); no answer in time returns ok:false "not applied". Blocked is derived from waits (dependsOn, humanQAAppend, backloggedAt), never a status: pass question_md + answers or dependsOn in the same create so the card is born waiting and its assignee is not woken for it.',
    inputSchema: {
      type: 'object',
      properties: {
        ...CARD_RELATION_FIELDS,
        title: { type: 'string', description: 'Short summary of the task' },
        description: { type: 'string', description: 'Task description / specification' },
        project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'Project name' },
        priority: { type: 'string', description: 'Priority: high, medium, or low' },
        assignee: { type: 'string', description: 'Agent ID for manual assignment' },
        assignment: { type: 'string', enum: ['pool', 'manual'], description: 'Use pool in place of assignee for generic code, research or neural-net' },
        preferredAssignee: { type: 'string', description: 'Optional preferred worker ID for a pool card' },
        difficulty: { type: 'string', description: 'easy, normal, or hard' },
        kind: { type: 'string', description: WORK_KIND_GUIDE },
        kindReason: { type: 'string', description: 'Required to override kind "code" on WWR/HoverboardHostile/ChillSeekers cards naming splat, felt, sprite, strip or export, or kind image-making on a Claude-engine assignee (image work goes to an image worker with engines ["codex@50"] or the agy image-generator route)' },
        needs: { type: ['array', 'null'], items: { type: 'string', enum: ['unity', 'network', 'chrome'] }, description: 'Capabilities the work needs: "unity" (Unity batch runs through the broker), "network" (Codex sandbox network), "chrome" (Claude in Chrome: Code Mode off, --chrome). The assignee gets them while the card is open; null clears' },
        steps: STEPS_SCHEMA,
        tests: TESTS_SCHEMA,
        lane: LANE_SCHEMA,
        bugFix: { type: 'boolean', description: 'Bug fix: its close needs video' },
        approvalRequired: APPROVAL_REQUIRED_SCHEMA,
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Ids of existing cards this card waits on; it does not start until they are done' },
        id: { type: 'string', description: 'Custom task ID' },
        fromProposal: { type: 'string', description: "The proposalFile field of a Card proposal mail (also named in its body). It never shelves the card: only Lime puts a card in the Backlog, through backloggedAt with backlogQuote once he says backlog on the card" },
        fence: { type: 'array', items: { type: 'string' }, description: 'Path globs the work may touch; merge refuses changes outside them' },
        status: { type: 'string', enum: [...CREATE_STATUSES], description: 'todo (default; wakes the assignee unless waiting on dependsOn/humanQA/backlog), doing, or done' },
        question_md: { type: 'string', description: 'A decision for Lime, asked on the new card (same rules as ask_lime question_md); the card is born blocked until he answers' },
        answers: ANSWERS_SCHEMA
      },
      required: ['title', 'project'],
      anyOf: [
        { required: ['assignee'] },
        { required: ['assignment'], properties: { assignment: { const: 'pool' } } }
      ]
    }
  },
  {
    name: 'patch_card',
    description: 'Patch fields on an existing task card. Returns only after the harness applied or refused the edit: ok:true with the real id and applied fields, or ok:false with the reason and the refused payload (fix and resend in the same turn); no answer in time returns ok:false "not applied".',
    inputSchema: {
      type: 'object',
      properties: {
        ...CARD_RELATION_FIELDS,
        id: { type: 'string', description: 'Task card ID' },
        status: { type: 'string', description: 'todo, doing, blocked, or done' },
        title: { type: 'string', description: 'Task title' },
        description: { type: 'string', description: 'Task description' },
        project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'Project name' },
        priority: { type: 'string', description: 'Priority: high, medium, or low' },
        assignee: { type: 'string', description: 'Agent ID (cannot be cleared)' },
        assignment: { type: 'string', enum: ['pool', 'manual'], description: 'Pin with manual and an assignee, or explicitly queue eligible unstarted work with pool' },
        preferredAssignee: { type: ['string', 'null'], description: 'Preferred pool worker ID, or null to clear' },
        difficulty: { type: 'string', description: 'easy, normal, or hard' },
        kind: { type: 'string', description: WORK_KIND_GUIDE },
        kindReason: { type: 'string', description: 'Required to override kind "code" on WWR/HoverboardHostile/ChillSeekers cards naming splat, felt, sprite, strip or export, or kind image-making on a Claude-engine assignee (image work goes to an image worker with engines ["codex@50"] or the agy image-generator route)' },
        needs: { type: ['array', 'null'], items: { type: 'string', enum: ['unity', 'network'] }, description: 'Capabilities the work needs: "unity" (Unity batch runs through the broker), "network" (Codex sandbox network). The assignee gets them while the card is open; null clears' },
        dirtyWorktreeResolution: { type: ['string', 'null'], enum: ['keep', 'discard', null] },
        designRows: { type: 'array', items: { type: 'string' }, description: 'Narrow a passed design: the test names of the rows to keep' },
        writingLoadAccept: { type: 'boolean', enum: [true], description: 'Accept the commits held as "game-writing load could not be verified"; the merge resumes' },
        steps: STEPS_SCHEMA,
        tests: TESTS_SCHEMA,
        lane: LANE_SCHEMA,
        approvalRequired: APPROVAL_REQUIRED_SCHEMA,
        notes: { type: 'string', description: 'Replace notes' },
        notesAppend: { type: 'string', description: 'Append note line' },
        brief: { type: 'string', description: 'Handoff brief' },
        briefAppend: { type: 'string', description: 'Append brief line' },
        result: { type: 'string', description: 'Outcome summary' },
        tokens: { type: 'object', description: 'Token cost, required to close a PokeCamp card (net higher waits for Lime to approve the ask; the harness records it): ' + TOKENS_SHAPE, properties: { net: { type: 'string', enum: ['lower', 'same', 'higher'] }, adds: { type: 'string' }, removes: { type: 'string' }, payer: { type: 'string' }, reason: { type: 'string' } }, required: ['net', 'adds', 'removes', 'payer', 'reason'] },
        bugFix: { type: 'boolean', description: 'Bug fix: its close needs video' },
        videoEvidence: { type: 'string', description: 'Absolute game video path' },
        noVideoReason: { type: 'string', description: 'Why no video applies' },
        coverage: { type: 'array', description: 'Closing a tests-first card whose handoff left uncovered steps: one entry per numbered step, {step, evidence} (shipped commit and its test); a step inside the card\'s scope that is not done goes back to its worker (send the card back), and only a step outside it is {step, card, outOfScope} (the follow-up card naming this one, and why the step lies outside it)', items: { type: 'object', properties: { step: { type: 'number' }, evidence: { type: 'string' }, card: { type: 'string' }, outOfScope: { type: 'string' } }, required: ['step'] } },
        reviewVerdicts: { type: 'object', description: 'Closing a card whose merged commits have merge-review findings: {"<sha>#<n>": "false"|"fixed"} for every finding. A real finding inside the card\'s scope goes back to its worker on this card (send it back) and is judged "fixed" once fixed; only one outside its scope is {"verdict":"real","card":"<follow-up card id>","outOfScope":"<why it is outside this card>"}. The close is refused naming findings with no verdict; the harness records the verdicts' },
        mergesAppend: { type: 'object', description: 'Link a merge to the card: {sha, repo, target}. The harness and the merge tool (with cardId) do it; use it only for a merge done by hand', properties: { sha: { type: 'string' }, repo: { type: 'string' }, target: { type: 'string' } }, required: ['sha', 'repo', 'target'] },
        merge: { type: 'boolean', description: 'false closes a dropped card unmerged' },
        humanQAAppend: { type: 'object', description: 'Add human QA entry' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Card dependencies' },
        backloggedAt: { type: ['string', 'null'], description: 'ISO time to shelve (only when Lime said backlog on this card; requires backlogQuote), or null to un-backlog' },
        backlogQuote: { type: 'string', description: 'Exact quote of Lime\'s answer on this card saying backlog; Camp refuses a shelve whose quote is not in the card\'s answers' },
        waitingOn: { type: 'null', description: 'Lift a park; needs notesAppend' },
        fence: { type: 'array', items: { type: 'string' }, description: 'Path globs the work may touch; merge refuses changes outside them' },
        resultsAppend: { type: 'object', description: 'Add a Results tab entry: {text, label: "answer"|"check", images?, videos?}', properties: { text: { type: 'string' }, label: { type: 'string', enum: ['answer', 'check'] }, images: { type: 'array', items: { type: 'string' } }, videos: { type: 'array', items: { type: 'string' } } }, required: ['text', 'label'] },
        difficultyReason: { type: 'string', description: 'Why the difficulty was set' },
        engine: { type: ['string', 'null'], description: 'Model override ("provider/model", or null to clear) from Lime\'s words; requires engineQuote' },
        engineQuote: { type: 'string', description: 'Exact quote of Lime\'s answer requesting the engine' },
        netAllow: { type: 'array', items: { type: 'string' }, description: 'Host names the assignee may reach' },
        approveAction: { type: 'object', description: 'Action the harness runs when Lime approves' },
        reviewPassed: { type: ['object', 'null'], description: 'Record that your review passed at head H: {repo, worktree, branch, target, head, tokens?, coverage?}. A worker done whose rebase changes nothing but the base (same patch ids, green # lines) is then merged and closed by the harness with no second review; null clears' },
        nickname: { type: ['string', 'null'], description: 'Agent nickname' },
        testsReady: { type: 'object', description: 'Tests-first checkpoint {branch, worktree, head, uncovered}' },
        stepDone: { type: 'object', description: 'Finish a step {step, summary}' },
        escalate: { type: 'object', description: 'Escalate model tier {reason}' },
        rework: { type: 'object', description: 'Send the card back to its worker: fixes (the fix list, kept on the card); escalate false for small errors or {reason} when the model failed (moves it up a tier). The card goes to todo and a fresh session starts', properties: { fixes: { type: 'string' }, escalate: { oneOf: [{ type: 'boolean', enum: [false] }, { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] }] } }, required: ['fixes', 'escalate'] }
      },
      required: ['id']
    }
  },
  {
    name: 'dispatch',
    description: 'Assign card and record work contract without sending a direct message',
    inputSchema: {
      type: 'object',
      properties: {
        card: { description: 'Card ID string or card creation object' },
        assignee: { type: 'string', description: 'Agent ID to dispatch to' },
        contract: { description: '4-part contract string or {objective, output, tools, boundaries} object' },
        project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'Project name' }
      },
      required: ['card', 'assignee', 'contract']
    }
  },
  {
    name: 'send',
    description: 'Send a message. To a worker only inform, agree, refuse or done: work for a worker is create_card or patch_card (a send-back is patch_card rework).',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient agent ID, boss, or broadcast' },
        act: { type: 'string', description: 'request, inform, propose, query, agree, refuse, done' },
        subject: { type: 'string', description: 'Short subject line' },
        body: { type: 'string', description: 'Message body' },
        in_reply_to: { type: 'string', description: 'Message ID being replied to' },
      },
      required: ['to', 'act', 'subject', 'body']
    }
  },
  {
    name: 'floor',
    description: 'Get compact roster and open cards summary in a few hundred tokens',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'merge',
    description: 'Fetch and merge worktree branch into target (ff-only or cherry-pick, checks dirty paths), then push target to its upstream (never forced)',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Target repository path' },
        worktree: { type: 'string', description: 'Source worktree path; omit when the branch has none (fetched from repo)' },
        branch: { type: 'string', description: 'Source branch name' },
        target: { type: 'string', description: 'Target branch name (e.g. main, master)' },
        cardId: { type: 'string', description: 'Card whose fence (from tasks.json) limits the changed paths' },
        fence: { type: 'array', items: { type: 'string' }, description: 'Path globs the merge may touch; overrides the card fence' },
        allowOutsideFence: { type: 'boolean', description: 'Merge even when changed paths fall outside the fence' }
      },
      required: ['repo', 'branch', 'target']
    }
  },
  {
    name: 'push_branch',
    description: 'Boss only: ask Camp to push a branch of a Boss push repo to its upstream (never forced). You have no network route to github.com; Camp checks the remote owner is approved and pushes for you.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository path' },
        branch: { type: 'string', description: 'Branch name to push to its configured upstream' }
      },
      required: ['repo', 'branch']
    }
  },
  {
    name: 'restart_agent',
    description: 'Boss only: end a hung agent session (whole process tree), write its handoff from the card brief and last activity, and start a fresh session on its current card with the next model on its tier walk (choosing a model is Lime\'s, so there is no model option). Refused for the Boss itself, and for an agent active in the last minutes unless force is true. Logged as agent-restart and noted on the card.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent id to restart' },
        reason: { type: 'string', description: 'Why: goes in the handoff, the log and the card note' },
        force: { type: 'boolean', description: 'Restart even when the session was active recently' }
      },
      required: ['agentId', 'reason']
    }
  },
  {
    name: 'interrupt_agent',
    description: 'Boss only: stop an agent now. Esc ends its current turn, killRunning also kills the commands it started (never Camp or other agents), and the message is typed as its next prompt ahead of queued mail. An idle agent just gets the prompt; a dormant one gets mail. The result says which happened.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent id to interrupt' },
        message: { type: 'string', description: 'What it should do now (one short paragraph)' },
        killRunning: { type: 'boolean', description: 'Also kill its running commands (render, test run, batch job)' }
      },
      required: ['agentId', 'message']
    }
  },
  {
    name: 'restart_camp',
    description: 'Boss only. Wrap up and restart the packaged Linux Camp on current.AppImage. Camp mails the outcome to the Boss. when "now" (default): merges, autobuilds and workers that cannot resume block it without force. when "idle": restart pending, so no new work starts, cards already doing run to their next stop, and Camp restarts itself once the floor is idle; the floor tool shows who is still working. cancel: true clears a pending restart and releases held work.',
    inputSchema: {
      type: 'object',
      properties: {
        when: { type: 'string', enum: ['now', 'idle'], description: 'now restarts within 5 min; idle holds new work and restarts when the floor is idle.' },
        cancel: { type: 'boolean', description: 'Clear a pending restart; takes no other field.' },
        force: { type: 'boolean', description: 'With when "now": allow restart while work is active.' }
      }
    }
  },
  {
    name: 'archive_agent',
    description: 'Boss only: retire an agent (archive it). Its folder, history and registry entry are kept; it leaves the floor and the live roster, mail no longer wakes it, and Lime can reopen it from the Archived list. Refused for the Boss itself, for an agent with an open todo or doing card, and for an agent with a live terminal session.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent id to archive' },
        reason: { type: 'string', description: 'Why, for the log' }
      },
      required: ['agentId']
    }
  },
  {
    name: 'unarchive_agent',
    description: 'Boss only: restore an archived agent as dormant (folder, memory and worktrees kept); a card or mail then wakes it. Refused for an id that is unknown or not archived.',
    inputSchema: { type: 'object', properties: { agentId: { type: 'string', description: 'Archived agent id' } }, required: ['agentId'] }
  },
  {
    name: 'clear_pin',
    description: "Boss only: clear an agent's persisted model pin in Camp memory and roster.json (and godPin in config when called for the Boss), so its next fresh start follows its tier walk. Same path as the phone/UI clear-pin action; logged to log.jsonl.",
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent id whose model pin should be cleared' },
        reason: { type: 'string', description: 'Optional reason, for the log' }
      },
      required: ['agentId']
    }
  },
  {
    name: 'unity_hold',
    description: 'Boss only: set or clear a hold on Unity runs. While a hold is set the Unity broker refuses every run request (no Unity starts) except from agents in allow, and tells the requester. Takes effect on the next request; no restart.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'clear'] },
        reason: { type: 'string', description: 'Required for set: shown to every refused agent' },
        allow: { type: 'array', items: { type: 'string' }, description: 'Agent ids still allowed to run Unity during the hold' }
      },
      required: ['action']
    }
  },
  {
    name: 'set_focus',
    description: 'Boss only: set or clear the project focus. The pool starts focus-project cards before any other; an idle worker still takes another project\'s card when no focus card fits it, and cards in progress are untouched. Pass project null to clear. Shown in the floor summary.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: ['string', 'null'], description: 'A project name from projects.json, or null for no focus' } },
      required: ['project']
    }
  },
  {
    name: 'answer_ask',
    description: "Record an answer Lime gave you in chat on a card's open ASK ME, as if he typed it in Camp. Camp applies it within seconds (marked via boss-chat) and routes it to the assignee exactly like a UI answer; it never changes status or closes the card. Refused when the card has no open ASK ME. Returns the question answered so you can confirm it was the right one.",
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'Card id with the open ASK ME' },
        answer: { type: 'string', description: "Lime's answer, in his words where possible" }
      },
      required: ['card_id', 'answer']
    }
  },
  {
    name: 'who',
    description: 'One line on one agent: provider, model, state, open card (by id, name or prefix)',
    inputSchema: {
      type: 'object',
      properties: { agent: { type: 'string', description: 'Agent id or name' } },
      required: ['agent']
    }
  },
  {
    name: 'merge_preflight',
    description: 'Read-only pass/fail before merge: clean trees, target fast-forwards, tests pass in the worktree, no stray files added',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Target repository path' },
        worktree: { type: 'string', description: 'Source worktree path; omit when the branch has none (preflight makes a throwaway one at the tip, links node_modules, removes it itself)' },
        branch: { type: 'string', description: 'Source branch name' },
        target: { type: 'string', description: 'Target branch name' },
        testCommand: { type: 'string', description: 'Shell command run in the worktree, exit 0 passes (e.g. node --test test/foo.test.cjs)' },
        skipTests: { type: 'boolean', description: 'Report tests as skipped instead of failed when no testCommand is given' },
        testTimeoutSec: { type: 'number', description: 'Test timeout in seconds (default 900)' },
        nodeSuite: { type: 'boolean', description: 'Run test/*.test.cjs detached (stdin closed, timeout kills the group); returns totals, failed names and the full-TAP path. testCommand wins' },
        cardId: { type: 'string' },
        nodeSuiteFiles: { type: 'array', items: { type: 'string' }, description: 'Run only these test files with the node suite (paths relative to the worktree, e.g. test/foo.test.cjs); implies nodeSuite. A name that is not an existing test/*.test.cjs file fails the check and nothing runs' }
      },
      required: ['repo', 'branch', 'target']
    }
  },
  {
    name: 'run_credits_card',
    description: 'Run a card on Anthropic promo credits via the isolated Agent SDK runner (never subscription; leaves card blocked awaiting boss review)',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card id to run' },
        mode: { type: 'string', enum: [...CREDITS_CARD_MODES], description: 'readonly (default) or edit' },
        model: { type: 'string', description: 'Anthropic model id (default claude-sonnet-5-5)' },
        maxBudgetUsd: { type: 'number', description: 'Budget cap in USD (default 1.00)' },
        maxTurns: { type: 'number', description: 'Max Agent SDK turns (default 40)' },
        cwd: { type: 'string', description: 'Optional absolute working directory (worktree/scratch for edit mode)' }
      },
      required: ['cardId']
    }
  },
  {
    name: 'capture_page',
    description: 'PNG of Camp\'s phone page rendered offscreen in Camp (no browser, token stays in Camp); returns the file path. Workers send the same body as act capture-page to harness.',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: [...CAPTURE_VIEWS], description: 'phone 390x844 (default) or desktop 1440x900' },
        route: { type: 'string', enum: [...CAPTURE_ROUTES], description: 'tab (default floor)' },
        width: { type: 'number' },
        height: { type: 'number' },
        uiState: { type: 'object', description: `URL-only state, never saved: ${CAPTURE_UI_KEYS.join(', ')}` }
      }
    }
  }
];

export interface ValidateQuestionResult {
  valid: boolean;
  error?: string;
}

const MEDIA_WORD = /\b(?:stills?|screenshots?|images?|pictures?|videos?|clips?|frames?|recordings?|reels?|mock-?ups?)\b/i;
const POINTS_ELSEWHERE = /\b(?:(?:previous|earlier|prior|last|first|other)\s+(?:question|ask|message|card)s?|(?:question|ask)s?\s+(?:above|before)|above|see\s+the\s+last)\b/i;
const OWN_EMBED = /!\[[^\]]*\]\([^)]+\)|`\/[^`]+\.(?:mp4|webm|mov|mkv)`/i;
/** Markup in front of a label: any run of non-letters (bullets, `>`, `**`, `_`, emoji) or a ticked box, with an optional list number inside the run. */
const LINE_LEAD = String.raw`^(?:\[[xX]\]|[^\p{L}\p{N}])*(?:\d+[.)](?:\[[xX]\]|[^\p{L}\p{N}])*)?`;
/** Words that may sit before a gap label: "Still not checked:", "Gap - untested:". */
const LABEL_PREFIX = String.raw`(?:(?:still|gap)\s*(?:[-:]\s*)?)?`;
/** A label closes with its colon, inside or after a bold or italic mark: "Label:", "**Label**:", "**Label:**". */
const LABEL_COLON = String.raw`(?:\*\*|__|\*|_)?\s*:`;
/** A line that reports a check nobody did: the gap label opens the line after its markup, and its colon makes it a label. */
const GAP_LABEL = new RegExp(`${LINE_LEAD}${LABEL_PREFIX}(?:not checked|not verified|untested)${LABEL_COLON}`, 'iu');
/** The one escape: a gap only Lime can check, labelled like a gap and stating its reason on the same line. */
const LIME_CHECK = `${LINE_LEAD}only lime can check${LABEL_COLON}`;
const LIME_CHECK_LINE = new RegExp(LIME_CHECK, 'iu');
const LIME_CHECK_REASON = new RegExp(`${LIME_CHECK}.*[\\p{L}\\p{N}]`, 'iu');
/** A fence opener or closer: three or more backticks or tildes at the start of the line. */
const FENCE_LINE = /^\s*(`{3,}|~{3,})/;

/** An ask opens with one **bold** sentence and stays a short paragraph plus its options. Lime sees only the newest question, so media must travel with it. */
export function validateAskLimeQuestion(questionMd: string, hasMedia = false): ValidateQuestionResult {
  const q = (questionMd ?? '').trim();
  if (!q) return { valid: false, error: 'The question is empty.' };
  if (!/^\*\*[^*\n]+\*\*/.test(q)) return { valid: false, error: 'The first sentence must be bold: start with **what you need from Lime**.' };
  if (q.length > MAX_ASK_CHARS) return { valid: false, error: `The ask is too long (${q.length} chars, limit ~${MAX_ASK_CHARS}); it is a report, not a question. Cut it to the decision and its options.` };
  if (!hasMedia && !OWN_EMBED.test(q) && MEDIA_WORD.test(q) && POINTS_ELSEWHERE.test(q)) {
    return { valid: false, error: 'The question points at media in another question; Lime sees only this one. Embed the images or video in this ask again (images / videos, or ![alt](path)).' };
  }
  // Fenced code is content, not a claim: its lines are not scanned.
  let fence: string | null = null;
  for (const line of q.split(/\r?\n/)) {
    const run = FENCE_LINE.exec(line)?.[1];
    if (fence !== null) {
      if (run && run[0] === fence[0] && run.length >= fence.length && line.trim() === run) fence = null;
      continue;
    }
    if (run) {
      fence = run;
      continue;
    }
    if (LIME_CHECK_LINE.test(line) && !LIME_CHECK_REASON.test(line)) {
      return { valid: false, error: '"Only Lime can check:" needs its reason after the colon.' };
    }
    if (GAP_LABEL.test(line) && !LIME_CHECK_LINE.test(line)) {
      return { valid: false, error: `The ask lists an unchecked gap: "${line.trim()}". Do not pass a gap to Lime; send the ask back to the worker to check it and handle the result. Only a check that Lime alone can make goes on a line starting "Only Lime can check:", with the reason.` };
    }
  }
  return { valid: true };
}

export interface CopyAndEmbedOptions {
  hiveRoot: string;
  agentId: string;
  questionMd: string;
  images?: string[];
  videos?: string[];
  /** ask_lime only: refuse an image Lime cannot read text in. Card results (resultsAppend) are not checked. */
  refuseUnreadable?: boolean;
  copyFn?: (src: string, dest: string) => void;
  mkdirFn?: (dir: string) => void;
}

export interface CopyAndEmbedResult {
  formattedMd: string;
  copiedPaths: string[];
}

/** shots/<basename> while that name is free or already holds these bytes; otherwise <stem>-<content hash><ext>, so a copy never replaces a shot an open ask still shows. */
function shotDest(shotsDir: string, src: string): string {
  const bytes = fs.readFileSync(src);
  const plain = path.join(shotsDir, path.basename(src));
  if (!fs.existsSync(plain) || fs.readFileSync(plain).equals(bytes)) return plain;
  const ext = path.extname(src);
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, SHOT_HASH_CHARS);
  return path.join(shotsDir, `${path.basename(src, ext)}-${hash}${ext}`);
}

const SHOT_HASH_CHARS = 12;

/** Copies images/videos to hive/agents/<id>/shots, embeds images as ![alt](dest) and videos as backticked absolute paths. */
export function copyAndEmbedImages(opts: CopyAndEmbedOptions): CopyAndEmbedResult {
  const copyFn = opts.copyFn ?? ((s, d) => fs.copyFileSync(s, d));
  const mkdirFn = opts.mkdirFn ?? ((d) => { fs.mkdirSync(d, { recursive: true }); });
  const images = opts.images ?? [];
  const videos = opts.videos ?? [];
  if (!images.length && !videos.length) return { formattedMd: opts.questionMd, copiedPaths: [] };

  const shotsDir = path.join(opts.hiveRoot, 'agents', opts.agentId, 'shots');
  mkdirFn(shotsDir);

  const copiedPaths: string[] = [];
  const embeds: string[] = [];

  for (const src of images) {
    if (!IMAGE_EXT.test(src)) throw new Error(`Not an image file: ${src}`);
    const unreadable = opts.refuseUnreadable ? imageReadabilityError(src, opts.questionMd) : null;
    if (unreadable) throw new Error(unreadable);
    const dest = shotDest(shotsDir, src);
    copyFn(src, dest);
    copiedPaths.push(dest);
    embeds.push(`![${path.basename(src, path.extname(src))}](${dest})`);
  }

  for (const src of videos) {
    const dest = shotDest(shotsDir, src);
    copyFn(src, dest);
    copiedPaths.push(dest);
    embeds.push(`\`${dest}\``);
  }

  return { formattedMd: `${opts.questionMd.trimEnd()}\n\n${embeds.join('\n\n')}`, copiedPaths };
}

const MEDIA_PATH_EXT = /\.(?:png|jpe?g|gif|webp|svg|mp4|m4v|webm|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const MEDIA_REFS = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)|`([^`\s]+)`/g;

export interface RelocateMediaOptions {
  hiveRoot: string;
  agentId: string;
  cardId: string;
  questionMd: string;
  existsFn?: (p: string) => boolean;
  copyFn?: (src: string, dest: string) => void;
  mkdirFn?: (dir: string) => void;
}

/** Lime's views serve media from card-attachments/<card>/ and agents/<id>/shots/. Any other local picture, video or sound the question names is copied into card-attachments/<card>/ and relinked; one that does not exist is an error. */
export function relocateQuestionMedia(opts: RelocateMediaOptions): { questionMd: string; error?: string } {
  const exists = opts.existsFn ?? ((p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  const copyFn = opts.copyFn ?? ((s: string, d: string) => fs.copyFileSync(s, d));
  const mkdirFn = opts.mkdirFn ?? ((d: string) => { fs.mkdirSync(d, { recursive: true }); });
  const hive = opts.hiveRoot.replace(/\/+$/, '');
  const attachDir = path.join(hive, 'card-attachments', opts.cardId.trim());
  const served = [path.join(hive, 'card-attachments') + path.sep, path.join(hive, 'agents', opts.agentId, 'shots') + path.sep];
  const moved = new Map<string, string>();
  const taken = new Set<string>();
  let error: string | undefined;
  const out = opts.questionMd.replace(MEDIA_REFS, (whole: string, a?: string, b?: string, c?: string) => {
    const ref = (a ?? b ?? c ?? '').trim();
    if (error || !ref || !MEDIA_PATH_EXT.test(ref) || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return whole;
    const abs = ref.startsWith('/') ? path.normalize(ref) : path.join(hive, ref);
    if (IMAGE_EXT.test(abs)) {
      const unreadable = imageReadabilityError(abs, opts.questionMd);
      if (unreadable) { error = unreadable; return whole; }
    }
    if (served.some((r) => abs.startsWith(r))) return whole;
    let dest = moved.get(abs);
    if (!dest) {
      if (!exists(abs)) {
        error = `${ref} is not a file that exists. Lime can only see media under card-attachments/${opts.cardId.trim()}/ (or the images / videos arguments); put the file there or pass it as images / videos.`;
        return whole;
      }
      const ext = path.extname(abs);
      const stem = path.basename(abs, ext);
      let n = 1;
      dest = path.join(attachDir, `${stem}${ext}`);
      while (taken.has(dest) || (exists(dest) && dest !== abs)) dest = path.join(attachDir, `${stem}-${++n}${ext}`);
      taken.add(dest);
      mkdirFn(attachDir);
      copyFn(abs, dest);
      moved.set(abs, dest);
    }
    return whole.split(ref).join(dest);
  });
  return error ? { questionMd: opts.questionMd, error } : { questionMd: out };
}

export interface AskLimeOptions {
  hiveRoot: string;
  agentId: string;
  cardId: string;
  /** Required; anything but 'decision' or 'result' is refused. */
  kind: unknown;
  questionMd: string;
  /** Decision: 'yes_no' or two or more option labels found in questionMd. */
  answers?: unknown;
  /** Decision only: a backend key slot (apikey:<backend>); Lime's phone shows a masked Save field instead of answers. */
  secret?: unknown;
  /** Result: answer or check. */
  label?: unknown;
  images?: string[];
  videos?: string[];
  /** A merge the harness runs itself when Lime answers with a bare approve. */
  onApprove?: unknown;
  /** Typed Token cost for a merge decision; written onto the card with the ask. */
  tokens?: unknown;
  /** Reads the branch tip to pin; tests inject it. */
  resolveHeadFn?: (worktree: string, branch: string) => string | null;
  outboxDir?: string;
  copyFn?: (src: string, dest: string) => void;
  mkdirFn?: (dir: string) => void;
  existsFn?: (p: string) => boolean;
  writeFileFn?: (path: string, content: string) => void;
}

export interface AskLimeResult {
  ok: boolean;
  patchPayload?: Record<string, unknown>;
  outboxPath?: string;
  formattedQuestion?: string;
  warning?: string;
  error?: string;
}

let outboxSeq = 0;

/** A name that sorts after every earlier outbox file this process wrote, so the router sees them in call order. */
function nextOutboxName(slug: string): string {
  outboxSeq = (outboxSeq + 1) % 1_000_000;
  return `${Date.now()}-${String(outboxSeq).padStart(6, '0')}-${slug.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
}

function writeOutbox(
  outboxDir: string,
  slug: string,
  payload: Record<string, unknown>,
  writeFileFn?: (path: string, content: string) => void
): string {
  const write = writeFileFn ?? ((p: string, c: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, c, 'utf8');
  });
  const file = path.join(outboxDir, nextOutboxName(slug));
  write(file, JSON.stringify(payload, null, 2));
  return file;
}

function newReceiptId(): string {
  return `edit-${createHash('sha256').update(`${Date.now()}-${Math.random()}-${process.pid}`).digest('hex').slice(0, 24)}`;
}

function defaultOutbox(hiveRoot: string, agentId: string): string {
  return path.join(hiveRoot, 'agents', agentId, 'outbox');
}

/** Why a decision's answers do not make it answerable, or null when they do. */
function badAnswers(answers: unknown, questionMd: string): string | null {
  if (answers === YES_NO) return null;
  if (!Array.isArray(answers) || answers.length < 2 || !answers.every((a) => typeof a === 'string' && a.trim())) {
    return `a decision needs answers: "${YES_NO}", or two or more option labels from the question (e.g. ["A","B"]). With nothing to choose it is a result.`;
  }
  const missing = (answers as string[]).filter((a) => !questionMd.includes(a.trim()));
  return missing.length ? `answers ${missing.join(', ')} do not appear in question_md; name each option in the question.` : null;
}

/** limeApproval is the harness's to write when Lime approves; no tool input may carry it. */
function limeApprovalError(tokens: unknown): string | undefined {
  return tokens && typeof tokens === 'object' && 'limeApproval' in tokens ? 'tokens.limeApproval is recorded by the harness when Lime approves the ask; leave it out.' : undefined;
}

export function askLime(opts: AskLimeOptions): AskLimeResult {
  if (!opts.cardId?.trim()) return { ok: false, error: 'card_id is required.' };
  const check = validateAskLimeQuestion(opts.questionMd, !!(opts.images?.length || opts.videos?.length));
  if (!check.valid) return { ok: false, error: check.error };
  if (opts.kind !== 'decision' && opts.kind !== 'result') return { ok: false, error: `kind is required: "decision" (blocks the card until Lime answers) or "result" (Results tab, nothing to answer); got ${JSON.stringify(opts.kind ?? null)}.` };
  const secret = opts.secret === undefined ? undefined : secretSlotBackend(opts.secret) ? opts.secret as string : null;
  if (secret === null) return { ok: false, error: 'secret must be "apikey:<backend>" for a backend in Settings > Backend keys.' };
  if (secret && (opts.kind !== 'decision' || opts.onApprove !== undefined)) return { ok: false, error: 'secret is a key field Lime fills in; send it with kind "decision" and no on_approve.' };
  if (opts.kind === 'result') {
    if (opts.onApprove !== undefined) return { ok: false, error: 'on_approve is a merge sign-off, which is always a decision; send it with kind "decision".' };
    if (!isResultLabel(opts.label)) return { ok: false, error: `a result needs label ${RESULT_LABELS.map((l) => `"${l}"`).join(' or ')}: answer replies to a question Lime asked, check reports a final check that passed.` };
    const asks = questionShapedResult(opts.questionMd);
    if (asks) return { ok: false, error: `this result asks for Lime's call ("${asks}"); send it with kind "decision" and answers, or drop the question from the result.` };
  } else if (opts.onApprove === undefined && !secret) {
    const bad = badAnswers(opts.answers, opts.questionMd);
    if (bad) return { ok: false, error: bad };
  }
  if (opts.tokens !== undefined) {
    const tokensErr = tokensError(opts.tokens) ?? limeApprovalError(opts.tokens);
    if (tokensErr) return { ok: false, error: tokensErr };
    if (opts.kind !== 'decision') return { ok: false, error: 'tokens belongs on a decision: send it with kind "decision" (a merge sign-off with on_approve, or a question with answers).' };
    const card = existingCard(opts.hiveRoot, opts.cardId.trim());
    if (card?.project !== 'PokeCamp') return { ok: false, error: 'tokens is the Token cost of a PokeCamp card; this card is not on file as PokeCamp.' };
  }
  let action: ApproveAction | undefined;
  if (opts.onApprove !== undefined) {
    const bad = validateApproveAction(opts.onApprove, 'input');
    if (bad) return { ok: false, error: bad };
    const given = Object.fromEntries(Object.entries(opts.onApprove as Record<string, unknown>).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const tip = (opts.resolveHeadFn ?? resolveBranchTip)(given.worktree, given.branch);
    if (!tip) return { ok: false, error: `on_approve: could not read the tip of ${given.branch} in ${given.worktree}` };
    if (given.head && !tip.toLowerCase().startsWith(given.head.toLowerCase())) {
      return { ok: false, error: `on_approve head ${given.head} is not the tip of ${given.branch} (${tip.slice(0, 8)}); ask about the current tip` };
    }
    action = { ...given, head: tip } as unknown as ApproveAction;
    if (headOnBranch(action.repo, action.target, action.head)) {
      return { ok: false, error: `on_approve: ${given.branch} is already merged into ${given.target}; nothing to approve. Post kind "result" with the outcome, or a keep/revert decision, instead.` };
    }
  }
  let embedded: CopyAndEmbedResult;
  try {
    const relocated = relocateQuestionMedia({ hiveRoot: opts.hiveRoot, agentId: opts.agentId, cardId: opts.cardId, questionMd: opts.questionMd, existsFn: opts.existsFn, copyFn: opts.copyFn, mkdirFn: opts.mkdirFn });
    if (relocated.error) return { ok: false, error: relocated.error };
    embedded = copyAndEmbedImages({
      hiveRoot: opts.hiveRoot,
      agentId: opts.agentId,
      questionMd: relocated.questionMd,
      images: opts.images,
      videos: opts.videos,
      refuseUnreadable: true,
      copyFn: opts.copyFn,
      mkdirFn: opts.mkdirFn
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (opts.kind === 'decision') {
    const unlabeled = unlabeledImagesError(embedded.formattedMd);
    if (unlabeled) return { ok: false, error: unlabeled };
  }
  // The harness adds which model did the work, so no ask can leave it out.
  const workedBy = workedByLine(existingCard(opts.hiveRoot, opts.cardId.trim())?.models as CardModelRun[] | undefined);
  if (workedBy) embedded = { ...embedded, formattedMd: `${embedded.formattedMd.trimEnd()}\n\n${workedBy}` };
  if (opts.kind === 'result') {
    const patchPayload = { to: 'harness', act: 'task-patch', body: { id: opts.cardId.trim(), resultsAppend: { text: embedded.formattedMd, label: opts.label } } };
    const outboxPath = writeOutbox(opts.outboxDir ?? defaultOutbox(opts.hiveRoot, opts.agentId), `result-${opts.cardId}`, patchPayload, opts.writeFileFn);
    return { ok: true, patchPayload, outboxPath, formattedQuestion: embedded.formattedMd };
  }
  const q = action ? `${embedded.formattedMd}\n\n${approveReplyLine(action)}` : embedded.formattedMd;
  const patchPayload = {
    to: 'harness',
    act: 'task-patch',
    body: { id: opts.cardId.trim(), humanQAAppend: { q, ...(secret ? { secret } : action ? {} : { answers: opts.answers }), ...(opts.tokens !== undefined ? { tokensAsk: true } : {}) }, ...(action ? { approveAction: action } : {}), ...(opts.tokens !== undefined ? { tokens: opts.tokens } : {}) }
  };
  const outboxPath = writeOutbox(opts.outboxDir ?? defaultOutbox(opts.hiveRoot, opts.agentId), `ask-${opts.cardId}`, patchPayload, opts.writeFileFn);
  const existing = action ? undefined : existingCard(opts.hiveRoot, opts.cardId.trim());
  const notes = existing?.notes;
  const noteText = Array.isArray(notes) ? notes.join('\n') : typeof notes === 'string' ? notes : '';
  const merged = !action && /^(?:merged [0-9a-f]{7,40} into \S+|Lime approved .*; harness (?:fast-forwarded|found) )/im.test(noteText);
  const warning = merged
    ? 'already merged: this ask is post-hoc'
    : !action && inReview(existing)
      ? 'card is in merge review and has no on_approve: Lime\'s answer will notify you only (no auto-merge); pass on_approve if you want auto-merge (moved targets rebase + retry automatically)'
      : undefined;
  return { ok: true, patchPayload, outboxPath, formattedQuestion: q, ...(warning ? { warning } : {}) };
}

export const askHuman = askLime;

export interface CreateCardOptions {
  assignment?: unknown;
  preferredAssignee?: unknown;
  hiveRoot?: string;
  title: string;
  description?: string;
  project?: string;
  priority?: string;
  assignee?: string;
  difficulty?: string;
  kind?: string;
  kindReason?: string;
  id?: string;
  dependsOn?: string[];
  related?: unknown;
  supersededBy?: unknown;
  fence?: unknown;
  needs?: unknown;
  steps?: unknown;
  tests?: unknown;
  lane?: unknown;
  approvalRequired?: unknown;
  bugFix?: unknown;
  /** Proposal file the card comes from; never shelves the card (an old backlog proposal is refused). */
  fromProposal?: string;
  /** todo or blocked; an ask makes it blocked. */
  status?: string;
  /** A decision for Lime asked on the new card, validated like an ask_lime decision. */
  questionMd?: string;
  answers?: unknown;
  outboxDir?: string;
  writeFileFn?: (path: string, content: string) => void;
}

export interface CreateCardResult {
  ok: boolean;
  cardId?: string;
  createPayload?: Record<string, unknown>;
  outboxPath?: string;
  error?: string;
}

/** The ask a new card carries, or why it cannot be asked. */
const IMAGE_REFS = /!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)|`([^`\s]+)`/g;

/** Card 2220: Lime tells the pictures of a decision apart by their labels (the alt text, shown
 *  under each picture). Two or more pictures need a distinct, non-empty label each. */
export function unlabeledImagesError(md: string): string | undefined {
  const pictured = new Set<string>();
  const refs: { src: string; label: string | null }[] = [];
  for (const m of md.matchAll(IMAGE_REFS)) {
    if (m[4] !== undefined) refs.push({ src: m[4].trim(), label: null });
    else {
      const src = (m[2] ?? m[3]).trim();
      pictured.add(src);
      refs.push({ src, label: m[1].trim() });
    }
  }
  // A backticked copy of a pictured path is copyable text, not another picture.
  const labels = refs.filter((r) => IMAGE_EXT.test(r.src) && (r.label !== null || !pictured.has(r.src))).map((r) => r.label ?? '');
  if (labels.length < 2) return undefined;
  const missing = labels.filter((l) => !l).length;
  const repeated = [...new Set(labels.filter((l, i) => l && labels.indexOf(l) !== i))];
  if (!missing && !repeated.length) return undefined;
  const why = [missing ? `${missing} without a label` : '', repeated.length ? `label repeated: ${repeated.join(', ')}` : ''].filter(Boolean).join('; ');
  return `This decision shows ${labels.length} images (${why}). Give each a distinct label as its alt text, e.g. ![A merged](a.png) and ![B split](b.png); it shows under the picture. Attached images take their file name as the label.`;
}

function createAsk(opts: CreateCardOptions): { error?: string; ask?: { q: string; answers: unknown } } {
  const q = opts.questionMd?.trim();
  if (!q) return opts.answers !== undefined ? { error: 'answers need the question_md they answer.' } : {};
  const check = validateAskLimeQuestion(q);
  if (!check.valid) return { error: check.error };
  const bad = badAnswers(opts.answers, q) ?? unlabeledImagesError(q);
  return bad ? { error: bad } : { ask: { q, answers: opts.answers } };
}

const FENCE_ERROR = 'fence must be a list of non-empty strings.';
const DEPENDS_ON_ERROR = 'dependsOn must be a list of existing card ids.';
const NEEDS_ERROR = `needs must be a list of ${CARD_NEEDS.join(', ')}, or null to clear it.`;

function isFence(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((g) => typeof g === 'string' && g.trim().length > 0);
}

function createBody(c: { id?: string; title: string; description?: string; project?: string; priority?: string; assignee?: string; difficulty?: string; kind?: string; kindReason?: string; fence?: unknown; needs?: unknown; steps?: unknown; tests?: unknown; lane?: unknown; dependsOn?: string[] }): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const k of ['id', 'title', 'description', 'project', 'priority', 'assignee', 'difficulty', 'kind', 'kindReason'] as const) {
    const v = c[k];
    if (typeof v === 'string' && v.trim()) body[k] = v.trim();
  }
  if (Array.isArray(c.dependsOn)) body.dependsOn = c.dependsOn;
  if (isFence(c.fence)) body.fence = c.fence.map((g) => g.trim());
  if (isCardNeeds(c.needs)) body.needs = c.needs;
  if (Array.isArray(c.steps)) body.steps = c.steps;
  if (typeof c.tests === 'boolean') body.tests = c.tests;
  if (c.lane === 'small') body.lane = c.lane;
  return body;
}

const hiveJson = (hiveRoot: string | undefined, file: string): Record<string, unknown> | null => {
  const root = hiveRoot || process.env.HIVE_ROOT || '';
  if (!root) return null;
  try { return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as Record<string, unknown>; } catch { return null; }
};

/** Card ids on the ledger, or undefined when tasks.json cannot be read (the card's own checks then refuse). */
function ledgerCardIds(hiveRoot: string | undefined): string[] | undefined {
  const tasks = hiveJson(hiveRoot, 'tasks.json')?.tasks;
  if (!Array.isArray(tasks)) return undefined;
  return tasks.map((t) => (t as { id?: unknown } | null)?.id).filter((x): x is string => typeof x === 'string');
}

/** dependsOn and related resolved to full ids (card 2053). An ambiguous entry is an error; an unknown one passes through to its own refusal. */
function resolveRefFields<T extends { hiveRoot?: string; dependsOn?: unknown; related?: unknown }>(input: T): { ok: true; input: T } | { ok: false; reason: string } {
  const ids = ledgerCardIds(input.hiveRoot);
  if (!ids) return { ok: true, input };
  const next: T = { ...input };
  for (const field of ['dependsOn', 'related'] as const) {
    const list = input[field];
    if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) continue;
    const r = resolveCardRefList(list as string[], ids);
    if (!r.ok) return { ok: false, reason: r.reason };
    Object.assign(next, { [field]: r.refs });
  }
  return { ok: true, input: next };
}

/** Whether the agent named by id or name (any case) runs on Claude now: fleet.json's live engine
 *  and model, else registry.json's provider. An agent in neither (a worker yet to spawn) is not. */
function agentRunsClaude(hiveRoot: string | undefined, who: string): boolean {
  const q = who.trim().toLowerCase();
  const match = (a: unknown): a is Record<string, unknown> => !!a && typeof a === 'object'
    && [(a as Record<string, unknown>).id, (a as Record<string, unknown>).name].some((v) => typeof v === 'string' && v.toLowerCase() === q);
  const fleet = hiveJson(hiveRoot, 'fleet.json')?.agents;
  const f = (Array.isArray(fleet) ? fleet : []).find(match);
  if (f) return f.engine === 'claude' || (typeof f.model === 'string' && /^claude/i.test(f.model));
  const reg = hiveJson(hiveRoot, 'registry.json')?.agents;
  const r = Object.values(reg && typeof reg === 'object' ? reg : {}).find(match);
  return !!r && (r.provider ?? 'claude') === 'claude';
}

function existingCard(hiveRoot: string | undefined, id: string): Record<string, unknown> | undefined {
  const tasks = hiveJson(hiveRoot, 'tasks.json')?.tasks;
  return (Array.isArray(tasks) ? tasks : []).find((t) => t && t.id === id);
}

/** imageMakingEngineError for a card's kind and assignee, either of which may come from the card on file. */
function cardImageEngineError(hiveRoot: string | undefined, c: { kind?: unknown; assignee?: unknown; kindReason?: unknown }): string | undefined {
  if (c.kind !== 'image-making' || typeof c.assignee !== 'string' || !c.assignee.trim()) return undefined;
  return imageMakingEngineError({ kind: c.kind, claude: agentRunsClaude(hiveRoot, c.assignee), kindReason: c.kindReason, who: `assignee ${c.assignee.trim()}` });
}

export function createCard(typed: CreateCardOptions): CreateCardResult {
  const refs = resolveRefFields(typed);
  if (!refs.ok) return { ok: false, error: refs.reason };
  const opts = refs.input;
  const projects = getValidProjects(opts.hiveRoot);
  if (!opts.title?.trim()) return { ok: false, error: 'A new card needs a title.' };
  if (opts.fence !== undefined && !isFence(opts.fence)) return { ok: false, error: FENCE_ERROR };
  if (opts.needs !== undefined && !isCardNeeds(opts.needs)) return { ok: false, error: NEEDS_ERROR };
  const laneErr = opts.lane !== undefined ? laneError(opts.lane) : undefined;
  if (laneErr) return { ok: false, error: laneErr };
  if (opts.approvalRequired !== undefined && typeof opts.approvalRequired !== 'boolean') return { ok: false, error: 'approvalRequired must be a boolean' };
  if (opts.bugFix !== undefined && typeof opts.bugFix !== 'boolean') return { ok: false, error: 'bugFix must be a boolean' };
  const stepsErr = opts.steps !== undefined && opts.steps !== null ? stepsError(opts.steps) : undefined;
  if (stepsErr) return { ok: false, error: stepsErr };
  if (opts.dependsOn !== undefined) {
    if (!Array.isArray(opts.dependsOn) || !opts.dependsOn.every((d) => typeof d === 'string')) return { ok: false, error: DEPENDS_ON_ERROR };
    const tasks = hiveJson(opts.hiveRoot, 'tasks.json')?.tasks;
    const dep = validateDependencies(opts.id?.trim(), opts.dependsOn, Array.isArray(tasks) ? tasks as TaskLike[] : []);
    if (!dep.valid) return { ok: false, error: dep.reason ?? 'invalid dependencies' };
  }
  if (opts.assignment !== 'pool' && !opts.assignee?.trim()) return { ok: false, error: 'assignee is required when creating a card.' };
  if (opts.assignment === 'pool' && opts.assignee?.trim()) return { ok: false, error: 'Choose either pool assignment or a manual assignee.' };
  if (!opts.project?.trim()) return { ok: false, error: `project is required and must be one of: ${projects.join(', ')}` };
  if (!projects.includes(opts.project.trim())) {
    return { ok: false, error: `Invalid project "${opts.project}". Must be one of: ${projects.join(', ')}` };
  }
  const artKindErr = artCodeKindError({ project: opts.project, title: opts.title, description: opts.description, kind: opts.kind, kindReason: opts.kindReason });
  if (artKindErr) return { ok: false, error: artKindErr };
  const imageErr = cardImageEngineError(opts.hiveRoot, opts);
  if (imageErr) return { ok: false, error: imageErr };
  if (opts.status !== undefined && !(CREATE_STATUSES as readonly string[]).includes(opts.status)) {
    return { ok: false, error: `status on a new card is ${CREATE_STATUSES.join(' or ')}; got ${JSON.stringify(opts.status)}.` };
  }
  const { error: askErr, ask } = createAsk(opts);
  if (askErr) return { ok: false, error: askErr };
  const body = createBody(opts);
  if (opts.assignment !== undefined) body.assignment = opts.assignment;
  if (opts.preferredAssignee !== undefined) body.preferredAssignee = opts.preferredAssignee;
  const relationError = putCardRelations(opts, body);
  if (relationError) return { ok: false, error: relationError };
  if (typeof opts.approvalRequired === 'boolean') body.approvalRequired = opts.approvalRequired;
  if (typeof opts.bugFix === 'boolean') body.bugFix = opts.bugFix;
  if (ask) body.humanQAAppend = ask;
  const root = opts.hiveRoot || process.env.HIVE_ROOT || '';
  if (opts.fromProposal?.trim()) {
    if (!root) return { ok: false, error: 'fromProposal needs the hive root, and none is set (HIVE_ROOT unset)' };
    const when = readProposalWhen(root, opts.fromProposal.trim());
    if (!when) return { ok: false, error: `no card proposal ${opts.fromProposal.trim()}` };
    if (when === 'backlog') return { ok: false, error: BACKLOG_PROPOSAL_REFUSAL };
  } else {
    // A Boss create_card that forgot fromProposal must not turn a backlog proposal's title into a now card.
    const now = new Date();
    const key = proposalTitleKey(opts.title);
    const open = openBacklogProposals(root, now).find((p) => proposalTitleKey(p.title) === key);
    if (open) return { ok: false, error: `a backlog proposal with this title is waiting: ${open.file}. ${BACKLOG_PROPOSAL_REFUSAL}` };
  }
  const createPayload = { to: 'harness', act: 'task-create', receiptId: newReceiptId(), body };
  const outboxPath = writeOutbox(opts.outboxDir ?? '', `create-${body.id ?? 'card'}`, createPayload, opts.writeFileFn);
  return { ok: true, cardId: body.id as string | undefined, createPayload, outboxPath };
}

export const create_card = createCard;

export interface PatchCardOptions {
  /** Typed Token cost; see shared/closeFields. */
  tokens?: unknown;
  coverage?: unknown;
  reviewVerdicts?: unknown;
  hiveRoot?: string;
  /** The Boss's agent id: resultsAppend images and videos are copied into its shots folder. */
  agentId?: string;
  id: string;
  status?: string;
  title?: string;
  description?: string;
  project?: string;
  priority?: string;
  assignee?: string | null;
  difficulty?: string;
  kind?: string;
  kindReason?: string;
  notes?: string;
  notesAppend?: string;
  brief?: string;
  briefAppend?: string;
  result?: string;
  merge?: unknown;
  humanQAAppend?: Record<string, unknown>;
  dependsOn?: string[];
  related?: unknown;
  supersededBy?: unknown;
  backloggedAt?: string | null;
  fence?: unknown;
  needs?: unknown;
  steps?: unknown;
  /** Other task-patch fields, passed through to the harness unchanged (resultsAppend, netAllow, ...). */
  passthrough?: Record<string, unknown>;
  /** A send-back: the fix list and the escalation choice (card 2478). */
  rework?: { fixes: string; escalate: false | { reason: string } };
  outboxDir?: string;
  writeFileFn?: (path: string, content: string) => void;
}

export interface PatchCardResult {
  ok: boolean;
  cardId?: string;
  /** The id as typed, when it named its card by a bare number or a wrong timestamp (card 2053). */
  resolvedFrom?: string;
  patchPayload?: Record<string, unknown>;
  outboxPath?: string;
  error?: string;
  /** Set when the tokens input carried limeApproval and it was dropped: the same drop the task-patch planner makes. */
  notice?: string;
}

/** The typed id resolved to its card (a bare number or a wrong-timestamp id), and dependsOn/related resolved too. */
function resolvePatchCardRefs(typed: PatchCardOptions): { ok: true; input: PatchCardOptions; resolvedFrom?: string } | { ok: false; reason: string } {
  const ids = ledgerCardIds(typed.hiveRoot);
  const typedId = typed.id?.trim() ?? '';
  let input = typed;
  let resolvedFrom: string | undefined;
  if (ids && typedId) {
    const r = resolveCardRef(typedId, ids);
    if (r.kind === 'ambiguous') return { ok: false, reason: ambiguousCardRefReason(typedId, r) };
    if (r.kind === 'resolved') { resolvedFrom = typedId; input = { ...typed, id: r.id }; }
  }
  const refs = resolveRefFields(input);
  if (!refs.ok) return { ok: false, reason: refs.reason };
  return { ok: true, input: refs.input, ...(resolvedFrom ? { resolvedFrom } : {}) };
}

/** Said back to the caller when its tokens carried limeApproval: the field is dropped, the card keeps its own approval. */
const LIME_APPROVAL_DROPPED = 'tokens.limeApproval was dropped: the harness records Lime\'s approval when he answers your ask, and no patch sets it. A card that already holds its approval keeps it while the net is unchanged.';

/** Call-time check of the typed close fields: the planner's own check (closeFieldsReason), so the tool and the
 *  harness agree. Fails closed when the ledger cannot be read. */
function closeFieldsError(opts: PatchCardOptions): string | undefined {
  const pass = opts.passthrough ?? {};
  if (pass.tokens === undefined && pass.coverage === undefined && pass.reviewVerdicts === undefined && opts.status !== 'done') return undefined;
  if (opts.merge !== undefined && typeof opts.merge !== 'boolean') return undefined;
  if (!opts.hiveRoot) return 'cannot check the close fields: no hive root';
  let cards: Array<Record<string, unknown>>;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(opts.hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: Array<Record<string, unknown>> };
    cards = (raw.tasks ?? []).filter((t) => t && typeof t === 'object');
  } catch { return 'cannot read tasks.json to check the close fields; try again'; }
  const card = cards.find((t) => t.id === (opts.id ?? '').trim());
  if (!card) return undefined;
  return closeFieldsReason(card, {
    status: opts.status, ...(opts.merge !== undefined ? { merge: opts.merge } : {}), ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(pass.tokens !== undefined ? { tokens: pass.tokens } : {}), ...(pass.coverage !== undefined ? { coverage: pass.coverage } : {}),
    ...(pass.reviewVerdicts !== undefined ? { reviewVerdicts: pass.reviewVerdicts } : {})
  }, cards, opts.status === 'done' ? findingIdsForCard(opts.hiveRoot, card) : []);
}

export function patchCard(typed: PatchCardOptions): PatchCardResult {
  const resolved = resolvePatchCardRefs(typed);
  if (!resolved.ok) return { ok: false, error: resolved.reason };
  // limeApproval is the harness's to write: the same drop the task-patch planner makes, so the tool and the harness agree.
  const dropped = resolved.input.tokens !== undefined && limeApprovalError(resolved.input.tokens) !== undefined;
  const input: PatchCardOptions = dropped ? { ...resolved.input, tokens: stripLimeApproval(resolved.input.tokens) } : resolved.input;
  const opts: PatchCardOptions = { ...input, passthrough: { ...(input.tokens !== undefined ? { tokens: input.tokens } : {}), ...(input.coverage !== undefined ? { coverage: input.coverage } : {}), ...(input.reviewVerdicts !== undefined ? { reviewVerdicts: input.reviewVerdicts } : {}), ...input.passthrough } };
  const projects = getValidProjects(opts.hiveRoot);
  if (!opts.id?.trim()) return { ok: false, error: 'id is required when patching a card.' };
  if ('assignee' in opts && opts.assignee !== undefined) {
    if (opts.assignee === null || !String(opts.assignee).trim()) {
      return { ok: false, error: 'Assignee can never be cleared.' };
    }
  }
  if (opts.project !== undefined) {
    if (!opts.project || !projects.includes(opts.project)) {
      return { ok: false, error: `Invalid project "${opts.project}". Must be one of: ${projects.join(', ')}` };
    }
  }
  const media = embedResultMedia(opts);
  if (!media.ok) return { ok: false, error: media.error };
  if (media.resultsAppend) opts.passthrough = { ...opts.passthrough, resultsAppend: media.resultsAppend };
  const closeErr = closeFieldsError(opts);
  if (closeErr) return { ok: false, error: closeErr };
  if (opts.fence !== undefined && !isFence(opts.fence)) return { ok: false, error: FENCE_ERROR };
  if (opts.needs !== undefined && opts.needs !== null && !isCardNeeds(opts.needs)) return { ok: false, error: NEEDS_ERROR };
  const stepsErr = opts.steps !== undefined && opts.steps !== null ? stepsError(opts.steps) : undefined;
  if (stepsErr) return { ok: false, error: stepsErr };
  if (opts.merge !== undefined && typeof opts.merge !== 'boolean') {
    return { ok: false, error: 'merge must be a boolean.' };
  }

  const artKindErr = artCodeKindError({ project: opts.project, title: opts.title, description: opts.description, kind: opts.kind, kindReason: opts.kindReason });
  if (artKindErr) return { ok: false, error: artKindErr };
  if (opts.kind !== undefined || opts.assignee) {
    const onFile = existingCard(opts.hiveRoot, opts.id.trim());
    const imageErr = cardImageEngineError(opts.hiveRoot, { kind: opts.kind ?? onFile?.kind, assignee: opts.assignee ?? onFile?.assignee, kindReason: opts.kindReason ?? onFile?.kindReason });
    if (imageErr) return { ok: false, error: imageErr };
  }

  const body: Record<string, unknown> = { id: opts.id.trim() };
  // Card 2478: the Boss's send-back. The harness records the fix list on the card and starts a fresh session.
  const rework = opts.rework ?? (opts.passthrough?.rework as PatchCardOptions['rework'] | undefined);
  if (rework !== undefined) {
    const fixes = typeof rework?.fixes === 'string' ? rework.fixes.trim() : '';
    if (!fixes) return { ok: false, error: 'rework needs fixes: the fix list the fresh session works from.' };
    const escalateError = reworkEscalateError(body.id, rework.escalate);
    if (escalateError) return { ok: false, error: escalateError };
    body.rework = { fixes, escalate: rework.escalate };
  }
  const relationError = putCardRelations(opts, body);
  if (relationError) return { ok: false, error: relationError };
  for (const k of ['status', 'title', 'description', 'project', 'priority', 'assignee', 'difficulty', 'kind', 'kindReason', 'notes', 'notesAppend', 'brief', 'briefAppend', 'result'] as const) {
    const v = opts[k];
    if (typeof v === 'string' && v.trim()) body[k] = v.trim();
  }
  if (typeof opts.merge === 'boolean') body.merge = opts.merge;
  if (opts.humanQAAppend && typeof opts.humanQAAppend === 'object') body.humanQAAppend = opts.humanQAAppend;
  if (Array.isArray(opts.dependsOn)) body.dependsOn = opts.dependsOn;
  if ('backloggedAt' in opts) body.backloggedAt = opts.backloggedAt ?? null;
  if (isFence(opts.fence)) body.fence = opts.fence.map((g) => g.trim());
  if (opts.needs === null || isCardNeeds(opts.needs)) body.needs = opts.needs;
  if (opts.steps === null || Array.isArray(opts.steps)) body.steps = opts.steps;
  for (const [k, v] of Object.entries(opts.passthrough ?? {})) if (v !== undefined && !(k in body)) body[k] = v;

  if (body.rework !== undefined) {
    const others = Object.keys(body).filter((k) => k !== 'id' && k !== 'rework');
    if (others.length) return { ok: false, error: `rework is a send-back on its own: it carries no other fields (got ${others.join(', ')}); send those in a separate patch_card` };
  }
  const patchPayload = { to: 'harness', act: 'task-patch', receiptId: newReceiptId(), body };
  const outboxPath = writeOutbox(opts.outboxDir ?? '', `patch-${body.id}`, patchPayload, opts.writeFileFn);
  return { ok: true, cardId: opts.id.trim(), patchPayload, outboxPath, ...(resolved.resolvedFrom ? { resolvedFrom: resolved.resolvedFrom } : {}), ...(dropped ? { notice: LIME_APPROVAL_DROPPED } : {}) };
}

export const patch_card = patchCard;

const RESULT_VIDEO_EXT = /\.(?:mp4|m4v|webm|mov|mkv)$/i;

/** patch_card resultsAppend images and videos: each file must exist and be the right kind; they are copied into the Boss's shots folder and embedded as ask_lime embeds them, so the Results tab plays them. */
function embedResultMedia(opts: PatchCardOptions): { ok: true; resultsAppend?: Record<string, unknown> } | { ok: false; error: string } {
  const ra = opts.passthrough?.resultsAppend;
  const r = ra as Record<string, unknown> | undefined;
  if (!r || typeof r !== 'object' || (r.images === undefined && r.videos === undefined)) return { ok: true };
  const list = (v: unknown): string[] | null => v === undefined ? [] : Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()) ? v.map((x) => (x as string).trim()) : null;
  const images = list(r.images);
  const videos = list(r.videos);
  if (!images || !videos) return { ok: false, error: 'resultsAppend images and videos must be lists of file paths.' };
  for (const p of images) if (!IMAGE_EXT.test(p)) return { ok: false, error: `resultsAppend images: ${p} is not an image file (png, jpg, gif, webp or svg).` };
  for (const p of videos) if (!RESULT_VIDEO_EXT.test(p)) return { ok: false, error: `resultsAppend videos: ${p} is not a video file (mp4, m4v, webm, mov or mkv).` };
  for (const p of [...images, ...videos]) {
    try { if (!fs.statSync(p).isFile()) throw new Error('not a file'); } catch { return { ok: false, error: `resultsAppend media ${p} is not a file that exists.` }; }
  }
  if (!opts.hiveRoot || !opts.agentId) return { ok: false, error: 'cannot copy resultsAppend media: no hive root or agent id.' };
  try {
    const embedded = copyAndEmbedImages({ hiveRoot: opts.hiveRoot, agentId: opts.agentId, questionMd: String(r.text ?? ''), images, videos });
    const { images: _images, videos: _videos, ...rest } = r;
    return { ok: true, resultsAppend: { ...rest, text: embedded.formattedMd } };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function putCardRelations(
  opts: { hiveRoot?: string; related?: unknown; supersededBy?: unknown }, body: Record<string, unknown>
): string | undefined {
  if (opts.related === undefined && opts.supersededBy === undefined) return;
  const tasks = hiveJson(opts.hiveRoot, 'tasks.json')?.tasks;
  const error = cardRelationError(Array.isArray(tasks) ? tasks : [], typeof body.id === 'string' ? body.id : undefined, opts.related, opts.supersededBy);
  if (error) return error;
  if (opts.related !== undefined) body.related = opts.related;
  if (opts.supersededBy !== undefined) body.supersededBy = opts.supersededBy;
}

export interface WorkContract {
  objective?: string;
  output?: string;
  tools?: string;
  boundaries?: string;
}

export interface DispatchOptions {
  hiveRoot?: string;
  card: string | { id?: string; title: string; project?: string; description?: string; priority?: string; difficulty?: string; kind?: string; kindReason?: string };
  assignee: string;
  contract: string | WorkContract;
  project?: string;
  outboxDir?: string;
  writeFileFn?: (path: string, content: string) => void;
}

export interface DispatchResult {
  ok: boolean;
  cardId?: string;
  actions?: Array<{ kind: 'create' | 'patch'; path?: string; payload: Record<string, unknown> }>;
  error?: string;
}

function formatContract(c: string | WorkContract): string {
  if (typeof c === 'string') return c.trim();
  return [
    '## Contract',
    `- **OBJECTIVE**: ${c.objective ?? ''}`,
    `- **OUTPUT**: ${c.output ?? ''}`,
    `- **TOOLS**: ${c.tools ?? ''}`,
    `- **BOUNDARIES**: ${c.boundaries ?? ''}`
  ].join('\n');
}

/** A dispatched card's worker starts in its project's clone, so dispatch needs a {name, repo} entry, not just a known name. */
function dispatchProjectError(hiveRoot: string | undefined, projects: readonly string[], proj: string): string | undefined {
  if (!projects.includes(proj)) return `Invalid project "${proj}" (no projects.json entry). Must be one of: ${projects.join(', ')}`;
  const root = hiveRoot || process.env.HIVE_ROOT || '';
  if (!root) return `Cannot dispatch on project "${proj}": no hive root to read projects.json from.`;
  const r = projectEntry(root, proj);
  return r.ok ? undefined : r.error;
}

/** Writes the contract into the card description/brief with NO direct message (harness respawns fresh on the card). */
export function dispatchTask(opts: DispatchOptions): DispatchResult {
  const projects = getValidProjects(opts.hiveRoot);
  if (!opts.assignee?.trim()) return { ok: false, error: 'assignee is required.' };
  if (!opts.contract) return { ok: false, error: 'contract is required.' };
  const assignee = opts.assignee.trim();
  const contractText = formatContract(opts.contract);
  if (!contractText) return { ok: false, error: 'contract cannot be empty.' };

  const outboxDir = opts.outboxDir ?? '';
  const actions: NonNullable<DispatchResult['actions']> = [];
  let cardId: string;

  if (typeof opts.card === 'string') {
    cardId = opts.card.trim();
    if (!cardId) return { ok: false, error: 'card id is empty.' };
    const onFile = existingCard(opts.hiveRoot, cardId);
    const imageErr = cardImageEngineError(opts.hiveRoot, { kind: onFile?.kind, assignee, kindReason: onFile?.kindReason });
    if (imageErr) return { ok: false, error: imageErr };
    const patchBody: Record<string, unknown> = { id: cardId, assignee, brief: contractText };
    const given = opts.project?.trim();
    const proj = given || (typeof onFile?.project === 'string' ? onFile.project.trim() : '');
    // A worker cannot start on a card with no project, so the dispatch is refused here.
    if (!proj) return { ok: false, error: `Card ${cardId} has no project; pass project (one of: ${projects.join(', ')}).` };
    const projErr = dispatchProjectError(opts.hiveRoot, projects, proj);
    if (projErr) return { ok: false, error: projErr };
    if (given) patchBody.project = proj;
    actions.push({ kind: 'patch', payload: { to: 'harness', act: 'task-patch', body: patchBody } });
  } else {
    if (!opts.card?.title?.trim()) return { ok: false, error: 'A new card needs a title.' };
    const proj = (opts.card.project ?? opts.project)?.trim();
    if (!proj || !projects.includes(proj)) return { ok: false, error: `Invalid project "${proj}". Must be one of: ${projects.join(', ')}` };
    const cardDesc = opts.card.description?.trim();
    const fullDesc = cardDesc ? `${cardDesc}\n\n${contractText}` : contractText;
    const artKindErr = artCodeKindError({ project: proj, title: opts.card.title, description: fullDesc, kind: opts.card.kind, kindReason: opts.card.kindReason });
    if (artKindErr) return { ok: false, error: artKindErr };
    const imageErr = cardImageEngineError(opts.hiveRoot, { kind: opts.card.kind, assignee, kindReason: opts.card.kindReason });
    if (imageErr) return { ok: false, error: imageErr };
    const projErr = dispatchProjectError(opts.hiveRoot, projects, proj);
    if (projErr) return { ok: false, error: projErr };
    const body = createBody({
      ...opts.card,
      assignee,
      project: proj,
      description: fullDesc
    });
    cardId = typeof body.id === 'string' ? body.id : '';
    if (!cardId) return { ok: false, error: 'A dispatched new card needs an id so it can be tracked.' };
    body.brief = contractText;
    actions.push({ kind: 'create', payload: { to: 'harness', act: 'task-create', body } });
  }

  for (const a of actions) a.path = writeOutbox(outboxDir, `${a.kind}-${cardId}`, a.payload, opts.writeFileFn);
  return { ok: true, cardId, actions };
}

export const dispatch = dispatchTask;

export interface SendMessageOptions {
  to: string;
  act: string;
  subject: string;
  body: string;
  in_reply_to?: string;
  /** Refused (card 2478): a send-back is patch_card rework. Kept so an old-shaped call gets that answer. */
  rework?: string;
  escalate?: unknown;
  hiveRoot?: string;
  agentId?: string;
  outboxDir?: string;
  inboxDir?: string;
  writeFileFn?: (path: string, content: string) => void;
}

export interface SendMessageResult {
  ok: boolean;
  outboxPath?: string;
  payload?: Record<string, unknown>;
  error?: string;
}

/** Check if a message in inbox or inbox/.done has act 'inform' or 'done'. */
function checkReplyTarget(inboxDir: string, replyId: string): { ok: boolean; error?: string } {
  const candidates = [
    path.join(inboxDir, `${replyId}.json`),
    path.join(inboxDir, replyId),
    path.join(inboxDir, '.done', `${replyId}.json`),
    path.join(inboxDir, '.done', replyId)
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try {
        const msg = JSON.parse(fs.readFileSync(c, 'utf8'));
        if (msg.act === 'inform' || msg.act === 'done') {
          return { ok: false, error: `Refusing reply: message ${replyId} has act "${msg.act}". Only request, query and propose expect a reply.` };
        }
        return { ok: true };
      } catch { /* unreadable */ }
    }
  }

  // Scan .done directory if file name doesn't match ID directly
  const doneDir = path.join(inboxDir, '.done');
  if (fs.existsSync(doneDir)) {
    try {
      const files = fs.readdirSync(doneDir);
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const msg = JSON.parse(fs.readFileSync(path.join(doneDir, f), 'utf8'));
          if (msg.id === replyId) {
            if (msg.act === 'inform' || msg.act === 'done') {
              return { ok: false, error: `Refusing reply: message ${replyId} has act "${msg.act}". Only request, query and propose expect a reply.` };
            }
            return { ok: true };
          }
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }

  return { ok: true };
}

export function sendMsg(opts: SendMessageOptions): SendMessageResult {
  if (!opts.to?.trim()) return { ok: false, error: 'to is required.' };
  if (!opts.act?.trim()) return { ok: false, error: 'act is required.' };
  if (!opts.subject?.trim()) return { ok: false, error: 'subject is required.' };
  if (!opts.body?.trim()) return { ok: false, error: 'body is required.' };

  const to = opts.to.trim();
  if (to.toLowerCase() === 'scheduler') {
    return { ok: false, error: 'Cannot send messages to "scheduler": standups are handled and archived, never replied to.' };
  }
  // Card 2478: work reaches a worker only as a card.
  if (opts.rework !== undefined || opts.escalate !== undefined) return { ok: false, error: 'a send-back is patch_card rework {fixes, escalate}; send carries no rework' };
  if (asksForWork(opts.act.trim()) && !isBossMailAlias(to) && !isSpawnWorkerId(to)) return { ok: false, error: workMailRefusal(to) };

  const inReplyTo = opts.in_reply_to?.trim();
  if (inReplyTo) {
    const inboxDir = opts.inboxDir ?? (opts.hiveRoot && opts.agentId ? path.join(opts.hiveRoot, 'agents', opts.agentId, 'inbox') : '');
    if (inboxDir && fs.existsSync(inboxDir)) {
      const replyCheck = checkReplyTarget(inboxDir, inReplyTo);
      if (!replyCheck.ok) return { ok: false, error: replyCheck.error };
    }
  }

  const payload: Record<string, unknown> = {
    to,
    act: opts.act.trim(),
    subject: opts.subject.trim(),
    body: opts.body.trim()
  };
  if (inReplyTo) payload.in_reply_to = inReplyTo;

  const outboxDir = opts.outboxDir ?? (opts.hiveRoot && opts.agentId ? defaultOutbox(opts.hiveRoot, opts.agentId) : '');
  const outboxPath = writeOutbox(outboxDir, `msg-${to}-${payload.act}`, payload, opts.writeFileFn);
  return { ok: true, outboxPath, payload, ...(typeof payload.receiptId === 'string' ? { receiptId: payload.receiptId } : {}) };
}

export const send = sendMsg;

export interface FloorOptions {
  hiveRoot?: string;
}

export interface FloorResult {
  ok: boolean;
  summary: string;
  rosterCount: number;
  openCardCount: number;
  error?: string;
}

export interface WhoResult {
  ok: boolean;
  line?: string;
  error?: string;
}

const readJsonFile = (p: string): Record<string, unknown> | null => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { return null; }
};

/** One agent in one line: name, id, provider, model, state, and its open card. `agent`
 *  matches an id, a name (any case) or a unique id or name prefix. */
export function whoLookup(opts: { hiveRoot?: string; agent: string }): WhoResult {
  const hiveRoot = opts.hiveRoot || process.env.HIVE_ROOT || '';
  const q = (opts.agent ?? '').trim().toLowerCase();
  if (!q) return { ok: false, error: 'agent is required (id or name).' };
  const reg = (readJsonFile(path.join(hiveRoot, 'registry.json'))?.agents ?? {}) as Record<string, Record<string, unknown>>;
  const fleetList = readJsonFile(path.join(hiveRoot, 'fleet.json'))?.agents;
  const fleet = new Map((Array.isArray(fleetList) ? fleetList : []).filter((a) => a && typeof a.id === 'string').map((a) => [a.id as string, a as Record<string, unknown>]));
  const ids = [...new Set([...Object.keys(reg), ...fleet.keys()])];
  const nameOf = (id: string): string => String(fleet.get(id)?.name ?? reg[id]?.name ?? id);
  const exact = ids.filter((id) => id.toLowerCase() === q || nameOf(id).toLowerCase() === q);
  const hits = exact.length ? exact : ids.filter((id) => id.toLowerCase().startsWith(q) || nameOf(id).toLowerCase().startsWith(q));
  if (hits.length !== 1) return { ok: false, error: hits.length ? `"${opts.agent}" matches ${hits.map(nameOf).join(', ')}` : `no agent "${opts.agent}"` };
  const id = hits[0];
  const r = reg[id] ?? {};
  const f = fleet.get(id) ?? {};
  const state = r.archived ? 'archived' : f.dormant || r.dormant ? 'dormant' : f.onHold || r.onHold ? 'on hold' : typeof f.holdLabel === 'string' ? f.holdLabel : f.quotaBlocked ? 'quota-blocked' : f.jailRefused ? 'down (sandbox refused spawn)' : f.hasProcess === false ? 'no process' : String(r.status ?? 'active');
  const parts = [`${nameOf(id)} [${id}]`, String(f.engine ?? r.provider ?? 'claude'), String(f.model ?? 'model unknown'), state];
  if (typeof f.breaker === 'string' && f.breaker !== 'healthy') parts.push(`breaker ${f.breaker}`);
  if (typeof f.lastActiveSecAgo === 'number') parts.push(`active ${Math.round(f.lastActiveSecAgo / 60)}m ago`);
  if (typeof f.inboxBacklog === 'number' && f.inboxBacklog > 0) parts.push(`inbox ${f.inboxBacklog}`);
  const tasks = readJsonFile(path.join(hiveRoot, 'tasks.json'))?.tasks;
  const open = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.assignee === id && (t.status === 'doing' || t.status === 'todo'));
  const doing = open.find((t) => t.status === 'doing');
  if (doing) parts.push(`doing ${doing.id}`);
  else if (open.length) parts.push(`${open.length} todo`);
  return { ok: true, line: parts.join(' | ') };
}

/** A board this small is listed card by card; a bigger one is summarised by column with only doing and blocked cards named. */
const FLOOR_LIST_ALL_MAX = 30;
const FLOOR_LIST_CAP = 60;

export function floorSummary(opts: FloorOptions): FloorResult {
  const hiveRoot = opts.hiveRoot || process.env.HIVE_ROOT || '';
  let fleetAgents: Array<Record<string, unknown>> = [];
  let regAgents: Record<string, Record<string, unknown>> = {};
  let allTasks: Array<Record<string, unknown>> = [];
  let openTasks: Array<Record<string, unknown>> = [];

  const fleetPath = path.join(hiveRoot, 'fleet.json');
  if (fs.existsSync(fleetPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fleetPath, 'utf8'));
      if (Array.isArray(parsed.agents)) fleetAgents = parsed.agents;
    } catch { /* unreadable */ }
  }

  const regPath = path.join(hiveRoot, 'registry.json');
  if (fs.existsSync(regPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (parsed.agents && typeof parsed.agents === 'object') regAgents = parsed.agents;
    } catch { /* unreadable */ }
  }

  const tasksPath = path.join(hiveRoot, 'tasks.json');
  if (fs.existsSync(tasksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
      if (Array.isArray(parsed.tasks)) {
        allTasks = parsed.tasks.filter((t: any) => t && typeof t === 'object');
        openTasks = allTasks.filter((t: any) => t.status !== 'done' && t.status !== 'closed');
      }
    } catch { /* unreadable */ }
  }

  const stalled = stalledAgents({ agents: fleetAgents }, { tasks: openTasks }, liveTimings().stallAfterMs / 1000);
  const banner = restartPendingLines(readRestartPending(hiveRoot));
  const focus = hiveRoot ? readProjectFocus(hiveRoot) : null;
  const focusLine = focus ? [`FOCUS: ${focus} (the pool starts its cards first; prefer them when you dispatch)`, ''] : [];
  const lines: string[] = [...banner, ...(banner.length ? [''] : []), ...focusLine, 'ROSTER:'];
  if (fleetAgents.length > 0) {
    for (const a of fleetAgents) {
      const id = String(a.id ?? '');
      const name = String(a.name ?? regAgents[id]?.name ?? id);
      const role = String(a.role ?? regAgents[id]?.role ?? 'agent');
      const state = a.dormant ? 'dormant' : a.hasProcess === false ? 'no process' : String(a.status ?? 'active');
      const model = a.model ? String(a.model) : '';
      const breaker = a.breaker ? `breaker: ${a.breaker}` : '';
      const inbox = a.inboxBacklog !== undefined ? `inbox: ${a.inboxBacklog}` : '';
      const stallCard = stalled.get(id);
      const stall = stallCard ? `STALLED on ${stallCard} (restart_agent)` : '';
      const jail = a.jailRefused && typeof a.jailRefused === 'object' ? `DOWN: sandbox refused spawn: ${String((a.jailRefused as { error?: unknown }).error)}` : '';
      const details = [state, model, breaker, inbox, stall, jail].filter(Boolean).join(' | ');
      lines.push(`- ${name} [${id}] (${role}) | ${details}`);
    }
  } else {
    for (const [id, a] of Object.entries(regAgents)) {
      lines.push(`- ${a.name ?? id} [${id}] (${a.role ?? 'agent'}) | ${a.dormant ? 'dormant' : 'active'}`);
    }
  }

  lines.push('', `OPEN CARDS (${openTasks.length}):`);
  const columnOf = cardColumnsOf(allTasks);
  const counts: Record<string, number> = {};
  const cardLines: Array<{ column: string; line: string }> = [];
  for (const t of openTasks) {
    const id = String(t.id ?? '');
    const column = columnOf(t);
    counts[column] = (counts[column] ?? 0) + 1;
    let status: string = column;
    if (column === 'blocked') {
      const waits = computeWaitingOn(t, allTasks);
      status = waits.length === 0 ? 'blocked, no wait' : `blocked on ${waits.slice(0, 3).map(waitLabel).join(', ')}${waits.length > 3 ? `, +${waits.length - 3}` : ''}`;
    }
    const project = String(t.project ?? 'NoProject');
    const assignee = String(t.assignee || (t.assignment === 'pool' ? 'Pool' : 'unassigned'));
    const title = String(t.title ?? '');
    cardLines.push({ column, line: `- [${id}] ${status} (${assignee}) [${project}] ${title}` });
  }
  if (cardLines.length <= FLOOR_LIST_ALL_MAX) {
    for (const c of cardLines) lines.push(c.line);
  } else {
    lines.push(`By column: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}. Listed: doing and blocked cards only (read a card with hive-card).`);
    const shown = cardLines.filter((c) => c.column === 'doing' || c.column === 'blocked');
    for (const c of shown.slice(0, FLOOR_LIST_CAP)) lines.push(c.line);
    if (shown.length > FLOOR_LIST_CAP) lines.push(`... ${shown.length - FLOOR_LIST_CAP} more doing/blocked cards not listed`);
  }

  return {
    ok: true,
    summary: lines.join('\n'),
    rosterCount: fleetAgents.length || Object.keys(regAgents).length,
    openCardCount: openTasks.length
  };
}

/** Boss-only: write or clear `<hive>/project-focus.json`; main's pool pass reads it. */
export function setFocus(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown> }): { ok: boolean; error?: string; focus?: string | null } {
  const boss = readJsonFile(path.join(opts.hiveRoot, 'registry.json'))?.godId;
  if (typeof boss !== 'string' || opts.agentId !== boss) return { ok: false, error: 'set_focus is for the Boss only' };
  const check = validateProjectFocus(opts.args.project, getValidProjects(opts.hiveRoot));
  if (!check.ok) return check;
  writeProjectFocus(opts.hiveRoot, check.project, opts.agentId);
  return { ok: true, focus: check.project };
}

/** Boss-only: write or remove `<hive>/unity-hold.json`. The broker reads it at every request. */
export function setUnityHold(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown> }): { ok: boolean; error?: string; file?: string; cleared?: boolean } {
  const boss = readJsonFile(path.join(opts.hiveRoot, 'registry.json'))?.godId;
  if (typeof boss !== 'string' || opts.agentId !== boss) return { ok: false, error: 'unity_hold is for the Boss only' };
  const file = path.join(opts.hiveRoot, UNITY_HOLD_FILE);
  const action = opts.args.action;
  if (action === 'clear') {
    fs.rmSync(file, { force: true });
    return { ok: true, file, cleared: true };
  }
  if (action !== 'set') return { ok: false, error: 'action must be "set" or "clear"' };
  const reason = typeof opts.args.reason === 'string' ? opts.args.reason.trim() : '';
  if (!reason) return { ok: false, error: 'a hold needs a reason' };
  const allow = Array.isArray(opts.args.allow) ? opts.args.allow.filter((a): a is string => typeof a === 'string' && !!a.trim()) : [];
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ reason, since: new Date().toISOString(), ...(allow.length ? { allow } : {}) }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return { ok: true, file };
}

/** Boss-only: queue a `restart-agent` for the harness, which re-checks the sender and does the restart. */
export function restartAgent(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown>; outboxDir: string }): { ok: boolean; error?: string; queued?: string; receiptId?: string } {
  const reg = (readJsonFile(path.join(opts.hiveRoot, 'registry.json')) ?? {}) as { godId?: string; agents?: Record<string, Record<string, unknown>> };
  const agents = reg.agents ?? {};
  const check = validateRestartRequest(opts.agentId, opts.args, {
    godId: typeof reg.godId === 'string' ? reg.godId : null,
    known: (id) => Object.prototype.hasOwnProperty.call(agents, id),
    isGod: (id) => agents[id]?.isGod === true
  });
  if (!check.ok) return { ok: false, error: check.error };
  const { agentId, reason, force } = check.request;
  const body = { agentId, reason, ...(force ? { force: true } : {}) };
  const receiptId = newReceiptId();
  const file = writeOutbox(opts.outboxDir, `restart-${agentId}`, { to: 'harness', act: RESTART_AGENT_ACT, receiptId, body });
  return { ok: true, queued: file, receiptId };
}

/** Boss-only: queue an `interrupt-agent` for the harness, which re-checks the sender and interrupts. */
export function interruptAgent(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown>; outboxDir: string }): { ok: boolean; error?: string; queued?: string; receiptId?: string } {
  const reg = (readJsonFile(path.join(opts.hiveRoot, 'registry.json')) ?? {}) as { godId?: string; agents?: Record<string, Record<string, unknown>> };
  const agents = reg.agents ?? {};
  const check = validateInterruptRequest(opts.agentId, opts.args, {
    godId: typeof reg.godId === 'string' ? reg.godId : null,
    known: (id) => Object.prototype.hasOwnProperty.call(agents, id) && agents[id]?.archived !== true,
    isGod: (id) => agents[id]?.isGod === true
  });
  if (!check.ok) return { ok: false, error: check.error };
  const receiptId = newReceiptId();
  const file = writeOutbox(opts.outboxDir, `interrupt-${check.request.agentId}`, { to: 'harness', act: INTERRUPT_AGENT_ACT, receiptId, body: check.request });
  return { ok: true, queued: file, receiptId };
}

/** Boss-only: queue an `archive-agent` for the harness, which re-checks it and archives. */
export function archiveAgent(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown>; outboxDir: string }): { ok: boolean; error?: string; queued?: string; receiptId?: string } {
  const reg = (readJsonFile(path.join(opts.hiveRoot, 'registry.json')) ?? {}) as { godId?: string; agents?: Record<string, Record<string, unknown>> };
  const agents = reg.agents ?? {};
  const tasks = (readJsonFile(path.join(opts.hiveRoot, 'tasks.json'))?.tasks ?? []) as Array<Record<string, unknown>>;
  const check = validateArchiveRequest(opts.agentId, opts.args, {
    godId: typeof reg.godId === 'string' ? reg.godId : null,
    known: (id) => Object.prototype.hasOwnProperty.call(agents, id),
    isGod: (id) => agents[id]?.isGod === true,
    isArchived: (id) => agents[id]?.archived === true,
    openCards: (id) => openCardsFor(id, tasks)
  });
  if (!check.ok) return { ok: false, error: check.error };
  const receiptId = newReceiptId();
  const file = writeOutbox(opts.outboxDir, `archive-${check.request.agentId}`, { to: 'harness', act: ARCHIVE_AGENT_ACT, receiptId, body: check.request });
  return { ok: true, queued: file, receiptId };
}

/** Boss-only: queue an `unarchive-agent` for the harness, which re-checks it and restores the agent dormant. */
export function unarchiveAgent(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown>; outboxDir: string }): { ok: boolean; error?: string; queued?: string; receiptId?: string } {
  const reg = (readJsonFile(path.join(opts.hiveRoot, 'registry.json')) ?? {}) as { godId?: string; agents?: Record<string, Record<string, unknown>> };
  const agents = reg.agents ?? {};
  const check = validateUnarchiveRequest(opts.agentId, opts.args, {
    godId: typeof reg.godId === 'string' ? reg.godId : null,
    known: (id) => Object.prototype.hasOwnProperty.call(agents, id),
    isGod: (id) => agents[id]?.isGod === true,
    isArchived: (id) => agents[id]?.archived === true
  });
  if (!check.ok) return { ok: false, error: check.error };
  const receiptId = newReceiptId();
  const file = writeOutbox(opts.outboxDir, `unarchive-${check.request.agentId}`, { to: 'harness', act: UNARCHIVE_AGENT_ACT, receiptId, body: check.request });
  return { ok: true, queued: file, receiptId };
}

/** Boss-only: queue a `clear-pin` for the harness, which re-checks the sender and clears the pin through main. */
export function clearPin(opts: { hiveRoot: string; agentId: string; args: Record<string, unknown>; outboxDir: string }): { ok: boolean; error?: string; queued?: string; receiptId?: string } {
  const reg = (readJsonFile(path.join(opts.hiveRoot, 'registry.json')) ?? {}) as { godId?: string; agents?: Record<string, Record<string, unknown>> };
  const agents = reg.agents ?? {};
  const check = validateClearPinRequest(opts.agentId, opts.args, {
    godId: typeof reg.godId === 'string' ? reg.godId : null,
    known: (id) => Object.prototype.hasOwnProperty.call(agents, id),
    isGod: (id) => agents[id]?.isGod === true
  });
  if (!check.ok) return { ok: false, error: check.error };
  const receiptId = newReceiptId();
  const file = writeOutbox(opts.outboxDir, `clear-pin-${check.request.agentId}`, { to: 'harness', act: CLEAR_PIN_ACT, receiptId, body: check.request });
  return { ok: true, queued: file, receiptId };
}

export const floor = floorSummary;

export interface MergeOptions {
  repo: string;
  /** Omit for a branch with no worktree: it is fetched from the repo itself and no closeout runs. */
  worktree?: string;
  branch: string;
  target: string;
  /** Path globs the merge may touch; wins over the card's fence. */
  fence?: string[];
  /** Card whose `fence` is read from `<hiveRoot>/tasks.json` when no fence is passed. */
  cardId?: string;
  hiveRoot?: string;
  allowOutsideFence?: boolean;
  /** Card 2506: the jailed Boss cannot push; queue a push-branch message for Camp main instead. */
  brokerPush?: boolean;
  /** Post-merge closeout of the worker's scratch worktree; unset runs none. */
  closeout?: MergeCloseout;
  /** With cardId: where the typed merge link (task-patch mergesAppend) is written for the harness. */
  outboxDir?: string;
}

export interface MergeCloseout {
  enabled: boolean;
  /** The worker whose `<scratchRoot>/<workerId>/` must hold the tree; unset refuses. */
  workerId?: string;
  scratchRoot: string;
  tasks: readonly unknown[];
  liveAgentCwds: Array<{ id: string; cwd?: string }>;
}

export interface MergeResult {
  ok: boolean;
  offendingPaths?: string[];
  newHead?: string;
  mode?: 'fast-forward' | 'cherry-pick';
  error?: string;
  /** A failed push keeps the merge (ok true, push 'failed'); Camp files the ASK ME with pushError and never forces. */
  push?: 'pushed' | 'no-upstream' | 'failed' | 'queued';
  pushError?: string;
  /** Set when the push failed and the ASK ME could not be filed: why. */
  askError?: string;
  /** What the closeout did with the worktree; absent when none was asked for. */
  cleanup?: CleanupResult;
  /** The card the merge was recorded on (the named cardId, or the one that owns the branch). */
  card?: string;
  /** With no card recorded: why not. */
  cardNote?: string;
  /** Cherry-picked commits that were empty because the target already held the same change (skipped, not an error). */
  alreadyPresent?: string[];
}

function closeoutAfterMerge(opts: MergeOptions, head: string): Pick<MergeResult, 'cleanup'> {
  const c = opts.closeout;
  if (!c || !opts.worktree) return {};
  if (c.enabled && !c.workerId) return { cleanup: { removed: false, reason: 'no owning worker is known (pass cardId so its assignee owns the tree)' } };
  return { cleanup: cleanupMergedWorktree({
    repo: opts.repo, worktree: opts.worktree, branch: opts.branch, target: opts.target, head,
    workerId: c.workerId ?? '', scratchRoot: c.scratchRoot, enabled: c.enabled, tasks: c.tasks, agents: c.liveAgentCwds
  }) };
}

/** The closeout the Boss's merge tool runs: flag from CAMP_MERGE_CLEANUP (set by the app
 *  from config harnessMergeCleanup when it writes the Boss's mcp.json), owner from the
 *  card's assignee, ledger and agents from the hive files. */
export function mcpMergeCloseout(hiveRoot: string, cardId: string | undefined): MergeCloseout {
  const read = (f: string): unknown => { try { return JSON.parse(fs.readFileSync(path.join(hiveRoot, f), 'utf8')); } catch { return null; } };
  const ledger = read('tasks.json') as { tasks?: unknown[] } | null;
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  const card = cardId ? tasks.find((t) => (t as { id?: unknown })?.id === cardId) as { assignee?: unknown } | undefined : undefined;
  const reg = read('registry.json') as { agents?: Record<string, { cwd?: string }> } | null;
  return {
    enabled: process.env.CAMP_MERGE_CLEANUP === '1',
    workerId: typeof card?.assignee === 'string' && card.assignee ? card.assignee : undefined,
    scratchRoot: hiveScratchRoot(),
    tasks,
    liveAgentCwds: Object.entries(reg?.agents ?? {}).map(([id, a]) => ({ id, cwd: a?.cwd }))
  };
}

/** Glob to RegExp: `**` crosses directories, `*` and `?` stay inside one path segment. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function fenceFromCard(hiveRoot: string, cardId: string): string[] | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: Array<{ id?: string; fence?: unknown }> };
    const card = raw.tasks?.find((t) => t.id === cardId);
    return isFence(card?.fence) ? card.fence : undefined;
  } catch {
    return undefined;
  }
}

/** Changed paths (renames and copies count both names) that match no fence glob. */
function pathsOutsideFence(repo: string, target: string, fence: string[]): { paths: string[] } | { error: string } {
  const diff = spawnSync('git', ['-C', repo, 'diff', '--name-status', '-M', '-z', `refs/heads/${target}...FETCH_HEAD`], { encoding: 'utf8' });
  if (diff.status !== 0) return { error: `git diff for fence check failed: ${diff.stderr || diff.stdout}` };
  const fields = diff.stdout.split('\0');
  const changed: string[] = [];
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const take = /^[RC]/.test(fields[i]) ? 2 : 1;
    changed.push(...fields.slice(i + 1, i + 1 + take));
    i += take;
  }
  const globs = normalizeClaudeConfigFence(fence, repo).map((g) => globToRegExp(g.trim()));
  return { paths: [...new Set(changed)].filter((p) => !globs.some((g) => g.test(p))) };
}

/** Tasks from the hive ledger, or none when it is unreadable. */
function mergeLedgerTasks(hiveRoot: string): readonly unknown[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: unknown };
    return Array.isArray(raw.tasks) ? raw.tasks : [];
  } catch {
    return [];
  }
}

/** True when the card still waits on Lime: an open ask or a visual decision always does; a bare approvalRequired hold ends when the tokens approval lands. */
function approvalHeld(card: Record<string, unknown>): boolean {
  return needsLimeApproval({ ...card, approvalRequired: card.approvalRequired === true && !tokensHasApproval(card.tokens) });
}

/** The refusal for a card whose approval is pending: nothing merges until Lime answers or the hold is cleared. */
function approvalPendingRefusal(cardId: string, card: Record<string, unknown>): string {
  return `Cannot merge ${cardId}: ${approvalPendingReason(card)}`;
}

/** merge_preflight with a cardId: the pending-approval refusal, or null. */
function preflightApprovalHold(hiveRoot: string, cardId: string | undefined, repo = '', target = '', branch = ''): string | null {
  if (!cardId) return null;
  const card = liftStaleHold(mergeLedgerTasks(hiveRoot).find((t) => (t as { id?: unknown } | null)?.id === cardId) as Record<string, unknown> | undefined, repo, target, branch);
  if (!card || !approvalHeld(card)) return null;
  if (repo && target && branch && limeApprovalCovers(card, repo, target, `refs/heads/${branch.replace(/^refs\/heads\//, '')}`, branch)) return null;
  return approvalPendingRefusal(cardId, card) + approvalNewCommitsNote(card, repo, target, `refs/heads/${branch.replace(/^refs\/heads\//, '')}`);
}

/** The refusal for a PokeCamp card whose branch adds prompt text or declares net higher without Lime's approval; null when the merge may go on. */
function netHigherMergeHold(tasks: readonly unknown[], cardId: string, repo: string, targetRef: string, branch: string): string | null {
  const card = liftStaleHold(tasks.find((t) => (t as { id?: unknown } | null)?.id === cardId) as Record<string, unknown> | undefined, repo, targetRef, branch);
  // Lime's recorded approval covers the head she approved and any rebase of it (same patch ids), card 2157.
  if (card && limeApprovalCovers(card, repo, targetRef, 'FETCH_HEAD', branch)) return null;
  if (card && approvalHeld(card)) return approvalPendingRefusal(cardId, card) + approvalNewCommitsNote(card, repo, targetRef, 'FETCH_HEAD');
  if (!card || card.project !== 'PokeCamp' || netHigherApproved(card) || tokensHasApproval(card.tokens)) return null;
  const measured = promptTextDelta(repo, targetRef, branch.replace(/^refs\/heads\//, ''));
  const delta = measured ?? 0;
  // A head that cannot render cannot keep a net the harness derived from an earlier head (card 2200).
  const unmeasured = measured === undefined && harnessDerivedTokens(card.tokens);
  if (delta <= 0 && !unmeasured && !declaresNetHigher(card)) return null;
  const why = delta > 0 ? `its diff adds +${delta} characters of prompt or tool-description text`
    : unmeasured ? 'its prompts cannot be rendered at this head, so the harness-derived Token cost is unverified' : 'its Token cost says net: higher';
  return `Cannot merge ${cardId}: needs Lime's approval (ask_lime on_approve); ${why}, and the card carries no approval.`;
}

const escapeBranchForRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface MergeCardLike { id: string; branch?: unknown; resolvedBranch?: unknown; brief?: unknown; testsReady?: { branch?: unknown } | null }

/** The card a merge of `branch` belongs to when the caller named none (task-20261206005949-2007). Tiers, first hit wins:
 *  a card whose branch, resolvedBranch or testsReady branch is the branch; a card whose id ends the branch name
 *  (<worker>/<cardId>); a card whose brief names the branch as a whole word. One card records the merge; none, or two
 *  or more in the same tier, record nothing and the note says why. */
export function resolveMergeCard(tasks: readonly unknown[], branch: string): { cardId?: string; note: string } {
  const b = branch.replace(/^refs\/heads\//, '');
  const cards = tasks.filter((t): t is MergeCardLike => !!t && typeof t === 'object' && typeof (t as MergeCardLike).id === 'string');
  const briefNames = new RegExp(`(^|[^\\w./-])${escapeBranchForRegExp(b)}(?![\\w./-])`);
  const tiers: Array<{ name: string; hit: (c: MergeCardLike) => boolean }> = [
    { name: 'branch', hit: (c) => [c.branch, c.resolvedBranch, c.testsReady?.branch].some((x) => x === b) },
    { name: 'id', hit: (c) => b.endsWith(`/${c.id}`) },
    { name: 'brief', hit: (c) => typeof c.brief === 'string' && briefNames.test(c.brief) },
  ];
  for (const { name, hit } of tiers) {
    const ids = [...new Set(cards.filter(hit).map((c) => c.id))];
    if (ids.length === 1) return { cardId: ids[0], note: `merge linked to ${ids[0]} (its ${name} names ${b})` };
    if (ids.length > 1) return { note: `${ids.length} cards name ${b} (${ids.join(', ')}), so no merge was recorded on a card: pass cardId` };
  }
  return { note: `no card names ${b} (its branch, resolvedBranch, testsReady branch, card id or brief), so no merge was recorded on a card: pass cardId` };
}

/** Asks Camp main to push the target (bossPush.ts checks and pushes). A write failure reports as a failed push. */
function queueBrokerPush(outboxDir: string, repo: string, branch: string): { push: 'queued' | 'failed'; pushError?: string } {
  try {
    writeOutbox(outboxDir, BOSS_PUSH_ACT, { to: 'harness', act: BOSS_PUSH_ACT, receiptId: newReceiptId(), body: { repo, branch } });
    return { push: 'queued' };
  } catch (e) { return { push: 'failed', pushError: `could not queue the push for Camp: ${e instanceof Error ? e.message : String(e)}` }; }
}

export function mergeBranch(opts: MergeOptions): MergeResult {
  if (!opts.repo || !opts.branch || !opts.target) {
    return { ok: false, error: 'repo, branch, and target are required (worktree is optional).' };
  }

  // The merge is recorded on the card it names; without a cardId, on the card that owns the branch.
  const linked: { cardId?: string; note: string } = opts.cardId
    ? { cardId: opts.cardId, note: '' }
    : opts.hiveRoot ? resolveMergeCard(mergeLedgerTasks(opts.hiveRoot), opts.branch) : { note: 'no cardId and no hive ledger: pass cardId to record the merge on a card' };
  const linkCardId = linked.cardId;

  // 1. Check dirty paths in target repo
  const statusRes = spawnSync('git', ['-C', opts.repo, 'status', '--porcelain'], { encoding: 'utf8' });
  if (statusRes.status !== 0) {
    return { ok: false, error: `git status in ${opts.repo} failed: ${statusRes.stderr || statusRes.stdout}` };
  }
  const dirtyPaths = statusRes.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3).trim());

  // 2. Fetch from worktree
  // Full ref names: a bare name that also matches a tag or remote ref fetches the wrong commit.
  const branchRef = opts.branch.startsWith('refs/') ? opts.branch : `refs/heads/${opts.branch}`;
  const { ref: targetRef, branch: targetBranch } = resolveTargetRef(opts.target);
  const fetchRes = runThroughWorktreeRace(() => spawnSync('git', ['-C', opts.repo, 'fetch', opts.worktree || '.', branchRef], { encoding: 'utf8' }));
  if (fetchRes.status !== 0) {
    return { ok: false, error: `git fetch failed: ${fetchRes.stderr || fetchRes.stdout}` };
  }

  // 2b. A PokeCamp card needs Lime's approval before a net-higher change merges, whoever runs the merge (card 2074).
  const hold = linkCardId && opts.hiveRoot ? netHigherMergeHold(mergeLedgerTasks(opts.hiveRoot), linkCardId, opts.repo, targetRef, opts.branch) : null;
  if (hold) return { ok: false, error: hold };

  // 3. Check which paths are touched by incoming commits
  const logRes = spawnSync('git', ['-C', opts.repo, 'log', `${targetRef}..FETCH_HEAD`, '--name-only', '--format='], { encoding: 'utf8' });
  if (logRes.status === 0) {
    const touchedPaths = logRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const conflicting = touchedPaths.filter((p) => dirtyPaths.includes(p));
    if (conflicting.length > 0) {
      return { ok: false, error: `Cannot merge: incoming commits touch dirty files in target tree: ${conflicting.join(', ')}` };
    }
  }

  // 3b. Fence: refuse changes outside the allowed globs
  const fence = opts.fence ?? (opts.cardId && opts.hiveRoot ? fenceFromCard(opts.hiveRoot, opts.cardId) : undefined);
  if (fence && !opts.allowOutsideFence) {
    const outside = pathsOutsideFence(opts.repo, opts.target, fence);
    if ('error' in outside) return { ok: false, error: outside.error };
    if (outside.paths.length > 0) {
      return { ok: false, error: `Cannot merge: changed paths outside fence: ${outside.paths.join(', ')}`, offendingPaths: outside.paths };
    }
  }

  const tip = spawnSync('git', ['-C', opts.repo, 'rev-parse', 'FETCH_HEAD^{commit}'], { encoding: 'utf8' }).stdout.trim();
  const startRes = spawnSync('git', ['-C', opts.repo, 'rev-parse', '--verify', `${targetRef}^{commit}`], { encoding: 'utf8' });
  if (startRes.status !== 0) return { ok: false, error: `Target branch ${opts.target} not found: ${(startRes.stderr || startRes.stdout).trim()}` };
  const start = startRes.stdout.trim();

  const checkout = spawnSync('git', ['-C', opts.repo, 'switch', targetBranch], { encoding: 'utf8' });
  if (checkout.status !== 0) {
    return { ok: false, error: `git checkout ${opts.target} failed, nothing was merged: ${(checkout.stderr || checkout.stdout).trim()}` };
  }
  // From here on every failure goes through fail(), which puts the target back where it started.
  const fail = (why: string, extra: Partial<MergeResult> = {}): MergeResult => {
    const reset = spawnSync('git', ['-C', opts.repo, 'reset', '--keep', start], { encoding: 'utf8' });
    const restored = reset.status === 0
      ? `target ${opts.target} restored to ${start.slice(0, 12)}`
      : `target ${opts.target} could NOT be restored to ${start.slice(0, 12)} and is half-merged: ${(reset.stderr || reset.stdout).trim()}`;
    return { ok: false, error: `${why}; ${restored}`, ...extra };
  };
  const finish = (mode: 'fast-forward' | 'cherry-pick'): MergeResult => {
    const newHead = spawnSync('git', ['-C', opts.repo, 'rev-parse', `${targetRef}^{commit}`], { encoding: 'utf8' }).stdout.trim();
    const holdsTip = spawnSync('git', ['-C', opts.repo, 'merge-base', '--is-ancestor', tip, targetRef]).status === 0;
    // A fast-forward must leave the branch head under the target (a cherry-pick rewrites shas, so it cannot be checked this way).
    if (!tip || (mode === 'fast-forward' && !holdsTip)) return fail(`Merge reported success but ${targetRef} (${newHead.slice(0, 12)}) does not contain the branch head ${tip.slice(0, 12)}`);
    const pushed: { push: NonNullable<MergeResult['push']>; pushError?: string } = opts.brokerPush && opts.outboxDir
      ? queueBrokerPush(opts.outboxDir, opts.repo, opts.target)
      : pushTarget(opts.repo, opts.target);
    // Card 2232: a failed push keeps the merge (nothing is forced or rewound); Camp files the ASK ME and the result says so.
    let askError: string | undefined;
    if (pushed.push === 'failed' && linkCardId && opts.hiveRoot && opts.outboxDir) {
      const asked = askLime({ hiveRoot: opts.hiveRoot, agentId: 'harness', cardId: linkCardId, kind: 'decision', answers: ['Pushed', 'Leave local'], outboxDir: opts.outboxDir, questionMd: `**Camp merged ${tip.slice(0, 8)} into ${opts.target} but the push failed; was it pushed?**\n\nThe merge came from the merge tool (card ${linkCardId}) and sits local only.\n\nPush error:\n\n${(pushed.pushError ?? '').slice(0, 300)}\n\nNothing was forced. Answer "Pushed" once pushed, or "Leave local".` });
      if (!asked.ok) askError = asked.error;
    } else if (pushed.push === 'failed') {
      // No card, hive root or outbox to file the ASK ME through: say so, never a silent unpushed success.
      askError = `push failed and no ASK ME could be filed (missing ${[!linkCardId && 'card', !opts.hiveRoot && 'hiveRoot', !opts.outboxDir && 'outboxDir'].filter(Boolean).join(', ')}); ${opts.target} is local only`;
    }
    if (linkCardId && opts.outboxDir) {
      // The typed merge link: the harness folds it into the card's merges[] so the close can find the merge-review findings.
      try { writeOutbox(opts.outboxDir, `merge-link-${linkCardId}`, { to: 'harness', act: 'task-patch', body: mergeLinkPatch(linkCardId, { sha: tip, repo: opts.repo, target: opts.target }) }); } catch { /* the close then has no link and refuses nothing it cannot see */ }
    }
    if (linkCardId && opts.outboxDir && newHead && newHead !== tip) {
      // A cherry-pick lands a new sha: link it too, so the close finds the merge on the target.
      try { writeOutbox(opts.outboxDir, `merge-link-landed-${linkCardId}`, { to: 'harness', act: 'task-patch', body: mergeLinkPatch(linkCardId, { sha: newHead, repo: opts.repo, target: opts.target }) }); } catch { /* the source link above still stands */ }
    }
    return { ok: true, newHead, mode, ...pushed, ...(askError ? { askError } : {}), ...closeoutAfterMerge(opts, tip), ...(linkCardId ? { card: linkCardId } : { cardNote: linked.note }) };
  };

  // 4. Fast-forward when the target has not moved
  const ffCheck = spawnSync('git', ['-C', opts.repo, 'merge-base', '--is-ancestor', start, 'FETCH_HEAD']);
  if (ffCheck.status === 0) {
    const mergeRes = spawnSync('git', ['-C', opts.repo, 'merge', '--ff-only', 'FETCH_HEAD'], { encoding: 'utf8' });
    if (mergeRes.status !== 0) return fail(`Fast-forward merge failed: ${(mergeRes.stderr || mergeRes.stdout).trim()}`);
    return finish('fast-forward');
  }

  // 5. Target moved: cherry-pick commits onto target
  const revsRes = spawnSync('git', ['-C', opts.repo, 'log', '--reverse', '--format=%H', `${start}..FETCH_HEAD`], { encoding: 'utf8' });
  if (revsRes.status !== 0) return fail(`git log of incoming commits failed: ${(revsRes.stderr || revsRes.stdout).trim()}`);
  const commits = revsRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const alreadyPresent: string[] = [];
  for (const sha of commits) {
    const cpRes = spawnSync('git', ['-C', opts.repo, 'cherry-pick', sha], { encoding: 'utf8' });
    if (cpRes.status !== 0) {
      // Empty after the pick: the target already holds this change under another sha. Skip it and say so.
      const pending = spawnSync('git', ['-C', opts.repo, 'rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], { encoding: 'utf8' }).status === 0;
      const noStaged = spawnSync('git', ['-C', opts.repo, 'diff', '--cached', '--quiet'], { encoding: 'utf8' }).status === 0;
      const noUnmerged = spawnSync('git', ['-C', opts.repo, 'ls-files', '--unmerged'], { encoding: 'utf8' }).stdout.trim() === '';
      if (pending && noStaged && noUnmerged && spawnSync('git', ['-C', opts.repo, 'cherry-pick', '--skip'], { encoding: 'utf8' }).status === 0) {
        alreadyPresent.push(sha);
        continue;
      }
      spawnSync('git', ['-C', opts.repo, 'cherry-pick', '--abort'], { encoding: 'utf8' });
      return fail(`Cherry-pick failed on ${sha}: ${(cpRes.stderr || cpRes.stdout).trim()}`);
    }
  }
  const done = finish('cherry-pick');
  return done.ok && alreadyPresent.length ? { ...done, alreadyPresent } : done;
}

export const merge = mergeBranch;

export interface CampMcpContext {
  hiveRoot: string;
  agentId: string;
  outboxDir?: string;
  inboxDir?: string;
}

export interface McpToolResponse {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function reply(result: { ok: boolean; error?: string }): McpToolResponse {
  const text = JSON.stringify(result);
  return result.ok ? { content: [{ type: 'text', text }] } : { isError: true, content: [{ type: 'text', text: result.error ?? 'failed' }] };
}

/** merge_preflight's nodeSuiteFiles as given: an array of names (a lone name is wrapped), undefined when absent. A non-string
 *  entry stays in the list as its JSON, so the check names it as unknown instead of running the whole suite. */
function suiteFilesArg(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  return (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'string' ? x : JSON.stringify(x) ?? String(x)));
}

export function handleCampMcpCall(
  toolName: string,
  args: Record<string, unknown>,
  context: CampMcpContext
): McpToolResponse {
  const outboxDir = context.outboxDir ?? defaultOutbox(context.hiveRoot, context.agentId);
  try {
    switch (toolName) {
      case 'ask_lime':
      case 'ask_human':
        return reply(askLime({
          hiveRoot: context.hiveRoot,
          agentId: context.agentId,
          cardId: str(args.card_id) ?? '',
          kind: args.kind,
          answers: args.answers,
          secret: args.secret,
          label: args.label,
          questionMd: str(args.question_md) ?? '',
          images: Array.isArray(args.images) ? args.images.filter((i): i is string => typeof i === 'string') : undefined,
          videos: Array.isArray(args.videos) ? args.videos.filter((i): i is string => typeof i === 'string') : undefined,
          onApprove: args.on_approve === null ? undefined : args.on_approve,
          tokens: args.tokens,
          outboxDir
        }));
      case 'create_card': {
        const fields = Object.keys(CAMP_MCP_TOOLS.find((t) => t.name === 'create_card')?.inputSchema.properties ?? {});
        const unknown = Object.keys(args).filter((k) => !fields.includes(k));
        if (unknown.length) return reply({ ok: false, error: `create_card has no field ${unknown.join(', ')}; fields: ${fields.join(', ')}` });
        return reply(createCard({
          hiveRoot: context.hiveRoot,
          title: str(args.title) ?? '',
          description: str(args.description),
          project: str(args.project),
          priority: str(args.priority),
          assignee: str(args.assignee),
          assignment: args.assignment,
          preferredAssignee: args.preferredAssignee,
          difficulty: str(args.difficulty),
          kind: str(args.kind),
          kindReason: str(args.kindReason),
          id: str(args.id),
          fromProposal: str(args.fromProposal),
          related: args.related,
          supersededBy: args.supersededBy,
          fence: args.fence,
          needs: args.needs,
          steps: args.steps,
          tests: args.tests,
          lane: args.lane,
          approvalRequired: args.approvalRequired,
          bugFix: args.bugFix,
          status: str(args.status),
          questionMd: str(args.question_md),
          answers: args.answers,
          dependsOn: args.dependsOn as string[] | undefined,
          outboxDir
        }));
      }
      case 'patch_card': {
        const unknown = Object.keys(args).filter((k) => !BOSS_PATCH_FIELDS.includes(k) && k !== 'rework');
        if (unknown.length) return reply({ ok: false, error: `patch_card has no field ${unknown.join(', ')}; fields: ${BOSS_PATCH_FIELDS.join(', ')}` });
        const handled = new Set(['id', 'status', 'title', 'description', 'project', 'priority', 'assignee', 'difficulty', 'kind', 'kindReason', 'notes', 'notesAppend', 'brief', 'briefAppend', 'result', 'merge', 'humanQAAppend', 'dependsOn', 'backloggedAt', 'fence', 'needs', 'steps', 'related', 'supersededBy']);
        const passthrough = Object.fromEntries(Object.entries(args).filter(([k]) => !handled.has(k)));
        return reply(patchCard({
          passthrough,
          hiveRoot: context.hiveRoot,
          agentId: context.agentId,
          id: str(args.id) ?? '',
          related: args.related,
          supersededBy: args.supersededBy,
          status: str(args.status),
          title: str(args.title),
          description: str(args.description),
          project: str(args.project),
          priority: str(args.priority),
          assignee: args.assignee === null ? null : str(args.assignee),
          difficulty: str(args.difficulty),
          kind: str(args.kind),
          kindReason: str(args.kindReason),
          notes: str(args.notes),
          notesAppend: str(args.notesAppend),
          brief: str(args.brief),
          briefAppend: str(args.briefAppend),
          result: str(args.result),
          merge: args.merge,
          humanQAAppend: typeof args.humanQAAppend === 'object' && args.humanQAAppend !== null ? args.humanQAAppend as Record<string, unknown> : undefined,
          dependsOn: Array.isArray(args.dependsOn) ? args.dependsOn.filter((d): d is string => typeof d === 'string') : undefined,
          ...('backloggedAt' in args ? { backloggedAt: args.backloggedAt === null ? null : str(args.backloggedAt) } : {}),
          fence: args.fence,
          needs: args.needs,
          steps: args.steps,
          outboxDir
        }));
      }
      case 'dispatch':
        return reply(dispatchTask({
          hiveRoot: context.hiveRoot,
          card: (typeof args.card === 'object' && args.card !== null ? args.card : str(args.card) ?? '') as DispatchOptions['card'],
          assignee: str(args.assignee) ?? '',
          contract: (typeof args.contract === 'object' && args.contract !== null ? args.contract : str(args.contract) ?? '') as DispatchOptions['contract'],
          project: str(args.project),
          outboxDir
        }));
      case 'send':
        return reply(sendMsg({
          to: str(args.to) ?? '',
          act: str(args.act) ?? '',
          subject: str(args.subject) ?? '',
          body: str(args.body) ?? '',
          in_reply_to: str(args.in_reply_to),
          rework: str(args.rework),
          escalate: args.escalate,
          hiveRoot: context.hiveRoot,
          agentId: context.agentId,
          outboxDir,
          inboxDir: context.inboxDir
        }));
      case 'floor':
        return reply(floorSummary({ hiveRoot: context.hiveRoot }));
      case 'merge': {
        const finish = beginCampActivity(context.hiveRoot, 'merge', context.agentId);
        try {
          if (campActivityInProgress(context.hiveRoot, 'restart')) return reply({ ok: false, error: 'Camp is preparing to restart.' });
          return reply(mergeBranch({
            repo: str(args.repo) ?? '',
            worktree: str(args.worktree),
            branch: str(args.branch) ?? '',
            target: str(args.target) ?? '',
            fence: isFence(args.fence) ? args.fence : undefined,
            cardId: str(args.cardId),
            hiveRoot: context.hiveRoot,
            allowOutsideFence: args.allowOutsideFence === true,
            brokerPush: true,
            closeout: mcpMergeCloseout(context.hiveRoot, str(args.cardId) ?? resolveMergeCard(mergeLedgerTasks(context.hiveRoot), str(args.branch) ?? '').cardId),
            outboxDir
          }));
        } finally { finish(); }
      }
      case 'restart_camp': {
        const boss = readJsonFile(path.join(context.hiveRoot, 'registry.json'))?.godId;
        const check = validateCampRestart(context.agentId, typeof boss === 'string' ? boss : null, args);
        if (!check.ok) return reply(check);
        const receiptId = newReceiptId();
        const queued = writeOutbox(outboxDir, RESTART_CAMP_ACT, { to: 'harness', act: RESTART_CAMP_ACT, receiptId, body: check.request });
        const result = { ok: true, queued, receiptId };
        return reply(result);
      }
      case 'push_branch': {
        const boss = readJsonFile(path.join(context.hiveRoot, 'registry.json'))?.godId;
        const check = validateBossPush(context.agentId, typeof boss === 'string' ? boss : null, args);
        if (!check.ok) return reply(check);
        const receiptId = newReceiptId();
        const queued = writeOutbox(outboxDir, BOSS_PUSH_ACT, { to: 'harness', act: BOSS_PUSH_ACT, receiptId, body: check.request });
        return reply({ ok: true, queued, receiptId } as { ok: boolean });
      }
      case 'restart_agent':
        return reply(restartAgent({ hiveRoot: context.hiveRoot, agentId: context.agentId, args, outboxDir }));
      case 'interrupt_agent':
        return reply(interruptAgent({ hiveRoot: context.hiveRoot, agentId: context.agentId, args, outboxDir }));
      case 'archive_agent':
        return reply(archiveAgent({ hiveRoot: context.hiveRoot, agentId: context.agentId, args, outboxDir }));
      case 'unarchive_agent':
        return reply(unarchiveAgent({ hiveRoot: context.hiveRoot, agentId: context.agentId, args, outboxDir }));
      case 'clear_pin':
        return reply(clearPin({ hiveRoot: context.hiveRoot, agentId: context.agentId, args, outboxDir }));
      case 'capture_page': {
        const check = validateCapturePageRequest(args);
        if (!check.ok) return reply({ ok: false, error: check.error });
        const receiptId = newReceiptId();
        const queued = writeOutbox(outboxDir, `${CAPTURE_PAGE_ACT}-${check.request.view}-${check.request.route}`, { to: 'harness', act: CAPTURE_PAGE_ACT, receiptId, body: check.request });
        const result = { ok: true, queued, receiptId, request: check.request };
        return reply(result);
      }
      case 'run_credits_card': {
        const check = validateCreditsCardRunRequest(args);
        if (!check.ok) return reply({ ok: false, error: check.error });
        const safeId = check.request.cardId.replace(/[^A-Za-z0-9._-]/g, '_');
        const receiptId = newReceiptId();
        const queued = writeOutbox(outboxDir, `${RUN_CREDITS_CARD_ACT}-${safeId}`, {
          to: 'harness',
          act: RUN_CREDITS_CARD_ACT,
          receiptId,
          body: check.request
        });
        const result = { ok: true, queued, receiptId, request: check.request };
        return reply(result);
      }
      case 'unity_hold':
        return reply(setUnityHold({ hiveRoot: context.hiveRoot, agentId: context.agentId, args }));
      case 'set_focus':
        return reply(setFocus({ hiveRoot: context.hiveRoot, agentId: context.agentId, args }));
      case 'answer_ask': {
        const r = writeAskAnswer(context.hiveRoot, { cardId: args.card_id, answer: args.answer }, context.agentId, new Date(), BOSS_CHAT_VIA);
        return r.ok
          ? { content: [{ type: 'text', text: `Answer queued for card ${r.cardId}. Question answered: ${r.question}\nCamp records it on the card and routes it to the assignee within seconds.` }] }
          : reply(r);
      }
      case 'who': {
        const r = whoLookup({ hiveRoot: context.hiveRoot, agent: str(args.agent) ?? '' });
        return r.ok ? { content: [{ type: 'text', text: r.line ?? '' }] } : reply(r);
      }
      case 'merge_preflight': {
        const held = preflightApprovalHold(context.hiveRoot, str(args.cardId), str(args.repo), str(args.target), str(args.branch));
        if (held) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: held }) }] };
        const r = mergePreflight({
          repo: str(args.repo) ?? '',
          worktree: str(args.worktree),
          branch: str(args.branch) ?? '',
          target: str(args.target) ?? '',
          testCommand: str(args.testCommand),
          skipTests: args.skipTests === true,
          testTimeoutSec: typeof args.testTimeoutSec === 'number' ? args.testTimeoutSec : undefined,
          nodeSuite: args.nodeSuite === true,
          onSuiteFlake: suiteFlakeLogger(context.hiveRoot, args),
          nodeSuiteFiles: suiteFilesArg(args.nodeSuiteFiles)
        });
        // A fail verdict is an answer, not a tool error, so the checks always come back.
        return { ...(r.error ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(r) }] };
      }
      default:
        return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${toolName}` }] };
    }
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] };
  }
}


/** A failing test file the preflight rerun excused goes to log.jsonl as a suite-flake row, so a flake that
 *  let a merge through stays countable. A write failure never fails the preflight. */
export function suiteFlakeLogger(hiveRoot: string, args: Record<string, unknown>): (flake: { file: string; test: string }) => void {
  const where = { repo: str(args.repo) ?? '', branch: str(args.branch) ?? '', target: str(args.target) ?? '', cardId: str(args.cardId) };
  return (flake) => {
    if (!hiveRoot) return;
    try { fs.appendFileSync(path.join(hiveRoot, 'log.jsonl'), JSON.stringify({ ts: Date.now(), kind: 'suite-flake', ...where, ...flake }) + '\n'); } catch { /* logging only */ }
  };
}

const EDIT_WAIT_MS = 15_000;
// An MCP client gives up on a tool call after about 60 s by default, so the restart wait plus the
// grace window stays under it: the caller gets our answer, not a client timeout. capture_page waits
// longer (CAPTURE_WAIT_MS, derived from its stage budgets) so a slow capture still returns its PNG;
// its call relies on the client allowing that long (Codex's tool_timeout_sec is 120 s, see hive.ts).
const RESTART_WAIT_MS = 45_000;
const GRACE_MS = 5_000;
const STALE_RECEIPT_MS = 3_600_000;
const AWAITED_TOOLS = new Set(['create_card', 'patch_card', 'send', 'restart_agent', 'interrupt_agent', 'archive_agent', 'unarchive_agent', 'clear_pin', 'run_credits_card', 'restart_camp', 'capture_page']);

function textResult(ok: boolean, value: Record<string, unknown>): McpToolResponse {
  return { ...(ok ? {} : { isError: true }), content: [{ type: 'text', text: JSON.stringify(value) }] };
}

/** A tool call that rejects still answers the JSON-RPC request. */
export function settleToolCall(call: Promise<McpToolResponse>): Promise<McpToolResponse> {
  return call.catch((e: unknown) => textResult(false, { ok: false, reason: `camp tool failed: ${e instanceof Error ? e.message : String(e)}` }));
}

function sweepStaleReceipts(dir: string): void {
  try {
    const cutoff = Date.now() - STALE_RECEIPT_MS;
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* raced or gone */ }
    }
  } catch { /* no receipts dir yet */ }
}

function readReceipt(receiptPath: string): Record<string, unknown> | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    try { fs.unlinkSync(receiptPath); } catch { /* best effort */ }
    return r;
  } catch { return undefined; }
}

/**
 * handleCampMcpCall, but the tools that write a harness edit (create_card, patch_card, send with
 * rework, restart_agent, interrupt_agent, archive_agent, clear_pin) return only after the harness has applied or
 * refused it. Applied: the real card id and applied fields. Refused: ok:false with the reason and
 * the full refused payload. No answer in time: ok:false "not applied"; a queued file still there is
 * withdrawn so a late apply cannot race a resend. If the harness already took the file, one grace
 * window re-reads the receipt before reporting "not applied (unconfirmed)".
 */
export async function handleCampMcpCallAwaited(
  toolName: string,
  args: Record<string, unknown>,
  context: CampMcpContext,
  opts: { timeoutMs?: number; pollMs?: number; graceMs?: number } = {}
): Promise<McpToolResponse> {
  if (toolName === 'merge_preflight') {
    const held = preflightApprovalHold(context.hiveRoot, str(args.cardId), str(args.repo), str(args.target), str(args.branch));
    if (held) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: held }) }] };
    const r = await mergePreflightAsync({
      repo: str(args.repo) ?? '',
      worktree: str(args.worktree),
      branch: str(args.branch) ?? '',
      target: str(args.target) ?? '',
      testCommand: str(args.testCommand),
      skipTests: args.skipTests === true,
      testTimeoutSec: typeof args.testTimeoutSec === 'number' ? args.testTimeoutSec : undefined,
      nodeSuite: args.nodeSuite === true,
      nodeSuiteFiles: suiteFilesArg(args.nodeSuiteFiles),
      hiveRoot: context.hiveRoot,
      onSuiteFlake: suiteFlakeLogger(context.hiveRoot, args)
    });
    return { ...(r.error ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(r) }] };
  }
  const queued = handleCampMcpCall(toolName, args, context);
  if (!AWAITED_TOOLS.has(toolName) || queued.isError) return queued;
  return awaitQueuedEdit(toolName, queued, args, opts);
}

/** Wait for the harness receipt of an edit a tool queued in its outbox (see handleCampMcpCallAwaited). `queued` is the tool's JSON answer: it names the outbox file and the receipt id. */
export async function awaitQueuedEdit(
  toolName: string,
  queued: McpToolResponse,
  args: Record<string, unknown>,
  opts: { timeoutMs?: number; pollMs?: number; graceMs?: number } = {}
): Promise<McpToolResponse> {
  let result: { cardId?: string; createPayload?: Record<string, unknown>; patchPayload?: Record<string, unknown>; payload?: Record<string, unknown>; outboxPath?: string; queued?: string; receiptId?: string };
  try { result = JSON.parse(queued.content[0].text); } catch { return queued; }
  const payload = (result.createPayload ?? result.patchPayload ?? result.payload) as Record<string, unknown> | undefined;
  const receiptId = typeof result.receiptId === 'string' ? result.receiptId : payload?.receiptId;
  const file = result.outboxPath ?? result.queued;
  if (typeof receiptId !== 'string' || !file) return queued;
  const receiptDir = path.join(path.dirname(file), '.receipts');
  sweepStaleReceipts(receiptDir);
  const receiptPath = path.join(receiptDir, `${receiptId}.json`);
  const sent = payload?.body ?? payload ?? args;
  const refused = (reason: string, extra: Record<string, unknown> = {}) =>
    textResult(false, { ok: false, reason, tool: toolName, payload: sent, ...extra });
  const finish = (r: Record<string, unknown>): McpToolResponse => r.outcome === 'applied'
    ? textResult(true, { ok: true, cardId: r.id ?? result.cardId, applied: r.card ?? r.applied ?? {}, ...(r.note ? { note: r.note } : {}) })
    : refused(String(r.reason ?? 'the harness refused the edit'), { payload: r.payload ?? sent });
  const pollMs = opts.pollMs ?? 25;
  const wait = async (ms: number): Promise<Record<string, unknown> | undefined> => {
    const end = Date.now() + ms;
    for (;;) {
      const r = readReceipt(receiptPath);
      if (r) return r;
      if (Date.now() >= end) return undefined;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  };
  const waitBudgetMs = toolName === 'capture_page' ? CAPTURE_WAIT_MS
    : toolName === 'restart_agent' || toolName === 'interrupt_agent' || toolName === 'restart_camp' ? RESTART_WAIT_MS
    : EDIT_WAIT_MS;
  const first = await wait(opts.timeoutMs ?? waitBudgetMs);
  if (first) return finish(first);
  let removed = false;
  try { fs.unlinkSync(file); removed = true; } catch { /* already consumed */ }
  const last = removed ? readReceipt(receiptPath) : await wait(opts.graceMs ?? GRACE_MS);
  if (last) return finish(last);
  return removed
    ? refused('not applied: the harness did not answer in time and the queued edit was withdrawn; resend it')
    : refused('not applied (unconfirmed): the harness took the edit but did not answer in time; read the card before resending');
}
