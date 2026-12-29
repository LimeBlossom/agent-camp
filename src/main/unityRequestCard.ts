// Which of a worker's held cards a Unity request without cardId is for, read off the project's checkout.

import { basename, join, resolve, sep } from 'path';
import { cardNumber, cardOwnsBranch } from './cardClone';
import { gitDirOf } from './unityCaptureLimit';

type Card = Record<string, unknown> | null;
type Fs = { readFileSync(path: string, encoding: 'utf8'): string };

export interface ImpliedCard {
  id: string | null;
  /** Why the request is refused: several cards are held and the checkout does not single one out. */
  refusal?: string;
  /** The checked-out branch, when the lookup read it. */
  branch?: string | null;
}

/** The checkout's root and branch; a null branch is a detached HEAD, a null root no checkout. */
function checkoutOf(project: string, fs: Fs): { root: string | null; branch: string | null } {
  const git = gitDirOf(project, fs);
  if (!git) return { root: null, branch: null };
  let head = '';
  try { head = fs.readFileSync(join(git.gitdir, 'HEAD'), 'utf8'); } catch { /* unread: no branch */ }
  return { root: git.root, branch: /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1].trim() ?? null };
}

/** The held cards the checkout points at, by the strongest evidence any of them has. */
function matches(project: string, held: string[], card: (id: string) => Card, fs: Fs): { ids: string[]; branch: string | null } {
  const { root, branch } = checkoutOf(project, fs);
  const dir = root ?? project;
  const recorded = (id: string): boolean => {
    const c = card(id) as { branch?: unknown; resolvedBranch?: unknown; testsReady?: { branch?: unknown; worktree?: unknown } } | null;
    const tree = c?.testsReady?.worktree;
    return (!!branch && [c?.branch, c?.resolvedBranch, c?.testsReady?.branch].includes(branch)) || (typeof tree === 'string' && !!tree && resolve(tree) === dir);
  };
  const inBranch = (id: string): boolean => !!branch && cardOwnsBranch(id, (other) => !!card(other))(branch);
  const inPath = (id: string): boolean => dir.split(sep).includes(id) || basename(dir).endsWith(`-${cardNumber(id)}`);
  for (const by of [recorded, inBranch, inPath]) {
    const ids = held.filter(by);
    if (ids.length) return { ids, branch };
  }
  return { ids: [], branch };
}

/** The card a request without cardId is for. One held card is it, as ever; among several, the one the
 *  project's checkout names. A null project (it did not resolve) is left to the broker's own refusal. */
export function impliedCard(held: string[], project: string | null, card: (id: string) => Card, fs: Fs): ImpliedCard {
  if (held.length <= 1) return { id: held[0] ?? null };
  if (project === null) return { id: null };
  const { ids, branch } = matches(project, held, card, fs);
  if (ids.length === 1) return { id: ids[0], branch };
  const where = branch ? `branch ${branch}` : 'no checked-out branch';
  const found = ids.length ? `matches ${ids.join(' and ')}` : 'matches none of them';
  return {
    id: null, branch,
    refusal: `you hold ${held.length} active cards (${held.join(', ')}) and the project's worktree (${basename(project)}, ${where}) ${found}, so this request names none of them: add "cardId":"<one of those ids>" to the request JSON and refile it`
  };
}
