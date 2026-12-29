/**
 * Repo kind and branch resolution for the harness fast-forward merge (moved out of harnessFfMerge.ts to keep it under the line ceiling; no behavior change).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { cloneFolder } from './cardClone';
import { madeFrom, mergesOf } from './reviewVerdicts';
import { doneBranchClaims, senderWorkerName } from './doneCard';
import { isClaudeConfigFence } from './claudeConfigFence';
import { GitReadPending } from './asyncGitReads';
import { campToolCall, type CampToolEngine } from '../shared/campToolCall';

export type SupportedRepoKind = 'GT' | 'HoHo' | 'Camp';
/** A merge kind: a legacy kind, or the name of another projects.json project with a repo (card 1240). */
export type RepoKind = SupportedRepoKind | (string & {});

/** Each kind's integration branch. Never read from the main tree: a worker can leave it on their own branch. */
export const INTEGRATION_BRANCH: Record<SupportedRepoKind, string> = { GT: 'master', HoHo: 'main', Camp: 'lime/local' };

export interface RosterEntry {
  id: string;
  name?: string;
  /** Registry provider: how a refusal spells the camp tools for this worker. Required, so no roster can drop it. */
  provider: string | undefined;
}

/** The registry's agents as the merge reads them. */
export function mergeRoster(agents: Record<string, { name?: string; provider?: string } | null> | undefined): RosterEntry[] {
  return Object.entries(agents ?? {}).map(([id, a]) => ({ id, name: a?.name, provider: a?.provider }));
}

export const defaultGit = (cwd: string, args: string[], input?: string): { status: number; stdout: string; stderr: string } => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input });
  return {
    status: r.status ?? (r.error || r.signal ? 1 : 0),
    stdout: r.stdout ?? '',
    stderr: r.stderr || (r.error ? r.error.message : r.signal ? `git killed by ${r.signal}` : '')
  };
};

export const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export const isRaw = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Resolves whether the task/message targets GT (WWR), HoHo (HoverboardHostile) or Camp (munder-difflin), or, given the
 *  repo map (mergeProjects), the other project whose key the card's project matches by norm (card 1240). */
export function resolveRepoKind(
  card: { project?: unknown; title?: unknown; description?: unknown; fence?: unknown } | null,
  text: string,
  branch?: string | null,
  repos?: Record<string, string | undefined> | null
): RepoKind | null {
  if (isClaudeConfigFence(card?.fence)) return null;
  const proj = typeof card?.project === 'string' ? norm(card.project) : '';
  if (proj === 'wwr' || proj === 'gravitytactics' || proj === 'wheneverwerise') return 'GT';
  if (proj === 'hoverboardhostile' || proj === 'hoho' || proj === 'spheresurvivors') return 'HoHo';
  if (proj === 'pokecamp' || proj === 'camp' || proj === 'munderdifflin') return 'Camp';
  // A card's own project outranks words in its text: a Camp report may mention GT.
  if (proj) return (repos ? Object.keys(repos).find((k) => !!repos[k] && norm(k) === proj) : undefined) ?? null;

  const fullText = [
    typeof card?.title === 'string' ? card.title : '',
    typeof card?.description === 'string' ? card.description : '',
    text,
    branch || ''
  ]
    .filter(Boolean)
    .join('\n');

  const mentionsGT = /\b(?:GT|WWR|GravityTactics|Whenever\s+We\s+Rise)\b/i.test(fullText) || fullText.includes('wwr-');
  const mentionsHoHo =
    /\b(?:HoHo|HoverboardHostile|Hoverboard|HH)\b/i.test(fullText) ||
    fullText.includes('hoho-') ||
    fullText.includes('hh-');

  if (mentionsGT && !mentionsHoHo) return 'GT';
  if (mentionsHoHo && !mentionsGT) return 'HoHo';
  return null;
}

export function cleanBranch(b: string): string {
  return b.replace(/^refs\/heads\//, '').replace(/^origin\//, '').replace(/[`'",;:]+$/, '').trim();
}

export const RESERVED_BRANCHES = new Set(['head', 'master', 'main', 'origin', 'fetch_head', 'upstream']);

export function isValidBranch(b: string): boolean {
  const c = cleanBranch(b).toLowerCase();
  return c.length > 0 && !RESERVED_BRANCHES.has(c);
}

/** The first full sha the text names that is a commit in `repo`, or null when none is. */
export function headNamedIn(repo: string, text: string, gitCmd = defaultGit): string | null {
  for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
    const sha = resolveCommit(repo, m[0], gitCmd);
    if (sha) return sha;
  }
  return null;
}

/** The names a worker's own branches start with (<name>/...): its roster name and its id without the -suffix. */
export function workerBranchPrefixes(sender: string, roster: readonly RosterEntry[] | undefined): string[] {
  const self = roster?.find((a) => a.id === sender);
  return [...new Set([self?.name, senderWorkerName(sender)]
    .filter((n): n is string => !!n)
    .map((n) => n.toLowerCase()))];
}

/** The names of the other roster workers: a branch under one of them is another worker's. Empty with no sender to judge by. */
function otherWorkerNames(sender: string, roster: readonly RosterEntry[] | undefined): Set<string> {
  const mine = workerBranchPrefixes(sender, roster);
  return new Set((sender ? roster ?? [] : []).filter((a) => a.id !== sender).flatMap((a) => [a.name, senderWorkerName(a.id)])
    .filter((n): n is string => !!n).map((n) => n.toLowerCase()).filter((n) => !mine.includes(n)));
}

export function isAnotherWorkersBranch(branch: string, sender: string, roster: readonly RosterEntry[] | undefined): boolean {
  return otherWorkerNames(sender, roster).has(branch.split('/')[0].toLowerCase());
}

/** The card's branches checked out in a worker's card worktree (<scratch>/<worker>/<cloneFolder>). */
function cardWorktrees(repo: string, cardId: string, gitCmd: typeof defaultGit): { worker: string; branch: string }[] {
  if (!cardId) return [];
  // Extra evidence only: a git that cannot list worktrees leaves the card fields to answer.
  let res: ReturnType<typeof defaultGit>;
  // A read still in flight is not an answer: the router asks again once it lands.
  try { res = gitCmd(repo, ['worktree', 'list', '--porcelain']); } catch (e) { if (e instanceof GitReadPending) throw e; return []; }
  if (res.status !== 0) return [];
  const folder = cloneFolder(repo, cardId);
  return String(res.stdout).split(/\r?\n\r?\n/).flatMap((block) => {
    const dir = /^worktree (.+)$/m.exec(block)?.[1]?.trim();
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim();
    return dir && branch && basename(dir) === folder && branch.split('/').includes(cardId) ? [{ worker: basename(dirname(dir)), branch }] : [];
  });
}

/** The other workers' `<name>/<card id>` branches the repo has: a card that changed hands leaves its work on one. */
function formerBranches(repo: string, cardId: string, sender: string, roster: readonly RosterEntry[] | undefined, gitCmd: typeof defaultGit): string[] {
  return cardId ? [...otherWorkerNames(sender, roster)].map((n) => `${n}/${cardId}`).filter((b) => branchExists(repo, b, '', gitCmd)) : [];
}

/** The card's branches that exist but typedMergeBranch passes over as another worker's, for a refusal to name. */
export function skippedCardBranches(
  repo: string,
  card: { id?: unknown; branch?: unknown; resolvedBranch?: unknown; approveAction?: unknown; reviewPassed?: unknown } | null,
  sender: string,
  roster: readonly RosterEntry[] | undefined,
  gitCmd = defaultGit
): string[] {
  const of = (v: unknown): unknown => (isRaw(v) ? v.branch : undefined);
  const fields = [card?.branch, card?.resolvedBranch, of(card?.approveAction), of(card?.reviewPassed)]
    .filter((b): b is string => typeof b === 'string' && isValidBranch(b)).map(cleanBranch);
  const found = fields.filter((b) => isAnotherWorkersBranch(b, sender, roster) && branchExists(repo, b, '', gitCmd));
  return [...new Set([...found, ...formerBranches(repo, typeof card?.id === 'string' ? card.id : '', sender, roster, gitCmd)])];
}

/**
 * The one answer to "which branch holds this card's work", for the merge path, the review, the visual verdict and
 * finish_card. First existing match of: the card's branch, the branch Lime was asked to approve, the accepted review's
 * branch, the branch checked out in the worker's own card worktree, the branch the harness recorded when an earlier done
 * resolved it (`resolvedBranch`, first when it is stacked on the checked-out one), the worker's `<worker>/<card id>` branch, the card's testsReady branch (a tests-first implementer commits on it), then the one branch
 * another worker's card worktree or name holds (of several by name, the card's branch field picks). Report prose
 * never names it, so a branch or a hash in the done text cannot become the source (card task-20261205151957-1908).
 */
export function typedMergeBranch(
  repo: string,
  card: { id?: unknown; branch?: unknown; resolvedBranch?: unknown; testsReady?: unknown; approveAction?: unknown; reviewPassed?: unknown } | null,
  sender: string,
  roster: readonly RosterEntry[] | undefined,
  gitCmd = defaultGit,
  target?: string,
  /** What "unmerged" is judged against; unlike `target` it asks nothing about a recorded merge. */
  base = target
): string | null {
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  const passed = isRaw(card?.reviewPassed) ? card.reviewPassed : null;
  const approve = isRaw(card?.approveAction) ? card.approveAction : null;
  const named = (b: unknown): string[] => (typeof b === 'string' && isValidBranch(b) ? [cleanBranch(b)] : []);
  const cardId = typeof card?.id === 'string' ? card.id : '';
  const workerNames = workerBranchPrefixes(sender, roster);
  const conventional = cardId ? workerNames.map((n) => `${n}/${cardId}`) : [];
  const held = cardWorktrees(repo, cardId, gitCmd);
  const on = held.find((w) => w.worker === sender)?.branch ?? null;
  // A reassigned card keeps the former assignee's branch in its fields; one naming another roster worker is stale (4940).
  const others = otherWorkerNames(sender, roster);
  const acceptedAtTip = (b: string): boolean => {
    const tip = typeof passed?.head === 'string' && passed.head ? resolveCommit(repo, `refs/heads/${b}`, gitCmd) : null;
    if (!tip || resolveCommit(repo, passed!.head as string, gitCmd) !== tip) return false;
    // An accept that already landed is a finished round: the current worker's done must not merge it again (card 5582).
    const target = typeof passed!.target === 'string' ? passed!.target : '';
    return !target || (!!resolveCommit(repo, `refs/heads/${target}`, gitCmd) && !branchIntegratedIn(repo, b, target, gitCmd));
  };
  // Stale whether or not the sender's own branch exists: a former assignee's branch alone resolves nothing (lor9jd).
  // Not stale: the branch the sender is on, or one still at the head a review accepted, whoever's name it carries.
  const stale = (b: string) => others.has(b.split('/')[0].toLowerCase()) && b !== on && !acceptedAtTip(b);
  const holds = (a: string, b: string) => gitCmd(repo, ['merge-base', '--is-ancestor', `refs/heads/${a}`, `refs/heads/${b}`]).status === 0;
  const declared = [...named(card?.branch), ...named(approve?.branch)].filter((b) => !stale(b));
  // resolvedBranch is an earlier done's record, not a field anyone set: the branch the worker is on is newer, unless the
  // record is stacked on it.
  const record = named(card?.resolvedBranch).filter((b) => !stale(b) && branchExists(repo, b, '', gitCmd));
  const recordFirst = !on || record.some((b) => holds(on, b));
  // A recorded merge already on the target means the card's work landed. A declared branch that still holds unmerged
  // work is merged; otherwise the close reports an integrated branch (worktree and head, no gate). The worker's convention
  // branch is never picked as unmerged work then, since it may be a superseded round (card 1962).
  if (target && card && recordedMergeOnTarget(card as Record<string, unknown>, repo, target, gitCmd)) {
    const exists = (b: string) => branchExists(repo, b, '', gitCmd);
    // A convention branch checked out there can be that superseded round too, so only another name counts.
    const mine = on && !conventional.includes(on) ? [on] : [];
    const recorded = recordFirst ? [...record, ...mine] : [...mine, ...record];
    const unmerged = [...declared, ...recorded, ...named(ready?.branch)].find((b) => exists(b) && !branchIntegratedIn(repo, b, target, gitCmd));
    if (unmerged) return unmerged;
    return [...declared, ...recorded, ...conventional].find((b) => exists(b) && branchIntegratedIn(repo, b, target, gitCmd)) ?? null;
  }
  // A tests-first implementer that does not follow the worker convention commits on the card's testsReady branch.
  // The branch the reviewer accepted outranks the worker's convention branch, which can be an older round's.
  const onBranch = on ? [on] : [];
  const own = [...declared, ...named(passed?.branch).filter((b) => !stale(b)), ...(recordFirst ? [...record, ...onBranch] : [...onBranch, ...record]), ...conventional, ...named(ready?.branch)]
    .find((b) => branchExists(repo, b, '', gitCmd));
  if (own) {
    // Work stacked on what a field names is the newer work: the worker moved on top of it.
    return on && on !== own && holds(own, on) && !holds(on, own) ? on : own;
  }
  // A card that moved between workers can have no typed branch field and no branch of the sender's. The one branch other
  // roster workers' card folders hold is then the card's branch, unless a field names work it does not contain; else
  // their one <name>/<card id> branch (card 1212).
  const elsewhere = [...new Set(held.filter((w) => w.worker !== sender && roster?.some((a) => a.id === w.worker)).map((w) => w.branch))];
  const recorded = [...named(card?.branch), ...named(card?.resolvedBranch), ...named(approve?.branch)];
  if (elsewhere.length === 1 && recorded.every((b) => !branchExists(repo, b, '', gitCmd) || holds(b, elsewhere[0]))) return elsewhere[0];
  let former = formerBranches(repo, cardId, sender, roster, gitCmd);
  // Of several, one with nothing past the base holds no work to hide behind.
  if (former.length > 1 && base) former = former.filter((b) => !branchIntegratedIn(repo, b, base, gitCmd));
  // Still several: only the card's own branch field can name one of them (card 712).
  return former.length === 1 ? former[0] : named(card?.branch).find((b) => former.includes(b)) ?? null;
}

/** The branch names a card declares in typed fields: its branch and its testsReady branch. Prose never adds to these. */
export function typedCardBranches(card: { branch?: unknown; testsReady?: unknown } | null | undefined): string[] {
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  return [card?.branch, ready?.branch]
    .filter((b): b is string => typeof b === 'string' && isValidBranch(b))
    .map(cleanBranch);
}

/** True when `branch` is known only from an earlier done's record: the card types no branch, this done does not name it and
 *  it is not the sender's own <worker>/<card id>. Such a done is reviewed, never size-skipped or merged first (card 1485). */
export function branchOnlyRecorded(
  card: { id?: unknown; branch?: unknown; resolvedBranch?: unknown; testsReady?: unknown },
  done: { from: string; subject?: unknown; body?: unknown },
  branch: string | undefined
): boolean {
  if (!branch || typedCardBranches(card).length > 0) return false;
  if (typeof card.resolvedBranch !== 'string' || cleanBranch(card.resolvedBranch) !== branch) return false;
  return branch !== `${senderWorkerName(done.from)}/${String(card.id)}` && !doneBranchClaims(done).map(cleanBranch).includes(branch);
}

/** Full sha of `rev` in `repo`, or null when it names no commit there. */
export function resolveCommit(repo: string, rev: string, gitCmd = defaultGit): string | null {
  const r = gitCmd(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

export function branchExists(repo: string, branch: string, text: string, gitCmd = defaultGit): boolean {
  return branchTip(repo, branch, text, gitCmd) !== null;
}

/** True when `branch` is an ancestor of `target` in `repo`: nothing is left to merge, so nothing is left to approve. */
export function branchIntegratedIn(repo: string, branch: string, target: string, gitCmd: typeof defaultGit): boolean {
  if (!repo || !existsSync(repo)) return false;
  try { return gitCmd(repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, target]).status === 0; } catch { return false; }
}

/** The branch a done works on when the one picked from the card's fields has nothing to land: it never hides unlanded work.
 *  First a branch the done names that the card records (a former assignee's resolved branch too), then the branch of the
 *  card's unlanded accept, then, for a done that is no close on a card with no recorded merge on the target, any recorded branch holding unlanded
 *  work. Prose alone never picks a branch. A picked
 *  branch git cannot judge is kept, and no picked branch stays none (a former assignee's branch alone resolves nothing). */
export function landableBranch(
  repo: string,
  card: { branch?: unknown; resolvedBranch?: unknown; testsReady?: unknown; approveAction?: unknown; reviewPassed?: unknown } | null,
  done: { subject?: unknown; body?: unknown } | null | undefined,
  picked: string | null,
  target: string,
  gitCmd = defaultGit,
  closing = false
): string | null {
  if (!card || !repo || !target || !existsSync(repo)) return picked;
  // git's own answer: 0 on the target, 1 not on it, undefined for a missing ref or a git error.
  const onTarget = (rev: string): number | undefined => {
    try { const s = gitCmd(repo, ['merge-base', '--is-ancestor', rev, target]).status; return s === 0 || s === 1 ? s : undefined; } catch { return undefined; }
  };
  const unlanded = (b: string): boolean => onTarget(`refs/heads/${b}`) === 1;
  if (picked && onTarget(`refs/heads/${picked}`) !== 0 && branchExists(repo, picked, '', gitCmd)) return picked;
  const recorded = [card.branch, card.resolvedBranch, isRaw(card.testsReady) ? card.testsReady.branch : null, isRaw(card.approveAction) ? card.approveAction.branch : null]
    .filter((b): b is string => typeof b === 'string' && isValidBranch(b)).map(cleanBranch);
  const claims = done ? doneBranchClaims(done).map(cleanBranch) : [];
  const named = recorded.find((b) => claims.includes(b) && unlanded(b));
  if (named) return named;
  const passed = isRaw(card.reviewPassed) ? card.reviewPassed : null;
  if (passed && typeof passed.branch === 'string' && isValidBranch(passed.branch) && typeof passed.head === 'string' && passed.head
    && (!passed.target || passed.target === target) && onTarget(passed.head) === 1 && unlanded(cleanBranch(passed.branch))) return cleanBranch(passed.branch);
  // A close, or a card whose recorded merge is on the target, revives no record that was never accepted or named.
  if (!picked || closing || recordedMergeOnTarget(card as Record<string, unknown>, repo, target, gitCmd)) return picked;
  return recorded.find(unlanded) ?? picked;
}

/** Why `branch` must not land: the card's review accepted another branch, whose head is still off the target. Null when no
 *  such accept is recorded, or `branch` is at the accepted head or has nothing to land. */
export function acceptedElsewhere(repo: string, card: { reviewPassed?: unknown } | null, branch: string, target: string, gitCmd: typeof defaultGit, engine: CampToolEngine): string | null {
  const passed = isRaw(card?.reviewPassed) ? card.reviewPassed : null;
  if (!passed || typeof passed.branch !== 'string' || typeof passed.head !== 'string' || !passed.head || cleanBranch(passed.branch) === branch) return null;
  const head = resolveCommit(repo, passed.head, gitCmd);
  const tip = resolveCommit(repo, `refs/heads/${branch}`, gitCmd);
  if (!head || !tip || head === tip || [head, tip].some((c) => gitCmd(repo, ['merge-base', '--is-ancestor', c, target]).status !== 1)) return null;
  return `the review accepted ${passed.branch} at ${head.slice(0, 8)}, but this done would merge ${branch} at ${tip.slice(0, 8)}, so nothing merged: check out the branch that holds the work and call ${campToolCall('finish_card', engine)} again so the reviewer sees what merges`;
}

/** The branch a card merges: the typed pick, moved off one with nothing to land. The review, the merge and the visual
 *  verdict read it here, so they cannot disagree. */
export function cardMergeBranch(
  repo: string,
  card: Parameters<typeof typedMergeBranch>[1],
  done: Parameters<typeof landableBranch>[2],
  sender: string,
  roster: readonly RosterEntry[] | undefined,
  target: string,
  gitCmd = defaultGit,
  closing = false
): string | null {
  const typed = typedMergeBranch(repo, card, sender, roster, gitCmd, closing ? target : undefined, target);
  return landableBranch(repo, card, done, typed, target, gitCmd, closing);
}

/** The full sha of a merge recorded on the card (card.merges) for this repo and target that is reachable from `target`, or null.
 *  A link recorded for another repo or another target is not this close's merge, even when its sha is on `target`.
 *  With `handoffHead` (card 2049) a link counts only when its commit has the handoff's patch id: an unrelated earlier
 *  merge on the target is not the landing of this handoff. */
export function recordedMergeOnTarget(card: Record<string, unknown> | null, repo: string, target: string, gitCmd: typeof defaultGit, handoffHead: string | null = null): string | null {
  if (!card || !repo || !existsSync(repo) || hasOpenHumanQA(card)) return null;
  const headPatch = handoffHead ? patchIdOf(repo, handoffHead, gitCmd) : null;
  if (handoffHead && !headPatch) return null;
  for (const link of mergesOf(card)) {
    if (link.target !== target || canonicalPath(link.repo) !== canonicalPath(repo)) continue;
    if (!new RegExp(`^[0-9a-f]{${MIN_RECORDED_SHA_LENGTH},}$`, 'i').test(link.sha)) continue;
    const full = resolveCommit(repo, link.sha, gitCmd);
    if (!full || gitCmd(repo, ['merge-base', '--is-ancestor', full, target]).status !== 0) continue;
    if (!handoffHead || patchIdOf(repo, full, gitCmd) === headPatch) return full;
  }
  return null;
}

/** The landed commit of the card's recorded merge made from `tip`, when `target` holds it: the branch is landed though the
 *  target has none of its commits or patches (the gate resolved a conflict). */
export function recordedLandingOf(card: Record<string, unknown> | null, repo: string, target: string, tip: string, gitCmd: typeof defaultGit): string | null {
  const merges = mergesOf(card ?? {}).filter((m) => madeFrom(m, tip));
  return merges.length ? recordedMergeOnTarget({ ...card, merges }, repo, target, gitCmd) : null;
}

/** Tip of `branch` in `repo`, or in its worktree when that is a separate clone. */
export function branchTip(repo: string, branch: string, text: string, gitCmd = defaultGit): string | null {
  const ref = `refs/heads/${branch}`;
  const inRepo = resolveCommit(repo, ref, gitCmd);
  if (inRepo) return inRepo;
  const wt = findWorktree(repo, branch, text, gitCmd);
  return wt !== '.' ? resolveCommit(wt, ref, gitCmd) : null;
}

/** `git patch-id --stable` of one commit's diff, or null for a commit with no single patch (a merge, or an empty diff). */
export function patchIdOf(repo: string, rev: string, gitCmd: typeof defaultGit): string | null {
  const diff = gitCmd(repo, ['show', '--format=', rev]);
  if (diff.status !== 0 || !diff.stdout.trim()) return null;
  const id = gitCmd(repo, ['patch-id', '--stable'], diff.stdout);
  return id.status === 0 ? (id.stdout.trim().split(/\s+/)[0] || null) : null;
}

export function canonicalPath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** Shortest sha prefix that counts as a recorded merge; a shorter or empty one could match any tip. */
export const MIN_RECORDED_SHA_LENGTH = 7;

/** Finds worktree path for branch if known in `git worktree list --porcelain`, or falls back to `.`. */
export function findWorktree(repo: string, branch: string, text?: string, gitCmd = defaultGit): string {
  const res = gitCmd(repo, ['worktree', 'list', '--porcelain']);
  if (res.status === 0) {
    const blocks = res.stdout.split(/\n\n+/);
    for (const block of blocks) {
      const pathMatch = /^worktree (.+)$/m.exec(block);
      const branchMatch = /^branch refs\/heads\/(.+)$/m.exec(block);
      if (pathMatch && branchMatch && branchMatch[1] === branch) {
        return pathMatch[1];
      }
    }
  }

  if (text) {
    const wtMatch = /(?:^|[\s`'"(=:])(\/[^\s`'"()<>|,;*]+(?:worktree|[\w.-]+))/i.exec(text);
    if (wtMatch) {
      const candidate = wtMatch[1];
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch {
        /* ignore */
      }
    }
  }

  return '.';
}

