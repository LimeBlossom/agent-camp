/** A card's review and visual PASS name the head they judged. The gate then rebases that head onto a moved target.
 *  compareRebase is the one comparison of the two heads for both; each caller decides which matches it accepts. */

import { cardBase } from './cardRange';

type Git = (dir: string, args: string[], input?: string) => { status: number | null; stdout: string; stderr?: string };

/** Which files of a branch's patches are compared: extra git arguments starting with `--`. The default is every file. */
export interface PatchScope {
  pathspec?: readonly string[];
  /** A range that reads with no patch in it is the empty list, equal to another empty one, and not unreadable. */
  emptyIsReadable?: boolean;
}

/** Why a git call gave no answer: its output was over the runner's buffer, it timed out, or it exited with a code. */
function gitFailure(command: string, r: { status: number | null; stderr?: string }): string {
  const said = (r.stderr ?? '').trim().split('\n')[0];
  if (/ENOBUFS|maxBuffer/.test(said)) return `git ${command} wrote more than the buffer holds`;
  if (/ETIMEDOUT/.test(said)) return `git ${command} timed out`;
  return `git ${command} exited ${r.status}${said ? `: ${said}` : ''}`;
}

/** One commit's verbatim patch id ('' for an empty diff), or why it cannot be read. */
function patchOf(repo: string, rev: string, git: Git, pathspec: readonly string[] = []): { id: string } | { why: string } {
  // A merge commit's content is its diff against its first parent (an evil merge or a changed resolution changes the key).
  // --binary hashes binary content, and --verbatim keeps whitespace: a whitespace-only or binary change is a new patch.
  const diff = git(repo, ['show', '--format=', '-m', '--first-parent', '--binary', rev, ...pathspec]);
  if (diff.status !== 0) return { why: gitFailure('show', diff) };
  if (!diff.stdout.trim()) return { id: '' };
  const out = git(repo, ['patch-id', '--verbatim'], diff.stdout);
  const id = out.status === 0 ? out.stdout.trim().split(/\s+/)[0] : '';
  return id ? { id } : { why: gitFailure('patch-id', out) };
}

/** The id a rebase keeps for one commit, or undefined when it has no readable patch. Never throws. */
export function commitPatchId(repo: string, rev: string, git: Git): string | undefined {
  try {
    const patch = patchOf(repo, rev, git);
    return 'id' in patch && patch.id ? patch.id : undefined;
  } catch { return undefined; }
}

/** orderedPatchIds, or why there is no list. */
function patchIds(repo: string, tip: string, target: string, git: Git, scope: PatchScope): { ids: string[] } | { why: string } {
  try {
    if (!repo || !target || !tip) return { why: 'no repo, target or tip is named' };
    for (const rev of [target, tip]) {
      const r = git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
      if (r.status !== 0 || !r.stdout.trim()) return { why: `${rev.slice(0, 40)} is not a commit here` };
    }
    const base = cardBase(repo, target, tip, git);
    if (!base) return { why: `where its commits start on ${target} cannot be read` };
    // The target stays excluded too: a branch that merged it can hold target commits that are not behind the one base.
    const revs = git(repo, ['rev-list', '--reverse', `${base}..${tip}`, `^${target}`]);
    if (revs.status !== 0) return { why: gitFailure('rev-list', revs) };
    const ids: string[] = [];
    for (const rev of revs.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const patch = patchOf(repo, rev, git, scope.pathspec);
      if ('why' in patch) return patch;
      if (patch.id) ids.push(patch.id);
    }
    return ids.length || scope.emptyIsReadable ? { ids } : { why: 'it has no patch' };
  } catch (e) {
    return { why: e instanceof Error ? e.message : String(e) };
  }
}

/** The ORDERED `git patch-id --verbatim` list of the commits in `target..tip` (a merge counts by its first-parent diff; empty diffs skipped), or
 *  undefined for an unresolved target or tip, any git failure, or an empty list the scope does not call readable. Never throws. */
export function orderedPatchIds(repo: string, tip: string, target: string, git: Git, scope: PatchScope = {}): string[] | undefined {
  const read = patchIds(repo, tip, target, git, scope);
  return 'ids' in read ? read.ids : undefined;
}

/** `clean-rebase`: git's own replay of `judged` on the tip's base gives the tip's files, read from trees alone. Else
 *  `same-patches`: the same ordered patches, as after a conflict in a file out of scope. `different`: neither; `files` names
 *  those in scope where the tip is not git's replay, when there is a replay to compare. */
export type RebaseMatch =
  | { kind: 'same-patches' | 'clean-rebase' }
  | { kind: 'different'; files?: string[] }
  | { kind: 'unreadable'; reason: string };

/** How the branch at `tip` relates to the head `judged`, both past `target`. Never throws. */
export function compareRebase(repo: string, judged: string, tip: string, target: string, git: Git, scope: PatchScope = {}): RebaseMatch {
  const off = offReplay(repo, judged, tip, target, git, scope.pathspec);
  if (off) return off.length ? { kind: 'different', files: off } : { kind: 'clean-rebase' };
  const unreadable = (sha: string, why: string): RebaseMatch =>
    ({ kind: 'unreadable', reason: `the patch ids of ${sha.slice(0, 7)} past ${target || 'its target'} cannot be read: ${why}` });
  const was = patchIds(repo, judged, target, git, scope);
  if ('why' in was) return unreadable(judged, was.why);
  const now = patchIds(repo, tip, target, git, scope);
  if ('why' in now) return unreadable(tip, now.why);
  return { kind: was.ids.length === now.ids.length && was.ids.every((id, i) => id === now.ids[i]) ? 'same-patches' : 'different' };
}

/** Whether `tip` holds exactly what git makes of `judged` on tip's base with no hand edit (see offReplay). */
export function isCleanRebaseOf(repo: string, judged: string, tip: string, target: string, git: Git): boolean {
  return offReplay(repo, judged, tip, target, git)?.length === 0;
}

/** Whether `tip` has a commit past `target` that `judged` did not: equal trees say nothing of commits that added something
 *  and then removed it. A replay keeps a commit's author, author date and message, so those name it. Merge commits are not
 *  looked at, since a replay remakes them. True when git cannot say. */
export function holdsUnseenCommit(repo: string, judged: string, tip: string, target: string, git: Git): boolean {
  const commits = (head: string): string[] | undefined => {
    const base = cardBase(repo, target, head, git);
    if (!base) return undefined;
    const r = git(repo, ['log', '-z', '--no-merges', '--format=%an%n%ae%n%at%n%B', `${base}..${head}`, `^${target}`]);
    return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : undefined;
  };
  const seen = commits(judged);
  const now = commits(tip);
  if (!seen || !now) return true;
  return now.some((commit) => {
    const at = seen.indexOf(commit);
    if (at >= 0) seen.splice(at, 1);
    return at < 0;
  });
}

/** The files in `pathspec` where `tip` differs from what git makes of `judged` on tip's base with no hand edit: merging
 *  `judged` onto that base. None means the replay, a later merge of the target included. Patch ids cannot say this: they
 *  hash the context lines a moved target changes, and a merge commit's patch is everything the target gained. Undefined
 *  when there is nothing to compare: a conflict, any git failure, or a judged head or tip that changes nothing past the
 *  target. */
function offReplay(repo: string, judged: string, tip: string, target: string, git: Git, pathspec: readonly string[] = []): string[] | undefined {
  const read = (args: string[]): string => {
    const r = git(repo, args);
    return r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
  };
  try {
    const tipSha = read(['rev-parse', '--verify', '-q', `${tip}^{commit}`]);
    const base = tipSha && cardBase(repo, target, tipSha, git);
    if (!base || base === tipSha) return undefined;
    const replayed = read(['merge-tree', '--write-tree', base, judged]);
    if (!replayed || replayed === read(['rev-parse', '--verify', '-q', `${base}^{tree}`])) return undefined;
    const diff = git(repo, ['diff', '--name-only', '-z', '--no-renames', replayed, tipSha, ...pathspec]);
    return diff.status === 0 ? diff.stdout.split('\0').filter(Boolean) : undefined;
  } catch {
    return undefined;
  }
}
