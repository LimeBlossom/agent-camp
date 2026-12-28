/**
 * Removing a linked worktree that holds submodules. `git worktree remove` refuses any
 * worktree whose index has a submodule (gitlink) entry, with --force or without, so a clean,
 * merged worktree with submodules could never be reclaimed. Its submodules' gitdirs live
 * under the worktree's own admin folder, and `worktree remove --force` deletes that folder
 * with them, so the force is taken only after every submodule is checked: clean, with no
 * ignored files that are not caches, and every commit it holds already on a remote.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { ignoredNonCache, quoteNames } from './worktreeCloseout';
import { describeChanges, realChangesSync } from './unityNoise';
import { removeWorktreeGuarded } from './worktreeGuard';

/** Room for the status of a worktree with thousands of changed files (Node's 1 MiB default overflows). */
export const GIT_SYNC_MAX_BUFFER = 64 * 1024 * 1024;

export interface GitRun {
  (cwd: string, args: string[]): { status: number; stdout: string; stderr: string };
}

/** The real git runner: the same call the cleanups always made, with stderr kept. */
export const spawnGit: GitRun = (cwd, args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? r.error.message : '') };
};

/** The mode git gives a submodule entry in the index. */
const GITLINK_MODE = '160000';

/** Paths of the submodule entries in `git ls-files -s` output. */
export function gitlinkPaths(stage: string): string[] {
  return stage.split('\n')
    .filter((l) => l.startsWith(GITLINK_MODE + ' '))
    .map((l) => l.slice(l.indexOf('\t') + 1));
}

/** Why the submodule checkouts at `paths` cannot be dropped with their worktree; [] when they can.
 *  A submodule never populated holds nothing to lose. */
export function submoduleDropBlockers(wt: string, paths: string[], run: GitRun = spawnGit): string[] {
  const why: string[] = [];
  for (const p of paths) {
    const sub = path.join(wt, p);
    if (!existsSync(path.join(sub, '.git'))) continue;
    const status = run(sub, ['status', '--porcelain', '--untracked-files=all']);
    if (status.status !== 0) { why.push(`${p}: git status failed`); continue; }
    if (status.stdout.trim()) { why.push(`${p}: uncommitted or untracked files`); continue; }
    const unpushed = run(sub, ['rev-list', '--count', '--all', '--not', '--remotes']);
    if (unpushed.status !== 0) { why.push(`${p}: git could not count its unpushed commits`); continue; }
    if (unpushed.stdout.trim() !== '0') { why.push(`${p}: ${unpushed.stdout.trim()} commit(s) not on any remote`); continue; }
    const ignored = ignoredNonCache(sub, (args) => {
      const r = run(sub, args);
      return r.status === 0 ? r.stdout : null;
    });
    if ('error' in ignored) { why.push(`${p}: ${ignored.error}`); continue; }
    if (ignored.files.length) why.push(`${p}: ignored files that are not regenerable caches: ${quoteNames(ignored.files)}`);
  }
  return why;
}

/** One `git worktree remove` through the guard; a refusal reads as a failed git run. */
function removeVia(repo: string, wt: string, run: GitRun, reason: string, force?: 1): { status: number; stdout: string; stderr: string } {
  const guarded = removeWorktreeGuarded(wt, { reason, force }, (a) => run(repo, a));
  return guarded.refused === undefined ? guarded.out : { status: 1, stdout: '', stderr: guarded.refused };
}

/** Removes the linked worktree `wt` of `repo` whatever it holds. The caller has archived its work as a ref in
 *  `repo` and checked its submodules, so --force loses nothing. */
export function removeArchivedWorktree(repo: string, wt: string, run: GitRun = spawnGit): { ok: true } | { ok: false; error: string } {
  const forced = removeVia(repo, wt, run, 'archived worktree', 1);
  return forced.status === 0 ? { ok: true } : { ok: false, error: (forced.stderr || forced.stdout).trim() };
}

/** Removes the linked worktree `wt` of `repo`; the caller has already checked it is merged,
 *  clean and not in use. A plain `git worktree remove` first; when git refuses a worktree with
 *  submodules, the submodules are checked and then the removal is forced. A tree whose only changes
 *  are regenerable noise (see unityNoise.ts) is forced the same way. The branch is kept. */
export function removeCleanWorktree(repo: string, wt: string, run: GitRun = spawnGit): { ok: true } | { ok: false; error: string } {
  const plain = removeVia(repo, wt, run, 'clean worktree cleanup');
  if (plain.status === 0) return { ok: true };
  const plainError = (plain.stderr || plain.stdout).trim();
  const stage = run(wt, ['ls-files', '-s']);
  const links = stage.status === 0 ? gitlinkPaths(stage.stdout) : [];
  const dirty = run(wt, ['status', '--porcelain']);
  const hasChanges = dirty.status === 0 && dirty.stdout.trim() !== '';
  if (!links.length && !hasChanges) return { ok: false, error: plainError };
  const real = realChangesSync(wt, (args) => { const r = run(wt, args); return r.status === 0 ? r.stdout : null; });
  if (real === null) return { ok: false, error: 'git status failed in the worktree' };
  if (real.length) return { ok: false, error: links.length ? `it has uncommitted or untracked files: ${describeChanges(real)}` : plainError };
  const blockers = submoduleDropBlockers(wt, links, run);
  if (blockers.length) return { ok: false, error: `its submodules would be lost with it: ${blockers.join('; ')}` };
  const forced = removeVia(repo, wt, run, 'clean worktree with submodules or regenerable changes', 1);
  return forced.status === 0 ? { ok: true } : { ok: false, error: (forced.stderr || forced.stdout).trim() };
}
