/**
 * One fetch of one branch tip, pinned to its sha. FETCH_HEAD is shared by every fetch in a repo (other cards, gate
 * suites), so a second git process that reads it can find it emptied or repointed. The tip lands in a ref of this
 * call's own instead, which is read and then deleted; the objects stay in the repo.
 */
import { randomUUID } from 'node:crypto';
import { runThroughWorktreeRace } from './gitWorktreeRace';

/** The git arguments of one pinned fetch, for a caller whose runner is async. */
export function tipFetchArgs(from: string, ref: string): { fetch: string[]; read: string[]; drop: string[] } {
  const incoming = `refs/camp-merge/${randomUUID()}`;
  return {
    fetch: ['fetch', '--no-write-fetch-head', '--no-tags', from, `+${ref}:${incoming}`],
    read: ['rev-parse', '--verify', '-q', `${incoming}^{commit}`],
    drop: ['update-ref', '-d', incoming]
  };
}

type Run = (cwd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

/** Fetches `ref` from `from` into `repo`. A failure is a non-zero status, never a throw; `sha` is set only on status 0. */
export function fetchTip(git: Run, repo: string, from: string, ref: string): { status: number; stdout: string; stderr: string; sha: string } {
  const args = tipFetchArgs(from, ref);
  const res = runThroughWorktreeRace(() => git(repo, args.fetch));
  if (res.status !== 0) return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, sha: '' };
  const read = git(repo, args.read);
  git(repo, args.drop);
  const sha = read.status === 0 ? read.stdout.trim() : '';
  if (sha) return { status: 0, stdout: res.stdout, stderr: res.stderr, sha };
  return { status: read.status || 1, stdout: '', stderr: read.stderr.trim() || `the fetch of ${ref} left no commit to merge`, sha: '' };
}
