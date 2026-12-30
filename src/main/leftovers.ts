import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync, existsSync, type Dirent } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { integratedInto, worktreeIsGcSafe } from './git';
import { realChanges } from './unityNoise';
import { scratchWaits } from '../shared/scratchWaits';
import { IGNORED_DIRS_ARGS, IGNORED_FILES_ARGS, NonCacheFiles, agentsWithCwdUnder, openCardsReferencing, outermostEntries, processCwdsUnder, quoteNames, splitZ } from './worktreeCloseout';

/** A folder the hive probably left behind. `worktree` is a linked git worktree,
 *  `clone` a second checkout of another repo found in the scan, `copy` a Unity
 *  project outside git that duplicates a tracked one or carries an agent's name. */
export interface Leftover {
  kind: 'worktree' | 'clone' | 'copy';
  path: string;
  /** The repo or project it belongs to. */
  of: string;
  branch?: string;
  /** The main branch a 'merged' leftover is already in. */
  into?: string;
  /** 'merged': its HEAD is already in the main branch and the tree is clean.
   *  'idle': nothing touched it for LEFTOVER_IDLE_DAYS. 'orphan': a clone whose local
   *  origin folder is gone. 'copy': outside git. */
  reason: 'merged' | 'idle' | 'orphan' | 'copy';
  lastTouchedMs: number;
  sizeBytes: number | null;
  /** The closeout safety audit of a merged worktree. Missing means not audited, which
   *  never counts as safe. */
  audit?: { ok: boolean; issues: string[] };
  /** Worktrees only. The commit checked out. */
  head?: string;
  /** Worktrees only: the remote its repo integrates through. */
  remote?: string;
  /** Worktrees only: HEAD's content is on `remote` as last fetched (its branch there at
   *  HEAD, HEAD already in the default branch, or no commit outside the tracking refs).
   *  False when nothing of `remote` was ever fetched. */
  pushed?: boolean;
  /** Worktrees only: commits on HEAD that no tracking ref of `remote` has; null when unknown. */
  unpushed?: number | null;
  /** Worktrees only: HEAD is contained in a local branch (refs/heads), so the commits stay
   *  reachable after the tree goes even when no branch is checked out here. */
  onLocalBranch?: boolean;
  /** Worktrees only: uncommitted or untracked files. */
  dirty?: boolean;
}

export const LEFTOVER_IDLE_DAYS = 7;
const DAY_MS = 86_400_000;
/** Folders deeper than this under a scan root are not looked at. */
const SCAN_DEPTH = 2;
const SKIP_DIRS = new Set(['node_modules', 'Library', 'Temp', 'Logs', 'obj', 'Build', 'Builds']);
const GIT_TIMEOUT_MS = 30_000;
const DU_TIMEOUT_MS = 180_000;
/** Lines listed before the rest collapse into one "and N more" line. */
const REPORT_MAX_LINES = 20;

export interface LeftoverDeps {
  /** stdout, or null when git failed. */
  git(cwd: string, args: string[]): Promise<string | null>;
  sizeOf(path: string): Promise<number | null>;
  now(): number;
}

function run(cmd: string, args: string[], cwd: string | undefined, timeout: number): Promise<string | null> {
  return new Promise((res) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => res(err ? null : String(stdout)));
  });
}

export const realLeftoverDeps: LeftoverDeps = {
  // --no-optional-locks keeps `status` from rewriting the index, whose mtime is the idle clock.
  git: (cwd, args) => run('git', ['--no-optional-locks', '-C', cwd, ...args], undefined, GIT_TIMEOUT_MS),
  sizeOf: async (path) => {
    const out = await run('nice', ['-n', '19', 'du', '-sb', path], undefined, DU_TIMEOUT_MS);
    const n = out ? Number(out.split('\t')[0]) : NaN;
    return Number.isFinite(n) ? n : null;
  },
  now: () => Date.now()
};

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function mtime(p: string): number {
  try { return statSync(p).mtimeMs; } catch { return 0; }
}

function isUnityProject(p: string): boolean {
  return isDir(join(p, 'Assets')) && isDir(join(p, 'ProjectSettings'));
}

function productName(p: string): string | null {
  try {
    const m = /^\s*productName:\s*(.+?)\s*$/m.exec(readFileSync(join(p, 'ProjectSettings', 'ProjectSettings.asset'), 'utf8'));
    return m && m[1] ? m[1] : null;
  } catch { return null; }
}

interface Found { repos: string[]; unity: string[] }

/** A folder to scan, SCAN_DEPTH deep unless it says otherwise. */
export type ScanRoot = string | { path: string; depth: number };

const isDirAsync = async (p: string): Promise<boolean> => { try { return (await stat(p)).isDirectory(); } catch { return false; } };
const existsAsync = async (p: string): Promise<boolean> => { try { await lstat(p); return true; } catch { return false; } };

/** Main git repos (a `.git` directory, not a worktree's `.git` file) and non-git Unity
 *  projects at most the root's depth below it. Neither is descended into. A folder
 *  reached through two roots (a symlinked spelling) is listed once. Async throughout: it
 *  runs on Camp's main process, where a sync walk of the scratch root froze Camp for 201 s. */
export async function findProjects(roots: ScanRoot[]): Promise<Found> {
  const repos = new Map<string, string>();
  const unity = new Map<string, string>();
  const add = async (m: Map<string, string>, dir: string): Promise<void> => {
    const key = await realpath(dir).catch(() => dir);
    if (!m.has(key)) m.set(key, dir);
  };
  const walk = async (dir: string, depth: number, max: number): Promise<void> => {
    let entries: Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    // The listing already carries each entry's type, so only a symlink is worth a stat: under load each one waits its turn.
    const isFolder = async (e: Dirent | undefined): Promise<boolean> =>
      !!e && (e.isDirectory() || (e.isSymbolicLink() && await isDirAsync(join(dir, e.name))));
    const named = (name: string): Dirent | undefined => entries.find((e) => e.name === name);
    const dotGit = named('.git');
    if (dotGit) { if (await isFolder(dotGit)) await add(repos, dir); return; }
    if (await isFolder(named('Assets')) && await isFolder(named('ProjectSettings'))) return add(unity, dir);
    if (depth >= max) return;
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      if (await isFolder(e)) await walk(join(dir, e.name), depth + 1, max);
    }
  };
  for (const r of roots) {
    const p = typeof r === 'string' ? r : r.path;
    if (await isDirAsync(p)) await walk(resolve(p), 0, typeof r === 'string' ? SCAN_DEPTH : r.depth);
  }
  return { repos: [...repos.values()].sort(), unity: [...unity.values()].sort() };
}

/** Every git checkout of a Unity project (worktree or clone) at most `depth` below `root`, whatever its state. */
export async function unityCheckouts(root: string, depth: number): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, level: number): Promise<void> => {
    if (await existsAsync(join(dir, '.git'))) {
      if (isUnityProject(dir)) out.push(dir);
      return;
    }
    if (level >= depth) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) await walk(join(dir, e.name), level + 1);
    }
  };
  await walk(resolve(root), 0);
  return out.sort();
}

interface WorktreeEntry { path: string; head: string; branch?: string }

function parseWorktrees(porcelain: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  for (const block of porcelain.split(/\n\n+/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const head = /^HEAD (\w+)$/m.exec(block)?.[1];
    if (!path || !head || /^bare$/m.test(block)) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    out.push({ path, head, ...(branch ? { branch } : {}) });
  }
  return out;
}

/** HEAD's commit time or the index's mtime, whichever is later. */
export async function lastTouched(d: LeftoverDeps, path: string): Promise<number> {
  const ct = Number((await d.git(path, ['log', '-1', '--format=%ct']))?.trim()) * 1000 || 0;
  const gitDir = (await d.git(path, ['rev-parse', '--absolute-git-dir']))?.trim();
  return Math.max(ct, gitDir ? mtime(join(gitDir, 'index')) : 0);
}

/** The branch `repo` integrates into, from local state only (a fetch can hang or need
 *  credentials): the main checkout's upstream remote, else origin, and that remote's
 *  recorded HEAD, else the upstream branch itself. Null when neither is recorded. */
export async function defaultBranch(d: LeftoverDeps, repo: string): Promise<{ remote: string; branch: string } | null> {
  const mainBranch = parseWorktrees((await d.git(repo, ['worktree', 'list', '--porcelain'])) ?? '')[0]?.branch;
  const config = async (key: string): Promise<string> => (await d.git(repo, ['config', '--get', key]))?.trim() ?? '';
  const upstream = mainBranch ? await config(`branch.${mainBranch}.remote`) : '';
  const remote = upstream && upstream !== '.' ? upstream : 'origin';
  const head = (await d.git(repo, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]))?.trim();
  if (head?.startsWith(`${remote}/`)) return { remote, branch: head.slice(remote.length + 1) };
  const merge = remote === upstream ? await config(`branch.${mainBranch}.merge`) : '';
  return merge.startsWith('refs/heads/') ? { remote, branch: merge.slice('refs/heads/'.length) } : null;
}

/** The remote's branches as last fetched (its tracking refs). Null when none are recorded. */
interface RemoteState { remote: string; heads: Map<string, string>; defaultSha?: string }

async function remoteState(d: LeftoverDeps, repo: string, def: { remote: string; branch: string }): Promise<RemoteState | null> {
  const prefix = `refs/remotes/${def.remote}/`;
  const out = await d.git(repo, ['for-each-ref', '--format=%(objectname) %(refname)', prefix]);
  if (out === null) return null;
  const heads = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [sha, ref] = line.trim().split(' ');
    const name = ref?.startsWith(prefix) ? ref.slice(prefix.length) : '';
    if (sha && name && name !== 'HEAD') heads.set(name, sha);
  }
  if (!heads.size) return null;
  return { remote: def.remote, heads, ...(heads.has(def.branch) ? { defaultSha: heads.get(def.branch)! } : {}) };
}

/** Whether a worktree's HEAD is on the remote as last fetched: its branch there at HEAD,
 *  HEAD already in the default branch, or no commit of HEAD outside the tracking refs. */
async function pushState(d: LeftoverDeps, path: string, head: string, branch: string | undefined, rs: RemoteState | null): Promise<{ pushed: boolean; unpushed: number | null }> {
  if (!rs) return { pushed: false, unpushed: null };
  if (branch && rs.heads.get(branch) === head) return { pushed: true, unpushed: 0 };
  const git = (args: string[]) => d.git(path, args);
  if (rs.defaultSha && (await integratedInto(git, rs.defaultSha)).ok) return { pushed: true, unpushed: 0 };
  const tips = [...new Set(rs.heads.values())];
  const n = await git(['rev-list', '--count', 'HEAD', ...(tips.length ? ['--not', ...tips] : [])]);
  const count = n === null ? NaN : parseInt(n.trim(), 10);
  if (!Number.isFinite(count)) return { pushed: false, unpushed: null };
  return { pushed: count === 0, unpushed: count };
}

/** No changes except regenerable Unity noise (see unityNoise.ts). */
export async function isClean(d: LeftoverDeps, path: string): Promise<boolean> {
  const real = await realChanges(path, (args) => d.git(path, args));
  return real !== null && real.length === 0;
}

/** 'merged' when the tree is clean and its content is already in `mainRef` (for a
 *  linked worktree, which shares refs with `repo`, a squash that landed counts too),
 *  'idle' when untouched for LEFTOVER_IDLE_DAYS, else null. */
async function judge(d: LeftoverDeps, repo: string, mainRef: string, path: string, head: string, touched: number, linked: boolean): Promise<'merged' | 'idle' | null> {
  const merged = linked
    ? (await worktreeIsGcSafe(path, mainRef, (args) => d.git(path, args), () => isClean(d, path))).gc
    : (await d.git(repo, ['merge-base', '--is-ancestor', head, mainRef])) !== null && await isClean(d, path);
  if (merged) return 'merged';
  return d.now() - touched >= LEFTOVER_IDLE_DAYS * DAY_MS ? 'idle' : null;
}

/** The same checks the post-merge closeout makes, minus the git ones `judge` already did. */
export async function auditWorktree(d: LeftoverDeps, path: string, opts: ScanOptions): Promise<{ ok: boolean; issues: string[] }> {
  const issues: string[] = [];
  const agents = agentsWithCwdUnder(path, opts.agents ?? []);
  if (agents.length) issues.push(`agent ${agents.join(', ')} has its cwd in it`);
  const procs = processCwdsUnder(path);
  if ('error' in procs) issues.push(procs.error);
  else if (procs.pids.length) issues.push(`process ${procs.pids.slice(0, 5).join(', ')} has its cwd in it`);
  const cards = openCardsReferencing(opts.tasks ?? [], path, opts.hiveRoot);
  if (cards.length) issues.push(`open card ${cards.join(', ')} references it`);
  const top = await d.git(path, IGNORED_DIRS_ARGS);
  if (top === null) issues.push('git could not list its ignored files');
  else {
    const acc = new NonCacheFiles(path);
    for (const entry of outermostEntries(top)) {
      if (acc.add(entry)) continue;
      acc.addFolder(entry, await d.git(path, IGNORED_FILES_ARGS(entry)));
    }
    const files = acc.files();
    if (files.length) issues.push(`ignored files that are not caches: ${quoteNames(files)}`);
  }
  return { ok: issues.length === 0, issues };
}

export type LeftoverPhase = 'finding projects' | 'checking worktrees' | 'checking clones' | 'checking Unity copies' | 'measuring sizes';

export interface ScanOptions {
  /** Called as each part of the scan starts, so a scan that is stopped or slow names the part it was in. */
  onPhase?(phase: LeftoverPhase): void;
  copiesSinceMs?: number;
  /** When given, only these entries are measured and returned. */
  only?(path: string): boolean;
  /** The ledger: an open card naming a merged tree keeps it out of the safe list. */
  tasks?: readonly unknown[];
  /** The hive, whose rename record gives the paths a card used before an agent was renamed. */
  hiveRoot?: string | null;
  /** Registered agents: one working in a merged tree keeps it out of the safe list. */
  agents?: Array<{ id: string; cwd?: string }>;
}

function normRemote(url: string): string {
  return url.trim().replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
}

function hasAgentName(name: string, agentNames: string[]): boolean {
  const lower = name.toLowerCase();
  return agentNames.some((a) => lower.includes(a));
}

/** Every leftover under `roots`. Report only: nothing here writes or deletes.
 *  `agentNames` are the hive's agent names; single words of four letters or more are
 *  matched, case-insensitively, inside folder names. A Unity copy last touched before
 *  `copiesSinceMs` (the hive's birth) is the human's own and is not listed. */
export async function scanLeftovers(
  roots: ScanRoot[],
  agentNames: string[],
  opts: ScanOptions = {},
  d: LeftoverDeps = realLeftoverDeps
): Promise<Leftover[]> {
  const names = agentNames.map((n) => n.toLowerCase()).filter((n) => /^[a-z]{4,}$/.test(n));
  opts.onPhase?.('finding projects');
  const { repos, unity } = await findProjects(roots);
  const out: Leftover[] = [];

  opts.onPhase?.('checking worktrees');
  const mainOf = new Map<string, string>();
  const remoteOf = new Map<string, string>();
  for (const repo of repos) {
    const wts = parseWorktrees((await d.git(repo, ['worktree', 'list', '--porcelain'])) ?? '');
    const main = wts[0];
    if (!main) continue;
    const def = await defaultBranch(d, repo);
    const local = def && (await d.git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${def.branch}`])) !== null;
    const mainRef = def ? (local ? def.branch : `${def.remote}/${def.branch}`) : main.branch ?? main.head;
    mainOf.set(repo, mainRef);
    const remote = (await d.git(repo, ['remote', 'get-url', 'origin']))?.trim();
    if (remote) remoteOf.set(repo, remote);
    const linked = wts.slice(1).filter((wt) => isDir(wt.path) && (!opts.only || opts.only(wt.path)));
    const rs = def && linked.length ? await remoteState(d, repo, def) : null;
    for (const wt of linked) {
      const touched = await lastTouched(d, wt.path);
      const reason = await judge(d, repo, mainRef, wt.path, wt.head, touched, true);
      if (!reason) continue;
      const push = await pushState(d, wt.path, wt.head, wt.branch, rs);
      const onLocalBranch = !wt.branch && ((await d.git(repo, ['for-each-ref', '--contains', wt.head, '--format=%(refname)', 'refs/heads']))?.trim() ?? '') !== '';
      out.push({
        kind: 'worktree', path: wt.path, of: repo, ...(wt.branch ? { branch: wt.branch } : {}),
        ...(reason === 'merged' ? { into: mainRef, audit: await auditWorktree(d, wt.path, opts) } : {}),
        reason, lastTouchedMs: touched, sizeBytes: null,
        head: wt.head, ...(def ? { remote: def.remote } : {}), pushed: push.pushed, unpushed: push.unpushed,
        ...(onLocalBranch ? { onLocalBranch } : {}),
        dirty: reason === 'merged' ? false : !(await isClean(d, wt.path))
      });
    }
  }

  opts.onPhase?.('checking clones');
  const clones = new Set<string>();
  for (const repo of repos) {
    const remote = remoteOf.get(repo);
    if (!remote) continue;
    const name = basename(repo);
    const original = repos.find((o) => o !== repo && (
      resolve(dirname(repo), remote) === o
      || (remoteOf.has(o) && normRemote(remoteOf.get(o)!) === normRemote(remote)
        && (name.startsWith(`${basename(o)}-`) || hasAgentName(name, names)))));
    const localOrigin = remote.startsWith('/') || remote.startsWith('.') ? resolve(dirname(repo), remote) : null;
    if (!original && localOrigin && !existsSync(localOrigin)) {
      clones.add(repo);
      const branch = (await d.git(repo, ['branch', '--show-current']))?.trim();
      out.push({ kind: 'clone', path: repo, of: localOrigin, ...(branch ? { branch } : {}), reason: 'orphan', lastTouchedMs: await lastTouched(d, repo), sizeBytes: null });
      continue;
    }
    if (!original) continue;
    clones.add(repo);
    const head = (await d.git(repo, ['rev-parse', 'HEAD']))?.trim();
    if (!head) continue;
    const branch = (await d.git(repo, ['branch', '--show-current']))?.trim();
    const touched = await lastTouched(d, repo);
    const into = mainOf.get(original) ?? 'HEAD';
    const reason = await judge(d, original, into, repo, head, touched, false);
    if (reason) out.push({ kind: 'clone', path: repo, of: original, ...(branch ? { branch } : {}), ...(reason === 'merged' ? { into } : {}), reason, lastTouchedMs: touched, sizeBytes: null });
  }

  opts.onPhase?.('checking Unity copies');
  const trackedProducts = new Map<string, string>();
  for (const repo of repos) {
    if (clones.has(repo)) continue;
    const p = isUnityProject(repo) ? productName(repo) : null;
    if (p && !trackedProducts.has(p)) trackedProducts.set(p, repo);
  }
  for (const proj of unity) {
    const p = productName(proj);
    const twin = p ? trackedProducts.get(p) : undefined;
    if (!twin && !hasAgentName(basename(proj), names)) continue;
    let touched = 0;
    for (const sub of ['', 'Assets', 'ProjectSettings']) {
      const dir = join(proj, sub);
      touched = Math.max(touched, mtime(dir));
      try { for (const n of readdirSync(dir)) touched = Math.max(touched, mtime(join(dir, n))); } catch { /* unreadable */ }
    }
    if (opts.copiesSinceMs !== undefined && touched < opts.copiesSinceMs) continue;
    out.push({ kind: 'copy', path: proj, of: twin ?? p ?? basename(proj), reason: 'copy', lastTouchedMs: touched, sizeBytes: null });
  }

  opts.onPhase?.('measuring sizes');
  const kept = opts.only ? out.filter((l) => opts.only!(l.path)) : out;
  for (const l of kept) l.sizeBytes = await d.sizeOf(l.path);
  return kept.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
}

function gb(bytes: number | null): string {
  return bytes === null ? 'size ?' : `${(bytes / 1e9).toFixed(1)} GB`;
}

function day(ms: number): string {
  return ms > 0 ? new Date(ms).toISOString().slice(0, 10) : 'unknown';
}

/** A merged, clean worktree touched this recently may be a fresh one for a new card
 *  (its branch still sits at main), so it is not called safe yet. */
export const SAFE_QUIET_MS = scratchWaits().finishedMs;

const mergedWorktree = (l: Leftover): boolean => l.kind === 'worktree' && l.reason === 'merged';

/** Split leftovers into the ones safe to remove without asking (a linked worktree whose
 *  HEAD is already in main, with a clean tree, a passed closeout audit, quiet for
 *  `quietMs`), merged worktrees whose audit failed or never ran (needsAudit), and
 *  the stale rest, which need their owner's say. */
export function triageLeftovers(list: Leftover[], nowMs: number, quietMs = SAFE_QUIET_MS): { safe: Leftover[]; needsAudit: Leftover[]; stale: Leftover[] } {
  const safe: Leftover[] = [];
  const needsAudit: Leftover[] = [];
  const stale: Leftover[] = [];
  for (const l of list) {
    if (!mergedWorktree(l)) stale.push(l);
    else if (l.audit?.ok !== true) needsAudit.push(l);
    else (nowMs - l.lastTouchedMs >= quietMs ? safe : stale).push(l);
  }
  return { safe, needsAudit, stale };
}

const tildeUnder = (home: string) => (p: string): string => (home && p.startsWith(home + '/') ? `~${p.slice(home.length)}` : p);
const totalSize = (list: Leftover[]): string => gb(list.reduce((s, l) => s + (l.sizeBytes ?? 0), 0));

function safeLine(l: Leftover, tilde: (p: string) => string): string {
  // git refuses a plain remove of a tree holding submodules; --force is what works, and it
  // deletes their unpushed commits too, so the note says to confirm they are pushed first.
  const subs = existsSync(join(l.path, '.gitmodules'));
  const cmd = `git -C ${tilde(l.of)} worktree remove ${subs ? '--force ' : ''}${tilde(l.path)}`;
  return `- \`${tilde(l.path)}\`${l.branch ? ` [${l.branch}]` : ''} of ${basename(l.of)}: merged into ${l.into ?? 'main'}, clean, ${gb(l.sizeBytes)}, last touched ${day(l.lastTouchedMs)}. \`${cmd}\`${subs ? ' (has submodules: confirm their commits are on a remote first)' : ''}`;
}

function auditLine(l: Leftover, tilde: (p: string) => string): string {
  return `- \`${tilde(l.path)}\`${l.branch ? ` [${l.branch}]` : ''} of ${basename(l.of)}: needs audit, ${l.audit ? l.audit.issues.join('; ') : 'not audited'}.`;
}

/** The session worktrees as the sweep report's one `line` (null when none is merged) and the `full` list that
 *  `fullPath` holds. The report repeats every hour, so its cost must not grow with the number of worktrees. */
export function formatSessionWorktrees(list: Leftover[], home: string, fullPath: string, nowMs = Date.now(), quietMs = SAFE_QUIET_MS): { line: string | null; full: string } {
  const tilde = tildeUnder(home);
  const { safe, needsAudit, stale } = triageLeftovers(list, nowMs, quietMs);
  const section = (title: string, items: string[]): string[] => (items.length ? ['', `${title} (${items.length}):`, ...items] : []);
  const full = ['Session worktrees (report only, nothing was removed). Rewritten by each hourly sweep.',
    ...section('Safe to remove', safe.map((l) => safeLine(l, tilde))),
    ...section('Need audit', needsAudit.map((l) => auditLine(l, tilde))),
    ...section("Idle or unmerged, their owner's say", stale.map((l) => `- \`${tilde(l.path)}\`${l.branch ? ` [${l.branch}]` : ''} of ${basename(l.of)}: ${gb(l.sizeBytes)}, last touched ${day(l.lastTouchedMs)}.`)),
    ...(list.length ? [] : ['', 'None.']), ''].join('\n');
  const line = safe.length || needsAudit.length
    ? `Session worktrees: ${safe.length} safe to remove, ${needsAudit.length} ${needsAudit.length === 1 ? 'needs' : 'need'} audit, ${totalSize([...safe, ...needsAudit])} (report only). Full list and remove commands: ${tilde(fullPath)}`
    : null;
  return { line, full };
}

/** The standup's Leftovers section, or null when there is nothing to list. Only the safe
 *  set is listed, each with its remove command; the stale rest is one count line. Paths
 *  under `home` are shown with `~`. */
export function formatLeftovers(list: Leftover[], home: string, nowMs = Date.now(), quietMs = SAFE_QUIET_MS): string | null {
  if (!list.length) return null;
  const tilde = tildeUnder(home);
  const { safe, needsAudit, stale } = triageLeftovers(list, nowMs, quietMs);
  const lines = safe.slice(0, REPORT_MAX_LINES).map((l) => safeLine(l, tilde));
  const rest = safe.slice(REPORT_MAX_LINES);
  if (rest.length) lines.push(`- and ${rest.length} more (${gb(rest.reduce((s, l) => s + (l.sizeBytes ?? 0), 0))})`);
  const staleLine = stale.length
    ? `${stale.length} stale leftover(s) (${gb(stale.reduce((s, l) => s + (l.sizeBytes ?? 0), 0))}: idle, orphaned or outside git) not listed; they need their owner's say.`
    : '';
  const audit = needsAudit.length
    ? [`Merged worktrees that need audit before removal (${needsAudit.length}; nothing was removed):`,
      ...needsAudit.slice(0, REPORT_MAX_LINES).map((l) => auditLine(l, tilde)),
      ...(needsAudit.length > REPORT_MAX_LINES ? [`- and ${needsAudit.length - REPORT_MAX_LINES} more`] : [])]
    : [];
  if (!safe.length) {
    const head = staleLine ? `Leftovers: none safe to remove. ${staleLine}` : audit.length ? 'Leftovers: none safe to remove.' : null;
    return head ? [head, ...audit].join('\n') : null;
  }
  const total = gb(safe.reduce((s, l) => s + (l.sizeBytes ?? 0), 0));
  return [`Leftovers safe to remove (${safe.length}, ${total}; report only, nothing was removed):`, ...lines, ...(staleLine ? [staleLine] : []), ...audit].join('\n');
}
