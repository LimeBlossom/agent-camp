/** Card camp-free-branch-of-finished-step: a worker that gives up a card is recorded on it in the same ledger write
 *  (branchRelease), and the pool pass frees the card's branch from that worker's folder once nothing of its uses it. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { dirtyCount, holderOf, holderState, holderTrees, holderUse, inside, isCardCheckout, isKept, realRequest, releaseFolder } from './cardClone';
import { parkTree, type HolderRequest } from './cardPark';
import { cardRepoEntry } from './claudeConfigFence';
import type { HiveManager } from './hive';
import { cardScratchRoots } from './hiveContext';
import type { HiveTask } from './hiveTypes';
import { hiveScratchRoot } from './workspacePaths';
import { sessionStarting } from './worktreeGuard';

/** Whether `holder` has a folder on a branch of the card. Read from git's own worktree files, not by running git: the
 *  ledger write that asks cannot wait. True when they cannot be read, as the sweep drops a record with no folder. */
function hasCardFolder(hive: HiveManager, card: HiveTask, holder: string): boolean {
  const root = hive.root();
  const r = root ? cardRepoEntry(root, String(card.project ?? '').trim(), (card as { fence?: unknown }).fence) : undefined;
  if (!r?.ok || !r.entry.repo) return false;
  const o = { cardId: card.id, base: r.entry.base, testsBranch: card.testsReady?.branch };
  const roots = cardScratchRoots();
  const text = (...p: string[]): string => readFileSync(join(...p), 'utf8').trim();
  try {
    let git = join(r.entry.repo, '.git');
    if (statSync(git).isFile()) {
      git = resolve(r.entry.repo, text(git).replace(/^gitdir:\s*/, ''));
      if (existsSync(join(git, 'commondir'))) git = resolve(git, text(git, 'commondir'));
    }
    const trees = join(git, 'worktrees');
    return existsSync(trees) && readdirSync(trees).some((name) => {
      // A worktree git is adding or removing can lack either file.
      if (!existsSync(join(trees, name, 'gitdir')) || !existsSync(join(trees, name, 'HEAD'))) return false;
      const branch = /^ref: refs\/heads\/(.+)$/.exec(text(trees, name, 'HEAD'))?.[1];
      if (!branch || !isCardCheckout(branch, o)) return false;
      const path = dirname(resolve(trees, name, text(trees, name, 'gitdir')));
      const scratch = roots.find((s) => inside(path, s));
      return !!scratch && holderOf(scratch, path) === holder;
    });
  } catch { return true; }
}

/** Records on every card this write takes from a worker that its branch is to be freed from it. Not for a card that
 *  closes, which drops its records, or a worker with no folder on the card's branch, as after a refused first start. */
export function noteBranchReleases(this: HiveManager, current: readonly unknown[], cards: HiveTask[], now: string): HiveTask[] {
  const byId = new Map(current.map((c) => [(c as HiveTask | null)?.id, c as HiveTask]));
  return cards.map((card) => {
    const before = card && byId.get(card.id);
    if (!before || before === card) return card;
    if (card.status === 'done') {
      if (!card.branchRelease && !card.branchHeldWait) return card;
      const { branchRelease: _release, branchHeldWait: _wait, ...closed } = card;
      return closed as HiveTask;
    }
    const from = before.assignee || '';
    const to = card.assignee || '';
    if (from === to) return card;
    const gaveUp = !!from && hasCardFolder(this, card, from);
    const list = (card.branchRelease ?? []).filter((r) => r.holder !== to && !(gaveUp && r.holder === from));
    if (gaveUp) list.push({ holder: from, since: now });
    if (!list.length && !card.branchRelease) return card;
    return { ...card, branchRelease: list.length ? list : undefined };
  });
}

/** One pass over every branchRelease record; a call while one runs joins it. */
export function sweepBranchReleases(this: HiveManager): Promise<void> {
  return this.branchReleaseSweep ??= sweep.call(this).finally(() => { this.branchReleaseSweep = null; });
}

async function sweep(this: HiveManager): Promise<void> {
  for (const card of (this.tasks() as { tasks?: HiveTask[] }).tasks ?? []) {
    if (!card?.branchRelease) continue;
    if (card.status === 'done') { this.patchTask(card.id, { branchRelease: undefined }); continue; }
    for (const { holder } of card.branchRelease) {
      const got = await free.call(this, card, holder);
      if (got === 'waits') continue;
      const left = (this.cardRecord(card.id)?.branchRelease as HiveTask['branchRelease'])?.filter((r) => r.holder !== holder);
      if (!left) break;
      this.patchTask(card.id, { branchRelease: left.length ? left : undefined });
      if (got !== 'freed') this.appendLog({ kind: 'branch-release-dropped', card: card.id, holder, why: got.dropped });
    }
  }
}

/** Frees the card's branches from one former holder's folders. 'waits' keeps the record for a later pass. */
async function free(this: HiveManager, card: HiveTask, holder: string): Promise<'freed' | 'waits' | { dropped: string }> {
  // A start of the card does this itself, and the record can be gone by the time a git call returns. Any start at all
  // may take a folder (recycleFolder), so the sweep steps back for each; it asks before every git call that writes.
  const notOurs = (): boolean => {
    const now = this.cardRecord(card.id) as HiveTask | null;
    return this.startsPreparing > 0 || !now?.branchRelease?.some((r) => r.holder === holder) || (!!now.assignee && sessionStarting(now.assignee));
  };
  if (notOurs()) return 'waits';
  const root = this.root();
  const r = root ? cardRepoEntry(root, String(card.project ?? '').trim(), (card as { fence?: unknown }).fence) : undefined;
  if (!r?.ok || !r.entry.repo) return { dropped: 'the card has no repo' };
  // No claimant: a folder that names no agent.
  const own = join(hiveScratchRoot(), '-unassigned-');
  const o: HolderRequest & { branch: string } = realRequest({
    repo: r.entry.repo, base: r.entry.base, cardId: card.id, own, dir: join(own, '-'), branch: '',
    testsBranch: card.testsReady?.branch, scratchRoots: cardScratchRoots(), ...this.holderFacts(), procs: this.procs
  });
  const trees = (await holderTrees(o, { attached: true })).filter((t) => t.holder === holder);
  if (!trees.length) return { dropped: 'no folder of its is on a branch of the card' };
  let waits = false;
  let dropped = '';
  for (const t of trees) {
    const inUse = (): boolean => notOurs() || holderUse(holderState(o, holder, t.path), t.branch, card.id) !== 'free';
    if (inUse()) { waits = true; continue; }
    if (await isKept(card.dirtyWorktreeKept, t.path)) { dropped ||= `${t.path} was answered keep`; continue; }
    if (await dirtyCount(t.path)) {
      // Only a pool card's start parks files; any other asks keep or discard.
      if (card.assignment !== 'pool') { dropped ||= `${t.path} has uncommitted files`; continue; }
      if (inUse()) { waits = true; continue; }
      const parked = await parkTree(o, t);
      if ('failed' in parked) { dropped ||= `could not commit the files in ${t.path}: ${parked.failed}`; continue; }
      this.appendLog({ kind: 'card-clone-parked', agentId: holder, card: card.id, holder, branch: parked.branch, sha: parked.sha, files: parked.count });
      this.appendCardNote(card.id, `${holder}'s ${parked.count} uncommitted files were committed on ${parked.branch} as ${parked.sha.slice(0, 7)}.`);
    }
    if (notOurs()) { waits = true; continue; }
    const freed = await releaseFolder(o, { holder, path: t.path, branch: t.branch });
    if (typeof freed === 'object') waits = true;
    else if (freed === 'failed') dropped ||= `git could not detach ${t.path}`;
    else this.appendLog({ kind: 'branch-released', card: card.id, holder, branch: t.branch, folder: basename(t.path) });
  }
  return waits ? 'waits' : dropped ? { dropped } : 'freed';
}
