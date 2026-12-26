/**
 * Resolves a real rebase conflict at the merge gate (Electron-free; git, the agent runner and the clock are injected).
 *
 * The gate's own rebase of a worker branch onto its target stopped with unmerged paths. Here the same rebase is replayed on a
 * scratch worktree: for each stop a resolver subagent (Read/Grep/Glob/Edit, no shell) edits the conflicted files, the harness
 * checks what it did and continues the rebase, and a read-only reviewer subagent then judges the resolution. Anything short of a
 * parsed {ok: true} verdict is a failure, and the caller falls back to sending the card back. The worker's own checkout and ref
 * are never touched; the result has the shape of a scratch rebase (candidate + rebasedFrom).
 */
import { execFile } from 'node:child_process';
import { realpathSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { campTempDir } from './campTempDir';
import type { CampSuitePlan } from './campMergeSuite';
import { runHelperCommand } from './cardExploration';
import { claudeHelperArgv, helperConclusion, type HelperRun } from './claudeHelper';
import { settingEffort } from './effortSetting';
import { GATE_REBASE, GATE_REBASE_ARGS, type GateResolution, tookAlso } from './gateResolution';
import { cleanGitEnv } from './suiteNode';
import { removeWorktreeGuarded } from './worktreeGuard';

/** Conflicts in a large file need judgment: both roles run on the strongest model. */
export const GATE_RESOLVER_MODEL = 'claude-opus-5-6';
export const GATE_REVIEWER_MODEL = 'claude-opus-5-6';
/** Commits of one branch the gate will resolve a stop for; a longer branch goes back to its worker. */
export const GATE_CONFLICT_MAX_ROUNDS = 8;
export const GATE_RESOLVER_TIMEOUT_MS = 10 * 60_000;
export const GATE_REVIEWER_TIMEOUT_MS = 5 * 60_000;
/** The whole resolution, checked between rounds; each agent run is also bounded on its own. */
export const GATE_CONFLICT_TOTAL_MS = 30 * 60_000;
/** After an abort, how long to wait for the killed run to settle. */
const AGENT_KILL_GRACE_MS = 5_000;
/** Longest diff or listing pasted into a prompt: the argv is one string, and the agent can Read the rest. */
const PROMPT_SECTION_MAX_CHARS = 24_000;
const TARGET_COMMITS_SHOWN = 15;
const VERDICT_WHY_MAX_CHARS = 600;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const REASON_MAX_CHARS = 400;

export interface GitResult { status: number; stdout: string; stderr: string }
export type GateGit = (cwd: string, args: string[], input?: string) => Promise<GitResult>;

export type GateAgentRole = 'resolver' | 'reviewer';
export interface GateAgentRequest { role: GateAgentRole; model: string; prompt: string; cwd: string; timeoutMs: number }
export type GateAgentReply = { ok: true; text: string } | { ok: false; reason: string };
export type GateAgent = (request: GateAgentRequest) => Promise<GateAgentReply>;

export interface GateConflictDeps {
  git: GateGit;
  agent: GateAgent;
  now: () => number;
}

export interface GateConflictInput {
  repo: string;
  target: string;
  branch: string;
  /** The target tip the rebase goes onto. */
  base: string;
  /** The worker tip being rebased. */
  original: string;
  /** What earlier resolutions under `base` kept, one line each: `base` is then a stack of resolved branches, not the target tip. */
  earlier?: string[];
  /** Committed build outputs: the branch's copy is taken to go on, no agent sees them, and the caller must build them from
   *  the result before it lands (gateBuiltFiles.ts). */
  builtFiles?: readonly string[];
  /** Why no agent may work on this branch: a stop with any other file then fails with it. */
  agentRefusal?: string;
}

export type GateConflictOutcome =
  | { ok: true; plan: CampSuitePlan; rounds: number; durationMs: number; /** What the resolver said it kept, one line per stop. */ notes: string[] }
  | { ok: false; reason: string; files: string[]; rounds: number; durationMs: number };

/** Runs git without blocking the main thread; rebases never open an editor. */
export const asyncGit: GateGit = (cwd, args, input) => new Promise((resolve) => {
  const env = { ...cleanGitEnv(), GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' };
  const child = execFile('git', ['-C', cwd, ...args], { env, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER }, (error, stdout, stderr) => {
    const code = (error as { code?: unknown } | null)?.code;
    resolve({ status: error ? (typeof code === 'number' ? code : 1) : 0, stdout: stdout ?? '', stderr: stderr || (error ? error.message : '') });
  });
  child.stdin?.end(input);
});

/** The gate's agents on the claude CLI (the subscription): Camp's own helper runner, no MCP, no hooks. Never throws. */
export function claudeGateAgent(run: HelperRun = runHelperCommand): GateAgent {
  return async ({ role, model, prompt, cwd, timeoutMs }) => {
    let argv;
    try {
      argv = claudeHelperArgv({ task: prompt, model, effort: settingEffort(), ...(role === 'resolver' ? { mode: 'edit' as const, editRoot: realpathSync(cwd) } : { mode: 'read' as const }) });
    } catch (error) {
      return { ok: false, reason: `could not build the ${role} command: ${(error instanceof Error ? error.message : String(error)).slice(0, REASON_MAX_CHARS)}` };
    }
    const abort = new AbortController();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const after = (ms: number): Promise<null> => new Promise((resolve) => { timers.push(setTimeout(() => resolve(null), ms)); });
    try {
      const running = run(argv, cwd, { signal: abort.signal });
      running.catch(() => undefined);
      const out = await Promise.race([running, after(timeoutMs)]);
      if (!out) {
        abort.abort();
        await Promise.race([running.catch(() => null), after(AGENT_KILL_GRACE_MS)]);
        return { ok: false, reason: `the ${role} timed out after ${Math.round(timeoutMs / 60_000)} min` };
      }
      const conclusion = helperConclusion(out.stdout);
      if (out.code !== 0 || !conclusion.ok) return { ok: false, reason: `the ${role} did not finish (claude exit ${out.code ?? 'by signal'}): ${conclusion.text.slice(0, REASON_MAX_CHARS)}` };
      return { ok: true, text: conclusion.text };
    } catch (error) {
      return { ok: false, reason: `the claude CLI could not run the ${role}: ${(error instanceof Error ? error.message : String(error)).slice(0, REASON_MAX_CHARS)}` };
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  };
}

/** Lines that open or close a conflict hunk. */
const MARKER_LINE = /^(?:<{7}|>{7})(?: |$)/gm;
export function markerLineCount(text: string): number {
  return text.match(MARKER_LINE)?.length ?? 0;
}

/** A conflict kind the resolver can fix by editing: both sides changed or both added the file. */
const EDITABLE_CONFLICTS: ReadonlySet<string> = new Set(['UU', 'AA']);

/** Unmerged paths of a stopped rebase with their two-letter status. */
export async function unmergedPaths(git: GateGit, tree: string): Promise<Array<{ path: string; code: string }>> {
  const res = await git(tree, ['status', '--porcelain=v1', '-z']);
  if (res.status !== 0) return [];
  const out: Array<{ path: string; code: string }> = [];
  const entries = res.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    if (code === 'DD' || code.includes('U') || code === 'AA') out.push({ path: entry.slice(3), code });
    if (code[0] === 'R' || code[0] === 'C') i++;
  }
  return out;
}

const cap = (text: string, max = PROMPT_SECTION_MAX_CHARS): string => (text.length > max ? `${text.slice(0, max)}\n[cut at ${max} characters]` : text);
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS);

export function resolverPrompt(o: { files: string[]; commit: string; targetCommits: string; branch: string; target: string; earlier?: string[] }): string {
  return [
    `You are resolving a git rebase conflict in a scratch copy of a repository. Branch ${o.branch} is being rebased onto ${o.target}; the commit being applied is: ${o.commit}`,
    `These files hold unresolved conflict markers (<<<<<<<, =======, >>>>>>>), and only these:\n${o.files.map((f) => `- ${f}`).join('\n')}`,
    `Commits on ${o.target} since the branch forked that touched them:\n${o.targetCommits || '(none listed)'}`,
    ...(o.earlier?.length ? [`Other branches waiting to land on ${o.target} were resolved into this copy just before this one, so their changes are already in the files and must stay:\n${o.earlier.map((n) => `- ${n}`).join('\n')}`] : []),
    'For each file: Read it, work out what the branch change intends and what the target change intends, and Edit the file so it carries both, with every conflict marker removed. Keep the surrounding code as it is.',
    'Rules: edit ONLY the files listed above. Do not create, delete or edit any other file. You have no shell: do not run git or tests. When every marker is gone, reply with one short sentence saying what you kept from each side.'
  ].join('\n\n');
}

export function reviewerPrompt(o: { files: string[]; branch: string; target: string; branchChange: string; targetChange: string; resolution: string }): string {
  return [
    `You are a read-only reviewer of a merge-conflict resolution. Branch ${o.branch} was rebased onto ${o.target} and these files conflicted:\n${o.files.map((f) => `- ${f}`).join('\n')}`,
    `The branch's original change to those files:\n${cap(o.branchChange) || '(empty)'}`,
    `The target's change to those files since the fork:\n${cap(o.targetChange) || '(empty)'}`,
    `The resolved result, as a diff of the target against the resolved branch for those files:\n${cap(o.resolution) || '(empty)'}`,
    'The resolved files are in your working folder: Read them as needed. Decide whether the resolution keeps the intent of BOTH changes, leaves no conflict marker, drops nothing either side added, and stays coherent code. You cannot run anything; judge from the text.',
    'End your reply with exactly one final line of this form and nothing after it: VERDICT: {"ok": true, "why": "<one sentence>"} or VERDICT: {"ok": false, "why": "<what is wrong>"}'
  ].join('\n\n');
}

/** The reviewer's verdict from the last VERDICT line of its reply; null for anything else (missing, malformed, extra keys). */
export function parseVerdict(text: string): { ok: boolean; why: string } | null {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('VERDICT:'));
  const last = lines[lines.length - 1];
  if (!last) return null;
  let data: unknown;
  try { data = JSON.parse(last.slice('VERDICT:'.length).trim()); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { ok, why, ...extra } = data as Record<string, unknown>;
  if (typeof ok !== 'boolean' || typeof why !== 'string' || !why.trim() || Object.keys(extra).length) return null;
  return { ok, why: why.trim().slice(0, VERDICT_WHY_MAX_CHARS) };
}

/** Stages the branch's copy of every built file in a rebase stop, adds each to `took`, and returns the conflicts left. Null when git refused. */
async function takeBuiltFiles(git: GateGit, tree: string, stop: Array<{ path: string; code: string }>, builtFiles: readonly string[], took: Set<string>): Promise<Array<{ path: string; code: string }> | null> {
  const built = stop.filter((s) => builtFiles.includes(s.path) && EDITABLE_CONFLICTS.has(s.code)).map((s) => s.path);
  if (!built.length) return stop;
  // In a rebase "theirs" is the commit being applied. The target's copy could leave that commit empty.
  if ((await git(tree, ['checkout', '--theirs', '--', ...built])).status !== 0) return null;
  if ((await git(tree, ['add', '--', ...built])).status !== 0) return null;
  for (const file of built) took.add(file);
  return stop.filter((s) => !built.includes(s.path));
}

const continueRebase = (git: GateGit, tree: string): Promise<GitResult> => git(tree, ['-c', 'core.editor=true', ...GATE_REBASE, '--continue']);

/** Resolves the conflict of rebasing `original` onto `base` on a scratch worktree, with a reviewed resolution or a reason it failed. */
export async function resolveGateConflict(input: GateConflictInput, deps: GateConflictDeps): Promise<GateConflictOutcome> {
  const { repo, target, branch, base, original } = input;
  const { git, agent, now } = deps;
  const startedAt = now();
  let rounds = 0;
  let conflicted: string[] = [];
  const fail = (reason: string): GateConflictOutcome => ({ ok: false, reason, files: conflicted, rounds, durationMs: now() - startedAt });
  const scratch = campTempDir('gate-conflict');
  const tree = join(scratch, 'tree');
  try {
    const add = await git(repo, ['worktree', 'add', '--quiet', '--detach', tree, original]);
    if (add.status !== 0) return fail(`could not open a scratch worktree at the branch tip: ${oneLine(add.stderr || add.stdout)}`);
    const fork = (await git(repo, ['merge-base', base, original])).stdout.trim();
    if (!fork) return fail('could not find where the branch forks from its target');

    let step = await git(tree, [...GATE_REBASE_ARGS, base]);
    const touched = new Set<string>();
    const took = new Set<string>();
    const notes: string[] = [];
    while (step.status !== 0) {
      if (now() - startedAt > GATE_CONFLICT_TOTAL_MS) return fail(`the resolution passed its ${GATE_CONFLICT_TOTAL_MS / 60_000} min bound`);
      const unmerged = await unmergedPaths(git, tree);
      if (!unmerged.length) return fail(`the rebase stopped without a conflict to resolve: ${oneLine(step.stderr || step.stdout)}`);
      conflicted = unmerged.map((s) => s.path);
      const stop = await takeBuiltFiles(git, tree, unmerged, input.builtFiles ?? [], took);
      if (!stop) return fail('could not take the branch copy of the built files');
      if (!stop.length) {
        step = await continueRebase(git, tree);
        continue;
      }
      conflicted = stop.map((s) => s.path);
      if (input.agentRefusal) return fail(input.agentRefusal);
      if (rounds >= GATE_CONFLICT_MAX_ROUNDS) return fail(`the branch has more than ${GATE_CONFLICT_MAX_ROUNDS} conflicting commits`);
      rounds++;
      const hard = stop.find((s) => !EDITABLE_CONFLICTS.has(s.code));
      if (hard) return fail(`${hard.path} conflicts as ${hard.code} (a delete or rename), which an edit cannot resolve`);

      const applying = (await git(tree, ['log', '-1', '--format=%h %s', 'REBASE_HEAD'])).stdout.trim() || 'unknown';
      const onTarget = await git(repo, ['log', `-${TARGET_COMMITS_SHOWN}`, '--format=%h %s', `${fork}..${base}`, '--', ...conflicted]);
      const markersAtStop = new Map<string, number>();
      for (const file of conflicted) {
        let most = 0;
        for (const stage of [1, 2, 3]) {
          const shown = await git(tree, ['show', `:${stage}:${file}`]);
          if (shown.status === 0) most = Math.max(most, markerLineCount(shown.stdout));
        }
        markersAtStop.set(file, most);
      }

      const resolver = await agent({
        role: 'resolver', model: GATE_RESOLVER_MODEL, cwd: tree, timeoutMs: GATE_RESOLVER_TIMEOUT_MS,
        prompt: resolverPrompt({ files: conflicted, commit: applying, targetCommits: onTarget.stdout.trim(), branch, target, ...(input.earlier ? { earlier: input.earlier } : {}) })
      });
      if (!resolver.ok) return fail(resolver.reason);
      if (oneLine(resolver.text)) notes.push(oneLine(resolver.text));

      // The harness, not the agent, decides what counts as resolved.
      const allowed = new Set(conflicted);
      const changed = (await git(tree, ['diff', '--name-only', '-z'])).stdout.split('\0').filter(Boolean);
      const created = (await git(tree, ['ls-files', '--others', '-z'])).stdout.split('\0').filter(Boolean);
      const outside = [...changed, ...created].filter((f) => !allowed.has(f));
      if (outside.length) return fail(`the resolver changed files outside the conflict: ${outside.slice(0, 5).join(', ')}`);
      for (const file of conflicted) {
        let text: string;
        try { text = await readFile(join(tree, file), 'utf8'); } catch { return fail(`${file} is missing after the resolver ran`); }
        if (markerLineCount(text) > (markersAtStop.get(file) ?? 0)) return fail(`${file} still has conflict markers after the resolver ran`);
      }
      const staged = await git(tree, ['add', '--', ...conflicted]);
      if (staged.status !== 0) return fail(`could not stage the resolved files: ${oneLine(staged.stderr || staged.stdout)}`);
      for (const file of conflicted) touched.add(file);
      step = await continueRebase(git, tree);
    }

    const resolvedTip = (await git(tree, ['rev-parse', 'HEAD'])).stdout.trim();
    if (!resolvedTip || (await git(repo, ['merge-base', '--is-ancestor', base, resolvedTip])).status !== 0) return fail('could not verify the resolved branch against its target');
    const files = [...touched];
    if (!files.length) return { ok: true, plan: { repo, base, candidate: resolvedTip, rebasedFrom: original }, rounds, durationMs: now() - startedAt, notes };
    conflicted = files;

    const [branchChange, targetChange, resolution] = await Promise.all([
      git(repo, ['diff', '--no-prefix', fork, original, '--', ...files]),
      git(repo, ['diff', '--no-prefix', fork, base, '--', ...files]),
      git(repo, ['diff', '--no-prefix', base, resolvedTip, '--', ...files])
    ]);
    const review = await agent({
      role: 'reviewer', model: GATE_REVIEWER_MODEL, cwd: tree, timeoutMs: GATE_REVIEWER_TIMEOUT_MS,
      prompt: reviewerPrompt({ files, branch, target, branchChange: branchChange.stdout, targetChange: targetChange.stdout, resolution: resolution.stdout })
    });
    if (!review.ok) return fail(`the resolution review did not run: ${review.reason}`);
    const verdict = parseVerdict(review.text);
    if (!verdict) return fail('the resolution review ended with no readable verdict');
    if (!verdict.ok) return fail(`the resolution review rejected it: ${verdict.why}`);
    const record: GateResolution = {
      resolved: resolvedTip, original, base, target, branch, files, ...(took.size ? { took: [...took] } : {}),
      verdict: { ok: true, why: verdict.why }, resolvedAt: new Date(now()).toISOString()
    };
    return { ok: true, plan: { repo, base, candidate: resolvedTip, rebasedFrom: original, resolution: record }, rounds, durationMs: now() - startedAt, notes };
  } finally {
    await removeWorktreeGuarded(tree, { reason: 'gate conflict scratch tree', force: 1 }, (a) => git(repo, a)).out;
    rmSync(scratch, { recursive: true, force: true });
    await git(repo, ['worktree', 'prune']);
  }
}

/** A held resolution moved onto `base`: the commits it added on top of the base it was resolved on, replayed there on a scratch
 *  worktree. Null when they do not apply cleanly (the caller resolves again) or nothing is left to land. A conflict in
 *  `builtFiles` alone counts as clean: the caller builds those from the result, so the carried record drops its own mark. */
export async function carryGateResolution(repo: string, base: string, held: GateResolution, deps: Pick<GateConflictDeps, 'git' | 'now'>, builtFiles: readonly string[] = []): Promise<GateResolution | null> {
  const { git, now } = deps;
  const scratch = campTempDir('gate-carry');
  const tree = join(scratch, 'tree');
  try {
    if ((await git(repo, ['worktree', 'add', '--quiet', '--detach', tree, held.resolved])).status !== 0) return null;
    let step = await git(tree, [...GATE_REBASE_ARGS, '--onto', base, held.base]);
    const took = new Set<string>();
    while (step.status !== 0) {
      const stop = await unmergedPaths(git, tree);
      const left = stop.length ? await takeBuiltFiles(git, tree, stop, builtFiles, took) : null;
      if (!left || left.length) return null;
      step = await continueRebase(git, tree);
    }
    const tip = (await git(tree, ['rev-parse', 'HEAD'])).stdout.trim();
    if (!tip || tip === base || (await git(repo, ['merge-base', '--is-ancestor', base, tip])).status !== 0) return null;
    const { builtFiles: _spent, builtWith: _with, ...kept } = held;
    const all = tookAlso(held.took, took);
    return { ...kept, ...(all.length ? { took: all } : {}), resolved: tip, base, resolvedAt: new Date(now()).toISOString() };
  } finally {
    await removeWorktreeGuarded(tree, { reason: 'gate conflict scratch tree', force: 1 }, (a) => git(repo, a)).out;
    rmSync(scratch, { recursive: true, force: true });
    await git(repo, ['worktree', 'prune']);
  }
}
