// The branch fields of a card follow whoever holds it: a branch in another worker's namespace is dropped when the card
// gets a new holder, and its name is kept in priorBranches until its commits are on the new holder's branch or the base.
import { isDeepStrictEqual } from 'node:util';
import { type PoolCard, previousAssignee } from '../shared/poolCard';
import { cardOwner } from '../shared/settleHandoff';
import { gitRun } from './cardClone';
import { branchInWorkerNamespace } from './doneCard';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';

type Agents = Record<string, { name?: string } | undefined>;

export interface DroppedBranch { field: string; branch: string }

/** Whether this write gives the card to a worker that did not already own it. A write that closes the card is not one:
 *  its branch is then the record of what landed. */
function changesHolder(before: HiveTask, card: HiveTask): boolean {
  if (!card.assignee || card.assignee === before.assignee || card.assignee === cardOwner(before)) return false;
  return !(card.status === 'done' && before.status !== 'done');
}

/** The card as its new holder gets it. A branch field this write left alone is dropped when its own prefix names another
 *  worker, whoever the card says held it last (a re-queued card names nobody). A prefix that is no worker's (lime/, rescue/) stays. */
export function dropFormerBranches(before: HiveTask, card: HiveTask, agents: Agents): { card: HiveTask; dropped: DroppedBranch[] } {
  if (!changesHolder(before, card)) return { card, dropped: [] };
  const holder = card.assignee as string;
  // A retired worker may be gone from the registry, so the workers the card itself names count too.
  const others = [...new Set([
    ...Object.keys(agents), cardOwner(before), before.requeuedFrom, before.releasedBy, previousAssignee(before as unknown as PoolCard),
    before.testsCheckpoint?.assignee
  ])].filter((id): id is string => typeof id === 'string' && id !== '' && id !== holder);
  const former = (b: unknown): b is string => typeof b === 'string'
    && !branchInWorkerNamespace(b, holder, agents[holder]?.name)
    && others.some((id) => branchInWorkerNamespace(b, id, agents[id]?.name));

  const was = before as unknown as Record<string, unknown>;
  const next = { ...card } as unknown as Record<string, unknown>;
  const dropped: DroppedBranch[] = [];
  for (const field of ['branch', 'resolvedBranch']) {
    const branch = next[field];
    if (!former(branch) || branch !== was[field]) continue;
    dropped.push({ field, branch });
    next[field] = undefined;
  }
  for (const field of ['approveAction', 'testsReady']) {
    const value = next[field] as { branch?: unknown } | undefined;
    const branch = value?.branch;
    if (!former(branch) || !isDeepStrictEqual(value, was[field])) continue;
    dropped.push({ field: `${field}.branch`, branch });
    // The tests step judge still reads the former branch as this card's own (testsStepJudge).
    next[field] = { ...value, branch: undefined, ...(field === 'testsReady' ? { formerBranch: branch } : {}) };
  }
  if (!dropped.length) return { card, dropped };
  next.priorBranches = [...new Set([...(card.priorBranches ?? []), ...dropped.map((d) => d.branch)])];
  return { card: next as unknown as HiveTask, dropped };
}

/** dropFormerBranches against the live registry, with one log row per dropped field. */
export function branchesFollowHolder(hive: HiveManager, before: HiveTask, card: HiveTask): HiveTask {
  if (!changesHolder(before, card)) return card;
  const out = dropFormerBranches(before, card, hive.registry().agents);
  for (const d of out.dropped) {
    hive.appendLog({ kind: 'card-branch-follows-takeover', id: card.id, field: d.field, branch: d.branch, from: cardOwner(before) || previousAssignee(before as unknown as PoolCard), to: card.assignee });
  }
  return out.card;
}

/** The branches that still hold commits none of `holders` (local branches) contain by patch id. A branch that is gone
 *  holds nothing. A git failure or a merge commit, which has no patch id, keeps the branch. */
export async function unmergedBranches(repo: string, branches: readonly string[], holders: readonly string[]): Promise<string[]> {
  const read = async (args: string[]): Promise<string | null> => {
    const r = await gitRun(repo, args);
    return 'truncated' in r && r.truncated ? null : r.out;
  };
  const refs = holders.map((h) => `refs/heads/${h}`);
  const holdsWork = async (branch: string): Promise<boolean> => {
    const ref = `refs/heads/${branch}`;
    const found = await read(['for-each-ref', '--format=%(refname)', ref]);
    if (found === null) return true;
    if (!found.split('\n').includes(ref)) return false;
    if (await read(['rev-list', '--count', '--merges', ref, '--not', ...refs]) !== '0') return true;
    let missing = null as Set<string> | null;
    for (const holder of refs) {
      const cherry = await read(['cherry', holder, ref]);
      if (cherry === null) return true;
      const absent = cherry.split('\n').filter((l) => l.startsWith('+ '));
      const earlier: Set<string> | null = missing;
      missing = new Set(earlier ? absent.filter((l) => earlier.has(l)) : absent);
    }
    return missing === null || missing.size > 0;
  };
  const out: string[] = [];
  for (const b of branches) if (await holdsWork(b)) out.push(b);
  return out;
}
