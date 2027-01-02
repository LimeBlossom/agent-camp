/**
 * Camp MCP tools for card workers (card 2480): finish_card, patch_my_card, inform.
 * They replace the hand-written end-of-card ritual (commit, brief, done, ack) and the
 * hand-written outbox JSON, and refuse a malformed field with the reason before any
 * outbox file is written. Workers never set a card done: finish_card sends the done to the Boss.
 */

import { sessionFolderGone } from './sessionFolder';
import * as fs from 'node:fs';
import { FINISH_CARD_CLAIM } from './finishCardClaim';
import { INTEGRATION_BRANCH, targetBranch } from './harnessFfMerge';
import { branchExists, branchIntegratedIn, defaultGit, isAnotherWorkersBranch, landableBranch, mergeRoster, typedMergeBranch, type RosterEntry } from './harnessFfMergeRepo';
import { OWED_QUESTION_SHAPE, parseOwedQuestion } from '../shared/owedQuestion';
import { MERGE_KIND_PROJECT, type MergeKind } from './workspacePaths';
import { stripAiCoAuthor } from './mergePreflight';
import { mentionsCardId } from './doneCard';
import * as path from 'node:path';
import { spawnSync } from './childProcess';
import { TESTS_READY_EVIDENCE_MAX_CHARS, TOKENS_SHAPE, tokensError } from '../shared/closeFields';
import { WORKER_WAIT_FORMS, workerWaitShapeError } from '../shared/waitingOn';
import { heldPieceHint, mayPatchHeldPiece, type HeldPieceRecord } from '../shared/heldPiece';
import { branchCarries, cardText, cloneFolder, namedCardBranches } from './cardClone';
import { cardBase } from './cardRange';
import { isReviewerRole, reviewReportError } from '../shared/reviewReport';
import { cardSteps } from '../shared/cardSteps';
import { ownParkedCard } from '../shared/settleHandoff';
import { FRICTION_ACT } from './friction';
import { judgeableFindingIds, reviewVerdictsRequest } from './reviewVerdicts';
import { VAULT_PASS_ACT, vaultPassRequest } from './vaultPass';
import { VISUAL_VERDICT_ACT, isVisualReviewerRole, visualVerdictRequest } from './visualVerdict';
import { keeperOf } from './vaultKeeper';
import { projectEntry } from './projects';
import { confirmsReleasedHold } from './ruleCheck';
import { swapScreenshots } from './screenshotSwap';
import { shellQuote } from './unityAssetMounts';
import { declaresRepoWork, noRepoCard } from './noRepoCard';
import { cardRepoWork, dirtyPaths, gitDirOf, TRUNK_REFS, type CardRepoWork } from './cardRepoWork';
import { claudeChangeShapeError, type ClaudeChangeArg } from './claudeProposal';
import { claudeConfigDir, isClaudeConfigFence } from './claudeConfigFence';
import { changedSinceStart, type StartState } from './readOnlyCheckouts';
import { awaitQueuedEdit, sendMsg, type McpToolDefinition, type McpToolResponse } from './campTools';
import { campToolCall, campToolEngine, type CampToolEngine, type CampToolName } from '../shared/campToolCall';

export { campToolCall, type CampToolName } from '../shared/campToolCall';

/** A tool a worker session lists: its name is one campToolCall can spell. */
type WorkerToolDefinition = McpToolDefinition & { name: CampToolName };

/** The one address a worker's done goes to. */
const BOSS_ADDRESS = 'boss';
const SUBJECT_MAX_CHARS = 100;
const COMMIT_TITLE_MAX_CHARS = 70;
const GIT_TIMEOUT_MS = 60_000;

export const WORKER_PATCH_FIELDS = ['id', 'status', 'notesAppend', 'brief', 'briefAppend', 'result', 'escalate', 'stepDone', 'tokens', 'waitingOn', 'symptomCheck', 'cannotReproduce', 'ruleCheck'] as const;
/** A worker only ever moves its own card to doing (CLOSE_CLAIM in taskPatchGates.ts). */
const WORKER_STATUSES = ['doing'];

export const WORKER_MCP_TOOLS: WorkerToolDefinition[] = [
  {
    name: 'finish_card',
    description: `Finish your card in one call: ${FINISH_CARD_CLAIM}. Already staged files are committed too. Refuses, writing nothing, on dirty files outside paths and the staged set, or an empty brief or summary. Never pushes: Camp merges and pushes. tokens (Token cost) ride on the done when your diff adds or removes session starts, wakes, mails or nudges.`,
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Your card id' },
        brief: { type: 'string', description: 'Handoff brief: what was done, where, how it was checked' },
        summary: { type: 'string', description: 'One-line outcome: the done subject and default commit message' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Repo-relative files to stage and commit; omit when everything is already staged or committed' },
        claudeChange: { type: 'object', description: 'A ~/.claude change: {dir: your own clone of it in your scratch folder, base: the full SHA you cloned, paths: files relative to ~/.claude, [] to withdraw}. Leave it out on a card fenced to ~/.claude: Camp sends every change in your copy, or only paths when given. After the review Lime approves it and Camp applies it (files in claudeWritableDirs need only the review)' },
        commitMessage: { type: 'string', description: `Commit message: a title of at most ${COMMIT_TITLE_MAX_CHARS} characters, a blank line, then 5-7 one-line bullets (default: summary)` },
        uncovered: { type: 'array', description: 'Tests-only handoff: one entry per original step the tests do not cover ([] when every step has a test)', items: { type: 'object', properties: { step: { type: 'number' }, why: { type: 'string' } }, required: ['step', 'why'] } },
        testsHead: { type: 'string', description: 'Tests-only handoff, sent with uncovered: the commit that holds your failing tests, when the fix is already committed on top. The base check runs there. Default: the newest commit whose whole diff from the base touches only test/ paths, else your worktree head.' },
        nothingToImplement: { type: 'boolean', description: 'With uncovered: true if nothing is left to implement.' },
        evidence: { type: 'string', description: `Tests-only handoff, sent with uncovered: the pasted run of these tests against the old code (failing, or hung and killed), or with your fix reverted, as text; at most ${TESTS_READY_EVIDENCE_MAX_CHARS} characters. Needed when the diff changes only test files and the tests pass on the merge base.` },
        tokens: { type: 'object', description: TOKENS_SHAPE, properties: { net: { type: 'string', enum: ['lower', 'same', 'higher'] }, adds: { type: 'string' }, removes: { type: 'string' }, payer: { type: 'string' }, reason: { type: 'string' } }, required: ['net', 'adds', 'removes', 'payer', 'reason'] },
        testsRun: { type: 'string', description: 'What you ran and the result, verbatim counts' },
        owedQuestion: { type: 'object', description: 'The work ends in a question for Lime: {question, options: [labels]}. The card stays open until he is asked', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } } },
        ack: { type: 'array', items: { type: 'string' }, description: 'Extra inbox message ids to file (messages naming the card are filed anyway)' }
      },
      required: ['cardId', 'brief', 'summary']
    }
  },
  {
    name: 'patch_my_card',
    description: 'Patch your own card: status doing, notesAppend, brief, briefAppend, result, escalate {reason}, stepDone {step, summary}, tokens (Token cost, before your done on a PokeCamp card), waitingOn (park the card, or null with a notesAppend to lift). Returns after the harness applied or refused it. Never sets done: Camp closes the card after your done.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Your card id' },
        status: { type: 'string', enum: WORKER_STATUSES },
        notesAppend: { type: 'string', description: 'One note line' },
        brief: { type: 'string', description: 'Handoff brief' },
        briefAppend: { type: 'string', description: 'Append a brief line' },
        result: { type: 'string', description: 'Outcome summary' },
        symptomCheck: { type: 'object', description: 'Fix card proof: {command, parentSha, branchSha, parentOutput, branchOutput (verbatim), branchExit, symptom + fixed, or metric {name, parent, branch, better}}' },
        cannotReproduce: { type: 'object', description: 'Fix card: the symptom does not show on the parent', properties: { reason: { type: 'string' } }, required: ['reason'] },
        ruleCheck: { type: 'array', items: { type: 'string' } },
        escalate: { type: 'object', description: 'Your model cannot handle the card: the next fresh session starts one tier up', properties: { reason: { type: 'string' } }, required: ['reason'] },
        stepDone: { type: 'object', description: 'Finish a step that is neither the tests step nor the last', properties: { step: { type: 'number' }, summary: { type: 'string' } }, required: ['step', 'summary'] },
        tokens: { type: 'object', description: TOKENS_SHAPE, properties: { net: { type: 'string', enum: ['lower', 'same', 'higher'] }, adds: { type: 'string' }, removes: { type: 'string' }, payer: { type: 'string' }, reason: { type: 'string' } }, required: ['net', 'adds', 'removes', 'payer', 'reason'] },
        waitingOn: { type: ['object', 'string', 'null'], description: `Park the card until something outside you happens: ${WORKER_WAIT_FORMS}; "unity" while a Unity run of yours is in flight; null lifts a park (needs notesAppend)` }
      },
      required: ['id']
    }
  },
  {
    name: 'inform',
    description: 'Send a status message (act inform) to the Boss or another agent. Information only: work reaches an agent as a card, never as a message.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'boss or an agent id' },
        subject: { type: 'string' },
        body: { type: 'string' }
      },
      required: ['to', 'subject', 'body']
    }
  },
  {
    name: 'report_friction',
    description: 'Record friction the harness cannot see (an instruction that contradicts a gate, a misleading tool) in the shared friction ledger; the Boss sees a pattern once it recurs. Refusals the harness sends you are recorded already: do not report them.',
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', description: 'The card you hit it on' },
        what: { type: 'string', description: 'What got in the way, one line' },
        expected: { type: 'string', description: 'What you expected instead' }
      },
      required: ['card', 'what', 'expected']
    }
  },
  {
    name: 'swap_screenshots',
    description: 'Swap your card\'s ASK images for new shots (old kept as .prev-*)',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string' },
        images: { type: 'array', items: { type: 'string' } }
      },
      required: ['card_id', 'images']
    }
  }
];

/** Card 3989: the reviewer's own route to a merge-review verdict. The score script lives in the Camp repo, which a reviewer's
 *  jail and cwd do not reach, so this tool queues the same review-verdicts message the script does. Offered to reviewers only. */
export const REVIEWER_MCP_TOOLS: WorkerToolDefinition[] = [
  {
    name: 'review_verdict',
    description: 'Set the verdict of one merge-review finding: finding "<sha>#<n>", verdict real|false|fixed|unjudged. A real one needs missed:true, or card (its follow-up card id) with outOfScope (why the finding lies outside the card scope). Returns once the harness recorded it or refused it.',
    inputSchema: {
      type: 'object',
      properties: {
        finding: { type: 'string', description: 'Finding id, "<sha>#<n>"' },
        verdict: { type: 'string', enum: ['real', 'false', 'fixed', 'unjudged'] },
        card: { type: 'string', description: 'Follow-up card id that fixes a real finding' },
        outOfScope: { type: 'string', description: "Why a real finding lies outside the card's scope; required with card" },
        missed: { type: 'boolean', description: 'A real finding the reviewer of record did not catch' }
      },
      required: ['finding', 'verdict']
    }
  }
];

/** The vault keeper's verdict on a closed card the harness handed it (vaultPass.ts). Offered to the agent vault-inbox/KEEPER names. */
export const KEEPER_MCP_TOOLS: WorkerToolDefinition[] = [
  {
    name: 'vault_pass',
    description: 'Record your verdict on a closed card the harness sent you for its vault pass. Returns once the harness recorded it or refused it; the next waiting card is sent after that.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The card id from the vault pass mail' },
        verdict: { type: 'string', description: 'One line: "written <note> <commit sha>", "known <where the vault already has it>" or "cut <why nothing here belongs in the vault>"' }
      },
      required: ['id', 'verdict']
    }
  }
];

/** The visual reviewer's harness-owned verdict on a card's still (visualVerdict.ts). Offered to visual reviewers only. */
export const VISUAL_REVIEWER_MCP_TOOLS: WorkerToolDefinition[] = [
  {
    name: 'visual_verdict',
    description: 'Record your visual PASS or FAIL on a card at its current branch head against an exact still image. The harness hashes the image, checks it postdates the last commit that changed a drawn file, and stores the verdict on the card. For art that depicts a thing, the harness itself asks fresh blind viewers what blindImagePath shows (up to 40 s): too few naming it records a FAIL, and the same image is never asked again. Judge the whole picture afresh on every re-gate, not only the last fix list.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The card id' },
        verdict: { type: 'string', enum: ['PASS', 'FAIL'], description: 'PASS or FAIL' },
        head: { type: 'string', description: 'Git commit SHA of the branch head being judged' },
        imagePath: { type: 'string', description: 'Absolute path to the full still image you judged' },
        question: { type: 'string', description: 'What visual check or question you judged' },
        depicts: { type: 'string', description: 'Accepted names of the thing the art shows ("crowbar|pry bar"), or "none: <what it shows>" for effects and layout' },
        blindImagePath: { type: 'string', description: 'PASS on a thing: that thing alone at the size the player sees, with no title or labels; imagePath and this are both PNG' },
        referenceImagePath: { type: 'string', description: 'On a thing: a photo of the real thing, or the approved concept for an invented creature' },
        comparison: { type: 'string', description: 'On a thing: shape and construction as a whole, side by side with the reference. A FAIL says what looks wrong and compared with what; leave pixel measurements to the artist' }
      },
      required: ['id', 'verdict', 'head', 'imagePath', 'question', 'depicts']
    }
  }
];

/** Card 522: the typed review is listed on finish_card to reviewers only, so workers do not pay for it. */
const REVIEW_FIELD = { type: 'object', description: 'Reviewers only, required on a review card: your typed review {card, head, verdict: accept | send_back, fixes, escalate, coverage, tokens, leftovers, reviewVerdicts, optional needs_boss}; it rides on the done and closes the review card. The review card text gives the exact shape. No commit or brief patch happens for a review card.' };

/** The tools a worker session lists: the shared worker tools, plus review_verdict when the agent's registry role is Code Reviewer, vault_pass for the vault keeper, and visual_verdict for visual reviewers. */
export function workerToolsFor(hiveRoot: string, agentId: string): McpToolDefinition[] {
  const reviewer = isReviewer(hiveRoot, agentId);
  const visualReviewer = isVisualReviewer(hiveRoot, agentId);
  const own = [
    ...(reviewer ? REVIEWER_MCP_TOOLS : []),
    ...(keeperOf(hiveRoot) === agentId ? KEEPER_MCP_TOOLS : []),
    ...(visualReviewer ? VISUAL_REVIEWER_MCP_TOOLS : [])
  ];
  if (!reviewer) return own.length ? [...WORKER_MCP_TOOLS, ...own] : WORKER_MCP_TOOLS;
  const base = WORKER_MCP_TOOLS.map((tool) => {
    if (tool.name !== 'finish_card') return tool;
    const schema = tool.inputSchema as { properties: Record<string, unknown> };
    return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties, review: REVIEW_FIELD } } };
  }) as McpToolDefinition[];
  return [...base, ...own];
}

function isReviewer(hiveRoot: string, agentId: string): boolean {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'registry.json'), 'utf8')) as { agents?: Record<string, { role?: unknown }> };
    return isReviewerRole(reg.agents?.[agentId]?.role);
  } catch { return false; }
}

function isVisualReviewer(hiveRoot: string, agentId: string): boolean {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'registry.json'), 'utf8')) as { agents?: Record<string, { role?: unknown }> };
    return isVisualReviewerRole(reg.agents?.[agentId]?.role);
  } catch { return false; }
}

export interface WorkerToolContext {
  hiveRoot: string;
  agentId: string;
  /** The worker's worktree: the directory finish_card commits in. */
  cwd: string;
  outboxDir?: string;
  inboxDir?: string;
}

export interface WorkerToolOpts { timeoutMs?: number; pollMs?: number; graceMs?: number }

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const asResponse = (ok: boolean, text: string): McpToolResponse => ({ ...(ok ? {} : { isError: true }), content: [{ type: 'text', text }] });
const refuse = (reason: string): McpToolResponse => asResponse(false, reason);

/** The calling worker's engine; an unreadable registry reads as Claude. */
function engineOf(ctx: WorkerToolContext): CampToolEngine {
  let provider: unknown;
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ctx.hiveRoot, 'registry.json'), 'utf8')) as { agents?: Record<string, { provider?: unknown }> };
    provider = reg.agents?.[ctx.agentId]?.provider;
  } catch { /* the default spelling */ }
  return campToolEngine(typeof provider === 'string' ? provider : undefined);
}

const toolFor = (ctx: WorkerToolContext, name: CampToolName): string => campToolCall(name, engineOf(ctx));

interface CardRow { hotFile?: { file?: string; start?: StartState }; brief?: unknown; notes?: unknown; result?: unknown; reviewOf?: { card?: string; head?: string }; owedVerdictsFor?: string[]; id?: string; assignee?: string; status?: string; branch?: string; resolvedBranch?: string; project?: string; kind?: string; steps?: unknown; tests?: unknown; testsReady?: { branch?: string; worktree?: string } }

function readCard(hiveRoot: string, id: string): { card?: CardRow; error?: string } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: CardRow[] };
    const card = (raw.tasks ?? []).find((t) => t && t.id === id);
    return card ? { card } : { error: `no card ${id}` };
  } catch { return { error: 'cannot read tasks.json; try again' }; }
}

/** Every card on the ledger; empty when tasks.json cannot be read. */
function readCards(hiveRoot: string): CardRow[] {
  try { return (JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: CardRow[] }).tasks ?? []; } catch { return []; }
}

/** Why this card is not the worker's own, or undefined. */
function ownCardError(ctx: WorkerToolContext, id: string, parkedToo = false): string | undefined {
  const { card, error } = readCard(ctx.hiveRoot, id);
  if (!card) return error;
  if (parkedToo && ownParkedCard(card, ctx.agentId, Date.now())) return undefined;
  if (card.assignee !== ctx.agentId) {
    const hint = heldPieceHint(heldDoneOn(ctx.hiveRoot, id), ctx.agentId, card.assignee, engineOf(ctx));
    return `card ${id} belongs to ${card.assignee || 'nobody'}, not you${hint ? `; ${hint}` : ''}`;
  }
  return undefined;
}

/** The done held on this card (held-dones.json), or undefined. */
function heldDoneOn(hiveRoot: string, id: string): HeldPieceRecord | undefined {
  try {
    return (JSON.parse(fs.readFileSync(path.join(hiveRoot, 'held-dones.json'), 'utf8')) as Record<string, HeldPieceRecord>)[id];
  } catch { return undefined; }
}

const INTEGRATION_BRANCHES: string[] = Object.values(INTEGRATION_BRANCH);

/** Every worktree of the repo `anchor` sits in that is still on disk and on a branch; none when it is no repo. */
function branchWorktrees(anchor: string): Array<{ dir: string; branch: string }> {
  const list = git(anchor, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return [];
  const found: Array<{ dir: string; branch: string }> = [];
  let dir: string | undefined;
  for (const line of list.out.split('\n')) {
    if (line.startsWith('worktree ')) dir = line.slice('worktree '.length);
    else if (line.startsWith('branch refs/heads/') && dir && fs.existsSync(dir)) found.push({ dir, branch: line.slice('branch refs/heads/'.length) });
  }
  return found;
}

/** The git commands that put a card's branch in a worktree of the worker's own. The session folder is fixed
 *  at start, so no refusal may ask the worker to call from another one. Each prunes first, as a card
 *  start does: a deleted folder still registered keeps its branch. */
function checkOutCommands(ctx: WorkerToolContext, cardId: string, repo: string, branch: string): string {
  const dir = path.join(ownScratch(ctx) ?? path.dirname(ctx.cwd), cloneFolder(repo, cardId));
  const worktree = `git -C ${shellQuote(repo)} worktree`;
  return `${worktree} prune && ${worktree} add ${shellQuote(dir)} ${shellQuote(branch)}, or if that folder is already there, ${worktree} prune && git -C ${shellQuote(dir)} checkout ${shellQuote(branch)}`;
}

/** Why no worktree can be picked for a card that records no branch, and how the worker makes one. */
function noCardWorktree(ctx: WorkerToolContext, cardId: string, repo: string, here: string): string {
  const own = ownScratch(ctx);
  return `card ${cardId} names no branch, ${here}, and no worktree ${own ? `of yours under ${own}` : `of ${repo}`} is on a branch of the card. Check one out and call ${toolFor(ctx, 'finish_card')} again: ${checkOutCommands(ctx, cardId, repo, '<branch>')}; <branch> holds your commits and has ${cardId} in its name, such as <your-name>/${cardId}`;
}

/** The hive's agents as branch names are judged against; null when the registry cannot be read. */
function branchRoster(ctx: WorkerToolContext): RosterEntry[] | null {
  try {
    return mergeRoster(JSON.parse(fs.readFileSync(path.join(ctx.hiveRoot, 'registry.json'), 'utf8')).agents);
  } catch { return null; }
}

/** The branch finish_card works in for a card naming `named`: the merge path's pick, so a done never binds a branch the
 *  merge passes over. A branch with nothing past the target yet is kept where it is checked out: the work to commit is
 *  there. A named branch of the caller's that does not exist stays named, to be refused rather than swapped. */
function mergeableBranch(ctx: WorkerToolContext, card: CardRow | undefined, repo: string, named: string, target: string, checkedOut: (b: string) => boolean): string | undefined {
  const roster = branchRoster(ctx);
  if (!roster) return named;
  const others = isAnotherWorkersBranch(named, ctx.agentId, roster);
  if (!others && !branchExists(repo, named, '')) return named;
  const typed = typedMergeBranch(repo, card ?? null, ctx.agentId, roster, undefined, undefined, target || undefined);
  // Another worker's branch the merge passes over is no place to commit: the caller's own is found by name.
  if (!typed && others) return undefined;
  const pick = typed ?? named;
  // Another worker's branch is never a candidate again once the merge path picks past it.
  const candidates = others ? [pick] : [pick, named];
  const holdsWork = (b: string): boolean => !!target && branchExists(repo, b, '') && !branchIntegratedIn(repo, b, target, defaultGit);
  return candidates.find(holdsWork) ?? candidates.find(checkedOut) ?? landableBranch(repo, card ?? null, null, pick, target) ?? pick;
}

/** The repo and base projects.json names for a card's project, or in `gap` why the repo cannot be used. */
function projectRepoOf(hiveRoot: string, project: string | undefined): { repoPath?: string; base?: string; gap?: string } {
  if (!project) return {};
  const found = projectEntry(hiveRoot, project);
  if (!found.ok) return { gap: `project ${project}'s repo was not looked up (${found.error})` };
  const repoPath = found.entry.repo ?? undefined;
  const base = found.entry.base;
  if (!repoPath) return { base };
  if (!fs.existsSync(repoPath)) return { repoPath, base, gap: `project ${project}'s repo ${repoPath} does not exist` };
  if (!git(repoPath, ['rev-parse', '--git-dir']).ok) return { repoPath, base, gap: `project ${project}'s repo ${repoPath} is not a git repository` };
  return { repoPath, base };
}

/** The folders the registry gives this agent: its cwd and extra dirs. The vault is reached this way, not through projects.json. */
function agentDirs(ctx: WorkerToolContext): string[] {
  const registry = path.join(ctx.hiveRoot, 'registry.json');
  // An unreadable registry throws, like an unreadable repo: it must never read as "no work".
  if (!fs.existsSync(registry)) return [];
  const agent: { cwd?: unknown; extraDirs?: unknown } = JSON.parse(fs.readFileSync(registry, 'utf8')).agents?.[ctx.agentId] ?? {};
  return [agent.cwd, ...(Array.isArray(agent.extraDirs) ? agent.extraDirs : [])].filter((d): d is string => typeof d === 'string' && !!d);
}

/** What finish_card does from a folder that is no git repo, for a card that names no branch. `none`: no repo work, close
 *  with no merge. `outside`: commits in a repo Camp does not merge this card into (~/.claude, the vault), so the Boss
 *  merges them. `worktree`: the ordinary path, which finds the card's worktree of its project repo or refuses. */
type ScratchFinish = { how: 'none' } | { how: 'outside'; work: CardRepoWork[] } | { how: 'worktree' } | { how: 'refuse'; reason: string };

function scratchFinish(ctx: WorkerToolContext, cardId: string, sendsClaude: boolean): ScratchFinish {
  const card = readCard(ctx.hiveRoot, cardId).card;
  if (!card || declaresRepoWork(card) || git(ctx.cwd, ['rev-parse', '--git-dir']).ok) return { how: 'worktree' };
  const { repoPath, gap } = projectRepoOf(ctx.hiveRoot, str(card.project));
  const repoless = noRepoCard(card);
  // A code card of a project with a repo is a worker in the wrong directory; an unreadable project repo may hold work.
  if (gap || (!repoless && repoPath)) return { how: 'worktree' };
  const work = cardRepoWork(ctx.hiveRoot, cardId, agentDirs(ctx), git, dirtyPaths);
  // A ~/.claude change is the whole work of a card whose project has no repo, whatever its kind.
  if (!work.length) return repoless || (sendsClaude && !repoPath) ? { how: 'none' } : { how: 'worktree' };
  const at = (w: CardRepoWork): string => `${w.branch} in ${w.worktree ?? w.repo}`;
  const where = work.map(at).join(', ');
  const projectGitDir = repoPath ? gitDirOf(repoPath, git) : undefined;
  if (projectGitDir && work.some((w) => w.gitDir === projectGitDir)) {
    if (work.length > 1) return { how: 'refuse', reason: `${cardId} has unmerged work on more than one branch (${where}); bring it onto one, or tell the Boss` };
    return { how: 'worktree' };
  }
  // Code in a repo projects.json names goes through that project's review, so it never becomes a hand merge.
  const listed = repoless ? undefined : work.find((w) => w.project);
  if (listed) return { how: 'refuse', reason: `${cardId} is not a no-repo card and has work on ${at(listed)}, the repo of project ${listed.project}, which cannot be reached from ${ctx.cwd}. Ask the Boss to set the card's project to ${listed.project}, then call ${toolFor(ctx, 'finish_card')} again` };
  const dirty = work.filter((w) => w.dirty.length);
  if (dirty.length) return { how: 'refuse', reason: `uncommitted files on ${dirty.map((w) => `${w.branch} in ${w.worktree}: ${w.dirty.join(', ')}`).join('; ')}. Commit or clean them there, then call ${toolFor(ctx, 'finish_card')} again` };
  return { how: 'outside', work };
}

function copyDir(ctx: WorkerToolContext, cardId: string): { dir: string } | { error: string } {
  const own = ownScratch(ctx);
  const dir = path.join(own ?? ctx.cwd, `claude-${cardId}`);
  return own && fs.existsSync(path.join(dir, '.git')) ? { dir }
    : { error: `this card's work is a copy of ~/.claude in ${dir}, which is missing. Make it again with git clone -b main ${claudeConfigDir()} ${dir}` };
}

/** Where a card fenced to ~/.claude commits its failing tests: its copy, on a branch of the card, so the copy's main stays
 *  the base the tests are measured from. The branch never leaves the copy. */
function copyTestsWorktree(ctx: WorkerToolContext, cardId: string): { cwd: string; branch: string; error?: undefined } | { error: string } {
  const copy = copyDir(ctx, cardId);
  if ('error' in copy) return copy;
  const at = git(copy.dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (at.ok && branchCarries(at.out, cardId)) return { cwd: copy.dir, branch: at.out };
  const branch = `${ctx.agentId}/${cardId}`;
  const made = git(copy.dir, ['checkout', '-q', '-b', branch]);
  return made.ok ? { cwd: copy.dir, branch } : { error: `the branch ${branch} could not be made in ${copy.dir}: ${made.out}` };
}

/** The change in the worker's copy of ~/.claude (claudeCopy.ts), committed or not, measured from the live commit the copy
 *  is based on. `paths` narrows it; `left` is what that leaves out. A copy with no change withdraws the card's change. */
function copyChange(ctx: WorkerToolContext, cardId: string, paths: string[] | undefined): { change: ClaudeChangeArg; left: string[] } | { error: string } {
  const copy = copyDir(ctx, cardId);
  if ('error' in copy) return { error: `${copy.error}, or pass claudeChange` };
  const { dir } = copy;
  const base = git(dir, ['merge-base', 'HEAD', 'refs/remotes/origin/main']);
  if (!base.ok) return { error: `the commit ${dir} is based on cannot be found: git merge-base HEAD origin/main: ${base.out}` };
  const files: string[] = [];
  for (const args of [['diff', '--name-only', '--no-renames', '-z', base.out], ['ls-files', '--others', '--exclude-standard', '-z']]) {
    const listed = git(dir, args);
    if (!listed.ok) return { error: `git ${args[0]} failed in ${dir}: ${listed.out}` };
    files.push(...listed.raw.split('\0').filter(Boolean));
  }
  const changed = [...new Set(files)].sort();
  if (!paths?.length) return { change: { dir, base: base.out, paths: changed, byDefault: true }, left: [] };
  const names = (f: string): boolean => paths.some((p) => p === f || (p.endsWith('/') && f.startsWith(p)));
  const missing = paths.filter((p) => !changed.some((f) => f === p || (p.endsWith('/') && f.startsWith(p))));
  if (missing.length) return { error: `${missing.join(', ')} is not changed in ${dir}. Changed there: ${changed.join(', ') || 'nothing'}` };
  return { change: { dir, base: base.out, paths: changed.filter(names) }, left: changed.filter((f) => !names(f)) };
}

/** The worktree finish_card works in: where the card's own branch (testsReady, else card.branch) is checked out, found from the
 *  card's recorded worktree and project repo (projects.json), else the session cwd's repo. A named branch checked out nowhere,
 *  or a named project with no usable projects.json entry, is refused, never answered with the cwd's head.
 *  A card naming no branch is found by name: the worker's own worktree on a branch of the card (as a card start names
 *  one, or card.resolvedBranch); two are refused. With none, the session cwd serves if it is on a branch of the card. */
function cardWorktree(ctx: WorkerToolContext, cardId: string): { cwd: string; branch: string; error?: undefined } | { cwd: string; branch?: undefined; error: string } {
  const card = readCard(ctx.hiveRoot, cardId).card;
  const cardNamed = str(card?.testsReady?.branch) ?? str(card?.branch);
  const project = str(card?.project);
  // A named project whose repo cannot be found is refused: the session cwd may hold another repo, even a same-named branch.
  const { repoPath, base, gap: lookupGap } = projectRepoOf(ctx.hiveRoot, project);
  if (lookupGap) return { cwd: ctx.cwd, error: `card ${cardId}: ${lookupGap}; fix its projects.json entry, then call ${toolFor(ctx, 'finish_card')} again` };
  // The card's own repos come first: a same-named branch in the session repo must not win.
  const recorded = str(card?.testsReady?.worktree);
  // The session repo is searched only when the card names neither a recorded worktree nor a project repo.
  const named = [recorded, repoPath].filter((a): a is string => !!a);
  const anchors = (named.length ? named : [ctx.cwd]).filter(a => fs.existsSync(a));
  const checkedOut = (b: string): boolean => anchors.some(a => branchWorktrees(a).some(w => w.branch === b));
  const target = base ?? '';
  const want = cardNamed && repoPath && fs.existsSync(repoPath) ? mergeableBranch(ctx, card, repoPath, cardNamed, target, checkedOut) : cardNamed;
  /** The caller's own worktrees on a branch of the card, as folder to branch. */
  const ownCardWorktrees = (): Map<string, string> => {
    const own = ownScratch(ctx);
    const inOwn = (dir: string): boolean => !own || fs.realpathSync(dir).startsWith(fs.realpathSync(own) + path.sep);
    const text = cardText(card ?? {});
    const hits = new Map<string, string>();
    for (const { dir, branch } of anchors.flatMap(branchWorktrees)) {
      if ((branch === card?.resolvedBranch || namedCardBranches([branch], cardId, text).size) && inOwn(dir)) hits.set(dir, branch);
    }
    return hits;
  };
  // A former worker's branch never beats the one the caller has checked out for the card.
  const roster = branchRoster(ctx) ?? [];
  const others = (branch: string): boolean => isAnotherWorkersBranch(branch, ctx.agentId, roster);
  if (want && others(want) && ownScratch(ctx)) {
    const [hit, more] = [...ownCardWorktrees()].filter(([, branch]) => !others(branch));
    if (hit && !more) return { cwd: hit[0], branch: hit[1] };
  }
  if (!want) {
    const hits = ownCardWorktrees();
    if (hits.size > 1) return { cwd: ctx.cwd, error: `card ${cardId} names no branch and ${hits.size} worktrees are on a branch of it: ${[...hits].map(([dir, branch]) => `${dir} (on ${branch})`).join(', ')}. Run git -C <folder> checkout --detach in each one you are not finishing, then call ${toolFor(ctx, 'finish_card')} again` };
    const [hit] = hits;
    if (hit) return { cwd: hit[0], branch: hit[1] };
    if (cardNamed) return { cwd: ctx.cwd, error: `card ${cardId} records branch ${cardNamed}, another worker's, and no worktree of yours is on a branch of the card. Check one out and call ${toolFor(ctx, 'finish_card')} again: ${checkOutCommands(ctx, cardId, repoPath ?? ctx.cwd, '<branch>')}; <branch> holds your commits and has ${cardId} in its name, such as <your-name>/${cardId}` };
    // Nothing to go by: the integration branch or a detached head is certainly not the card's work,
    // and a project card's session folder that is no repo holds none either.
    const here = git(ctx.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const on = here.ok ? here.out : '';
    const off = !here.ok ? (repoPath ? 'is not a git worktree' : undefined) : on === 'HEAD' ? 'is on a detached head' : INTEGRATION_BRANCHES.includes(on) ? `is on ${on}` : undefined;
    if (off) return { cwd: ctx.cwd, error: noCardWorktree(ctx, cardId, repoPath ?? ctx.cwd, `${ctx.cwd} ${off}`) };
    if (!here.ok) return { cwd: ctx.cwd, error: `${ctx.cwd} is not a git worktree: ${here.out}` };
    // The session folder may hold another card's work, so it is not switched.
    if (!branchCarries(on, cardId) && on !== card?.resolvedBranch) return { cwd: ctx.cwd, error: noCardWorktree(ctx, cardId, repoPath ?? ctx.cwd, `${ctx.cwd} is on ${on}, which is not ${cardId}'s branch`) };
    return { cwd: ctx.cwd, branch: on };
  }
  for (const anchor of anchors) {
    const found = branchWorktrees(anchor).find((w) => w.branch === want);
    if (found) return { cwd: found.dir, branch: want };
  }
  const searched = [recorded && `the card's recorded worktree ${recorded}`, repoPath && `project ${project}'s repo ${repoPath}`, !named.length && `the session repo ${ctx.cwd}`].filter(Boolean).join(', ');
  return { cwd: ctx.cwd, error: `card ${cardId} is on branch ${want}, which is not checked out in ${searched}; check it out and call ${toolFor(ctx, 'finish_card')} again: ${checkOutCommands(ctx, cardId, repoPath ?? anchors[0] ?? ctx.cwd, want)}` };
}

/** git status over a tree with ~13k deleted files is several MB; Node's 1 MiB default made it fail. */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/** The agent's own scratch folder: the nearest ancestor of the session cwd named after the agent (production cwd is
 *  <scratchRoot>/<agentId>/<worktree>). Undefined when the cwd has no such ancestor. */
function ownScratch(ctx: WorkerToolContext): string | undefined {
  let dir: string;
  try { dir = fs.realpathSync(ctx.cwd); } catch { return undefined; }
  for (;;) {
    if (path.basename(dir) === ctx.agentId) return dir;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** Why finish_card must not commit in cwd: it is another agent's worktree (outside the caller's own scratch folder), one the
 *  caller cannot write, or one whose branch was moved under it from another worktree (its files still hold the old tree, so
 *  the index reads as a revert of everything the move brought in). Undefined when it is safe to commit. */
function commitWorktreeError(ctx: WorkerToolContext, cwd: string): string | undefined {
  const own = ownScratch(ctx);
  const todo = `Commit your work in your own worktree (the one you committed in${own ? `, under ${own}` : ''}) and call ${toolFor(ctx, 'finish_card')} from there; its head is what the done binds.`;
  let real: string;
  try { real = fs.realpathSync(cwd); } catch { real = path.resolve(cwd); }
  if (own && real !== own && !real.startsWith(own + path.sep)) return `${cwd} is outside your own scratch folder ${own}. ${todo}`;
  try { fs.accessSync(cwd, fs.constants.W_OK); } catch { return `cannot write ${cwd}. ${todo}`; }
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const last = git(cwd, ['reflog', '-1', '--format=%H', 'HEAD']);
  if (head.ok && last.ok && last.out && last.out !== head.out) {
    return `the branch in ${cwd} was moved from another worktree: its files still hold ${last.out.slice(0, 9)} but HEAD is now ${head.out.slice(0, 9)}, so committing would revert the move. ${todo}`;
  }
  return undefined;
}

const TESTS_DIR_PREFIX = 'test/';

/**
 * Card 424: the commit a testsReady declares by default. The newest commit, walking up from the merge base, whose whole
 * diff from the base touches only test/ paths; a worktree already at the fix commit on top still declares the tests
 * commit under it. The worktree head when no such commit exists (the head itself is the tests commit, or none is tests-only).
 */
function testsPrefixHead(cwd: string, sha: string): string {
  const ref = TRUNK_REFS.find((r) => git(cwd, ['rev-parse', '--verify', '--quiet', r]).ok);
  const base = ref ? cardBase(cwd, ref, sha, (dir, args) => { const r = git(dir, args); return { status: r.ok ? 0 : 1, stdout: r.out }; }) : null;
  if (!base) return sha;
  const commits = git(cwd, ['rev-list', '--reverse', `${base}..${sha}`]);
  if (!commits.ok) return sha;
  let last = sha;
  let found = false;
  for (const c of commits.out.split('\n').filter(Boolean)) {
    const diff = git(cwd, ['diff', '--name-only', base, c]);
    const paths = diff.out.split('\n').filter(Boolean);
    if (!diff.ok || !paths.length || !paths.every((p) => p.startsWith(TESTS_DIR_PREFIX))) break;
    last = c;
    found = true;
  }
  return found ? last : sha;
}

/** Git's own trailer count for `text` (`interpret-trailers --parse`), or null when git fails. */
function trailerCount(cwd: string, text: string): number | null {
  const r = spawnSync('git', ['interpret-trailers', '--parse', '--no-divider'], { cwd, input: text, encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter((l) => l.trim() !== '').length;
}

/**
 * The message with "(card <id>)" as its own paragraph. When git reads the last paragraph as a trailer block
 * (Co-authored-by, Signed-off-by), the card line goes above that block so the trailers still count; otherwise it is last.
 * The title paragraph is never the block, so it stays first. Null when git cannot tell.
 */
function withCardLine(cwd: string, message: string, cardId: string): string | null {
  const card = `(card ${cardId})`;
  const text = message.trim();
  const paras = text.split(/\n\s*\n/);
  if (paras.length < 2) return `${text}\n\n${card}`;
  const whole = trailerCount(cwd, message);
  const block = trailerCount(cwd, `${paras[0]}\n\n${paras[paras.length - 1]}`);
  if (whole === null || block === null) return null;
  if (whole === 0 || block !== whole) return `${text}\n\n${card}`;
  return [...paras.slice(0, -1), card, paras[paras.length - 1]].join('\n\n');
}

function git(cwd: string, args: string[]): { ok: boolean; out: string; raw: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
  const raw = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0, out: raw.trim(), raw };
}

function stagedPaths(cwd: string): string[] {
  const r = git(cwd, ['diff', '--cached', '--name-only']);
  return r.ok ? r.out.split('\n').filter(Boolean) : [];
}

function pathsError(paths: unknown): string | undefined {
  if (paths === undefined) return undefined;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string' && p.trim())) return 'paths must be a list of repo-relative file paths';
  const bad = (paths as string[]).filter((p) => path.isAbsolute(p) || p.split('/').includes('..'));
  return bad.length ? `paths must stay inside the repo: ${bad.join(', ')}` : undefined;
}

function uncoveredError(uncovered: unknown): string | undefined {
  if (uncovered === undefined) return undefined;
  if (!Array.isArray(uncovered)) return 'uncovered must be a list of {step, why}';
  for (const u of uncovered) {
    const e = u as { step?: unknown; why?: unknown };
    if (!u || typeof e.step !== 'number' || !Number.isInteger(e.step) || e.step < 1 || typeof e.why !== 'string' || !e.why.trim()) return 'each uncovered entry needs an integer step (1 or more) and a why';
  }
  return undefined;
}

/** The testsReady evidence a finish_card call carries (trimmed), or the reason it is refused. */
function evidenceError(evidence: unknown, uncovered: unknown): string | undefined {
  if (evidence === undefined) return undefined;
  const text = str(evidence);
  if (!text) return 'evidence must be the pasted run as text';
  if (text.length > TESTS_READY_EVIDENCE_MAX_CHARS) return `evidence is ${text.length} characters; a testsReady evidence is at most ${TESTS_READY_EVIDENCE_MAX_CHARS}`;
  if (!Array.isArray(uncovered)) return 'evidence goes with uncovered: testsReady is sent only with uncovered, so pass uncovered ([] when every step has a test) with the evidence';
  return undefined;
}

let seq = 0;
function outboxFile(outboxDir: string, slug: string): string {
  seq = (seq + 1) % 1_000_000;
  return path.join(outboxDir, `${Date.now()}-${String(seq).padStart(6, '0')}-${slug.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function queue(outboxDir: string, slug: string, payload: Record<string, unknown>): string {
  fs.mkdirSync(outboxDir, { recursive: true });
  const file = outboxFile(outboxDir, slug);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  return file;
}

function receiptId(): string {
  return `edit-w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** Every string value inside a parsed message. */
function stringsIn(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  return v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : [];
}

/** File the inbox messages that name the card, plus the listed ids; action-required ones stay for hive-ack --action. */
function ackInbox(inboxDir: string, cardId: string, extra: string[]): { filed: number; kept: string[] } {
  const done = path.join(inboxDir, '.done');
  const wanted = new Set(extra.map((e) => (e.endsWith('.json') ? e : `${e}.json`)));
  let filed = 0;
  const kept: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.json')); } catch { return { filed, kept }; }
  for (const f of names) {
    if (f.includes('/') || f.startsWith('.')) continue;
    let text = '';
    try { text = fs.readFileSync(path.join(inboxDir, f), 'utf8'); } catch { continue; }
    let msg: unknown = text;
    try { msg = JSON.parse(text); } catch { /* match the raw text, file it anyway */ }
    // Parsed values, not the file: there a newline before the id reads as the letter n, part of the id.
    if (!wanted.has(f) && !stringsIn(msg).some((v) => mentionsCardId(v, cardId))) continue;
    const actionRequired = (msg as { action_required?: unknown } | null)?.action_required === true;
    if (actionRequired) { kept.push(f.replace(/\.json$/, '')); continue; }
    try {
      fs.mkdirSync(done, { recursive: true });
      fs.renameSync(path.join(inboxDir, f), path.join(done, f));
      filed++;
    } catch { kept.push(f.replace(/\.json$/, '')); }
  }
  return { filed, kept };
}

async function awaited(name: string, payload: Record<string, unknown>, file: string, opts: WorkerToolOpts): Promise<McpToolResponse> {
  const queued = asResponse(true, JSON.stringify({ ok: true, queued: file, receiptId: payload.receiptId, payload }));
  return awaitQueuedEdit(name, queued, payload, opts);
}

/** How long finish_card waits on the done's own receipt: the done gates answer a refusal before they rename the file away. */
const DONE_REFUSAL_WAIT_MS = 15_000;
const DONE_REFUSAL_POLL_MS = 25;

/**
 * Queues the done with a receiptId and waits for a harness refusal. The wait ends at the first final receipt, or when the harness has taken the file
 * (renamed it away) with no refusal. A 'held' receipt is not final: the harness replaces it with a refusal, or removes it when the done replays.
 * The done is never withdrawn: a held or accepted done stays the harness's, so finish_card reports success, with `held` when it is still held.
 */
async function queueDone(outboxDir: string, slug: string, payload: Record<string, unknown>, opts: WorkerToolOpts): Promise<{ refused?: McpToolResponse; held?: string }> {
  const id = receiptId();
  const file = queue(outboxDir, slug, { ...payload, receiptId: id });
  const receiptPath = path.join(outboxDir, '.receipts', `${id}.json`);
  const end = Date.now() + (opts.timeoutMs ?? DONE_REFUSAL_WAIT_MS);
  type Receipt = { outcome?: string; reason?: string };
  const drop = (): void => { try { fs.unlinkSync(receiptPath); } catch { /* best effort */ } };
  // A receipt that will be replaced (held, or caught half-written) stays on disk: unlinking it could take the final one.
  const read = (): Receipt | undefined => {
    let text: string;
    try { text = fs.readFileSync(receiptPath, 'utf8'); } catch { return undefined; }
    let r: Receipt;
    try { r = JSON.parse(text) as Receipt; } catch { return { outcome: 'unreadable' }; }
    if (r.outcome !== 'held') drop();
    return r;
  };
  for (;;) {
    let r = read();
    if (!r && !fs.existsSync(file)) {
      r = read();
      if (!r) return {};
    }
    if (r?.outcome === 'refused') return { refused: asResponse(false, JSON.stringify({ ok: false, reason: r.reason ?? 'the harness refused the done', note: 'done refused', tool: 'finish_card' })) };
    if (r && r.outcome !== 'held' && r.outcome !== 'unreadable') return {};
    if (Date.now() >= end) {
      if (r?.outcome !== 'held') return {};
      drop();
      return { held: r.reason ?? 'the harness is holding the done' };
    }
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? DONE_REFUSAL_POLL_MS));
  }
}

/** How finish_card's last line names where the done is. */
const doneSentLine = (held: string | undefined): string => (held ? `done held, not yet with the Boss (${held.replace(/\s+/g, ' ')})` : 'done sent to the Boss');

/** The brief patch did not come back applied: {ok:false, reason} with the harness's reason verbatim, the shape patch_card returns.
 *  An unconfirmed patch (the harness holds it) may still land, so the note does not say the brief was not written. */
function briefRefusal(committed: string, r: McpToolResponse): McpToolResponse {
  let unconfirmed = false;
  try { unconfirmed = (JSON.parse(r.content[0].text) as { unconfirmed?: unknown }).unconfirmed === true; } catch { /* a plain-text refusal */ }
  const note = `${committed}${unconfirmed ? 'brief unconfirmed' : 'brief not written'}, done not sent`;
  return asResponse(false, JSON.stringify({ ok: false, reason: refusedReason(r), note, ...(unconfirmed ? { unconfirmed } : {}), tool: 'finish_card' }));
}

function refusedReason(r: McpToolResponse): string {
  try { const j = JSON.parse(r.content[0].text) as { reason?: string; error?: string }; return j.reason ?? j.error ?? r.content[0].text; } catch { return r.content[0].text; }
}

/** A review card has no branch of its own: the typed review rides on the done and handleReviewerDone closes the card. */
function finishReviewCard(args: Record<string, unknown>, ctx: WorkerToolContext, cardId: string, summary: string, brief: string): McpToolResponse {
  const reviewed = readCard(ctx.hiveRoot, cardId).card?.reviewOf;
  const src = readCard(ctx.hiveRoot, String(reviewed?.card)).card;
  if (!src) return refuse(`the reviewed card ${reviewed?.card} cannot be read, so the step count is unknown. Nothing was sent.`);
  let review: unknown = args.review;
  if (typeof review === 'string') { try { review = JSON.parse(review); } catch { review = undefined; } }
  if (!review || typeof review !== 'object' || Array.isArray(review)) {
    return refuse(`${cardId} is a review card: ${toolFor(ctx, 'finish_card')} needs the review parameter, your typed review object {card, head, verdict, fixes, escalate, coverage, tokens, leftovers, reviewVerdicts}. Nothing was committed or sent.`);
  }
  const steps = cardSteps(src as never);
  const bad = reviewReportError(review, { steps: steps.length, titles: steps.map((x) => x.title) });
  if (bad) return refuse(`${bad}. Nothing was sent.`);
  const about = (review as { card?: string; head?: string }).card;
  if (about !== reviewed?.card) return refuse(`review.card is ${about}, but ${cardId} reviews ${reviewed?.card}. Nothing was sent.`);
  const head = (review as { head?: string }).head;
  if (reviewed?.head && head !== reviewed.head) return refuse(`review.head is ${head}, but ${cardId} reviews head ${reviewed.head}. Nothing was sent.`);
  const outboxDir = ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox');
  queue(outboxDir, `done-${cardId}`, { to: BOSS_ADDRESS, act: 'done', cardId, subject: `${cardId}: ${summary}`.slice(0, SUBJECT_MAX_CHARS), body: `${summary}\n${brief}`, review });
  return asResponse(true, `review sent on ${cardId}; the harness closes the review card and records the verdict, or mails you the refusal`);
}

/** Why a hot file card cannot close as read-only: its session changed something, or what it started with is unknown. */
async function readOnlyRefusal(ctx: WorkerToolContext, cardId: string): Promise<string | undefined> {
  const card = readCard(ctx.hiveRoot, cardId).card;
  const start = card?.hotFile?.start;
  if (!start) return 'this card is read-only, and no start state was recorded for its session, so what the review changed cannot be told from what was already there. Tell the Boss (inform) so the card gets a fresh session';
  const project = str(card.project);
  const entry = project ? projectEntry(ctx.hiveRoot, project) : undefined;
  const kind = (Object.keys(MERGE_KIND_PROJECT) as MergeKind[]).find((k) => MERGE_KIND_PROJECT[k] === project);
  const base = entry?.ok ? entry.entry.base ?? (kind ? targetBranch(kind) : '') : '';
  const changed = !entry?.ok || !entry.entry.repo ? `project ${project ?? '(none)'} has no repo to check`
    : !base ? `project ${project} has no base branch`
      : await changedSinceStart(entry.entry.repo, base, ctx.cwd, cardId, start);
  return changed ? `this card is read-only; move the change to a bug card (${changed})` : undefined;
}

export async function finishCard(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  const cardId = str(args.cardId);
  const brief = str(args.brief);
  const summary = str(args.summary);
  if (!cardId) return refuse(`${toolFor(ctx, 'finish_card')} needs cardId`);
  if (!brief) return refuse(`${toolFor(ctx, 'finish_card')} needs a brief: what was done, where, and how it was checked. Nothing was committed or sent.`);
  if (!summary) return refuse(`${toolFor(ctx, 'finish_card')} needs a summary line. Nothing was committed or sent.`);
  const owedQuestion = parseOwedQuestion(args.owedQuestion);
  if (args.owedQuestion !== undefined && !owedQuestion) return refuse(`${OWED_QUESTION_SHAPE}. Nothing was committed or sent.`);
  const owed = owedQuestion ? { owedQuestion } : {};
  const bad = pathsError(args.paths) ?? uncoveredError(args.uncovered) ?? evidenceError(args.evidence, args.uncovered) ?? (args.nothingToImplement !== undefined && (typeof args.nothingToImplement !== 'boolean' || !Array.isArray(args.uncovered)) ? 'nothingToImplement is true or false and goes with uncovered: testsReady is sent only with uncovered' : undefined) ?? (args.testsHead !== undefined && !Array.isArray(args.uncovered) ? 'testsHead goes with uncovered: testsReady is sent only with uncovered, so pass uncovered ([] when every step has a test) with the testsHead' : undefined);
  if (bad) return refuse(`${bad}. Nothing was committed or sent.`);
  const own = ownCardError(ctx, cardId);
  // The testsReady hold mail names this call, also for a card since released from the worker: then it sends that piece alone.
  const heldTests = own !== undefined && Array.isArray(args.uncovered) && mayPatchHeldPiece(heldDoneOn(ctx.hiveRoot, cardId), ctx.agentId, readCard(ctx.hiveRoot, cardId).card?.assignee, ['testsReady']);
  if (own && !heldTests) return refuse(`${own}. Nothing was committed or sent.`);
  if (heldTests && (args.tokens !== undefined || args.owedQuestion !== undefined || args.claudeChange !== undefined)) return refuse(`${own}: only the testsReady your held done waits for goes through, so leave out tokens, owedQuestion and claudeChange. Nothing was committed or sent.`);
  if (readCard(ctx.hiveRoot, cardId).card?.owedVerdictsFor) return refuse(`${cardId} needs no ${toolFor(ctx, 'finish_card')} call: record a verdict for every finding it lists, and Camp closes it when the last one lands. Nothing was sent.`);
  if (readCard(ctx.hiveRoot, cardId).card?.reviewOf && isReviewer(ctx.hiveRoot, ctx.agentId)) return finishReviewCard(args, ctx, cardId, summary, brief);
  if (args.tokens !== undefined) {
    const err = tokensError(args.tokens) ?? ((args.tokens as { limeApproval?: unknown }).limeApproval !== undefined ? 'tokens.limeApproval is the harness\'s to write; leave it out' : undefined);
    if (err) return refuse(`${err}. Nothing was committed or sent.`);
  }
  const outboxDir = ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox');
  const inboxDir = ctx.inboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'inbox');

  if (args.claudeChange !== undefined) {
    const err = Array.isArray(args.uncovered) ? 'claudeChange goes with the finished card, not the tests-only handoff' : claudeChangeShapeError(args.claudeChange);
    if (err) return refuse(`${err}. Nothing was committed or sent.`);
  }
  const hotFile = !!readCard(ctx.hiveRoot, cardId).card?.hotFile;
  if (hotFile) {
    if (args.paths !== undefined || Array.isArray(args.uncovered) || args.claudeChange !== undefined) return refuse('this card is read-only; it takes no paths, uncovered or claudeChange. Nothing was committed or sent.');
    const why = await readOnlyRefusal(ctx, cardId);
    if (why) return refuse(`${why}. Nothing was committed or sent.`);
  }

  // A card fenced to ~/.claude is decided by its fence, before any worktree is looked for: its copy is a repo too.
  const fenced = isClaudeConfigFence((readCard(ctx.hiveRoot, cardId).card as { fence?: unknown } | undefined)?.fence);
  const copied = fenced && args.claudeChange === undefined && !Array.isArray(args.uncovered) ? copyChange(ctx, cardId, args.paths as string[] | undefined) : undefined;
  if (copied && 'error' in copied) return refuse(`${copied.error}. Nothing was committed or sent.`);
  const claudeChange = copied?.change ?? args.claudeChange;
  const claude = claudeChange !== undefined ? { claudeChange } : {};
  const sentChange = copied ? ` ~/.claude change: ${copied.change.paths.join(', ') || 'none'}.${copied.left.length ? ` Left out, still in your copy: ${copied.left.join(', ')}.` : ''}` : '';

  const copyTests = fenced && Array.isArray(args.uncovered);
  const scratch = copyTests ? { how: 'worktree' as const } : fenced || hotFile ? { how: 'none' as const } : scratchFinish(ctx, cardId, !!(claudeChange as ClaudeChangeArg | undefined)?.paths?.length);
  if (scratch.how === 'refuse') return refuse(`${scratch.reason}. Nothing was committed or sent.`);
  // A hot file review takes the no-repo path from any cwd once its project repo is shown unchanged.
  if (scratch.how === 'none' || scratch.how === 'outside') {
    if (Array.isArray(args.uncovered)) return refuse('uncovered sends tests-ready, which needs a git branch; this card has none. Nothing was committed or sent.');
    if (!copied && Array.isArray(args.paths) && args.paths.length) return refuse(`paths names files to commit, but ${ctx.cwd} is not a git worktree. Commit them in their own repo on a branch named <agent>/${cardId}, or leave paths out when there is nothing to commit. Nothing was committed or sent.`);
    // Commits Camp cannot merge go to the Boss as a decision: that holds the card open and skips the review whose accept would close it unmerged.
    const commits = scratch.how === 'outside' ? scratch.work.map((w) => `${w.branch} @ ${w.head} in ${w.repo} (into ${w.base})`).join('; ') : '';
    const liveClaude = commits ? gitDirOf(claudeConfigDir(), git) : undefined;
    const onClaude = scratch.how === 'outside' && scratch.work.some((w) => w.gitDir === liveClaude);
    // That decision skips the review a claudeChange needs, so one done cannot carry both.
    if (commits && args.claudeChange !== undefined) return refuse(`claudeChange cannot go with unmerged commits (${commits}): move them into claudeChange and delete the branch, or message the Boss about the branch first. Nothing was committed or sent.`);
    const doneFields = commits ? { needsBossDecision: { q: `${onClaude ? 'No branch merges into ~/.claude: ask Lime with ask_lime claude-config for those commits and merge any others by hand' : 'Merge by hand'}, then close ${cardId}: ${commits}` } } : { noRepo: true };
    const doneLine = commits ? `Unmerged commits outside the card's project repo, for the Boss to ${onClaude ? 'land' : 'merge by hand'}: ${commits}.` : 'No repo work; closes with merge:false.';
    const noRepoPatch = { to: 'harness', act: 'task-patch', receiptId: receiptId(), body: { id: cardId, brief, result: summary, keepPriorResult: true, ...(args.tokens !== undefined ? { tokens: args.tokens } : {}) } };
    const noRepoFile = queue(outboxDir, `patch-${cardId}`, noRepoPatch);
    const noRepoPatched = await awaited('patch_card', noRepoPatch, noRepoFile, opts);
    if (noRepoPatched.isError) return briefRefusal('', noRepoPatched);
    const noRepoTests = str(args.testsRun);
    const noRepoDone = await queueDone(outboxDir, `done-${cardId}`, { to: BOSS_ADDRESS, act: 'done', cardId, ...owed, ...claude, ...doneFields, subject: `${cardId}: ${summary}`.slice(0, SUBJECT_MAX_CHARS), body: [summary, hotFile ? 'Read-only review; closes with merge:false.' : doneLine, ...(noRepoTests ? [`Tests: ${noRepoTests}`] : []), 'Brief is on the card.'].join('\n') }, opts);
    if (noRepoDone.refused) return noRepoDone.refused;
    const noRepoAck = ackInbox(inboxDir, cardId, Array.isArray(args.ack) ? (args.ack as unknown[]).filter((a): a is string => typeof a === 'string') : []);
    const sent = commits ? `brief written; ${doneSentLine(noRepoDone.held)}; the Boss ${onClaude ? 'lands them' : 'merges by hand'}: ${commits}` : copied ? `brief written; ${doneSentLine(noRepoDone.held)}.${sentChange} Camp applies it after the review and Lime's yes` : `no repo work; brief written; ${doneSentLine(noRepoDone.held)} (closes with no merge)`;
    return asResponse(true, `${sent}; ${noRepoAck.filed} inbox notice(s) filed${noRepoAck.kept.length ? `; action-required kept (hive-ack <id> --action): ${noRepoAck.kept.join(', ')}` : ''}.`);
  }
  const bound = copyTests ? copyTestsWorktree(ctx, cardId) : cardWorktree(ctx, cardId);
  if (bound.error !== undefined) return refuse(`${bound.error}. Nothing was committed or sent.`);
  const cwd = bound.cwd;
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch.ok) return refuse(`${cwd} is not a git worktree: ${branch.out}`);
  const dirty = dirtyPaths(cwd);
  if (!dirty) return refuse('git status failed in the worktree');
  const named = new Set([...((args.paths as string[] | undefined) ?? []), ...stagedPaths(cwd)]);
  if (named.size) {
    const unsafe = commitWorktreeError(ctx, cwd);
    if (unsafe) return refuse(`${unsafe} Nothing was committed or sent.`);
  }
  const leftover = dirty.filter((f) => !named.has(f) && ![...named].some((n) => n.endsWith('/') && f.startsWith(n)));
  if (leftover.length) return refuse(`dirty files outside paths and the staged set (commit them via paths, or clean them): ${leftover.join(', ')}. Nothing was committed or sent.`);

  let committed = false;
  const toAdd = (args.paths as string[] | undefined) ?? [];
  // The merge gate refuses AI co-author trailers; leave them out of the commit so the gate never sees them.
  const stripped = stripAiCoAuthor(str(args.commitMessage) ?? summary);
  if (!stripped) return refuse(`${str(args.commitMessage) ? 'commitMessage' : 'summary'} holds only an AI co-author line. Write a title. Nothing was committed or sent.`);
  const title = stripped.split('\n')[0];
  if ((toAdd.length || stagedPaths(cwd).length) && title.length > COMMIT_TITLE_MAX_CHARS) {
    return refuse(`the commit title is ${title.length} characters; keep it under ${COMMIT_TITLE_MAX_CHARS + 1}. Pass commitMessage: a short title, a blank line, then 5-7 one-line bullets. Nothing was committed or sent.`);
  }
  if (toAdd.length) {
    const add = git(cwd, ['add', '--', ...toAdd]);
    if (!add.ok) return refuse(`git add failed: ${add.out}`);
  }
  if (stagedPaths(cwd).length) {
    // The close rule finds a card's commits by its id in the message, so the commit always names the card.
    const message = mentionsCardId(stripped, cardId) ? stripped : withCardLine(cwd, stripped, cardId);
    if (message === null) return refuse('git interpret-trailers failed on the commit message; the commit was not made.');
    const commit = git(cwd, ['commit', '-m', message]);
    if (!commit.ok) return refuse(`git commit failed: ${commit.out}`);
    committed = true;
  }
  const head = git(cwd, ['rev-parse', 'HEAD']);
  if (!head.ok) return refuse(`git rev-parse failed: ${head.out}`);
  const sha = head.out;
  let declaredHead = Array.isArray(args.uncovered) ? testsPrefixHead(cwd, sha) : sha;
  if (args.testsHead !== undefined) {
    // Card 424: the declared tests commit, not the worktree HEAD, so a worktree already at the fix is still checked at the tests.
    const named = str(args.testsHead);
    const full = named ? git(cwd, ['rev-parse', '--verify', '--quiet', `${named}^{commit}`]) : undefined;
    if (!full?.ok || !full.out || !git(cwd, ['merge-base', '--is-ancestor', full.out, sha]).ok) return refuse(`testsHead ${String(args.testsHead)} is not a commit at or below your head ${sha.slice(0, 9)} in ${cwd}. Nothing was sent.`);
    declaredHead = full.out;
  }

  const patchBody: Record<string, unknown> = { id: cardId, brief, result: summary, keepPriorResult: true, ...(args.tokens !== undefined ? { tokens: args.tokens } : {}) };
  if (Array.isArray(args.uncovered)) patchBody.testsReady = { branch: branch.out, worktree: cwd, head: declaredHead, uncovered: args.uncovered, ...(str(args.evidence) ? { evidence: str(args.evidence) } : {}), ...(args.nothingToImplement === true ? { nothingToImplement: true } : {}) };
  const patchPayload = { to: 'harness', act: 'task-patch', receiptId: receiptId(), body: heldTests ? { id: cardId, testsReady: patchBody.testsReady } : patchBody };
  const patchFile = queue(outboxDir, `patch-${cardId}`, patchPayload);
  const patched = await awaited('patch_card', patchPayload, patchFile, opts);
  if (patched.isError) return briefRefusal(committed ? `committed ${sha.slice(0, 9)}, ` : '', patched);
  if (heldTests) return asResponse(true, `testsReady sent for ${cardId}${committed ? ` (committed ${sha.slice(0, 9)})` : ''}; your held done replays itself. The card is not yours, so no brief, result or new done was written.`);

  const tests = str(args.testsRun);
  const doneBody = [summary, `Branch ${branch.out} @ ${sha}${committed ? ' (committed by finish_card)' : ''}.`, ...(tests ? [`Tests: ${tests}`] : []), 'Brief is on the card.'].join('\n');
  const sent = await queueDone(outboxDir, `done-${cardId}`, { to: BOSS_ADDRESS, act: 'done', cardId, ...owed, ...claude, subject: `${cardId}: ${summary}`.slice(0, SUBJECT_MAX_CHARS), body: doneBody }, opts);
  if (sent.refused) return sent.refused;

  const extra = Array.isArray(args.ack) ? (args.ack as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const acked = ackInbox(inboxDir, cardId, extra);
  return asResponse(true, `${committed ? `committed ${sha.slice(0, 9)} on ${branch.out}` : `no new commit (head ${sha.slice(0, 9)} on ${branch.out})`}; brief written; ${doneSentLine(sent.held)}${Array.isArray(args.uncovered) ? ' with tests-ready' : ''}; ${acked.filed} inbox notice(s) filed${acked.kept.length ? `; action-required kept (hive-ack <id> --action): ${acked.kept.join(', ')}` : ''}.`);
}

export async function patchMyCard(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  const unknown = Object.keys(args).filter((k) => !(WORKER_PATCH_FIELDS as readonly string[]).includes(k));
  if (unknown.length) return refuse(`${toolFor(ctx, 'patch_my_card')} has no field ${unknown.join(', ')}; fields: ${WORKER_PATCH_FIELDS.join(', ')}`);
  const id = str(args.id);
  if (!id) return refuse(`${toolFor(ctx, 'patch_my_card')} needs id`);
  const own = ownCardError(ctx, id, true);
  const sentFields = Object.keys(args).filter((k) => k !== 'id' && args[k] !== undefined);
  if (own) {
    const card = readCard(ctx.hiveRoot, id).card;
    const mayPatch = mayPatchHeldPiece(heldDoneOn(ctx.hiveRoot, id), ctx.agentId, card?.assignee, sentFields)
      || (!!card && confirmsReleasedHold(card as Record<string, unknown>, ctx.agentId, sentFields));
    if (!mayPatch) return refuse(own);
  }
  const body: Record<string, unknown> = { id };
  if (args.status !== undefined) {
    if (typeof args.status !== 'string' || !WORKER_STATUSES.includes(args.status)) return refuse(`status must be one of ${WORKER_STATUSES.join(', ')}: Camp closes a card after review and merge (${toolFor(ctx, 'finish_card')} sends your done)`);
    body.status = args.status;
  }
  for (const k of ['notesAppend', 'brief', 'briefAppend', 'result'] as const) {
    if (args[k] === undefined) continue;
    const v = str(args[k]);
    if (!v) return refuse(`${k} must be a non-empty string`);
    body[k] = v;
  }
  if (args.escalate !== undefined) {
    const e = args.escalate as { reason?: unknown } | null;
    const reason = e && typeof e === 'object' && !Array.isArray(e) ? str(e.reason) : undefined;
    if (!reason) return refuse('escalate must be {reason}: why your model cannot handle the card');
    body.escalate = { reason };
  }
  if (args.stepDone !== undefined) {
    const s = args.stepDone as { step?: unknown; summary?: unknown } | null;
    if (!s || typeof s.step !== 'number' || !Number.isInteger(s.step) || s.step < 1 || typeof s.summary !== 'string' || !s.summary.trim()) return refuse('stepDone needs an integer step (1 or more) and a summary');
    body.stepDone = { step: s.step, summary: s.summary.trim() };
  }
  if (args.tokens !== undefined) {
    const err = tokensError(args.tokens);
    if (err) return refuse(err);
    if ((args.tokens as { limeApproval?: unknown }).limeApproval !== undefined) return refuse('tokens.limeApproval is the harness\'s to write; leave it out');
    body.tokens = args.tokens;
  }
  if (args.waitingOn !== undefined) {
    if (args.waitingOn !== null && args.waitingOn !== 'unity') {
      const err = workerWaitShapeError(args.waitingOn);
      if (err) return refuse(err);
    }
    body.waitingOn = args.waitingOn;
  }
  for (const f of ['symptomCheck', 'cannotReproduce', 'ruleCheck'] as const) if (args[f] !== undefined) body[f] = args[f];
  if (Object.keys(body).length === 1) return refuse(`${toolFor(ctx, 'patch_my_card')} has nothing to change: give at least one field besides id`);
  const payload = { to: 'harness', act: 'task-patch', receiptId: receiptId(), body };
  const file = queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), `patch-${id}`, payload);
  return awaited('patch_card', payload, file, opts);
}

export async function informTool(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  const outboxDir = ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox');
  if (str(args.act) && str(args.act) !== 'inform') return refuse(`${toolFor(ctx, 'inform')} sends act inform only; work reaches an agent as a card`);
  const sent = sendMsg({ to: str(args.to) ?? '', act: 'inform', subject: str(args.subject) ?? '', body: str(args.body) ?? '', hiveRoot: ctx.hiveRoot, agentId: ctx.agentId, outboxDir });
  if (!sent.ok) return refuse(sent.error ?? 'the message was refused');
  return asResponse(true, `queued inform to ${str(args.to)}`);
}

/** Card 3530: queue a friction report for the harness, which writes the ledger row. */
export function reportFrictionTool(args: Record<string, unknown>, ctx: WorkerToolContext): McpToolResponse {
  const what = str(args.what);
  if (!what) return refuse(`${toolFor(ctx, 'report_friction')} needs what: one line on what got in the way; nothing was queued`);
  const card = str(args.card) ?? '';
  const expected = str(args.expected) ?? '';
  queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), 'friction', { to: 'harness', act: FRICTION_ACT, subject: `friction ${card}`.trim(), body: { card, what, expected } });
  return asResponse(true, 'friction recorded for the harness ledger');
}

export async function reviewVerdictTool(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  if (!isReviewer(ctx.hiveRoot, ctx.agentId)) return refuse(`${toolFor(ctx, 'review_verdict')} is for the reviewer agent; other agents do not set merge-review verdicts`);
  const finding = str(args.finding);
  const verdict = str(args.verdict);
  if (!finding || !verdict) return refuse(`${toolFor(ctx, 'review_verdict')} needs finding and verdict`);
  const card = str(args.card);
  const outOfScope = str(args.outOfScope);
  const value = card || args.missed === true
    ? { verdict, ...(card ? { card } : {}), ...(outOfScope ? { outOfScope } : {}), ...(args.missed === true ? { missed: true } : {}) }
    : verdict;
  const check = reviewVerdictsRequest({ verdicts: { [finding]: value } }, judgeableFindingIds(ctx.hiveRoot, readCards(ctx.hiveRoot)));
  if (!check.ok) return refuse(`${check.error}; nothing was queued`);
  const payload = { to: 'harness', act: 'review-verdicts', subject: `review verdict ${finding}`, receiptId: receiptId(), body: { verdicts: check.verdicts } };
  const file = queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), `review-verdict-${finding.replace(/[^A-Za-z0-9]+/g, '-')}`, payload);
  return awaited('review_verdict', payload, file, opts);
}

export async function vaultPassTool(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  if (keeperOf(ctx.hiveRoot) !== ctx.agentId) return refuse(`${toolFor(ctx, 'vault_pass')} is for the vault keeper; other agents put what they learn on their card`);
  const check = vaultPassRequest({ id: args.id, verdict: args.verdict });
  if (!check.ok) return refuse(`${check.error}; nothing was queued`);
  const payload = { to: 'harness', act: VAULT_PASS_ACT, subject: `vault pass ${check.id}`, receiptId: receiptId(), body: { id: check.id, verdict: check.verdict } };
  const file = queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), `vault-pass-${check.id.replace(/[^A-Za-z0-9]+/g, '-')}`, payload);
  return awaited('vault_pass', payload, file, opts);
}

function swapOwn(a: Record<string, unknown>, ctx: WorkerToolContext): McpToolResponse {
  const cardId = str(a.card_id) ?? '';
  const bad = ownCardError(ctx, cardId);
  if (bad) return refuse(bad);
  const r = swapScreenshots({ hiveRoot: ctx.hiveRoot, cardId, images: Array.isArray(a.images) ? a.images.map(String) : [] });
  return { ...(r.ok ? {} : { isError: true }), content: [{ type: 'text', text: JSON.stringify(r) }] };
}

export async function visualVerdictTool(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  if (!isVisualReviewer(ctx.hiveRoot, ctx.agentId)) return refuse(`${toolFor(ctx, 'visual_verdict')} is only for visual reviewer agents (e.g. Snivy)`);
  const check = visualVerdictRequest(args);
  if (!check.ok) return refuse(`${check.error}; nothing was queued`);
  const payload = { to: 'harness', act: VISUAL_VERDICT_ACT, subject: `visual verdict ${check.id}`, receiptId: receiptId(), body: (({ ok: _ok, ...verdict }) => verdict)(check) };
  const file = queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), `visual-verdict-${check.id.replace(/[^A-Za-z0-9]+/g, '-')}`, payload);
  return awaited('visual_verdict', payload, file, opts);
}

export async function handleWorkerToolCall(name: string, args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  try {
    const gone = name === 'finish_card' || name === 'patch_my_card' ? sessionFolderGone(ctx.cwd) : undefined;
    if (gone) return refuse(gone);
    switch (name as CampToolName) {
      case 'finish_card': return await finishCard(args, ctx, opts);
      case 'patch_my_card': return await patchMyCard(args, ctx, opts);
      case 'inform': return await informTool(args, ctx, opts);
      case 'swap_screenshots': return swapOwn(args, ctx);
      case 'report_friction': return reportFrictionTool(args, ctx);
      case 'review_verdict': return await reviewVerdictTool(args, ctx, opts);
      case 'vault_pass': return await vaultPassTool(args, ctx, opts);
      case 'visual_verdict': return await visualVerdictTool(args, ctx, opts);
      default: return refuse(`Unknown tool: ${name}`);
    }
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
}
