import { branchesButBackups } from './backupBranches';
import { onlyTestFiles } from './testsCheckpoint';

/** A git read: status 0 is success. */
export type TestsStepGit = (cwd: string, args: string[]) => { status: number; stdout: string };

/** Why a card on its tests step is still held there; absent when the head carries implement commits. */
export type TestsStepHoldReason = 'tip-unresolved' | 'tests-head' | 'tests-only-past-head';

/**
 * Card 797: whether the head a done, review or replay names carries implement work past testsReady.head. Sha inequality
 * is not enough (a rebased or amended tests-only branch differs), and an unresolvable tip is not proof the tests head is gone.
 * The commits judged are those on the head that are neither on the tests head nor on another branch (the target and
 * other cards; not Camp's backup branches, card 945, nor any branch `own` names as this card's), minus rebased copies of the tests commits (same patch). They are implement work when they change a
 * non-test file to differ from the tests head (a tests commit may carry stubs; a gone tests head counts any non-test change).
 * A takeover moves ready.branch to ready.formerBranch, which stays the card's own: with no head named either, the HEAD of the recorded worktree is judged. Only that
 * folder's HEAD counts, never a repo's, whose HEAD is the base.
 * `claude` is the card's ~/.claude patch, which has no commit: a non-test file in it is implement work while the branch
 * holds no commit beyond the tests; a branch that does is judged on its commits alone.
 * A head already on the base (`targets`, or the branch of the repo's main checkout) that holds no tests commit, by sha or patch, carries nothing of this card.
 */
export function judgeTestsStepHead(git: TestsStepGit, ready: { head?: string; branch?: string; formerBranch?: string; worktree?: string }, head: string | undefined, repos: ReadonlyArray<string | undefined>, own: (branch: string) => boolean, targets: readonly string[] = [], claude: readonly string[] = []): { held: TestsStepHoldReason | undefined; head?: string; repo?: string } {
  let repo: string | undefined;
  let at: string | undefined;
  const ref = head ? head + '^{commit}' : ready.branch ? 'refs/heads/' + ready.branch : 'HEAD^{commit}';
  const dirs = head || ready.branch ? repos : [ready.worktree];
  for (const dir of [...new Set(dirs.filter((r): r is string => !!r))]) {
    const r = git(dir, ['rev-parse', '--verify', '-q', ref]);
    if (r.status === 0 && r.stdout.trim()) { repo = dir; at = r.stdout.trim(); break; }
  }
  if (!repo || !at) return { held: 'tip-unresolved' };
  const testsHead = ready.head && git(repo, ['rev-parse', '--verify', '-q', ready.head + '^{commit}']).status === 0 ? ready.head : undefined;
  const patched = !onlyTestFiles(claude);
  if (testsHead && at === testsHead) return { held: patched ? undefined : 'tests-head', head: at, repo };
  // Other branches bound the card's own commits. A backup does not, nor a branch holding the head, nor a branch of this
  // card: a spare one at an older head, or a former assignee's, would hide the implement commits.
  const branches = (...filter: string[]): string[] => {
    const r = git(repo!, ['for-each-ref', '--format=%(refname:short)', ...filter, 'refs/heads']);
    return r.status === 0 ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  };
  const recorded = [ready.branch, ready.formerBranch].filter((b): b is string => !!b);
  const others = branchesButBackups(new Set([...branches('--contains', at), ...recorded, ...branches().filter(own)]));
  let unread = false;
  const commits = (tip: string, not: string[]): Array<{ files: string[]; patch: string }> => {
    const r = git(repo!, ['log', '--no-merges', '--format=%x00', '-p', '--no-color', '--no-ext-diff', tip, '--not', ...not, ...others]);
    if (r.status !== 0) { unread = true; return []; }
    return r.stdout.split('\0').slice(1).map((chunk) => {
      const lines = chunk.split('\n');
      const files = lines.filter((l) => l.startsWith('diff --git ')).map((l) => l.replace(/^diff --git a\/(.*) b\/.*$/, '$1'));
      const patch = lines.filter((l) => (l.startsWith('+') || l.startsWith('-') || l.startsWith('diff --git ')) && !l.startsWith('+++') && !l.startsWith('---')).join('\n');
      return { files, patch };
    });
  };
  const testsPatches = new Set(testsHead ? commits(testsHead, [at]).map((c) => c.patch) : []);
  // The base holds such a head, so it bounds none of its commits above: without this, other cards' merged files count.
  const carriesTests = !!testsHead && (git(repo, ['merge-base', '--is-ancestor', testsHead, at]).status === 0 || commits(at, [testsHead]).some((c) => testsPatches.has(c.patch)));
  if (!carriesTests) {
    // The first block of the worktree list is the main checkout.
    const trees = git(repo, ['worktree', 'list', '--porcelain']);
    const checkedOut = trees.status === 0 ? /^branch refs\/heads\/(.+)$/m.exec(trees.stdout.split('\n\n')[0])?.[1] : undefined;
    const bases = [...targets, checkedOut].filter((b): b is string => !!b && !recorded.includes(b) && !own(b));
    if (bases.some((b) => git(repo!, ['merge-base', '--is-ancestor', at!, 'refs/heads/' + b]).status === 0)) return { held: 'tests-only-past-head', head: at, repo };
  }
  const fresh = commits(at, testsHead ? [testsHead] : []).filter((c) => !testsPatches.has(c.patch));
  if (patched && !fresh.length && !unread) return { held: undefined, head: at, repo };
  const nonTest = [...new Set(fresh.flatMap((c) => c.files).filter((f) => !onlyTestFiles([f])))];
  if (!nonTest.length) return { held: 'tests-only-past-head', head: at, repo };
  if (!testsHead) return { held: undefined, head: at, repo };
  const differ = git(repo, ['diff', '--name-only', testsHead, at, '--', ...nonTest]);
  if (differ.status !== 0 || differ.stdout.trim()) return { held: undefined, head: at, repo };
  return { held: 'tests-only-past-head', head: at, repo };
}
