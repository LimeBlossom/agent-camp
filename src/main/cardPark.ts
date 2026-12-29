/**
 * What a card start does about the worktrees other holders left on the card's branches (card
 * task-20261222092724-642): apply the Boss's recorded keep or discard, commit idle holders' uncommitted files on
 * their own branches, then refuse the start while a holder is still using files the card needs. Nothing here
 * changes a worktree while its holder's turn or a Unity run is using it.
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import {
  dirtyCount, dirtyFiles, dirtyHash, discardFiles, gitRun, headOf, holderBusy, holderExemption, holderTrees, isKept, midOperation, parkFiles,
  type CloneRefusal, type CloneRequest, type DiscardedFiles, type HolderTree, type KeptWorktree, type LiveHolder
} from './cardClone';
import { clearOrphanLocks } from './worktreeLocks';

/** A discard or a park writes the worktree's index, which a dead git's lock would refuse. */
const clearLocks = (o: HolderRequest, dir: string): Promise<void> =>
  clearOrphanLocks(dir, async (cwd, args) => (await gitRun(cwd, args)).out, { onLock: o.onLock });

/** A clone request before the card's branch is picked. */
export type HolderRequest = Omit<CloneRequest, 'branch'>;
/** The card's recorded dirty-worktree wait, as far as an answer needs it. */
export interface DirtyQuestion { holder: string; path: string; branch: string; head?: string; hash?: string; own?: boolean }
export type BusyHolder = NonNullable<CloneRefusal['busyHolder']>;
type Dirty = NonNullable<CloneRefusal['dirty']>;

const stateOf = (o: HolderRequest, holder: string, path: string): { live: LiveHolder | null; queuedUnity: number } =>
  ({ live: o.liveHolder?.(holder) ?? null, queuedUnity: o.queuedUnityRuns?.(holder, path) ?? 0 });

/** `clear`: the answer is done with, so the wait and the answer go. Otherwise the start is refused: `busyHolder`
 *  leaves both for a later start, `dirty` asks the question again. */
export type Answered = { clear: true; kept?: KeptWorktree; discarded?: DiscardedFiles } | { error: string; busyHolder?: BusyHolder; dirty?: Dirty };

/** Applies a recorded keep or discard to the worktree the question named, and only that one. */
export async function applyAnswer(o: HolderRequest, asked: DirtyQuestion | undefined, answer: 'keep' | 'discard'): Promise<Answered> {
  if (!asked || !existsSync(asked.path)) return { clear: true };
  const { path, holder } = asked;
  const head = await headOf(path);
  if (!head) return { clear: true };
  if (answer === 'keep') return { clear: true, kept: { path, head, hash: await dirtyHash(path) } };
  const state = stateOf(o, holder, path);
  const on = (await gitRun(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).out ?? asked.branch;
  // The claimant's own folder: its session is the one being started, so only a queued Unity run holds it.
  const own = holder === basename(o.own);
  if (own ? state.queuedUnity > 0 : holderBusy(state, on, o.cardId)) {
    return {
      error: `discard was not applied: ${holder} is busy in ${path} (mid-turn, on a card that holds the branch, or with Unity runs there), and no file there is touched under it. It is applied once ${holder} is free; record keep instead to start without those files`,
      busyHolder: { holder, path, branch: on }
    };
  }
  const again = async (error: string): Promise<Answered> => ({
    error, dirty: { path, count: await dirtyCount(path), holder, branch: asked.branch, head, files: await dirtyFiles(path), deadHolder: !own && !state.live, parkFailed: true, ...(own || asked.own ? { own: true } : {}) }
  });
  if (head !== asked.head || !asked.hash || await dirtyHash(path) !== asked.hash) return again(`discard was not applied: ${path} changed after the question (or the question did not record its files), so nothing was removed; record keep or discard again`);
  // Only the uncommitted files go, and a copy of them is saved first: the folder and its ignored files stay.
  await clearLocks(o, path);
  const cleared = await discardFiles(path, o.cardId);
  if ('failed' in cleared) return again(`discard was not applied: ${cleared.failed}`);
  return { clear: true, discarded: { holder, path, ...cleared } };
}

export interface Parked { holder: string; branch: string; sha: string; count: number }

/** Commits each idle holder's uncommitted files on its own branch, so the card's next worker can see them and take
 *  the branch. A busy holder is skipped and a kept worktree left alone; a failure is reported by worktree path, and
 *  the gate decides whether it stands in the way. */
export async function parkHolders(o: HolderRequest): Promise<{ parked: Parked[]; failed: Map<string, string> }> {
  const parked: Parked[] = [];
  const failed = new Map<string, string>();
  for (const t of await holderTrees({ ...o, branch: '' })) {
    if (await isKept(o.kept, t.path) || !await dirtyCount(t.path)) continue;
    if (holderBusy(stateOf(o, t.holder, t.path), t.checkedOut, o.cardId)) continue;
    await clearLocks(o, t.path);
    // A pinned detached HEAD moves onto its rescue branch first: the same commit, so no file or index changes.
    if (t.checkedOut === 'HEAD') {
      const op = await midOperation(t.path);
      const moved = op ? null : (await gitRun(t.path, ['symbolic-ref', 'HEAD', `refs/heads/${t.branch}`])).out;
      if (moved === null) { failed.set(t.path, op ? `it is stopped in ${op}` : `its HEAD could not be moved onto ${t.branch}`); continue; }
    }
    const done = await parkFiles(t.path, o.cardId, (count) => `${count} uncommitted files ${t.holder} left in ${t.path}; parked by the harness when the card started again.`);
    if ('failed' in done) { failed.set(t.path, done.failed); continue; }
    // And detaches again, so the holder's folder stays where it is and does not hold the branch.
    if (t.checkedOut === 'HEAD') await gitRun(t.path, ['switch', '--detach']);
    parked.push({ holder: t.holder, branch: t.branch, ...done });
  }
  return { parked, failed };
}

const inUse = (o: HolderRequest, t: HolderTree, s: { live: LiveHolder | null; queuedUnity: number }): string => {
  const me = basename(o.own);
  const at = `branch ${t.checkedOut} is checked out at ${t.path} by ${t.holder}, which`;
  if (s.queuedUnity > 0) return `${at} has ${s.queuedUnity} Unity runs queued or running there; they must finish before ${me} can take the card`;
  if (s.live && !s.live.atRest) return `${at} is mid-turn in a live session; it must reach the end of its turn before ${me} can take the card`;
  return `${at} has a live session on card ${s.live?.card}; it must finish before ${me} can take the card`;
};

/** The refusal for a start that another holder still stands in the way of, and the paths left as they are because
 *  holderExemption passed them. A card that is not a pool card (`pool` false) parks nothing, so its holders' dirty
 *  files are left to the clone's own keep-or-discard question. */
export async function gateHolders(o: CloneRequest, pool: boolean, failed: ReadonlyMap<string, string>): Promise<{ refusal?: { error: string; busyHolder?: BusyHolder; dirty?: Dirty }; saved: string[] }> {
  const saved: string[] = [];
  let busy: { error: string; busyHolder: BusyHolder } | undefined;
  let broken: { error: string; dirty: Dirty } | undefined;
  for (const t of await holderTrees(o)) {
    if (await isKept(o.kept, t.path)) continue;
    const n = await dirtyCount(t.path);
    const state = stateOf(o, t.holder, t.path);
    const reason = failed.get(t.path);
    // A clean holder of the card's branch itself is the clone's to release, or to wait for.
    if (!reason && !n && (!state.queuedUnity || t.branch === o.branch)) continue;
    if (!pool && n) continue;
    const used = holderBusy(state, t.checkedOut, o.cardId);
    if (!used && !reason) continue;
    if (await holderExemption(o, t)) { saved.push(t.path); continue; }
    if (used) busy ??= { error: inUse(o, t, state), busyHolder: { holder: t.holder, path: t.path, branch: t.checkedOut } };
    else {
      broken ??= {
        error: `could not commit the ${n} uncommitted files ${t.holder} left in ${t.path} on branch ${t.branch} of this card (${reason!.replace(/\s+/g, ' ')}); commit them there by hand, or record keep or discard on the card before ${basename(o.own)} can start`,
        dirty: { path: t.path, count: n, holder: t.holder, branch: t.branch, head: await headOf(t.path), files: await dirtyFiles(t.path), deadHolder: !state.live, parkFailed: true }
      };
    }
  }
  const refusal = busy ?? broken;
  return { ...(refusal ? { refusal } : {}), saved };
}
