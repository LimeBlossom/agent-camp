/**
 * Build outputs a repo commits (WWR's Core DLLs) at the merge gate. Git cannot merge them, and a copy taken from one side
 * does not hold the other side's source, so the gate builds them again from the merged source on a scratch worktree and
 * commits only those files. The worker's checkout and ref and the main tree are never touched.
 */
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { removeTreeSync } from './removeTree';
import { inGateScope } from './agentScope';
import type { CampSuiteEvidence, CampSuitePlan } from './campMergeSuite';
import { campTempDir } from './campTempDir';
import type { GateGit } from './gateConflict';
import { type GateResolution, gateResolutionsOf, tookAlso, withGateResolution } from './gateResolution';
import { execGateJob, NO_BUILD_SERVERS } from './gateJob';
import { currentGateCpuWeight } from './gtGateLane';
import type { GitCmd } from './gtMergeSuite';
import { laneError } from './gtLaneOutput';
import { defaultGit, type QueuedCampSuite } from './harnessFfMerge';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import type { ExecInGroupError } from './jobDeadline';
import { cleanGitEnv } from './suiteNode';
import { removeWorktreeGuarded } from './worktreeGuard';

/** One repo's committed build outputs. Paths are repo paths. */
export interface BuiltFiles {
  /** The files the build writes; the gate commits these and nothing else. */
  files: string[];
  /** What the build reads. A trailing slash names a folder. */
  sources: string[];
  /** The build, run at the root of a scratch worktree: a program and its arguments, no shell. */
  command: string[];
}

/** The repos whose merges Camp gates itself, by merge kind. */
const GATED_KINDS: readonly string[] = ['GT', 'Camp'];

export const GATE_BUILT_FILES_DEFAULT: Readonly<Record<string, BuiltFiles>> = {
  GT: {
    files: ['Assets/Plugins/GravityTactics.Core.dll', 'Assets/_Project/Plugins/Editor/GravityTactics.Core.Dev.dll'],
    sources: ['Core/', 'Core.Dev/', 'scripts/build-core.sh', 'Directory.Build.props', 'Directory.Build.targets', 'global.json'],
    command: ['bash', 'scripts/build-core.sh']
  }
};

export const GATE_BUILD_TIMEOUT_MS = 10 * 60_000;
const COMMIT_IDENTITY = ['-c', 'user.name=Camp', '-c', 'user.email=camp@localhost', '-c', 'commit.gpgsign=false'];
const COMPILE_ERROR = /: error CS\d+:/;
const COMPILE_ERRORS_SHOWN = 10;
const COMPILE_ERROR_MAX_CHARS = 300;
const BUILT_HEADS_KEPT = 50;
const SHORT_SHA = 8;
const GLOB_CHARS = /[*?[\]\\]/;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const covers = (source: string, path: string): boolean => (source.endsWith('/') ? path.startsWith(source) : path === source);

function plainPath(value: unknown, folderAllowed: boolean): value is string {
  if (typeof value !== 'string' || !value || /^[-:]/.test(value) || GLOB_CHARS.test(value)) return false;
  const parts = value.split('/');
  if (folderAllowed && parts.length > 1 && !parts[parts.length - 1]) parts.pop();
  return parts.every((part) => part && part !== '.' && part !== '..');
}

/** Why a repo's entry cannot be used, or undefined when it can. */
function entryProblem(entry: unknown): string | undefined {
  if (!isObject(entry)) return 'not an object';
  const { files, sources, command } = entry;
  if (!Array.isArray(files) || !files.length || !files.every((f) => plainPath(f, false))) return 'files must list plain repo paths';
  if (!Array.isArray(sources) || !sources.length || !sources.every((s) => plainPath(s, true))) return 'sources must list plain repo paths';
  if (!Array.isArray(command) || !command.length || !command.every((c) => typeof c === 'string' && c)) return 'command must list a program and its arguments';
  const inSource = files.find((f) => sources.some((s) => covers(s, f)));
  return inSource === undefined ? undefined : `${inSource} is listed as both built and source`;
}

/** The gateBuiltFiles setting as the gate uses it: an entry replaces that repo's default, and a bad one is refused so the
 *  default stands. */
export function gateBuiltFiles(value: unknown): { builds: Record<string, BuiltFiles>; refused: string[] } {
  const builds: Record<string, BuiltFiles> = { ...GATE_BUILT_FILES_DEFAULT };
  if (value === undefined || value === null) return { builds, refused: [] };
  if (!isObject(value)) return { builds, refused: ['(not an object)'] };
  const refused: string[] = [];
  for (const [kind, entry] of Object.entries(value)) {
    const problem = GATED_KINDS.includes(kind) ? entryProblem(entry) : `no gated repo has this name (use ${GATED_KINDS.join(' or ')})`;
    if (problem) refused.push(`${kind}: ${problem}`);
    else builds[kind] = entry as BuiltFiles;
  }
  return { builds, refused };
}

const refusedLogged = new WeakMap<HiveManager, string>();

/** The built files of the repo a queued merge lands in, read from the setting now; undefined when it has none. */
export function builtFilesFor(hive: HiveManager, plan: Pick<QueuedCampSuite, 'kind'>): BuiltFiles | undefined {
  const { builds, refused } = gateBuiltFiles(hive.ffMergeDeps?.gateBuiltFiles?.());
  const seen = refused.join('\n');
  if (seen !== (refusedLogged.get(hive) ?? '')) {
    refusedLogged.set(hive, seen);
    if (refused.length) hive.appendLog({ kind: 'gate-built-files-refused', refused, reason: 'the gateBuiltFiles setting has entries the gate cannot use; the defaults stand for them' });
  }
  return builds[plan.kind ?? 'Camp'];
}

/** The distinct compiler errors in a build's output, without the scratch path and the project each line repeats. */
export function compileErrors(output: string, tree: string): string[] {
  const lines = output.split('\n').filter((l) => COMPILE_ERROR.test(l))
    .map((l) => l.trim().replaceAll(`${tree}/`, '').replace(/ \[[^\]]*\]$/, '').slice(0, COMPILE_ERROR_MAX_CHARS));
  return [...new Set(lines)].slice(0, COMPILE_ERRORS_SHOWN);
}

/** Runs a repo's build in `tree`, a scratch worktree. `errors` is empty when it built and holds the compiler's lines when the
 *  source does not compile. Throws when the build failed for any other reason: that says nothing about the branch. */
export async function runGateBuild(tree: string, build: BuiltFiles, signal?: AbortSignal): Promise<{ errors: string[] }> {
  // Removed first, so a build that writes elsewhere or skips its output cannot pass off the committed copy as its own.
  for (const file of build.files) rmSync(join(tree, file), { force: true });
  const run = inGateScope(build.command[0], build.command.slice(1), currentGateCpuWeight());
  // A compiler server left running would hold the scratch tree, and this run's output pipes, after the build ends.
  const env = { ...cleanGitEnv(), ...NO_BUILD_SERVERS };
  try {
    await execGateJob(run, { cwd: tree, env, timeoutMs: GATE_BUILD_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  } catch (error) {
    const failed = error as ExecInGroupError;
    const stdout = failed.stdout ?? '';
    const stderr = failed.stderr ?? '';
    const errors = failed.killed ? [] : compileErrors(`${stdout}\n${stderr}`, tree);
    if (errors.length) return { errors };
    throw laneError(`the build of ${build.files.map((f) => basename(f)).join(', ')} did not finish`, failed.message, [['build stdout', stdout], ['build stderr', stderr]]);
  }
  const missing = build.files.filter((f) => !existsSync(join(tree, f)));
  if (missing.length) throw new Error(`${build.command.join(' ')} ended without writing ${missing.join(', ')}`);
  return { errors: [] };
}

async function must(git: GateGit, cwd: string, args: string[], what: string): Promise<string> {
  const out = await git(cwd, args);
  if (out.status !== 0) throw new Error(`could not ${what}: ${(out.stderr || out.stdout).trim()}`);
  return out.stdout;
}

/** `candidate` with its built files made from its own source: a new commit on top of it, or `candidate` when the files are
 *  the same bytes. `donor` is a commit whose built files the gate already made from this same source: its copies are taken
 *  and nothing is built. */
async function rebuiltHead(git: GateGit, repo: string, candidate: string, build: BuiltFiles, donor?: string): Promise<{ head: string } | { errors: string[] }> {
  const scratch = campTempDir('gate-build');
  const tree = join(scratch, 'tree');
  try {
    await must(git, repo, ['worktree', 'add', '--quiet', '--detach', ...(donor ? ['--no-checkout'] : []), tree, candidate], 'open a scratch worktree for the build');
    if (donor) {
      await must(git, tree, ['read-tree', 'HEAD'], 'read the candidate');
      await must(git, tree, ['checkout', donor, '--', ...build.files], 'take the files built before');
    } else {
      const { errors } = await runGateBuild(tree, build);
      if (errors.length) return { errors };
      await must(git, tree, ['add', '--force', '--', ...build.files], 'stage the built files');
    }
    const staged = await git(tree, ['diff', '--cached', '--quiet']);
    if (staged.status === 0) return { head: candidate };
    const names = build.files.map((f) => basename(f)).join(' and ');
    await must(git, tree, [...COMMIT_IDENTITY, 'commit', '--quiet', '--no-verify', '-m', `Rebuild ${names} from the merged source`], 'commit the built files');
    return { head: (await must(git, tree, ['rev-parse', '--verify', 'HEAD'], 'read the rebuilt commit')).trim() };
  } finally {
    await removeWorktreeGuarded(tree, { reason: 'gate build scratch tree', force: 1 }, (a) => git(repo, a)).out;
    removeTreeSync(scratch);
    await git(repo, ['worktree', 'prune']);
  }
}

/** Per manager, the head each candidate was built into and the source it was built from, so no source is built twice. */
interface BuiltHead { head: string; repo: string; build: string; source: string }
const builtHeads = new WeakMap<HiveManager, Map<string, BuiltHead>>();
function builtHeadsOf(hive: HiveManager): Map<string, BuiltHead> {
  const known = builtHeads.get(hive) ?? new Map<string, BuiltHead>();
  builtHeads.set(hive, known);
  return known;
}

/** The files under `paths` in a commit, as `git ls-tree` rows. */
const listed = (git: GateGit, repo: string, commit: string, paths: readonly string[]): Promise<string> =>
  must(git, repo, ['ls-tree', '-r', '-z', '--full-tree', commit, ...paths], `list the built files and their source at ${commit.slice(0, SHORT_SHA)}`);

/** The setting entry a build ran with, hashed. */
const entryKey = ({ files, sources, command }: BuiltFiles): string => createHash('sha256').update(JSON.stringify([files, sources, command])).digest('hex');

/** A rebuilt head the card holds for this branch tip and base that differs from `candidate` in the built files only. */
async function heldBuild(git: GateGit, repo: string, card: unknown, at: { original: string; base: string; candidate: string }, build: BuiltFiles): Promise<GateResolution | undefined> {
  const held = gateResolutionsOf(card as { gateResolutions?: unknown } | null).filter((r) => r.original === at.original && r.base === at.base && r.builtFiles?.length && r.builtWith === entryKey(build)).pop();
  if (!held) return undefined;
  const diff = await git(repo, ['diff', '--name-only', '--no-renames', '-z', at.candidate, held.resolved]);
  return diff.status === 0 && diff.stdout.split('\0').filter(Boolean).every((f) => build.files.includes(f)) ? held : undefined;
}

/** The source a commit's built files are made from, hashed; undefined when git cannot read the commit. */
async function sourceOf(git: GateGit, repo: string, commit: string, build: BuiltFiles): Promise<string | undefined> {
  const rows = await git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit, ...build.sources]);
  return rows.status === 0 ? createHash('sha256').update(rows.stdout).digest('hex') : undefined;
}

/** A head the gate already built from this same source. A build holds its commit and its scratch path, so building again
 *  gives other bytes, and a green carried to a moved target needs the bytes its run tested. */
async function sameSourceBuild(git: GateGit, repo: string, card: unknown, known: Iterable<BuiltHead>, source: string, build: BuiltFiles): Promise<string | undefined> {
  const buildKey = JSON.stringify(build);
  const builtWith = entryKey(build);
  const heads = [
    ...gateResolutionsOf(card as { gateResolutions?: unknown } | null).filter((r) => r.builtFiles?.length && r.builtWith === builtWith).map((r) => r.resolved).reverse(),
    ...[...known].filter((k) => k.repo === repo && k.build === buildKey && k.source === source).map((k) => k.head).reverse()
  ];
  for (const head of new Set(heads)) if (await sourceOf(git, repo, head, build) === source) return head;
  return undefined;
}

/** Whether a branch tip changes the repo's built files or their source since it left `base`: its own job then builds them,
 *  so a verdict on the tip as queued never matches what lands. */
export function needsGateBuild(git: GitCmd, repo: string, base: string, tip: string, build: BuiltFiles): boolean {
  if (!git(repo, ['ls-tree', '-r', '-z', '--full-tree', '--name-only', tip, ...build.files]).stdout) return false;
  return git(repo, ['diff', '--quiet', '--no-renames', `${base}...${tip}`, '--', ...build.sources, ...build.files]).status !== 0;
}

type Prepared = CampSuitePlan | CampSuiteEvidence;

/** A prepared candidate whose branch changes the built files or their source, with those files built from the candidate's own
 *  source. The source decides, never the DLL bytes: a Core DLL holds the commit and the folder it was built in, so two builds
 *  of one source differ. A source that does not compile
 *  declines the merge with the compiler's lines; a build that could not run throws, so the done is held and tried again. */
export async function withBuiltFiles(hive: HiveManager, plan: QueuedCampSuite, fresh: Prepared, build: BuiltFiles, who: { cardId?: string; agentId?: string }): Promise<Prepared> {
  if ('rebaseFailure' in fresh || 'result' in fresh) return fresh;
  const { repo, base, candidate } = fresh;
  const { branch, target } = plan;
  const present = (hive.ffMergeDeps?.git ?? defaultGit)(repo, ['ls-tree', '-r', '-z', '--full-tree', '--name-only', candidate, ...build.files]);
  // No built file here to keep current. A candidate git cannot read lands here too: the suite reads the same commit and fails on it.
  if (present.status !== 0 || !present.stdout.split('\0').some((f) => build.files.includes(f))) return fresh;

  const git = hive.asyncGit;
  const watched = [...build.sources, ...build.files];
  const [before, after] = await Promise.all([listed(git, repo, base, watched), listed(git, repo, candidate, watched)]);
  if (before === after) return fresh;

  const original = fresh.rebasedFrom ?? candidate;
  const row = { branch, target, ...(who.cardId ? { card: who.cardId } : {}), ...(who.agentId ? { agentId: who.agentId } : {}), files: build.files, base, from: candidate };
  const start: CampSuitePlan = fresh;
  const at = (head: string, resolution?: GateResolution): CampSuitePlan => (head === candidate ? start : { ...start, candidate: head, rebasedFrom: original, ...(resolution ? { resolution } : {}) });
  const known = builtHeadsOf(hive);
  const key = [repo, candidate, JSON.stringify(build)].join('\0');
  const card = who.cardId ? hive.cardRecord(who.cardId) : null;
  const held = await heldBuild(git, repo, card, { original, base, candidate }, build);
  const reused = held?.resolved ?? known.get(key)?.head;
  if (reused) {
    hive.appendLog({ kind: 'gate-built-files-rebuilt', ...row, rebuilt: reused, reused: true });
    return at(reused, held);
  }

  const startedAt = Date.now();
  const source = await sourceOf(git, repo, candidate, build);
  const donor = source === undefined ? undefined : await sameSourceBuild(git, repo, card, known.values(), source, build);
  const out = await rebuiltHead(git, repo, candidate, build, donor);
  const durationMs = Date.now() - startedAt;
  if ('errors' in out) {
    hive.appendLog({ kind: 'gate-built-files-failed', ...row, durationMs, errors: out.errors });
    return { ...plan, rebaseFailure: `the merged source of ${branch} and ${target} does not compile, so Camp could not build ${build.files.map((f) => basename(f)).join(' and ')}: ${out.errors.join('; ')}` };
  }
  if (source !== undefined) known.set(key, { head: out.head, repo, build: JSON.stringify(build), source });
  if (known.size > BUILT_HEADS_KEPT) known.delete(known.keys().next().value as string);
  hive.appendLog({ kind: 'gate-built-files-rebuilt', ...row, durationMs, rebuilt: out.head, changed: out.head !== candidate, ...(donor ? { builtFrom: donor } : {}) });
  if (out.head === candidate) return fresh;

  // Kept on the card like a resolved conflict, so the rebuilt head stands on the review and approval of the worker's tip.
  const prior = fresh.resolution;
  const resolution: GateResolution = {
    resolved: out.head, original, base, target, branch,
    files: [...new Set([...(prior?.files ?? []), ...build.files])],
    builtFiles: [...build.files],
    builtWith: entryKey(build),
    took: tookAlso(prior?.took, build.files),
    verdict: prior?.verdict ?? { ok: true, why: 'the gate changed only built files, made from the merged source' },
    resolvedAt: new Date().toISOString()
  };
  if (who.cardId) {
    hive.patchTask(who.cardId, { gateResolutions: withGateResolution(hive.cardRecord(who.cardId), resolution) } as Partial<Omit<HiveTask, 'id'>>);
    try { hive.appendCardNote(who.cardId, `Camp gate rebuilt ${build.files.join(' and ')} from the merged source of ${branch} and ${target} (${out.head.slice(0, SHORT_SHA)} on top of ${candidate.slice(0, SHORT_SHA)}). The suite runs on that commit and it is what lands. You do not need to rebuild or rebase for these files.`); } catch { /* the log and the record say it */ }
  }
  return at(out.head, resolution);
}
