/** A card's review and visual PASS name the head they judged. The gate then rebases that head onto a moved target.
 *  compareRebase is the one comparison of the two heads for both; each caller decides which matches it accepts. */

type Git = (dir: string, args: string[], input?: string) => { status: number | null; stdout: string };

/** Which files of a branch's patches are compared: extra git arguments starting with `--`. The default is every file. */
export interface PatchScope {
  pathspec?: readonly string[];
  /** A range that reads with no patch in it is the empty list, equal to another empty one, and not unreadable. */
  emptyIsReadable?: boolean;
}

/** The ORDERED `git patch-id --verbatim` list of the commits in `target..tip` (a merge counts by its first-parent diff; empty diffs skipped), or
 *  undefined for an unresolved target or tip, any git failure, or an empty list the scope does not call readable. Never throws. */
export function orderedPatchIds(repo: string, tip: string, target: string, git: Git, scope: PatchScope = {}): string[] | undefined {
  try {
    const resolves = (rev: string): boolean => {
      const r = git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
      return r.status === 0 && !!r.stdout.trim();
    };
    if (!repo || !target || !tip || !resolves(target) || !resolves(tip)) return undefined;
    const revs = git(repo, ['rev-list', '--reverse', `${target}..${tip}`]);
    if (revs.status !== 0) return undefined;
    const ids: string[] = [];
    for (const rev of revs.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      // A merge commit's content is its diff against its first parent (an evil merge or a changed resolution changes the key).
      // --binary hashes binary content, and --verbatim keeps whitespace: a whitespace-only or binary change is a new patch.
      const diff = git(repo, ['show', '--format=', '-m', '--first-parent', '--binary', rev, ...(scope.pathspec ?? [])]);
      if (diff.status !== 0) return undefined;
      if (!diff.stdout.trim()) continue;
      const id = git(repo, ['patch-id', '--verbatim'], diff.stdout);
      const first = id.status === 0 ? id.stdout.trim().split(/\s+/)[0] : '';
      if (!first) return undefined;
      ids.push(first);
    }
    return ids.length || scope.emptyIsReadable ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** `same-patches`: the same ordered patches. `clean-rebase`: as many patches, and git's own replay gives the tip's tree, so
 *  only lines the target moved differ. `different`: a patch was added, dropped, reordered or changed. */
export type RebaseMatch = { kind: 'same-patches' | 'clean-rebase' | 'different' } | { kind: 'unreadable'; reason: string };

/** How the branch at `tip` relates to the head `judged`, both past `target`. Never throws. */
export function compareRebase(repo: string, judged: string, tip: string, target: string, git: Git, scope: PatchScope = {}): RebaseMatch {
  const unreadable = (sha: string): RebaseMatch => ({ kind: 'unreadable', reason: `the patch ids of ${sha.slice(0, 7)} past ${target || 'its target'} cannot be read` });
  const was = orderedPatchIds(repo, judged, target, git, scope);
  if (!was) return unreadable(judged);
  const now = orderedPatchIds(repo, tip, target, git, scope);
  if (!now) return unreadable(tip);
  if (was.length !== now.length) return { kind: 'different' };
  if (was.every((id, i) => id === now[i])) return { kind: 'same-patches' };
  return { kind: isCleanRebaseOf(repo, judged, tip, target, git) ? 'clean-rebase' : 'different' };
}

/** Whether `tip` holds exactly what git makes of `judged` on tip's base with no hand edit: merging `judged` onto that base
 *  gives tip's own tree. Patch ids miss this, since they hash the context lines a moved target changes. False on a
 *  conflict, any git failure, or a judged head or tip that changes nothing past the target. */
export function isCleanRebaseOf(repo: string, judged: string, tip: string, target: string, git: Git): boolean {
  const read = (args: string[]): string => {
    const r = git(repo, args);
    return r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
  };
  try {
    const tipSha = read(['rev-parse', '--verify', '-q', `${tip}^{commit}`]);
    const base = tipSha && read(['merge-base', target, tipSha]);
    if (!base || base === tipSha) return false;
    const replayed = read(['merge-tree', '--write-tree', base, judged]);
    const treeOf = (sha: string): string => read(['rev-parse', '--verify', '-q', `${sha}^{tree}`]);
    return !!replayed && replayed !== treeOf(base) && replayed === treeOf(tipSha);
  } catch {
    return false;
  }
}
