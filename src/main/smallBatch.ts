/**
 * A small-lane batch shares one branch with one commit per card (card 2195). Before the one merge, each
 * card's commit is checked red on its parent; a card whose test is not red is rebased out of the branch and
 * sent back, and the rest merge. Pure git: no hive state.
 */
import { spawnSync } from 'node:child_process';
import { mentionsCardId } from './doneCard';
import { redOnBase, type RedOnBaseResult } from './redOnBase';

const RECORD = '\x1e';
const FIELD = '\x1f';

const run = (cwd: string, args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: String(r.stdout ?? '').trim() };
};

/** Each card's commits in base..head, oldest first: a commit belongs to every card id its message names. */
export function commitsByCard(repo: string, base: string, head: string, ids: readonly string[]): Map<string, string[]> {
  return attribution(repo, base, head, ids).byCard;
}

/** Cards that share a commit with another card of the batch: dropping one would drop the other's work, so none of them is dropped. */
export function cardsSharingCommits(repo: string, base: string, head: string, ids: readonly string[]): Set<string> {
  return attribution(repo, base, head, ids).shared;
}

function attribution(repo: string, base: string, head: string, ids: readonly string[]): { byCard: Map<string, string[]>; shared: Set<string> } {
  const byCard = new Map<string, string[]>(ids.map((id) => [id, []]));
  const shared = new Set<string>();
  const log = run(repo, ['log', '--reverse', `--format=%H${FIELD}%B${RECORD}`, `${base}..${head}`]);
  if (!log.ok) return { byCard, shared };
  for (const rec of log.out.split(RECORD)) {
    const [sha, message] = rec.trim().split(FIELD);
    if (!sha || message === undefined) continue;
    const named = ids.filter((id) => mentionsCardId(message, id));
    for (const id of named) byCard.get(id)?.push(sha);
    if (named.length > 1) for (const id of named) shared.add(id);
  }
  return { byCard, shared };
}

export interface BatchTriage {
  green: string[];
  /** Cards with no commit on the branch: never started, returned to the pool unclaimed. */
  unstarted: string[];
  red: { id: string; reason: string }[];
  /** Cards whose check could not run (git or worktree failure): neither sent back nor merged, the Boss decides. */
  unknown: string[];
}

export type RedCheck = (worktree: string, sha: string, parent: string) => Promise<RedOnBaseResult | null>;

/** Splits the batch's cards by whether each one's commits carry a test that is red on the commit's parent. */
export async function triageBatch(o: { worktree: string; base: string; head: string; ids: readonly string[]; redCheck?: RedCheck }): Promise<BatchTriage> {
  const check = o.redCheck ?? redOnBase;
  const commits = commitsByCard(o.worktree, o.base, o.head, o.ids);
  const green: string[] = [];
  const red: BatchTriage['red'] = [];
  const unstarted: string[] = [];
  const unknown: string[] = [];
  const shared = cardsSharingCommits(o.worktree, o.base, o.head, o.ids);
  for (const id of o.ids) {
    const shas = commits.get(id) ?? [];
    if (!shas.length) { unstarted.push(id); continue; }
    if (shared.has(id)) { unknown.push(id); continue; }
    let proven = false;
    let inconclusive = false;
    for (const sha of shas) {
      const verdict = await check(o.worktree, sha, `${sha}^`);
      if (verdict?.red === true) { proven = true; break; }
      // No verdict means the check cannot run here (git failure, or no JS test file as in a non-JS repo): the Boss decides, nothing is dropped.
      if (verdict === null) inconclusive = true;
    }
    if (proven) green.push(id);
    else if (inconclusive) unknown.push(id);
    else red.push({ id, reason: 'its test ran and is not red on base' });
  }
  return { green, unstarted, red, unknown };
}

/** Rebases every commit of the given cards out of the branch checked out in `worktree`. false (rebase aborted) when git cannot. */
export function dropCardCommits(worktree: string, base: string, ids: readonly string[]): boolean {
  const start = run(worktree, ['rev-parse', 'HEAD']);
  if (!start.ok) return false;
  // A failure part way restores the branch to where it started: never a half-rewritten batch.
  const restore = (): false => { run(worktree, ['rebase', '--abort']); run(worktree, ['reset', '--keep', start.out]); return false; };
  for (const id of ids) {
    const head = run(worktree, ['rev-parse', 'HEAD']);
    if (!head.ok) return restore();
    for (const sha of [...(commitsByCard(worktree, base, head.out, [id]).get(id) ?? [])].reverse()) {
      const r = run(worktree, ['rebase', '--onto', `${sha}^`, sha]);
      if (!r.ok) return restore();
    }
  }
  return true;
}
