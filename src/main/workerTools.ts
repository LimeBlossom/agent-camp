/**
 * Camp MCP tools for card workers (card 2480): finish_card, patch_my_card, inform.
 * They replace the hand-written end-of-card ritual (commit, brief, done, ack) and the
 * hand-written outbox JSON, and refuse a malformed field with the reason before any
 * outbox file is written. Workers never set a card done: finish_card sends the done to the Boss.
 */

import * as fs from 'node:fs';
import { INTEGRATION_BRANCH } from './harnessFfMerge';
import { stripAiCoAuthor } from './mergePreflight';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TESTS_READY_EVIDENCE_MAX_CHARS, TOKENS_SHAPE, tokensError } from '../shared/closeFields';
import { WORKER_WAIT_FORMS, workerWaitShapeError } from '../shared/waitingOn';
import { branchCarries } from './cardClone';
import { isReviewerRole, reviewReportError } from '../shared/reviewReport';
import { cardSteps } from '../shared/cardSteps';
import { FRICTION_ACT } from './friction';
import { judgeableFindingIds, reviewVerdictsRequest } from './reviewVerdicts';
import { VAULT_PASS_ACT, vaultPassRequest } from './vaultPass';
import { VISUAL_VERDICT_ACT, isVisualReviewerRole, visualVerdictRequest } from './visualVerdict';
import { keeperOf } from './vaultKeeper';
import { projectEntry } from './projects';
import { swapScreenshots } from './screenshotSwap';
import { isMountLink } from './mountLinks';
import { noRepoCard } from './noRepoCard';
import { awaitQueuedEdit, sendMsg, type McpToolDefinition, type McpToolResponse } from './campTools';

/** The one address a worker's done goes to. */
const BOSS_ADDRESS = 'boss';
const SUBJECT_MAX_CHARS = 100;
const COMMIT_TITLE_MAX_CHARS = 70;
const GIT_TIMEOUT_MS = 60_000;

export const WORKER_PATCH_FIELDS = ['id', 'status', 'notesAppend', 'brief', 'briefAppend', 'result', 'escalate', 'stepDone', 'tokens', 'waitingOn', 'symptomCheck', 'cannotReproduce'] as const;
/** A worker only ever moves its own card to doing; done is the Boss's. */
const WORKER_STATUSES = ['doing'];

export const WORKER_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'finish_card',
    description: 'Finish your card in one call: commits the named paths (and anything already staged), writes your brief, sends the done (with the tests-ready handoff when uncovered is given) to the Boss and files the card\'s inbox notices. Refuses, writing nothing, when the tree has dirty files outside paths and the staged set (the list comes back), or when brief or summary is empty. Returns one line: what landed, or the first thing that failed. Never pushes: Camp merges and pushes. tokens (Token cost) ride on the done when your diff adds or removes session starts, wakes, mails or nudges.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Your card id' },
        brief: { type: 'string', description: 'Handoff brief: what was done, where, how it was checked' },
        summary: { type: 'string', description: 'One-line outcome; the commit message when commitMessage is not given, and the done subject' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Repo-relative files to stage and commit; omit when everything is already staged or committed' },
        commitMessage: { type: 'string', description: `Commit message: a title of at most ${COMMIT_TITLE_MAX_CHARS} characters, a blank line, then 5-7 one-line bullets (default: summary, refused when its first line is longer)` },
        uncovered: { type: 'array', description: 'Tests-only handoff: one entry per original step the tests do not cover ([] when every step has a test)', items: { type: 'object', properties: { step: { type: 'number' }, why: { type: 'string' } }, required: ['step', 'why'] } },
        testsHead: { type: 'string', description: 'Tests-only handoff, sent with uncovered: the commit that holds your failing tests, when your worktree is already past it (the fix is committed on top). Must be that commit or an ancestor of your head; the base check runs there. Default: the newest commit whose whole diff from the base touches only test/ paths, else your worktree head.' },
        evidence: { type: 'string', description: `Tests-only handoff, sent with uncovered: the pasted run of these tests against the old code (failing, or hung and killed), or with your fix reverted, as text; at most ${TESTS_READY_EVIDENCE_MAX_CHARS} characters. Needed when the diff changes only test files and the tests pass on the merge base.` },
        tokens: { type: 'object', description: TOKENS_SHAPE, properties: { net: { type: 'string', enum: ['lower', 'same', 'higher'] }, adds: { type: 'string' }, removes: { type: 'string' }, payer: { type: 'string' }, reason: { type: 'string' } }, required: ['net', 'adds', 'removes', 'payer', 'reason'] },
        testsRun: { type: 'string', description: 'What you ran and the result, verbatim counts' },
        ack: { type: 'array', items: { type: 'string' }, description: 'Extra inbox message ids to file (messages naming the card are filed anyway)' }
      },
      required: ['cardId', 'brief', 'summary']
    }
  },
  {
    name: 'patch_my_card',
    description: 'Patch your own card: status doing, notesAppend, brief, briefAppend, result, escalate {reason}, stepDone {step, summary}, tokens (Token cost, before finish_card on a PokeCamp card), waitingOn (park the card, or null with a notesAppend to lift). Returns after the harness applied or refused it. Never sets done: finish_card does that.',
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
export const REVIEWER_MCP_TOOLS: McpToolDefinition[] = [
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
export const KEEPER_MCP_TOOLS: McpToolDefinition[] = [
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
export const VISUAL_REVIEWER_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'visual_verdict',
    description: 'Record your visual PASS or FAIL on a card at its current branch head against an exact still image. The harness hashes the image, checks it postdates the head commit, and stores the verdict on the card.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The card id' },
        verdict: { type: 'string', enum: ['PASS', 'FAIL'], description: 'PASS or FAIL' },
        head: { type: 'string', description: 'Git commit SHA of the branch head being judged' },
        imagePath: { type: 'string', description: 'Absolute path to the full still image you judged' },
        question: { type: 'string', description: 'What visual check or question you judged' }
      },
      required: ['id', 'verdict', 'head', 'imagePath', 'question']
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

interface CardRow { reviewOf?: { card?: string; head?: string }; owedVerdictsFor?: string[]; id?: string; assignee?: string; status?: string; branch?: string; resolvedBranch?: string; project?: string; testsReady?: { branch?: string; worktree?: string } }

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
function ownCardError(ctx: WorkerToolContext, id: string): string | undefined {
  const { card, error } = readCard(ctx.hiveRoot, id);
  if (!card) return error;
  if (card.assignee !== ctx.agentId) return `card ${id} belongs to ${card.assignee ?? 'nobody'}, not you`;
  return undefined;
}

const INTEGRATION_BRANCHES: string[] = Object.values(INTEGRATION_BRANCH);

/** The worktree finish_card works in: where the card's own branch (testsReady, else card.branch) is checked out, found from the
 *  session cwd's repo or the card's recorded worktree. The card's project repo (projects.json) is searched before the cwd's repo. A card naming no branch uses the cwd. A named branch checked out nowhere,
 *  or a named project with no usable projects.json entry, is refused, never answered with the cwd's head. */
function cardWorktree(ctx: WorkerToolContext, cardId: string): { cwd: string; error?: undefined } | { cwd: string; error: string } {
  const card = readCard(ctx.hiveRoot, cardId).card;
  const want = str(card?.testsReady?.branch) ?? str(card?.branch);
  const project = str(card?.project);
  const projectRepo = project ? projectEntry(ctx.hiveRoot, project) : undefined;
  const repoPath = projectRepo?.ok ? projectRepo.entry.repo ?? undefined : undefined;
  // A named project whose repo cannot be found is refused: the session cwd may hold another repo, even a same-named branch.
  const lookupGap = projectRepo && !projectRepo.ok ? `project ${project}'s repo was not looked up (${projectRepo.error})`
    : repoPath && !fs.existsSync(repoPath) ? `project ${project}'s repo ${repoPath} does not exist`
    : repoPath && !git(repoPath, ['rev-parse', '--git-dir']).ok ? `project ${project}'s repo ${repoPath} is not a git repository` : undefined;
  if (lookupGap) return { cwd: ctx.cwd, error: `card ${cardId}: ${lookupGap}; fix its projects.json entry, then run finish_card again` };
  if (!want) {
    // No branch to check the cwd against: the integration branch or a detached head is certainly not the card's work.
    const here = git(ctx.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const on = here.ok ? here.out : '';
    if (on === 'HEAD' || INTEGRATION_BRANCHES.includes(on)) return { cwd: ctx.cwd, error: `card ${cardId} names no branch and ${ctx.cwd} is ${on === 'HEAD' ? 'on a detached head' : `on ${on}`}, so its head is not the card's work; set the card's branch (patch_my_card) or run finish_card from the worktree holding the card's branch` };
    return { cwd: ctx.cwd };
  }
  // The card's own repos come first: a same-named branch in the session repo must not win.
  const recorded = str(card?.testsReady?.worktree);
  // The session repo is searched only when the card names neither a recorded worktree nor a project repo.
  const named = [recorded, repoPath].filter((a): a is string => !!a);
  const anchors = (named.length ? named : [ctx.cwd]).filter(a => fs.existsSync(a));
  for (const anchor of anchors) {
    const list = git(anchor, ['worktree', 'list', '--porcelain']);
    if (!list.ok) continue;
    let dir: string | undefined;
    for (const line of list.out.split('\n')) {
      if (line.startsWith('worktree ')) dir = line.slice('worktree '.length);
      else if (line === `branch refs/heads/${want}` && dir) return { cwd: dir };
    }
  }
  const searched = [recorded && `the card's recorded worktree ${recorded}`, repoPath && `project ${project}'s repo ${repoPath}`, !named.length && `the session repo ${ctx.cwd}`].filter(Boolean).join(', ');
  return { cwd: ctx.cwd, error: `card ${cardId} is on branch ${want}, which is not checked out in ${searched}; run finish_card from the worktree holding that branch` };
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
  const todo = `Commit your work in your own worktree (the one you committed in${own ? `, under ${own}` : ''}) and call finish_card from there; its head is what the done binds.`;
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

/** Card 424: bases a branch forks from, the order redOnBase resolves them in. */
const TESTS_BASE_REFS = ['refs/heads/lime/local', 'refs/heads/main', 'refs/heads/master'];
const TESTS_DIR_PREFIX = 'test/';

/**
 * Card 424: the commit a testsReady declares by default. The newest commit, walking up from the merge base, whose whole
 * diff from the base touches only test/ paths; a worktree already at the fix commit on top still declares the tests
 * commit under it. The worktree head when no such commit exists (the head itself is the tests commit, or none is tests-only).
 */
function testsPrefixHead(cwd: string, sha: string): string {
  const ref = TESTS_BASE_REFS.find((r) => git(cwd, ['rev-parse', '--verify', '--quiet', r]).ok);
  const mb = ref ? git(cwd, ['merge-base', sha, ref]) : undefined;
  if (!mb?.ok || !mb.out) return sha;
  const commits = git(cwd, ['rev-list', '--reverse', `${mb.out}..${sha}`]);
  if (!commits.ok) return sha;
  let last = sha;
  let found = false;
  for (const c of commits.out.split('\n').filter(Boolean)) {
    const diff = git(cwd, ['diff', '--name-only', mb.out, c]);
    const paths = diff.out.split('\n').filter(Boolean);
    if (!diff.ok || !paths.length || !paths.every((p) => p.startsWith(TESTS_DIR_PREFIX))) break;
    last = c;
    found = true;
  }
  return found ? last : sha;
}

function git(cwd: string, args: string[]): { ok: boolean; out: string; raw: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
  const raw = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0, out: raw.trim(), raw };
}

/** Porcelain rows as repo-relative paths (a rename counts as its new path). */
export function dirtyPaths(cwd: string): string[] | undefined {
  const r = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!r.ok) return undefined;
  const parts = r.raw.split('\0').filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const row = parts[i];
    if (!(row.startsWith('?? ') && isMountLink(cwd, row.slice(3)))) files.push(row.slice(3));
    if (row[0] === 'R' || row[0] === 'C') i++;
  }
  return files;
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
    if (!wanted.has(f) && !text.includes(cardId)) continue;
    let actionRequired = false;
    try { actionRequired = (JSON.parse(text) as { action_required?: unknown }).action_required === true; } catch { /* file it anyway */ }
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
 * Queues the done with a receiptId and waits for a harness refusal. The wait ends at the first receipt, or when the harness has taken the file
 * (renamed it away) with no refusal. The done is never withdrawn: a held or accepted done stays the harness's, so finish_card reports success.
 */
async function queueDone(outboxDir: string, slug: string, payload: Record<string, unknown>, opts: WorkerToolOpts): Promise<McpToolResponse | undefined> {
  const id = receiptId();
  const file = queue(outboxDir, slug, { ...payload, receiptId: id });
  const receiptPath = path.join(outboxDir, '.receipts', `${id}.json`);
  const end = Date.now() + (opts.timeoutMs ?? DONE_REFUSAL_WAIT_MS);
  const read = (): { outcome?: string; reason?: string } | undefined => {
    try { const r = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as { outcome?: string; reason?: string }; try { fs.unlinkSync(receiptPath); } catch { /* best effort */ } return r; } catch { return undefined; }
  };
  for (;;) {
    const r = read();
    if (r) return r.outcome === 'refused' ? asResponse(false, JSON.stringify({ ok: false, reason: r.reason ?? 'the harness refused the done', note: 'done refused', tool: 'finish_card' })) : undefined;
    if (!fs.existsSync(file)) { const late = read(); return late?.outcome === 'refused' ? asResponse(false, JSON.stringify({ ok: false, reason: late.reason ?? 'the harness refused the done', note: 'done refused', tool: 'finish_card' })) : undefined; }
    if (Date.now() >= end) return undefined;
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? DONE_REFUSAL_POLL_MS));
  }
}

/** A harness refusal reaches the worker as {ok:false, reason} with the harness's reason verbatim, the shape patch_card returns. */
function harnessRefusal(prefix: string, r: McpToolResponse): McpToolResponse {
  return asResponse(false, JSON.stringify({ ok: false, reason: refusedReason(r), note: prefix, tool: 'finish_card' }));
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
    return refuse(`${cardId} is a review card: finish_card needs the review parameter, your typed review object {card, head, verdict, fixes, escalate, coverage, tokens, leftovers, reviewVerdicts}. Nothing was committed or sent.`);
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

export async function finishCard(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  const cardId = str(args.cardId);
  const brief = str(args.brief);
  const summary = str(args.summary);
  if (!cardId) return refuse('finish_card needs cardId');
  if (!brief) return refuse('finish_card needs a brief: what was done, where, and how it was checked. Nothing was committed or sent.');
  if (!summary) return refuse('finish_card needs a summary line. Nothing was committed or sent.');
  const bad = pathsError(args.paths) ?? uncoveredError(args.uncovered) ?? evidenceError(args.evidence, args.uncovered) ?? (args.testsHead !== undefined && !Array.isArray(args.uncovered) ? 'testsHead goes with uncovered: testsReady is sent only with uncovered, so pass uncovered ([] when every step has a test) with the testsHead' : undefined);
  if (bad) return refuse(`${bad}. Nothing was committed or sent.`);
  const own = ownCardError(ctx, cardId);
  if (own) return refuse(`${own}. Nothing was committed or sent.`);
  if (readCard(ctx.hiveRoot, cardId).card?.owedVerdictsFor) return refuse(`${cardId} needs no finish_card: record a verdict for every finding it lists, and Camp closes it when the last one lands. Nothing was sent.`);
  if (readCard(ctx.hiveRoot, cardId).card?.reviewOf && isReviewer(ctx.hiveRoot, ctx.agentId)) return finishReviewCard(args, ctx, cardId, summary, brief);
  if (args.tokens !== undefined) {
    const err = tokensError(args.tokens) ?? ((args.tokens as { limeApproval?: unknown }).limeApproval !== undefined ? 'tokens.limeApproval is the harness\'s to write; leave it out' : undefined);
    if (err) return refuse(`${err}. Nothing was committed or sent.`);
  }
  const outboxDir = ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox');
  const inboxDir = ctx.inboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'inbox');

  // A card with no project, branch or tests handoff, run from a non-git scratch dir, has no repo work: record the result and close with no merge.
  if (noRepoCard(readCard(ctx.hiveRoot, cardId).card) && !git(ctx.cwd, ['rev-parse', '--git-dir']).ok) {
    if (Array.isArray(args.uncovered)) return refuse('uncovered sends tests-ready, which needs a git branch; this card has none. Nothing was committed or sent.');
    const noRepoPatch = { to: 'harness', act: 'task-patch', receiptId: receiptId(), body: { id: cardId, brief, result: summary, ...(args.tokens !== undefined ? { tokens: args.tokens } : {}) } };
    const noRepoFile = queue(outboxDir, `patch-${cardId}`, noRepoPatch);
    const noRepoPatched = await awaited('patch_card', noRepoPatch, noRepoFile, opts);
    if (noRepoPatched.isError) return harnessRefusal('brief not written, done not sent', noRepoPatched);
    const noRepoTests = str(args.testsRun);
    const noRepoDone = await queueDone(outboxDir, `done-${cardId}`, { to: BOSS_ADDRESS, act: 'done', cardId, noRepo: true, subject: `${cardId}: ${summary}`.slice(0, SUBJECT_MAX_CHARS), body: [summary, 'No repo work (no project or branch); closes with merge:false.', ...(noRepoTests ? [`Tests: ${noRepoTests}`] : []), 'Brief is on the card.'].join('\n') }, opts);
    if (noRepoDone) return noRepoDone;
    const noRepoAck = ackInbox(inboxDir, cardId, Array.isArray(args.ack) ? (args.ack as unknown[]).filter((a): a is string => typeof a === 'string') : []);
    return asResponse(true, `no repo work; brief written; done sent to the Boss (closes with no merge); ${noRepoAck.filed} inbox notice(s) filed${noRepoAck.kept.length ? `; action-required kept (hive-ack <id> --action): ${noRepoAck.kept.join(', ')}` : ''}.`);
  }
  const bound = cardWorktree(ctx, cardId);
  if (bound.error) return refuse(`${bound.error}. Nothing was committed or sent.`);
  const cwd = bound.cwd;
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch.ok) return refuse(`${cwd} is not a git worktree: ${branch.out}`);
  const typed = readCard(ctx.hiveRoot, cardId).card;
  if (!branchCarries(branch.out, cardId) && branch.out !== typed?.branch && branch.out !== typed?.resolvedBranch && branch.out !== typed?.testsReady?.branch) {
    return refuse(`the worktree is on ${branch.out}, which is not ${cardId}'s branch (<agent>/${cardId}). Check out the card's branch first. Nothing was committed or sent.`);
  }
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
  const message = stripAiCoAuthor(str(args.commitMessage) ?? summary);
  if (!message) return refuse(`${str(args.commitMessage) ? 'commitMessage' : 'summary'} holds only an AI co-author line. Write a title. Nothing was committed or sent.`);
  const title = message.split('\n')[0];
  if ((toAdd.length || stagedPaths(cwd).length) && title.length > COMMIT_TITLE_MAX_CHARS) {
    return refuse(`the commit title is ${title.length} characters; keep it under ${COMMIT_TITLE_MAX_CHARS + 1}. Pass commitMessage: a short title, a blank line, then 5-7 one-line bullets. Nothing was committed or sent.`);
  }
  if (toAdd.length) {
    const add = git(cwd, ['add', '--', ...toAdd]);
    if (!add.ok) return refuse(`git add failed: ${add.out}`);
  }
  if (stagedPaths(cwd).length) {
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

  const patchBody: Record<string, unknown> = { id: cardId, brief, result: summary, ...(args.tokens !== undefined ? { tokens: args.tokens } : {}) };
  if (Array.isArray(args.uncovered)) patchBody.testsReady = { branch: branch.out, worktree: cwd, head: declaredHead, uncovered: args.uncovered, ...(str(args.evidence) ? { evidence: str(args.evidence) } : {}) };
  const patchPayload = { to: 'harness', act: 'task-patch', receiptId: receiptId(), body: patchBody };
  const patchFile = queue(outboxDir, `patch-${cardId}`, patchPayload);
  const patched = await awaited('patch_card', patchPayload, patchFile, opts);
  if (patched.isError) return harnessRefusal(`${committed ? `committed ${sha.slice(0, 9)}, ` : ''}brief not written, done not sent`, patched);

  const tests = str(args.testsRun);
  const doneBody = [summary, `Branch ${branch.out} @ ${sha}${committed ? ' (committed by finish_card)' : ''}.`, ...(tests ? [`Tests: ${tests}`] : []), 'Brief is on the card.'].join('\n');
  const doneRefused = await queueDone(outboxDir, `done-${cardId}`, { to: BOSS_ADDRESS, act: 'done', cardId, subject: `${cardId}: ${summary}`.slice(0, SUBJECT_MAX_CHARS), body: doneBody }, opts);
  if (doneRefused) return doneRefused;

  const extra = Array.isArray(args.ack) ? (args.ack as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const acked = ackInbox(inboxDir, cardId, extra);
  return asResponse(true, `${committed ? `committed ${sha.slice(0, 9)} on ${branch.out}` : `no new commit (head ${sha.slice(0, 9)} on ${branch.out})`}; brief written; done sent to the Boss${Array.isArray(args.uncovered) ? ' with tests-ready' : ''}; ${acked.filed} inbox notice(s) filed${acked.kept.length ? `; action-required kept (hive-ack <id> --action): ${acked.kept.join(', ')}` : ''}.`);
}

export async function patchMyCard(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  const unknown = Object.keys(args).filter((k) => !(WORKER_PATCH_FIELDS as readonly string[]).includes(k));
  if (unknown.length) return refuse(`patch_my_card has no field ${unknown.join(', ')}; fields: ${WORKER_PATCH_FIELDS.join(', ')}`);
  const id = str(args.id);
  if (!id) return refuse('patch_my_card needs id');
  const own = ownCardError(ctx, id);
  if (own) return refuse(own);
  const body: Record<string, unknown> = { id };
  if (args.status !== undefined) {
    if (typeof args.status !== 'string' || !WORKER_STATUSES.includes(args.status)) return refuse(`status must be one of ${WORKER_STATUSES.join(', ')}: Camp closes a card after review and merge (finish_card sends your done)`);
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
  for (const f of ['symptomCheck', 'cannotReproduce'] as const) if (args[f] !== undefined) body[f] = args[f];
  if (Object.keys(body).length === 1) return refuse('patch_my_card has nothing to change: give at least one field besides id');
  const payload = { to: 'harness', act: 'task-patch', receiptId: receiptId(), body };
  const file = queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), `patch-${id}`, payload);
  return awaited('patch_card', payload, file, opts);
}

export async function informTool(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  const outboxDir = ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox');
  if (str(args.act) && str(args.act) !== 'inform') return refuse('inform sends act inform only; work reaches an agent as a card');
  const sent = sendMsg({ to: str(args.to) ?? '', act: 'inform', subject: str(args.subject) ?? '', body: str(args.body) ?? '', hiveRoot: ctx.hiveRoot, agentId: ctx.agentId, outboxDir });
  if (!sent.ok) return refuse(sent.error ?? 'inform refused');
  return asResponse(true, `queued inform to ${str(args.to)}`);
}

/** Card 3530: queue a friction report for the harness, which writes the ledger row. */
export function reportFrictionTool(args: Record<string, unknown>, ctx: WorkerToolContext): McpToolResponse {
  const what = str(args.what);
  if (!what) return refuse('report_friction needs what: one line on what got in the way; nothing was queued');
  const card = str(args.card) ?? '';
  const expected = str(args.expected) ?? '';
  queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), 'friction', { to: 'harness', act: FRICTION_ACT, subject: `friction ${card}`.trim(), body: { card, what, expected } });
  return asResponse(true, 'friction recorded for the harness ledger');
}

export async function reviewVerdictTool(args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  if (!isReviewer(ctx.hiveRoot, ctx.agentId)) return refuse('review_verdict is for the reviewer agent; other agents do not set merge-review verdicts');
  const finding = str(args.finding);
  const verdict = str(args.verdict);
  if (!finding || !verdict) return refuse('review_verdict needs finding and verdict');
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
  if (keeperOf(ctx.hiveRoot) !== ctx.agentId) return refuse('vault_pass is for the vault keeper; other agents put what they learn on their card');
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
  if (!isVisualReviewer(ctx.hiveRoot, ctx.agentId)) return refuse('visual_verdict is only for visual reviewer agents (e.g. Snivy)');
  const check = visualVerdictRequest(args);
  if (!check.ok) return refuse(`${check.error}; nothing was queued`);
  const payload = { to: 'harness', act: VISUAL_VERDICT_ACT, subject: `visual verdict ${check.id}`, receiptId: receiptId(), body: { id: check.id, verdict: check.verdict, head: check.head, imagePath: check.imagePath, question: check.question } };
  const file = queue(ctx.outboxDir ?? path.join(ctx.hiveRoot, 'agents', ctx.agentId, 'outbox'), `visual-verdict-${check.id.replace(/[^A-Za-z0-9]+/g, '-')}`, payload);
  return awaited('visual_verdict', payload, file, opts);
}

export async function handleWorkerToolCall(name: string, args: Record<string, unknown>, ctx: WorkerToolContext, opts: WorkerToolOpts = {}): Promise<McpToolResponse> {
  try {
    switch (name) {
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
