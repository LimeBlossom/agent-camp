import { INTEGRATION_BRANCH, defaultGit } from './harnessFfMerge';
import { mergesOf } from './reviewVerdicts';

type Git = typeof defaultGit;

export type PruneEvent = { kind: 'branch-deleted' | 'branch-delete-skipped'; id: string | null; repo: string; branch: string; sha?: string; reason?: string };

const PLAIN_BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/** Every branch name a closed card can have left behind: its own, a fix-forward predecessor's accept, the tests-first handoff. */
export function cardBranchNames(card: Record<string, unknown>): string[] {
  const nested = (k: string): unknown => (card[k] && typeof card[k] === 'object' ? (card[k] as { branch?: unknown }).branch : undefined);
  const names = [card.branch, nested('reviewPassed'), nested('testsReady'), nested('approveAction')]
    .filter((b): b is string => typeof b === 'string')
    .map((b) => b.replace(/^refs\/heads\//, '').trim());
  return [...new Set(names.filter((b) => b !== ''))];
}

/** Deletes each local branch of `repo` that is merged into `target` (tip reachable from it) and checked out nowhere,
 *  with `git branch -d` so git itself refuses anything unmerged. Never throws: a branch it cannot delete is reported kept. */
export function pruneMergedBranches(
  o: { repo: string; target: string; branches: readonly string[]; protectedBranches: readonly string[]; id?: string | null },
  gitCmd: Git = defaultGit
): PruneEvent[] {
  const events: PruneEvent[] = [];
  const id = o.id ?? null;
  const keep = (branch: string, reason: string): void => { events.push({ kind: 'branch-delete-skipped', id, repo: o.repo, branch, reason }); };
  try {
    const protectedSet = new Set(o.protectedBranches);
    let checkedOut: Set<string> | null = null;
    const listCheckouts = (): Set<string> | null => {
      const res = gitCmd(o.repo, ['worktree', 'list', '--porcelain']);
      if (res.status !== 0) return null;
      return new Set([...res.stdout.matchAll(/^branch refs\/heads\/(.+)$/gm)].map((m) => m[1]));
    };
    for (const branch of new Set(o.branches)) {
      if (!PLAIN_BRANCH.test(branch)) { keep(branch, 'not a plain branch name'); continue; }
      if (branch === o.target || protectedSet.has(branch)) { keep(branch, 'a base or integration branch'); continue; }
      const tip = gitCmd(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
      if (tip.status !== 0) { keep(branch, 'no such local branch'); continue; }
      const sha = tip.stdout.trim();
      if (gitCmd(o.repo, ['merge-base', '--is-ancestor', sha, `refs/heads/${o.target}`]).status !== 0) { keep(branch, `tip ${sha.slice(0, 9)} is not on ${o.target}`); continue; }
      checkedOut ??= listCheckouts();
      if (!checkedOut) { keep(branch, 'git worktree list failed'); continue; }
      if (checkedOut.has(branch)) { keep(branch, 'checked out in a worktree'); continue; }
      const del = gitCmd(o.repo, ['branch', '-d', branch]);
      if (del.status !== 0) { keep(branch, `git refused: ${(del.stderr || del.stdout).trim().slice(0, 200)}`); continue; }
      events.push({ kind: 'branch-deleted', id, repo: o.repo, branch, sha });
    }
  } catch (e) {
    keep('', `prune failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return events;
}

/** The close hook: a done card that recorded a merge loses its merged local branches, logging each outcome.
 *  A no-op for a card with no recorded merge, so a dropped card keeps its branch. Side work: it never throws. */
export function pruneDoneCardBranches(
  card: Record<string, unknown> | null | undefined,
  deps: { bases?: Record<string, string> | null; log: (e: PruneEvent) => void },
  gitCmd: Git = defaultGit
): void {
  try {
    if (!card || card.status !== 'done') return;
    const links = mergesOf(card);
    if (!links.length) return;
    const id = typeof card.id === 'string' ? card.id : null;
    const protectedBranches = [...Object.values(INTEGRATION_BRANCH), ...Object.values(deps.bases ?? {}), ...links.map((l) => l.target)].filter((b): b is string => typeof b === 'string');
    let left = cardBranchNames(card);
    for (const link of links) {
      if (!left.length || !link.repo || !link.target) continue;
      const events = pruneMergedBranches({ repo: link.repo, target: link.target, branches: left, protectedBranches, id }, gitCmd);
      const gone = new Set(events.filter((e) => e.kind === 'branch-deleted').map((e) => e.branch));
      left = left.filter((b) => !gone.has(b));
      for (const e of events) deps.log(e);
    }
  } catch { /* side work never fails the close */ }
}
