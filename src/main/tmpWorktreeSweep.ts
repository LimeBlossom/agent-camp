/**
 * Sweeps throwaway worktrees that a killed Camp left in the OS temp folder. Each merge-suite, gate, preflight, rebase
 * and precheck step makes a folder with campTempDir, adds a detached worktree in it and removes both in a finally; a
 * Camp killed in between leaks them. The decision is owner liveness (the owner campTempDir puts in the name), never age. Folders from
 * before that are recognized by their old prefix, and camp-tmp-* names that do not parse are treated alike: removed only while no process sits inside them.
 * Symlinks are never followed.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CAMP_TEMP_PREFIX, isOrphan, parseCampTempName, processCwds } from './campTempDir';
import { shortFileRootPid } from './suiteTmp';
import { removeCleanWorktree, spawnGit, type GitRun } from './worktreeRemove';

/** mkdtemp prefixes of the folders made before campTempDir put an owner in each name. */
export const LEGACY_TMP_PREFIXES = [
  'camp-merge-suite-', 'camp-gate-conflict-', 'camp-gate-carry-', 'camp-preflight-wt-', 'camp-rebase-',
  'camp-approved-', 'red-on-base-', 'red-at-head-', 'red-scan-', 'done-precheck-'
] as const;

export interface TmpSweepOptions {
  tmp?: string;
  /** Folders to leave alone (a live run's scratch). */
  skip?: ReadonlySet<string>;
  dryRun?: boolean;
  run?: GitRun;
  /** Working directories of live processes; read from /proc when unset. Null means unreadable. */
  cwds?: readonly string[] | null;
  log: (event: Record<string, unknown>) => void;
}

export interface TmpSweepReport {
  removed: Array<{ path: string; of: string | null; head?: string }>;
  failed: Array<{ path: string; error: string }>;
}

function isRealDir(p: string): boolean {
  try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

/** The worktree admin dir named by `dir/.git` when that is a plain file, else null. */
function gitdirOf(dir: string): string | null {
  const dot = join(dir, '.git');
  try {
    const st = lstatSync(dot);
    if (!st.isFile()) return null;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'));
    return m ? m[1]! : null;
  } catch { return null; }
}

/** The repo to run git in for admin dir `<common>/worktrees/<name>`, or null for any other shape. */
function repoOf(admin: string): string | null {
  if (basename(dirname(admin)) !== 'worktrees') return null;
  const common = dirname(dirname(admin));
  return basename(common) === '.git' ? dirname(common) : common;
}

export function sweepTmpWorktrees(o: TmpSweepOptions): TmpSweepReport {
  const tmp = o.tmp ?? tmpdir();
  const run = o.run ?? spawnGit;
  const report: TmpSweepReport = { removed: [], failed: [] };
  let names: string[];
  try { names = readdirSync(tmp); } catch { return report; }
  let cwds: readonly string[] | null | undefined = o.cwds;
  for (const name of names) {
    const testPid = shortFileRootPid(name);
    if (testPid !== null) {
      // A test file's temp root whose run was killed before it could clean up. It names its owner, and holds no worktree of a real repo.
      const root = join(tmp, name);
      if (existsSync(`/proc/${testPid}`) || !existsSync('/proc/self') || o.skip?.has(root) || !isRealDir(root)) continue;
      try { if (!o.dryRun) rmSync(root, { recursive: true, force: true }); report.removed.push({ path: root, of: null }); }
      catch (e) { report.failed.push({ path: root, error: String((e as Error).message ?? e) }); }
      continue;
    }
    const marked = parseCampTempName(name) !== null;
    const legacy = LEGACY_TMP_PREFIXES.some((p) => name.startsWith(p)) || name.startsWith(CAMP_TEMP_PREFIX);
    if (!marked && !legacy) continue;
    const entry = join(tmp, name);
    if (o.skip?.has(entry) || !isRealDir(entry)) continue;
    if (cwds === undefined) cwds = processCwds();
    if (!isOrphan(entry, legacy, cwds)) continue;
    let children: string[] = [];
    try { children = readdirSync(entry).map((c) => join(entry, c)).filter(isRealDir); } catch { continue; }
    const trees = [entry, ...children].filter((d) => gitdirOf(d) !== null);
    // A folder naming its owner is ours to clear whatever it holds; any other is cleared only when it holds a worktree.
    if (!trees.length && !marked) continue;
    if (o.dryRun) {
      if (!trees.length) report.removed.push({ path: entry, of: null });
      for (const t of trees) report.removed.push({ path: t, of: repoOf(gitdirOf(t)!) });
      continue;
    }
    try {
      for (const tree of trees) {
        const repo = repoOf(gitdirOf(tree)!);
        let head: string | undefined;
        if (repo && existsSync(repo)) {
          const h = run(tree, ['rev-parse', 'HEAD']);
          if (h.status === 0 && h.stdout.trim()) head = h.stdout.trim();
          let gone = removeCleanWorktree(repo, tree, run);
          if (!gone.ok) {
            const forced = run(repo, ['worktree', 'remove', '--force', tree]);
            gone = forced.status === 0 ? { ok: true } : { ok: false, error: (forced.stderr || forced.stdout).trim() || gone.error };
          }
          run(repo, ['worktree', 'prune']);
          if (!gone.ok && existsSync(tree)) { report.failed.push({ path: tree, error: gone.error }); continue; }
        }
        const row = { path: tree, of: repo, ...(head ? { head } : {}) };
        report.removed.push(row);
        o.log({ kind: 'tmp-worktree-removed', ...row });
      }
      if (!trees.length) {
        report.removed.push({ path: entry, of: null });
        o.log({ kind: 'tmp-worktree-removed', path: entry, of: null });
      }
      if (!report.failed.some((f) => f.path === entry || trees.includes(f.path))) rmSync(entry, { recursive: true, force: true });
    } catch (e) {
      report.failed.push({ path: entry, error: String((e as Error).message ?? e) });
    }
  }
  return report;
}
