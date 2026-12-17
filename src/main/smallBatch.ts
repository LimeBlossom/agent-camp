/**
 * Which commits of a range name which card (card 2237): a merged small card closes only when a commit names it.
 * Pure git: no hive state.
 */
import { spawnSync } from 'node:child_process';
import { mentionsCardId } from './doneCard';

const RECORD = '\x1e';
const FIELD = '\x1f';

const run = (cwd: string, args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: String(r.stdout ?? '').trim() };
};

/** Each card's commits in base..head, oldest first: a commit belongs to every card id its message names. */
export function commitsByCard(repo: string, base: string, head: string, ids: readonly string[]): Map<string, string[]> {
  const byCard = new Map<string, string[]>(ids.map((id) => [id, []]));
  const log = run(repo, ['log', '--reverse', `--format=%H${FIELD}%B${RECORD}`, `${base}..${head}`]);
  if (!log.ok) return byCard;
  for (const rec of log.out.split(RECORD)) {
    const [sha, message] = rec.trim().split(FIELD);
    if (!sha || message === undefined) continue;
    for (const id of ids) if (mentionsCardId(message, id)) byCard.get(id)?.push(sha);
  }
  return byCard;
}
