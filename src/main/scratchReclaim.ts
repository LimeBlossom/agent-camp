/**
 * The scheduled half of the leftover scan: removes finished agent worktrees, reclaims
 * idle Unity caches, and moves idle non-git scratch to a dated holding folder before a
 * later run deletes it. `.hive-scratch` has no backup, so every rule here keeps a thing
 * when in doubt, and only acts under the scratch root.
 */

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { removeTree, removeTreeSync } from './removeTree';
import { auditWorktree, lastTouched, realLeftoverDeps, scanLeftovers, unityCheckouts, type Leftover, type LeftoverDeps, type ScanOptions } from './leftovers';
import { gitDirsOf } from './gitDirs';
import { idsInRename } from './agentRenameFiles';
import { currentAgentId } from './agentRenames';
import { agentsWithCwdUnder, openCardsReferencing, processCwdsUnder, realpathOrNull } from './worktreeCloseout';
import { describeChanges, realChanges } from './unityNoise';
import { scratchWaits, type ScratchWaits } from '../shared/scratchWaits';
import { campTempDir } from './campTempDir';
import { waitingUnityProjects } from './unityWaiting';
import { gitlinkPaths, removeArchivedWorktree, removeCleanWorktree, submoduleDropBlockers } from './worktreeRemove';

/** A live run starts no further cache after this long and leaves the rest to the next one: STANDUP_SCAN_TIMEOUT_MS
 *  kills the scan's process, and a kill inside a delete leaves half a Library. */
export const CACHE_PASS_BUDGET_MS = 8 * 60_000;
/** Non-git scratch untouched this long moves to the dated holding folder. */
export const HOLD_IDLE_DAYS = 14;
/** A holding-folder entry is deleted this long after the day it was moved there. */
export const PURGE_HELD_DAYS = 14;
/** Under the scratch root; dot-named so no scan descends into it. */
export const HOLDING_DIR = '.holding';
/** How deep the leftover scan looks for repos under the scratch root. */
export const SCRATCH_SCAN_DEPTH = 5;

/** Untracked plus modified files an archive may store; past this the checkout is kept. */
export const ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
/** One file larger than this keeps the checkout instead of archiving it. */
export const ARCHIVE_MAX_FILE_BYTES = 100 * 1024 * 1024;
/** Archive refs live here in the local repo; nothing under it is ever pushed to a network remote. */
export const ARCHIVE_REF_PREFIX = 'refs/camp/archive';
const ARCHIVE_SHA_CHARS = 12;
const ARCHIVE_GIT_TIMEOUT_MS = 600_000;
const ARCHIVE_GIT_MAX_BUFFER = 256 * 1024 * 1024;
const ARCHIVE_IDENT = { GIT_AUTHOR_NAME: 'Camp', GIT_AUTHOR_EMAIL: 'camp@localhost', GIT_COMMITTER_NAME: 'Camp', GIT_COMMITTER_EMAIL: 'camp@localhost' };

const UNITY_CACHE_DIRS = ['Library', 'Temp', 'obj'];
/** Written by a Unity run, so their mtimes date the last one even when git saw nothing. */
const UNITY_RUN_MARKS = ['Library', 'Library/ArtifactDB', 'Library/SourceAssetDB', 'Temp'];
const DAY_MS = 86_400_000;
const FIND_TIMEOUT_MS = 300_000;
/** Lines listed per report section before the rest collapse into one line (kept trees are never capped). */
const REPORT_MAX_LINES = 20;
const SCRATCH_MARK = '.hive-scratch/';
const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/;

interface CleanupOptions {
  scratchRoot: string;
  /** Where the Unity request queues are: a checkout with a run waiting in one is in use. */
  hiveRoot: string;
  agents: Array<{ id: string; cwd?: string }>;
  /** Paths the vault cites (vaultCitedScratchPaths). */
  cited: string[];
  dryRun: boolean;
  nowMs: number;
  /** Idle time each step needs; the defaults when absent. */
  waits?: ScratchWaits;
  log: (event: Record<string, unknown>) => void;
}

/** Each pass calls `onChange` with its report after every entry, so a pass cut short has still said what it removed. */
export interface ReclaimOptions extends CleanupOptions {
  tasks: readonly unknown[];
  onChange?: (r: ReclaimReport) => void;
}

export interface CacheOptions extends CleanupOptions {
  /** Checked folders outside the scratch root (unityCacheRoots). */
  extraRoots?: readonly string[];
  /** Tests only: CACHE_PASS_BUDGET_MS when absent. */
  cacheBudgetMs?: number;
  onChange?: (r: CacheReport) => void;
}

export interface CacheReport {
  dryRun: boolean;
  caches: Array<{ path: string; owner: string; dirs: string[]; freedBytes: number }>;
  failed: Array<{ path: string; error: string }>;
}

export interface ReclaimReport {
  dryRun: boolean;
  removed: Array<{ path: string; of: string; branch?: string; head?: string; sizeBytes: number | null }>;
  /** Checkouts holding work not on the remote, stored as `ref` in the local repo `of` and then deleted.
   *  `wip`: uncommitted or untracked files were captured in a commit on top of HEAD. In a dry run `ref` ends in "pending". */
  archived: Array<{ path: string; of: string; ref: string; commit: string; wip: boolean; sizeBytes: number | null }>;
  /** Trees with work that is not on the remote that could not be archived (over the cap, no local target): never removed, named to their owner. */
  kept: Array<{ path: string; owner: string; branch?: string; sizeBytes: number | null; why: string[] }>;
  /** Trees whose work is on the remote but that failed the removal audit (in use, an open card, ignored files). */
  skipped: Array<{ path: string; owner: string; why: string[] }>;
  protected: Array<{ path: string; owner: string }>;
  failed: Array<{ path: string; error: string }>;
}

export interface HoldingOptions {
  scratchRoot: string;
  /** Where the Unity request queues are: a checkout with a run waiting in one is in use. */
  hiveRoot: string;
  /** Registered agent ids: only `<scratchRoot>/<id>/` is ever held from. */
  agentIds: string[];
  agents: Array<{ id: string; cwd?: string }>;
  /** The ledger: an open card naming an entry keeps it. */
  tasks?: readonly unknown[];
  cited: string[];
  dryRun: boolean;
  nowMs: number;
  log: (event: Record<string, unknown>) => void;
  onChange?: (r: HoldingReport) => void;
}

export interface HoldingReport {
  dryRun: boolean;
  held: Array<{ from: string; to: string; owner: string; sizeBytes: number | null }>;
  purged: Array<{ path: string; owner: string; sizeBytes: number | null }>;
  protected: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface ReclaimDeps {
  leftover: LeftoverDeps;
  /** 'hit' when `path` holds a `.git` or anything modified after `cutoffMs`, 'none'
   *  when it holds neither, null when it could not be searched. */
  findHit(path: string, cutoffMs: number): Promise<'hit' | 'none' | null>;
  /** stdout of git run in `cwd` with `env` added, or null when git failed. */
  gitWith(cwd: string, args: string[], env: Record<string, string>): Promise<string | null>;
  /** Error text, or null once `path` is gone. */
  remove(path: string): Promise<string | null>;
  /** Removes linked worktree `path` of `repo`; error text, or null once it is gone. `archived`: its work is
   *  stored as a ref, so a dirty tree goes too. */
  removeWorktree(repo: string, path: string, archived?: boolean): string | null;
}

export const realReclaimDeps: ReclaimDeps = {
  leftover: realLeftoverDeps,
  gitWith: (cwd, args, env) => new Promise((res) => {
    execFile('git', ['--no-optional-locks', '-C', cwd, ...args], { env: { ...process.env, ...env }, timeout: ARCHIVE_GIT_TIMEOUT_MS, maxBuffer: ARCHIVE_GIT_MAX_BUFFER }, (err, stdout) =>
      res(err ? null : String(stdout)));
  }),
  findHit: (path, cutoffMs) => new Promise((res) => {
    const args = [path, '(', '-name', '.git', '-o', '-newermt', `@${Math.floor(cutoffMs / 1000)}`, ')', '-print', '-quit'];
    execFile('nice', ['-n', '19', 'find', ...args], { timeout: FIND_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) =>
      res(err ? null : String(stdout).trim() ? 'hit' : 'none'));
  }),
  remove: async (path) => {
    try { await removeTree(path); return null; } catch (e) { return String((e as Error).message ?? e); }
  },
  removeWorktree: (repo, path, archived) => {
    const r = archived ? removeArchivedWorktree(repo, path) : removeCleanWorktree(repo, path);
    return r.ok ? null : r.error;
  }
};

/** Real path of `p`, or of its nearest existing parent joined with the rest. */
function realish(p: string): string {
  const abs = resolve(p);
  const r = realpathOrNull(abs);
  if (r) return r;
  const parent = dirname(abs);
  return parent === abs ? abs : join(realish(parent), basename(abs));
}

const within = (p: string, root: string): boolean => p === root || p.startsWith(root + sep);

/** True when `p` is a cited path, inside one, or a parent of one. */
export function isProtected(p: string, cited: string[]): boolean {
  const rp = realish(p);
  return cited.some((c) => {
    const rc = realish(c);
    return within(rp, rc) || within(rc, rp);
  });
}

/** The first folder below the scratch root on `p`'s path, or null outside it. */
function ownerOf(p: string, scratchRoot: string): string | null {
  const rel = relative(realish(scratchRoot), realish(p));
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) return null;
  return rel.split(sep)[0] || null;
}

/** Why a Unity run that has not started yet still needs `dir`. On 2026-12-23 the 09:21 pass deleted the Library of
 *  projects whose runs had been queued for hours, and each of those runs then imported everything again. */
function unityWaitBlockers(dir: string, o: { hiveRoot: string; agents: Array<{ id: string; cwd?: string }> }): string[] {
  const projects = waitingUnityProjects(o.hiveRoot, o.agents);
  if (projects === null) return ['the Unity request queue could not be read'];
  const real = realish(dir);
  return projects.some((p) => { const r = realish(p); return r === real || r.startsWith(real + sep); }) ? ['a Unity request for it is waiting'] : [];
}

/** Why `dir` is in use: a waiting Unity request, a registered agent's cwd, a process cwd, or a process naming it on
 *  its command line (under any spelling of `scratchRoot` when given). */
function inUse(dir: string, o: { hiveRoot: string; agents: Array<{ id: string; cwd?: string }> }, scratchRoot?: string): string[] {
  const agents = o.agents;
  const why = unityWaitBlockers(dir, o);
  const ids = agentsWithCwdUnder(dir, agents);
  if (ids.length) why.push(`agent ${ids.join(', ')} has its cwd in it`);
  const procs = processCwdsUnder(dir);
  if ('error' in procs) why.push(procs.error);
  else if (procs.pids.length) why.push(`process ${procs.pids.slice(0, 5).join(', ')} has its cwd in it`);
  const named = processesNaming(dir, scratchRoot ? [join(basename(scratchRoot), relative(realish(scratchRoot), realish(dir)))] : []);
  if (named.length) why.push(`process ${named.slice(0, 5).join(', ')} names it on its command line`);
  return why;
}

/** Pids whose command line contains `dir` in either spelling (a Unity run's -projectPath). */
function processesNaming(dir: string, also: string[] = []): number[] {
  const needles = [...new Set([resolve(dir), realpathOrNull(dir) ?? resolve(dir), ...also])];
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return []; }
  const pids: number[] = [];
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    let cmd: string;
    try { cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0').join(' '); } catch { continue; }
    if (needles.some((x) => cmd.includes(x))) pids.push(Number(n));
  }
  return pids;
}

function mtimeOr0(p: string): number {
  try { return statSync(p).mtimeMs; } catch { return 0; }
}

function isUnityProject(p: string): boolean {
  try { return statSync(join(p, 'Assets')).isDirectory() && statSync(join(p, 'ProjectSettings')).isDirectory(); } catch { return false; }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Why a scanned worktree's work would be lost with its folder; empty when it is safe. Commits on a named
 *  branch are safe: removing the folder keeps the branch. A detached HEAD needs its commits on the remote. */
function workNotOnRemote(l: Leftover): string[] {
  const why: string[] = [];
  if (l.pushed !== true && !l.branch && !l.onLocalBranch) {
    if (!l.remote) why.push('audit needed: no default branch recorded locally (no <remote>/HEAD, no upstream)');
    else if (l.unpushed === null || l.unpushed === undefined) why.push(`audit needed: nothing of ${l.remote} was ever fetched to compare with`);
    else why.push(`${plural(l.unpushed, 'commit')} not on ${l.remote} as last fetched`);
  }
  if (l.dirty !== false) why.push('uncommitted or untracked files');
  return why;
}

/** Checks repeated just before a removal, so nothing changed since the scan. With `archiveHead` the tree may
 *  be dirty (its work is archived): HEAD must equal `archiveHead`, a clone has no worktree list to be in, and
 *  submodules must hold nothing a remote lacks. */
async function removalBlockers(l: Leftover, o: ReclaimOptions, d: LeftoverDeps, archiveHead?: string): Promise<string[]> {
  const why: string[] = [];
  const head = (await d.git(l.path, ['rev-parse', 'HEAD']))?.trim();
  if (!head || head !== (archiveHead ?? l.head)) why.push('its HEAD moved since the scan');
  if (archiveHead === undefined) {
    const real = await realChanges(l.path, (args) => d.git(l.path, args));
    if (real === null) why.push('git could not read its status');
    else if (real.length) why.push(`it has uncommitted or untracked files: ${describeChanges(real)}`);
  } else if (existsSync(join(l.path, '.gitmodules'))) {
    const stage = await d.git(l.path, ['ls-files', '-s']);
    if (stage === null) why.push('git could not list its files');
    else why.push(...submoduleDropBlockers(l.path, gitlinkPaths(stage)));
  }
  if (l.kind === 'worktree') {
    const list = await d.git(l.of, ['worktree', 'list', '--porcelain']);
    const target = realish(l.path);
    const block = (list ?? '').split(/\n\n+/).find((b) => {
      const m = /^worktree (.+)$/m.exec(b);
      return !!m && realish(m[1]) === target;
    });
    if (!block) why.push('git does not list it as a worktree');
    else if (/^locked\b/m.test(block)) why.push('it is locked');
  }
  const audit = await auditWorktree(d, l.path, { agents: o.agents, tasks: o.tasks, hiveRoot: o.hiveRoot });
  why.push(...audit.issues);
  why.push(...unityWaitBlockers(l.path, o));
  why.push(...processesNaming(l.path).slice(0, 1).map(() => 'a process names it on its command line'));
  return why;
}

/** How many origin hops an archive target may follow out of the scratch root. */
const ARCHIVE_ORIGIN_HOPS = 4;
const isDirPath = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** The local repo an archive ref is written into, or why there is none. A URL, an scp-style `host:path`,
 *  a folder that is not a git repo, or one under the scratch root (archiving it later would drop the refs) is refused,
 *  so an archive can never reach a network remote or a holder that is itself deleted. */
async function archiveTarget(of: string, scratchRoot: string, d: LeftoverDeps): Promise<{ ok: true; repo: string } | { ok: false; why: string }> {
  let repo = of;
  for (let hop = 0; hop <= ARCHIVE_ORIGIN_HOPS; hop++) {
    if (!isAbsolute(repo) || repo.includes('://') || /^[^/]*:/.test(repo)) return { ok: false, why: `archive target ${repo} is not a local folder path` };
    if (!isDirPath(repo)) return { ok: false, why: `archive target ${repo} is not an existing folder` };
    const isRepo = (await d.git(repo, ['rev-parse', '--git-dir']))?.trim() !== undefined;
    if (!within(realish(repo), realish(scratchRoot))) {
      return isRepo ? { ok: true, repo } : { ok: false, why: `archive target ${repo} is not a git repo` };
    }
    // Under the scratch root: follow its origin to the first repo outside it.
    const url = isRepo ? (await d.git(repo, ['config', '--get', 'remote.origin.url']))?.trim() : undefined;
    if (!url) return { ok: false, why: `archive target ${repo} is under the scratch root, where it could be archived away with its refs, and has no origin outside it` };
    repo = isAbsolute(url) || url.includes('://') || /^[^/]*:/.test(url) ? url : resolve(repo, url);
  }
  return { ok: false, why: `archive target ${of} is under the scratch root, where it could be archived away with its refs; its origin chain stays under it for ${ARCHIVE_ORIGIN_HOPS} hops` };
}

type Snapshot = { ok: true; tree: string; changed: number } | { ok: false; why: string };

/** The checkout's whole state as a tree, built in a temporary index so the real index and HEAD are never touched:
 *  HEAD plus every modified, deleted and untracked file git would show (.gitignore respected). Nothing is
 *  hashed into the object store until the size caps pass. `store` false only measures. */
async function snapshotTree(l: Leftover, d: ReclaimDeps, index: string, store: boolean): Promise<Snapshot> {
  const g = (args: string[]): Promise<string | null> => d.gitWith(l.path, args, { GIT_INDEX_FILE: index });
  rmSync(index, { force: true });
  if ((await g(['read-tree', 'HEAD'])) === null) return { ok: false, why: 'git could not read HEAD into a temporary index' };
  const others = await g(['ls-files', '-z', '--others', '--exclude-standard']);
  const modified = await g(['ls-files', '-z', '--modified']);
  if (others === null || modified === null) return { ok: false, why: 'git could not list its changed files' };
  const names = new Set([...others.split('\0'), ...modified.split('\0')].filter(Boolean));
  let bytes = 0;
  for (const name of names) {
    if (name.endsWith('/')) return { ok: false, why: `it holds a nested git repo (${name}) an archive cannot store` };
    let size = 0;
    try { const st = lstatSync(join(l.path, name)); size = st.isDirectory() ? 0 : st.size; } catch { continue; }
    if (size > ARCHIVE_MAX_FILE_BYTES) return { ok: false, why: `${name} is ${size} bytes, over the ${ARCHIVE_MAX_FILE_BYTES}-byte archive cap per file` };
    bytes += size;
  }
  if (bytes > ARCHIVE_MAX_BYTES) return { ok: false, why: `its ${names.size} changed or untracked files total ${bytes} bytes, over the ${ARCHIVE_MAX_BYTES}-byte archive cap` };
  if (!store) return { ok: true, tree: '', changed: names.size };
  if ((await g(['add', '-A', '--', '.'])) === null) return { ok: false, why: 'git could not stage its files into the temporary index' };
  const tree = (await g(['write-tree']))?.trim();
  return tree ? { ok: true, tree, changed: names.size } : { ok: false, why: 'git could not write the archive tree' };
}

const refSafe = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '');

/** Archive an idle checkout's whole state as a ref in its local repo, verify it, then delete the checkout.
 *  A worktree's ref is written into the main repo it shares; a clone's is pushed to the local original by path.
 *  Returns true once the checkout is archived (a dry run: would be) and so is not to be kept. */
async function archiveCheckout(l: Leftover, owner: string, o: ReclaimOptions, d: ReclaimDeps, r: ReclaimReport): Promise<boolean> {
  const git = d.leftover.git;
  const keep = (why: string): false => { r.kept.push({ path: l.path, owner, ...(l.branch ? { branch: l.branch } : {}), sizeBytes: l.sizeBytes, why: [`not archived: ${why}`] }); return false; };
  const skip = (why: string[]): false => { r.skipped.push({ path: l.path, owner, why }); return false; };
  const fail = (error: string): false => { r.failed.push({ path: l.path, error }); return false; };

  const target = await archiveTarget(l.of, o.scratchRoot, d.leftover);
  if (!target.ok) return keep(target.why);
  const head = (await git(l.path, ['rev-parse', 'HEAD']))?.trim();
  if (!head) return skip(['git could not read its HEAD']);
  if (l.kind === 'worktree' && l.head && head !== l.head) return skip(['its HEAD moved since the scan']);
  const early = await removalBlockers(l, o, d.leftover, head);
  if (early.length) return skip(early);
  const headTree = (await git(l.path, ['rev-parse', 'HEAD^{tree}']))?.trim();
  if (!headTree) return skip(['git could not read its HEAD tree']);

  const tmp = campTempDir('archive');
  try {
    const index = join(tmp, 'index');
    const snap = await snapshotTree(l, d, index, !o.dryRun);
    if (!snap.ok) return keep(snap.why);
    const name = `${ARCHIVE_REF_PREFIX}/${owner}/${refSafe(basename(l.path))}`;
    if (o.dryRun) {
      r.archived.push({ path: l.path, of: target.repo, ref: `${name}-pending`, commit: head, wip: snap.changed > 0, sizeBytes: l.sizeBytes });
      return true;
    }

    const wip = snap.tree !== headTree;
    let commit = head;
    if (wip) {
      const made = (await d.gitWith(l.path, ['commit-tree', snap.tree, '-p', head, '-m', `camp archive: uncommitted work in ${l.path}`], ARCHIVE_IDENT))?.trim();
      if (!made) return fail('git could not create the archive commit');
      commit = made;
    }
    const ref = `${name}-${commit.slice(0, ARCHIVE_SHA_CHARS)}`;
    if ((await git(target.repo, ['check-ref-format', ref])) === null) return keep(`${ref} is not a valid ref name`);
    const existing = (await git(target.repo, ['rev-parse', '--verify', '-q', ref]))?.trim();
    if (existing && existing !== commit) return keep(`${ref} already exists with a different value`);
    if (!existing) {
      const wrote = l.kind === 'worktree' && target.repo === l.of
        ? await git(target.repo, ['update-ref', ref, commit, ''])
        : await git(l.path, ['push', '-q', target.repo, `${commit}:${ref}`]);
      if (wrote === null) return fail(`could not write ${ref} into ${target.repo}`);
    }
    const stored = (await git(target.repo, ['rev-parse', '--verify', '-q', ref]))?.trim();
    if (stored !== commit || (await git(target.repo, ['cat-file', '-e', `${commit}^{tree}`])) === null) return fail(`${ref} did not verify in ${target.repo}`);

    const late = await removalBlockers(l, o, d.leftover, head);
    const again = await snapshotTree(l, d, index, true);
    if (!again.ok) late.push(again.why);
    else if (again.tree !== snap.tree) late.push('it changed after it was archived');
    if (late.length) return skip(late);

    const gone = l.kind === 'worktree' ? d.removeWorktree(l.of, l.path, true) : await d.remove(l.path);
    if (gone) return fail(gone);
    const entry = { path: l.path, of: target.repo, ref, commit, wip, sizeBytes: l.sizeBytes };
    r.archived.push(entry);
    o.log({ kind: 'leftover-archived', ...entry });
    o.onChange?.(r);
    return true;
  } finally {
    removeTreeSync(tmp);
  }
}

/** Unity cache folders in `p` that exist and that git does not track. */
async function cacheDirs(p: string, d: LeftoverDeps): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of UNITY_CACHE_DIRS) {
    const dir = join(p, name);
    if (!existsSync(dir)) continue;
    const tracked = await d.git(p, ['ls-files', '--', name]);
    if (tracked === null || tracked.trim()) continue;
    dirs.push(name);
  }
  return dirs;
}

/** Remove finished worktrees under the scratch root. Unity caches are reclaimUnityCaches's job.
 *  A worktree is removed only when its commits are on a kept branch or the remote, its tree is clean, it has
 *  been quiet `waits.finishedMs`, it is not cited by the vault, and the full closeout audit
 *  passes again right before `git worktree remove` (--force only for a tree holding submodules,
 *  after they are checked; the branch is kept).
 *  A worktree or clone holding work not on the remote is archived as a ref in its local repo and then removed (archiveCheckout).
 *  A dry run reports the same plan and changes nothing. */
export async function runReclaim(list: Leftover[], o: ReclaimOptions, d: ReclaimDeps = realReclaimDeps): Promise<ReclaimReport> {
  const r: ReclaimReport = { dryRun: o.dryRun, removed: [], archived: [], kept: [], skipped: [], protected: [], failed: [] };
  const waits = o.waits ?? scratchWaits();
  for (const l of list) {
    if (l.kind === 'copy' || (l.kind === 'clone' && l.reason === 'orphan')) continue;
    const owner = ownerOf(l.path, o.scratchRoot);
    if (!owner || !existsSync(l.path)) continue;
    if (isProtected(l.path, o.cited)) { r.protected.push({ path: l.path, owner }); continue; }
    const quiet = o.nowMs - l.lastTouchedMs >= waits.finishedMs;
    if (l.kind === 'clone') {
      if (quiet) await archiveCheckout(l, owner, o, d, r);
      continue;
    }
    const work = workNotOnRemote(l);
    if (work.length) {
      if (quiet) await archiveCheckout(l, owner, o, d, r);
    } else if (quiet) {
      const blockers = await removalBlockers(l, o, d.leftover);
      if (blockers.length) r.skipped.push({ path: l.path, owner, why: blockers });
      else {
        const gone = o.dryRun ? null : d.removeWorktree(l.of, l.path);
        if (gone) r.failed.push({ path: l.path, error: gone });
        else {
          const entry = { path: l.path, of: l.of, ...(l.branch ? { branch: l.branch } : {}), ...(l.head ? { head: l.head } : {}), sizeBytes: l.sizeBytes };
          r.removed.push(entry);
          if (!o.dryRun) o.log({ kind: 'leftover-removed', ...entry });
          o.onChange?.(r);
        }
      }
    }
  }
  return r;
}

/** Where CLI sessions outside Camp keep their worktrees, under the home folder. */
export const DEFAULT_CACHE_ROOTS = ['~/.cache/session-worktrees'];

/** config.json `scratchCleanup.unityCacheRoots` as absolute paths. One bad entry, like a missing value, means the
 *  default: the home folder, a parent of it or a relative path would clear caches far from any session folder. */
export function unityCacheRoots(value: unknown, home: string): string[] {
  const expand = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const p = v === '~' || v.startsWith('~/') ? join(home, v.slice(1)) : v;
    if (!isAbsolute(p)) return null;
    const toHome = relative(p, home);
    return toHome === '..' || toHome.startsWith(`..${sep}`) || isAbsolute(toHome) ? resolve(p) : null;
  };
  const roots = Array.isArray(value) ? value.map(expand) : null;
  return roots?.every((r): r is string => r !== null) ? roots : DEFAULT_CACHE_ROOTS.map((r) => expand(r)!);
}

/** `listed` split into the worktrees directly in `roots` (`sessions`) and the `others`. A session worktree of a repo
 *  the scan did not reach is added to `sessions`. Report only: runReclaim never sees those, so nothing else of such
 *  a repo comes into its reach. */
export async function splitSessionLeftovers(roots: readonly string[], listed: readonly Leftover[], agentNames: string[], opts: ScanOptions): Promise<{ others: Leftover[]; sessions: Leftover[] }> {
  const repos = new Set<string>();
  const trees = new Set<string>();
  for (const root of roots) {
    for (const name of listDir(root)) {
      const tree = join(root, name);
      const common = gitDirsOf(tree).at(-1);
      if (!common || basename(common) !== '.git' || common === join(tree, '.git')) continue;
      repos.add(dirname(common));
      trees.add(realish(tree));
    }
  }
  const others: Leftover[] = [];
  const sessions: Leftover[] = [];
  for (const l of listed) (trees.delete(realish(l.path)) ? sessions : others).push(l);
  if (trees.size) sessions.push(...await scanLeftovers([...repos], agentNames, { ...opts, only: (p) => trees.has(realish(p)) }));
  return { others, sessions };
}

/** Delete the idle Unity caches of every checkout under the scratch root and `extraRoots`, oldest Library first. It finds the
 *  checkouts itself, so it needs no leftover scan and can run alone; run it in a child, never on Camp's main thread.
 *  In the standup it goes before the scan: started after a slow one, a delete could still be running when the
 *  child is killed. */
export async function reclaimUnityCaches(o: CacheOptions, d: ReclaimDeps = realReclaimDeps): Promise<CacheReport> {
  const r: CacheReport = { dryRun: o.dryRun, caches: [], failed: [] };
  const waits = o.waits ?? scratchWaits();
  const found = new Map<string, { p: string; root: string }>();
  for (const root of [o.scratchRoot, ...(o.extraRoots ?? [])]) {
    for (const p of await unityCheckouts(root, SCRATCH_SCAN_DEPTH)) {
      if (!found.has(realish(p))) found.set(realish(p), { p, root });
    }
  }
  const oldestFirst = [...found.values()]
    .map((c) => ({ ...c, at: mtimeOr0(join(c.p, 'Library')) })).sort((a, b) => a.at - b.at);
  const startedMs = Date.now();
  for (const { p, root } of oldestFirst) {
    if (!o.dryRun && Date.now() - startedMs >= (o.cacheBudgetMs ?? CACHE_PASS_BUDGET_MS)) break;
    const owner = ownerOf(p, root);
    if (owner && !isProtected(p, o.cited)) await reclaimCaches(p, root, owner, waits.unityCacheMs, o, d, r);
  }
  return r;
}

async function reclaimCaches(path: string, root: string, owner: string, idleMs: number, o: CacheOptions, d: ReclaimDeps, r: CacheReport): Promise<void> {
  const busy = async (): Promise<boolean> => {
    const touched = Math.max(await lastTouched(d.leftover, path), ...UNITY_RUN_MARKS.map((n) => mtimeOr0(join(path, n))));
    return o.nowMs - touched < idleMs || inUse(path, o, root).length > 0;
  };
  if (await busy()) return;
  const dirs = await cacheDirs(path, d.leftover);
  if (!dirs.length) return;
  const sizes = new Map<string, number>();
  for (const name of dirs) sizes.set(name, (await d.leftover.sizeOf(join(path, name))) ?? 0);
  // Measuring can take minutes, long enough for a Unity run to start here.
  if (await busy()) return;
  let freed = 0;
  for (const name of dirs) {
    const dir = join(path, name);
    const size = sizes.get(name) ?? 0;
    const err = o.dryRun ? null : await d.remove(dir);
    if (err) { r.failed.push({ path: dir, error: err }); continue; }
    freed += size;
  }
  r.caches.push({ path, owner, dirs, freedBytes: freed });
  if (!o.dryRun) o.log({ kind: 'leftover-cache-reclaimed', path, dirs, freedBytes: freed });
  o.onChange?.(r);
}

/** A path in the holding folder that is not taken yet. */
function freeName(p: string): string {
  if (!existsSync(p)) return p;
  for (let i = 2; ; i++) if (!existsSync(`${p}-${i}`)) return `${p}-${i}`;
}

function listDir(p: string): string[] {
  try { return readdirSync(p).sort(); } catch { return []; }
}

function removeIfEmpty(p: string): void {
  try { if (!readdirSync(p).length) rmdirSync(p); } catch { /* not empty or gone */ }
}

/** Purge holding-folder entries past PURGE_HELD_DAYS, then move idle non-git entries of
 *  each registered agent's scratch folder into `<scratch>/.holding/<UTC day>/<agent>/`.
 *  An entry with a `.git` anywhere inside, anything modified in HOLD_IDLE_DAYS, a live
 *  cwd, an open card or a vault citation stays. A move is a rename on one filesystem, never a copy,
 *  and nothing is held and deleted in the same run. */
export async function runScratchHolding(o: HoldingOptions, d: ReclaimDeps = realReclaimDeps): Promise<HoldingReport> {
  const r: HoldingReport = { dryRun: o.dryRun, held: [], purged: [], protected: [], failed: [] };
  const holding = join(o.scratchRoot, HOLDING_DIR);

  for (const day of listDir(holding)) {
    const dayMs = DAY_NAME.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    if (!Number.isFinite(dayMs) || o.nowMs - dayMs < PURGE_HELD_DAYS * DAY_MS) continue;
    for (const owner of listDir(join(holding, day))) {
      for (const name of listDir(join(holding, day, owner))) {
        const p = join(holding, day, owner, name);
        const sizeBytes = await d.leftover.sizeOf(p);
        const err = o.dryRun ? null : await d.remove(p);
        if (err) { r.failed.push({ path: p, error: err }); continue; }
        r.purged.push({ path: p, owner, sizeBytes });
        if (!o.dryRun) o.log({ kind: 'scratch-purged', path: p, sizeBytes });
        o.onChange?.(r);
      }
      if (!o.dryRun) removeIfEmpty(join(holding, day, owner));
    }
    if (!o.dryRun) removeIfEmpty(join(holding, day));
  }

  const today = new Date(o.nowMs).toISOString().slice(0, 10);
  const cutoff = o.nowMs - HOLD_IDLE_DAYS * DAY_MS;
  const renaming = idsInRename(o.hiveRoot);
  for (const owner of o.agentIds) {
    // Half of a renamed agent's files may lie under either id until its rename is finished or undone.
    if (!renaming || renaming.has(owner)) continue;
    const own = join(o.scratchRoot, owner);
    for (const name of listDir(own)) {
      if (name.startsWith('.')) continue;
      const p = join(own, name);
      try { if (lstatSync(p).isSymbolicLink()) continue; } catch { continue; }
      if (isProtected(p, o.cited)) { r.protected.push(p); continue; }
      if ((await d.findHit(p, cutoff)) !== 'none') continue;
      if (inUse(p, o).length || openCardsReferencing(o.tasks ?? [], p, o.hiveRoot).length) continue;
      const to = freeName(join(holding, today, owner, name));
      const sizeBytes = await d.leftover.sizeOf(p);
      if (!o.dryRun) {
        try {
          mkdirSync(dirname(to), { recursive: true });
          renameSync(p, to);
        } catch (e) { r.failed.push({ path: p, error: String((e as Error).message ?? e) }); continue; }
        o.log({ kind: 'scratch-held', from: p, to, sizeBytes });
      }
      r.held.push({ from: p, to, owner, sizeBytes });
      o.onChange?.(r);
    }
  }
  return r;
}

/** Split `s` on commas outside braces. */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') depth--;
    else if (s[i] === ',' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  return parts;
}

/** Shell-style brace expansion; null when the braces do not balance. */
function expandBraces(s: string): string[] | null {
  const open = s.indexOf('{');
  if (open < 0) return s.includes('}') ? null : [s];
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) {
      const out: string[] = [];
      for (const alt of splitTop(s.slice(open + 1, i))) {
        const rest = expandBraces(`${s.slice(0, open)}${alt}${s.slice(i + 1)}`);
        if (!rest) return null;
        out.push(...rest);
      }
      return out;
    }
  }
  return null;
}

const TERMINATORS = new Set(['`', '"', '\'', '(', ')', '[', ']', '<', '>', '|', '*']);

/** The scratch paths a text cites after `.hive-scratch/`, relative to the scratch root. */
function citedIn(text: string): string[] {
  const out: string[] = [];
  for (let i = text.indexOf(SCRATCH_MARK); i >= 0; i = text.indexOf(SCRATCH_MARK, i + 1)) {
    let j = i + SCRATCH_MARK.length;
    let depth = 0;
    for (; j < text.length; j++) {
      const ch = text[j];
      if (/\s/.test(ch) || TERMINATORS.has(ch)) break;
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === ',' && depth === 0) break;
    }
    const raw = text.slice(i + SCRATCH_MARK.length, j);
    // Unbalanced braces: keep the folder before them.
    const paths = expandBraces(raw) ?? [raw.slice(0, raw.lastIndexOf('/', raw.indexOf('{')) + 1)];
    for (const p of paths) out.push(p.replace(/[.,:;/]+$/, ''));
  }
  return out;
}

/** Throws when a folder cannot be listed: a citation it hides would leave its path unprotected. */
function markdownFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir).sort()) {
      if (n.startsWith('.') || n === 'node_modules') continue;
      const p = join(dir, n);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && n.endsWith('.md')) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** Absolute scratch paths the vault's notes cite (in any spelling of the scratch root),
 *  braces expanded. Throws when a note or folder cannot be read. A bare agent folder or the root itself names the convention, not a
 *  thing to keep, and is skipped; so is anything climbing out with `..`. A path under a renamed agent's old folder
 *  is returned where the file is now. */
export function vaultCitedScratchPaths(vaultRoots: string[], scratchRoot: string, agentIds: string[], hiveRoot: string): string[] {
  const agents = new Set(agentIds);
  const out = new Set<string>();
  for (const root of vaultRoots) {
    for (const file of markdownFiles(root)) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes(SCRATCH_MARK)) continue;
      for (const rel of citedIn(text)) {
        const parts = rel.split('/').filter(Boolean);
        if (parts.length) parts[0] = currentAgentId(hiveRoot, parts[0]);
        if (!parts.length || parts.includes('..') || (parts.length === 1 && agents.has(parts[0]))) continue;
        out.add(join(scratchRoot, ...parts));
      }
    }
  }
  return [...out].sort();
}

function gb(bytes: number | null): string {
  return bytes === null ? 'size ?' : `${(bytes / 1e9).toFixed(1)} GB`;
}

const sum = (xs: Array<number | null>): number => xs.reduce<number>((s, x) => s + (x ?? 0), 0);

/** `logged`: each line's action went to log.jsonl, so the collapsed rest can point there. */
function capped(lines: string[], logged = false): string[] {
  if (lines.length <= REPORT_MAX_LINES) return lines;
  return [...lines.slice(0, REPORT_MAX_LINES), `- and ${lines.length - REPORT_MAX_LINES} more${logged ? ' (log.jsonl has each)' : ''}`];
}

/** The standup section: kept trees first, by owner, then what was cited, skipped,
 *  removed, reclaimed, held and purged. Null when there is nothing to say. */
export function formatReclaim(r: ReclaimReport | null, h: HoldingReport | null, home: string, c: CacheReport | null = null): string | null {
  const tilde = (p: string): string => (home && p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);
  const would = (live: string, dry: string, isDry: boolean): string => (isDry ? dry : live);
  const out: string[] = [];
  if (r?.kept.length) {
    const kept = [...r.kept].sort((a, b) => a.owner.localeCompare(b.owner) || (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    out.push(`Worktrees holding work not on the remote (${kept.length}, ${gb(sum(kept.map((k) => k.sizeBytes)))}; kept, could not be archived; owners must push, merge or delete):`,
      ...kept.map((k) => `- ${k.owner}: \`${tilde(k.path)}\`${k.branch ? ` [${k.branch}]` : ''} ${gb(k.sizeBytes)}: ${k.why.join('; ')}`));
  }
  const cited = [...(r?.protected.map((p) => p.path) ?? []), ...(h?.protected ?? [])];
  if (cited.length) out.push(`Kept because the vault cites them (${cited.length}):`, ...capped(cited.map((p) => `- \`${tilde(p)}\``)));
  if (r?.skipped.length) out.push(`Pushed worktrees not removed (${r.skipped.length}):`, ...capped(r.skipped.map((s) => `- ${s.owner}: \`${tilde(s.path)}\`: ${s.why.join('; ')}`)));
  if (r?.archived.length) {
    const wip = r.archived.filter((x) => x.wip).length;
    out.push(`${would('Archived', 'Would archive', r.dryRun)} ${plural(r.archived.length, 'checkout')} as local git refs, then ${would('removed', 'remove', r.dryRun)} them (${gb(sum(r.archived.map((x) => x.sizeBytes)))} freed; ${wip} with uncommitted work captured):`,
      ...capped(r.archived.map((x) => `- \`${tilde(x.path)}\` -> \`${x.ref}\` in ${tilde(x.of)}${x.wip ? ' (uncommitted work captured)' : ''}, ${gb(x.sizeBytes)}`), !r.dryRun));
  }
  if (r?.removed.length) {
    out.push(`${would('Removed', 'Would remove', r.dryRun)} ${plural(r.removed.length, 'finished worktree')} (${gb(sum(r.removed.map((x) => x.sizeBytes)))}; branches kept):`,
      ...capped(r.removed.map((x) => `- \`${tilde(x.path)}\`${x.branch ? ` [${x.branch}]` : ''} at ${(x.head ?? '?').slice(0, 12)}, ${gb(x.sizeBytes)}`), !r.dryRun));
  }
  if (c?.caches.length) {
    out.push(`${would('Reclaimed', 'Would reclaim', c.dryRun)} Unity caches in ${plural(c.caches.length, 'idle worktree')}, ${gb(sum(c.caches.map((x) => x.freedBytes)))} freed:`,
      ...capped(c.caches.map((x) => `- ${x.owner}: \`${tilde(x.path)}\` ${x.dirs.join(', ')}: ${gb(x.freedBytes)}`), !c.dryRun));
  }
  if (h?.held.length) {
    out.push(`${would('Moved', 'Would move', h.dryRun)} ${plural(h.held.length, 'idle scratch item')} to holding (${gb(sum(h.held.map((x) => x.sizeBytes)))}; deleted after ${PURGE_HELD_DAYS} days):`,
      ...capped(h.held.map((x) => `- ${x.owner}: \`${tilde(x.from)}\` ${gb(x.sizeBytes)}`), !h.dryRun));
  }
  if (h?.purged.length) {
    out.push(`${would('Deleted', 'Would delete', h.dryRun)} ${plural(h.purged.length, 'held item')} past ${PURGE_HELD_DAYS} days (${gb(sum(h.purged.map((x) => x.sizeBytes)))}):`,
      ...capped(h.purged.map((x) => `- \`${tilde(x.path)}\``), !h.dryRun));
  }
  const failed = [...(c?.failed ?? []), ...(r?.failed ?? []), ...(h?.failed ?? [])];
  if (failed.length) out.push(`Scratch clean-up failures (${failed.length}):`, ...capped(failed.map((f) => `- \`${tilde(f.path)}\`: ${f.error}`)));
  return out.length ? out.join('\n') : null;
}
