/**
 * Repo kind and branch resolution for the harness fast-forward merge (moved out of harnessFfMerge.ts to keep it under the line ceiling; no behavior change).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { mergesOf } from './reviewVerdicts';
import { senderWorkerName } from './doneCard';
import { isClaudeConfigFence } from './claudeConfigFence';

export type SupportedRepoKind = 'GT' | 'HoHo' | 'Camp';
/** A merge kind: a legacy kind, or the name of another projects.json project with a repo (card 1240). */
export type RepoKind = SupportedRepoKind | (string & {});

/** Each kind's integration branch. Never read from the main tree: a worker can leave it on their own branch. */
export const INTEGRATION_BRANCH: Record<SupportedRepoKind, string> = { GT: 'master', HoHo: 'main', Camp: 'lime/local' };

export interface RosterEntry {
  id: string;
  name?: string;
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

/**
 * The branch a worker's done merges (every project, close or handoff), from typed fields only, first existing match of: the
 * card's branch, the branch the harness recorded when a done resolved it (`resolvedBranch`), the assignee's own
 * `<worker>/<card id>` branch, then the card's testsReady branch (a tests-first implementer commits on it). Report prose
 * never names it, so a branch or a hash in the done text cannot become the source (card task-20261205151957-1908).
 */
export function typedMergeBranch(
  repo: string,
  card: { id?: unknown; branch?: unknown; resolvedBranch?: unknown; testsReady?: unknown; approveAction?: unknown; reviewPassed?: unknown } | null,
  sender: string,
  roster: readonly RosterEntry[] | undefined,
  gitCmd = defaultGit,
  target?: string
): string | null {
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  const passed = isRaw(card?.reviewPassed) ? card.reviewPassed : null;
  const approve = isRaw(card?.approveAction) ? card.approveAction : null;
  const named = (b: unknown): string[] => (typeof b === 'string' && isValidBranch(b) ? [cleanBranch(b)] : []);
  const cardId = typeof card?.id === 'string' ? card.id : '';
  const workerNames = workerBranchPrefixes(sender, roster);
  const conventional = cardId ? workerNames.map((n) => `${n}/${cardId}`) : [];
  // A reassigned card keeps the former assignee's branch in its fields; one naming another roster worker is stale (4940).
  const others = new Set((roster ?? []).filter((a) => a.id !== sender).flatMap((a) => [a.name, senderWorkerName(a.id)])
    .filter((n): n is string => !!n).map((n) => n.toLowerCase()).filter((n) => !workerNames.includes(n)));
  // Stale whether or not the sender's own branch exists: a former assignee's branch alone resolves nothing (lor9jd).
  const stale = (b: string) => others.has(b.split('/')[0].toLowerCase());
  const declared = [...named(card?.branch), ...named(card?.resolvedBranch), ...named(approve?.branch)].filter((b) => !stale(b));
  // A recorded merge already on the target means the card's work landed. A declared branch that still holds unmerged
  // work is merged; otherwise the close reports an integrated branch (worktree and head, no gate). The worker's convention
  // branch is never picked as unmerged work then, since it may be a superseded round (card 1962).
  if (target && card && recordedMergeOnTarget(card as Record<string, unknown>, repo, target, gitCmd)) {
    const exists = (b: string) => branchExists(repo, b, '', gitCmd);
    const unmerged = [...declared, ...named(ready?.branch)].find((b) => exists(b) && !branchIntegratedIn(repo, b, target, gitCmd));
    if (unmerged) return unmerged;
    return [...declared, ...conventional].find((b) => exists(b) && branchIntegratedIn(repo, b, target, gitCmd)) ?? null;
  }
  // A tests-first implementer that does not follow the worker convention commits on the card's testsReady branch.
  // The branch the reviewer accepted outranks the worker's convention branch, which can be an older round's.
  const own = [...declared, ...named(passed?.branch).filter((b) => !stale(b)), ...conventional, ...named(ready?.branch)].find((b) => branchExists(repo, b, '', gitCmd));
  if (own) return own;
  // A card that moved between workers can have no typed branch field and no branch of the sender's. Another roster
  // worker's <name>/<card id> branch, checked with git, is then the card's branch when it is the only one (card 1212).
  const former = cardId ? [...others].map((n) => `${n}/${cardId}`).filter((b) => branchExists(repo, b, '', gitCmd)) : [];
  return former.length === 1 ? former[0] : null;
}

/** The branch names a card declares in typed fields: its branch and its testsReady branch. Prose never adds to these. */
export function typedCardBranches(card: { branch?: unknown; testsReady?: unknown } | null | undefined): string[] {
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  return [card?.branch, ready?.branch]
    .filter((b): b is string => typeof b === 'string' && isValidBranch(b))
    .map(cleanBranch);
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

