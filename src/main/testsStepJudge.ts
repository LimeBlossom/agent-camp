import { onlyTestFiles } from './testsCheckpoint';

/** A git read: status 0 is success. */
export type TestsStepGit = (cwd: string, args: string[]) => { status: number; stdout: string };

/** Why a card on its tests step is still held there; absent when the head carries implement commits. */
export type TestsStepHoldReason = 'tip-unresolved' | 'tests-head' | 'tests-only-past-head';

/**
 * Card 797: whether the head a done, review or replay names carries implement work past testsReady.head. Sha inequality
 * is not enough (a rebased or amended tests-only branch differs), and an unresolvable tip is not proof the tests head is gone.
 * The commits judged are those on the head that are neither on the tests head nor on another branch (the target and
 * other cards), minus rebased copies of the tests commits (same patch). They are implement work when they change a
 * non-test file to differ from the tests head (a tests commit may carry stubs; a gone tests head counts any non-test change).
 */
export function judgeTestsStepHead(git: TestsStepGit, ready: { head?: string; branch?: string }, head: string | undefined, repos: ReadonlyArray<string | undefined>): { held: TestsStepHoldReason | undefined; head?: string; repo?: string } {
  let repo: string | undefined;
  let at: string | undefined;
  for (const dir of [...new Set(repos.filter((r): r is string => !!r))]) {
    const ref = head ? head + '^{commit}' : ready.branch ? 'refs/heads/' + ready.branch : undefined;
    if (!ref) break;
    const r = git(dir, ['rev-parse', '--verify', '-q', ref]);
    if (r.status === 0 && r.stdout.trim()) { repo = dir; at = r.stdout.trim(); break; }
  }
  if (!repo || !at) return { held: 'tip-unresolved' };
  const testsHead = ready.head && git(repo, ['rev-parse', '--verify', '-q', ready.head + '^{commit}']).status === 0 ? ready.head : undefined;
  if (testsHead && at === testsHead) return { held: 'tests-head', head: at, repo };
  // Other branches bound the card's own commits; a branch holding the head (the card branch, a rescue copy) does not.
  const holding = git(repo, ['for-each-ref', '--format=%(refname:short)', '--contains', at, 'refs/heads']);
  const keep = new Set([...(holding.status === 0 ? holding.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : []), ...(ready.branch ? [ready.branch] : [])]);
  const others = [...[...keep].map((b) => '--exclude=' + b), '--branches'];
  const commits = (tip: string, not: string[]): Array<{ files: string[]; patch: string }> => {
    const r = git(repo!, ['log', '--no-merges', '--format=%x00', '-p', '--no-color', '--no-ext-diff', tip, '--not', ...not, ...others]);
    if (r.status !== 0) return [];
    return r.stdout.split('\0').slice(1).map((chunk) => {
      const lines = chunk.split('\n');
      const files = lines.filter((l) => l.startsWith('diff --git ')).map((l) => l.replace(/^diff --git a\/(.*) b\/.*$/, '$1'));
      const patch = lines.filter((l) => (l.startsWith('+') || l.startsWith('-') || l.startsWith('diff --git ')) && !l.startsWith('+++') && !l.startsWith('---')).join('\n');
      return { files, patch };
    });
  };
  const testsPatches = new Set(testsHead ? commits(testsHead, [at]).map((c) => c.patch) : []);
  const nonTest = [...new Set(commits(at, testsHead ? [testsHead] : []).filter((c) => !testsPatches.has(c.patch)).flatMap((c) => c.files).filter((f) => !onlyTestFiles([f])))];
  if (!nonTest.length) return { held: 'tests-only-past-head', head: at, repo };
  if (!testsHead) return { held: undefined, head: at, repo };
  const differ = git(repo, ['diff', '--name-only', testsHead, at, '--', ...nonTest]);
  if (differ.status !== 0 || differ.stdout.trim()) return { held: undefined, head: at, repo };
  return { held: 'tests-only-past-head', head: at, repo };
}
