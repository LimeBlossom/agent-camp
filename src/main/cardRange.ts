/** Where a card's own commits start. A gate that judges what a card changes diffs from here, never from the local target
 *  alone: a local target behind its upstream makes every upstream commit in between look like the card's work.
 *  Reads refs already on disk. It never fetches and never moves a ref. */

import { spawnSync } from 'node:child_process';

export interface RangeGitResult { status: number | null; stdout: string }

const HEADS = 'refs/heads/';
/** What git prints for an upstream that is configured but has no tracking ref on disk. */
const UPSTREAM_GONE = '[gone]';
const OID = /^[0-9a-f]{40,}$/;
/** A fixed author and date: the same two bases then give the same commit, so what callers cache by sha holds. */
const JOIN_IDENTITY = { NAME: 'Camp card range', EMAIL: 'camp@localhost', DATE: '946684800 +0000' };
const JOIN_ENV = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((who) => Object.entries(JOIN_IDENTITY).map(([k, v]) => [`GIT_${who}_${k}`, v])));

/** A commit that holds both sides, for a head with two merge bases (it merged the local target and the upstream, which
 *  have parted): no commit on disk holds both, and a diff from either one counts the other side as the card's work. It is
 *  written to the object store only, on no ref. A conflict between the sides stays in its tree, so the card's resolution
 *  of it counts as the card's. */
function joinCommit(repo: string, parents: string[], tree: string): string | null {
  const r = spawnSync('git', ['-C', repo, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'camp: card range base'],
    { encoding: 'utf8', env: { ...process.env, ...JOIN_ENV } });
  return (r.status === 0 && r.stdout.trim()) || null;
}

/** The tracking ref `branchRef` follows, from the for-each-ref listing below; undefined when it has none. */
function upstreamIn(listing: string, branchRef: string): string | undefined {
  // A name that is only a folder of other branches lists those, so the ref name has to match in full.
  const row = listing.split('\n').map((l) => l.trim().split(' ')).find(([ref]) => ref === branchRef);
  const upstream = row?.[1];
  return upstream?.startsWith('refs/') && !row?.includes(UPSTREAM_GONE) ? upstream : undefined;
}

/** The git reads, each yielded as arguments and answered by a driver below, so the sync and async forms cannot drift. */
function* baseReads(repo: string, target: string, head: string, targetRev: string): Generator<string[], string | null, RangeGitResult> {
  const branchRef = target.startsWith(HEADS) ? target : `${HEADS}${target}`;
  const listed = yield ['for-each-ref', '--format=%(refname) %(upstream) %(upstream:track)', branchRef];
  if (listed.status !== 0) return null;
  const upstream = upstreamIn(listed.stdout, branchRef);
  // With three commits, merge-base compares the first with a merge of the others, so head has to come first.
  if (!upstream) {
    const only = yield ['merge-base', targetRev, head];
    return (only.status === 0 && only.stdout.trim()) || null;
  }
  const found = yield ['merge-base', '--all', head, targetRev, upstream];
  if (found.status !== 0) return null;
  const [first, ...rest] = found.stdout.split('\n').map((l) => l.trim()).filter(Boolean).sort();
  let base: string | null = first ?? null;
  for (const other of rest) {
    if (!base) break;
    // Exit 1 is a conflict, and the tree is still printed first; anything that is not a tree id is a failed read.
    const tree = (yield ['merge-tree', '--write-tree', base, other]).stdout.split('\n')[0].trim();
    base = OID.test(tree) ? joinCommit(repo, [base, other], tree) : null;
  }
  return base;
}

/** The commit `head`'s own work starts after: its merge base with the local `target` and the target's upstream together,
 *  or a commit joining the two when it has both sides. Diff it with two dots: `base...head` would pick one side again.
 *  With no upstream, its merge base with `target`. Null when git cannot answer, so the caller fails closed. */
export function cardBase(repo: string, target: string, head: string, git: (repo: string, args: string[]) => RangeGitResult): string | null {
  const reads = baseReads(repo, target, head, target);
  let step = reads.next();
  while (!step.done) step = reads.next(git(repo, step.value));
  return step.value;
}

/** The rev arguments that list the commits `head` adds, for log and rev-list: past its cardBase, and not on `target` (a
 *  branch that merged the target can hold target commits that are not behind the one base). Null when cardBase is. */
export function cardRevs(repo: string, target: string, head: string, git: (repo: string, args: string[]) => RangeGitResult): string[] | null {
  const base = cardBase(repo, target, head, git);
  return base ? [`${base}..${head}`, `^${target}`] : null;
}

/** cardBase for callers off the sync path. `targetRev` stands in for the target's tip when the caller pinned one. */
export async function cardBaseAsync(repo: string, target: string, head: string, git: (repo: string, args: string[]) => Promise<RangeGitResult>, targetRev = target): Promise<string | null> {
  const reads = baseReads(repo, target, head, targetRev);
  let step = reads.next();
  while (!step.done) step = reads.next(await git(repo, step.value));
  return step.value;
}
