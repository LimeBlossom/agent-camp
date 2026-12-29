// A card must not close as merged while its latest accepted head has commits the merge target lacks: an accept that also
// settles the old findings otherwise closes on the old merge and the accepted commit is never merged.
import { madeFrom, mergesOf } from './reviewVerdicts';
import { landedIn, type GitRun } from './stalePassedReview';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';

type Entry = { verdict?: unknown; head?: unknown; repo?: unknown; target?: unknown; at?: unknown };
export type AcceptLandState = 'landed' | 'unlanded' | 'unknown';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A send-back after the accept rejects what it accepted. Lime's evidence-only one does not: that head stays good. */
function sentBackSince(card: HiveTask, at: string): boolean {
  const code = card.sentBackHead && !card.sentBackHead.evidenceOnly ? card.sentBackHead.at : undefined;
  return [...(card.sendBackHistory ?? []).map((s) => s.when), code].some((when) => Date.parse(str(when)) > Date.parse(at));
}

/** The card's latest accepted commit and where it must land, or undefined when nothing names a commit and a repo. */
export function acceptedHeadOf(card: HiveTask): { head: string; repo: string; target: string } | undefined {
  const history = Array.isArray(card.reviewHistory) ? (card.reviewHistory as Entry[]) : [];
  const accept = [...history].reverse().find((e) => e?.verdict === 'accept' && !!str(e.head));
  const voided = !!accept && sentBackSince(card, str(accept.at));
  const passed = voided && card.reviewPassed?.head === accept?.head ? undefined : card.reviewPassed;
  if (voided && !passed) return undefined;
  const head = (voided ? '' : str(accept?.head)) || str(passed?.head);
  const merges = mergesOf(card as unknown as Record<string, unknown>);
  const samePassed = passed?.head === head ? passed : undefined;
  const repo = str(voided ? '' : accept?.repo) || str(samePassed?.repo) || str(merges[merges.length - 1]?.repo);
  if (!head || !repo) return undefined;
  const target = str(voided ? '' : accept?.target) || str(samePassed?.target) || str([...merges].reverse().find((m) => m.repo === repo)?.target) || str(passed?.target);
  return { head, repo, target };
}

const gone = (git: GitRun, repo: string, head: string): boolean =>
  git(repo, ['rev-parse', '--git-dir']).status === 0 && git(repo, ['cat-file', '-e', `${head}^{commit}`]).status !== 0;

function sameTree(git: GitRun, repo: string, a: string, b: string): boolean {
  const tree = (rev: string) => git(repo, ['rev-parse', '--verify', `${rev}^{tree}`]);
  const x = tree(a), y = tree(b);
  return x.status === 0 && y.status === 0 && x.stdout.trim() === y.stdout.trim();
}

/** A rebase that changed a patch keeps the author, author date and subject, and commits later than the original. An older
 *  tip that landed under another hash has no such twin for the commits added after it. */
function rebasedOnto(git: GitRun, repo: string, head: string, target: string): boolean {
  const read = (args: string[]): string[] => {
    const r = git(repo, args);
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.split('\n').filter(Boolean);
  };
  const commits = (range: string[]) => read(['log', '--format=%ae%x09%at%x09%ct%x09%s', ...range]).map((line) => {
    const [email, authored, committed, ...subject] = line.split('\t');
    return { key: [email, authored, ...subject].join('\t'), committed: Number(committed) };
  });
  // A head with a merge commit is landedIn's alone to answer: a twin on the target may have been reverted since.
  if (read(['rev-list', '--merges', `${target}..${head}`]).length) return false;
  const missing = read(['cherry', target, head]).filter((l) => l.startsWith('+ '));
  if (!missing.length) return false;
  const onTarget = commits([target, `^${head}`]);
  return missing.every((l) => commits(['-1', l.slice(2)]).every((c) => onTarget.some((t) => t.key === c.key && t.committed >= c.committed)));
}

/** Whether the accepted commit is on the target. `merged` is a head the caller has just merged or seen there. */
export function acceptLandState(git: GitRun, card: HiveTask, merged?: string): AcceptLandState {
  const accepted = acceptedHeadOf(card);
  if (!accepted) return 'landed';
  const { head, repo, target } = accepted;
  // The harness's own records name this head: it landed, whether or not its objects still exist.
  const merges = mergesOf(card as unknown as Record<string, unknown>).filter((m) => m.repo === repo);
  if (merged === head || merges.some((m) => head.startsWith(m.sha) || madeFrom(m, head))) return 'landed';
  // An accept whose commit is gone cannot be checked or merged: the replay's own mark is all there is.
  if (card.replayedHead === head && gone(git, repo, head)) return 'landed';
  if (!target) return 'unknown';
  // Same tree as the head just seen on the target: every byte the reviewer accepted is there, whatever its history.
  if (merged && sameTree(git, repo, head, merged)) return 'landed';
  try {
    const ref = target.startsWith('refs/') ? target : `refs/heads/${target}`;
    return landedIn(git, repo, head, ref) || rebasedOnto(git, repo, head, ref) ? 'landed' : 'unlanded';
  } catch {
    return 'unknown';
  }
}

const gitOf = (hive: HiveManager): GitRun => (cwd, args) => (hive.ffMergeDeps?.git ? hive.ffMergeDeps.git(cwd, args) : hive.gitRead(cwd, args));

/** The harness closes ask this before writing done. A refusal is logged; one git could not answer is retried each
 *  minute, by `replay` when the held close was a replayed done, so it keeps its push. */
export function acceptHoldsClose(this: HiveManager, card: HiveTask, merged?: string, replay?: HiveTask['acceptCheckReplay']): boolean {
  const state = acceptLandState(gitOf(this), card, merged);
  if (state === 'landed') return false;
  const head = acceptedHeadOf(card)?.head ?? '';
  this.appendLog({ kind: 'accept-not-landed', id: card.id, head, state });
  if (state === 'unknown' && (replay || card.acceptCheckHeld !== head)) this.patchTask(card.id, { acceptCheckHeld: head, ...(replay ? { acceptCheckReplay: replay } : {}) } as Partial<Omit<HiveTask, 'id'>>);
  return true;
}

/** What a notice about a card left open says when its accepted head is the reason, or ''. */
export function unlandedAcceptLine(this: HiveManager, card: HiveTask, merged?: string): string {
  const accepted = acceptedHeadOf(card);
  if (!accepted) return '';
  let state: AcceptLandState;
  try { state = acceptLandState(gitOf(this), card, merged); } catch { state = 'unknown'; }
  if (state === 'landed') return '';
  const where = accepted.target || accepted.repo;
  return `The harness ${state === 'unknown' ? 'could not check for' : 'did not find'} accepted head ${accepted.head.slice(0, 9)} on ${where}.`;
}

/** The held card's check again. True when git answered, so the close can be tried: the marks are cleared first. */
export function acceptCheckSettled(this: HiveManager, card: HiveTask): boolean {
  if (acceptLandState(gitOf(this), card, card.acceptCheckReplay?.head) === 'unknown') return false;
  this.patchTask(card.id, { acceptCheckHeld: undefined, acceptCheckReplay: undefined } as Partial<Omit<HiveTask, 'id'>>);
  return true;
}
