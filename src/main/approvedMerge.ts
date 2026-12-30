/**
 * Merges the harness runs itself once Lime approves them on an ASK card.
 *
 * The Boss attaches an approve action to a merge sign-off question (ask_lime
 * on_approve). A bare approve answer ("good") makes the harness run merge_preflight
 * and fast-forward the target; the caller then pushes it (pushTarget, never forced). A moved target gets the approved
 * commits cherry-picked onto a scratch copy of it and their scoped tests run there; only a conflict or a red test becomes a
 * rebase request to the worker (with a retry on its next done) and a note to the Boss. Everything else the
 * harness cannot settle (failed checks, a rebase that changed the approved commits,
 * a hedged or negative answer) goes to the Boss.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { removeTreeSync } from './removeTree';
import { HOST_HANG_MS } from './hostSupervisor';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CAMP_TEMP_PREFIX, campTempDir, isOrphan, processCwds } from './campTempDir';
import { cardBase, cardRevs } from './cardRange';
import { mergePreflight, type PreflightCheck } from './mergePreflight';
import type { PushOutcome } from './pushTarget';
import { cleanGitEnv, gitTextEnv, suiteNode } from './suiteNode';
import { classifyInfra, type InfraCause, type InfraHold } from './mergeInfraHold';
import { gateResolutionsOf, resolvedFromChain, type GateResolution } from './gateResolution';
import { describeChanges, realChangesSync } from './unityNoise';
import { GIT_SYNC_MAX_BUFFER, removeCleanWorktree } from './worktreeRemove';
import { withRepoMergeLock } from './repoMergeLock';
import { agentsWithCwdUnder, listNonCache, openCardsReferencing, processCwdsUnder, quoteNames, realpathOrNull } from './worktreeCloseout';
import { removeWorktreeGuarded } from './worktreeGuard';
import type { MainCopyMemory } from './mainCopies';

export interface PendingRebase {
  approvedAt: string;
  /** Lime's answer, kept for the Boss mail if the retry fails. */
  answer: string;
  approvedHead: string;
  /** When the latest rebase request went out; the Boss hears if no done follows in time. */
  requestedAt: string;
  /** When the wait last started over (a done held or refused, a restart that dropped one); the timer counts from here. */
  waitFrom?: string;
  /** `git patch-id --stable` of the approved commits; the rebased branch must match. */
  patchIds: string[];
  attempts: number;
  /** When the worker's done for it arrived: from then the merge is the harness's again. */
  doneAt?: string;
}

/** Lime's answered approval of a merge ask, kept on the card for good (card 2157): it covers the pinned head and any
 *  rebased head carrying the same `git patch-id --stable` set. Dropping a held merge never clears it. */
export interface LimeApproval {
  head: string;
  patchIds: string[];
  answeredAt: string;
  /** The branch Lime was asked about (short name); a different branch with the same patch ids is not covered. Absent on older approvals. */
  branch?: string;
  /** Set when the merge review sent the approved head back for blocking findings: the head that carried them. Commits
   *  added on top of the approved ones since then are the finding fix, and the approval still covers that head. */
  findingFixFrom?: string;
  /** The card's token net when Lime approved (card 3961): a later move to higher no longer carries the approval. */
  net?: string;
  /** Where the approved merge goes: the approval carries to later heads of this card into this repo and target. */
  repo?: string;
  target?: string;
}

export interface ApproveAction {
  type: 'merge';
  repo: string;
  worktree: string;
  branch: string;
  target: string;
  /** The branch tip Lime was shown; ask_lime fills it at ask time. A different tip goes to the Boss. */
  head: string;
  /** The question this action belongs to; the harness binds it from humanQAAppend. */
  q?: string;
  askedAt?: string;
  /** The card's tokens (limeApproval stripped) when the ask was posted, or null when it had none. Lime approves these. */
  tokensAtAsk?: unknown;
  pendingRebase?: PendingRebase;
  /** Card 5370: set while the merge waits for an infrastructure failure to clear; the scan retries it without a new ask. */
  infraHold?: InfraHold;
}

/** The worker's tree at an approved merge: `broken` when git status fails there, else it only
 *  holds edits or untracked files. Neither stops the fast-forward. */
export interface WorktreeProblem { detail: string; broken: boolean }

/** Rebase requests per approval before the Boss takes over. */
export const MAX_REBASE_ROUNDS = 2;
/** How long a rebase request waits for the worker's done before the Boss takes over. */
export const APPROVED_REBASE_TIMEOUT_MS = 30 * 60 * 1000;

/** Preflight checks whose failure is infrastructure, with their cause (card 5370). */
const INFRA_CHECKS: Partial<Record<PreflightCheck['name'], InfraCause>> = { 'clean-tree': 'target-repo', 'worktree-tip': 'worktree', 'test-env': 'worktree' };
/** A check with no verdict was killed or never started, so the approval is held and retried, whatever the check. */
const checkInfra = (c: PreflightCheck): InfraCause | undefined => c.status === 'no-verdict' ? 'host-limit' : INFRA_CHECKS[c.name];

const ASK_KEYS = ['type', 'repo', 'worktree', 'branch', 'target', 'head'] as const;
const STORED_KEYS = new Set<string>([...ASK_KEYS, 'q', 'askedAt', 'tokensAtAsk', 'pendingRebase', 'infraHold']);
const SHA = /^[0-9a-f]{7,40}$/i;
/** A ref name git will not read as an option or a range. */
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;

/** Null when `v` is a usable merge action, else why not. `input` is ask_lime's argument,
 *  before it pins the head; `patch` is a ledger write (head required); `stored` also
 *  accepts the fields the harness adds after the ask lands. */
export function validateApproveAction(v: unknown, stage: 'input' | 'patch' | 'stored' = 'patch'): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'on_approve must be an object {type:"merge", repo, worktree, branch, target, head?}';
  const a = v as Record<string, unknown>;
  if ('push' in a) return 'on_approve takes no "push" field: the harness pushes the target itself after an approved merge';
  const allowed = stage === 'stored' ? STORED_KEYS : new Set<string>(ASK_KEYS);
  const extra = Object.keys(a).filter((k) => !allowed.has(k));
  if (extra.length) return `on_approve field not allowed: ${extra.join(', ')}`;
  if (a.type !== 'merge') return 'on_approve type must be "merge"';
  for (const k of ['repo', 'worktree', 'branch', 'target'] as const) {
    if (typeof a[k] !== 'string' || !(a[k] as string).trim()) return `on_approve needs ${k}`;
  }
  for (const k of ['repo', 'worktree'] as const) {
    if (!path.isAbsolute(a[k] as string)) return `on_approve ${k} must be an absolute path`;
  }
  for (const k of ['branch', 'target'] as const) {
    if (!REF.test(a[k] as string)) return `on_approve ${k} is not a plain branch name`;
  }
  if (a.head === undefined && stage !== 'input') return 'on_approve needs head, the branch tip Lime is approving';
  if (a.head !== undefined && (typeof a.head !== 'string' || !SHA.test(a.head))) return 'on_approve head must be a commit sha';
  return null;
}

/** The commit `branch` points at, read from the worker's worktree; null if git cannot. */
export function resolveBranchTip(worktree: string, branch: string): string | null {
  const r = git(worktree, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
  const sha = r.stdout.trim();
  return r.status === 0 && SHA.test(sha) ? sha : null;
}

/** The full sha of `head` when it names a commit reachable from `branch` in `worktree`; null otherwise. */
export function headOnBranch(worktree: string, branch: string, head: string): string | null {
  if (!SHA.test(head)) return null;
  const c = git(worktree, ['rev-parse', '--verify', '-q', `${head}^{commit}`]);
  const sha = c.stdout.trim();
  if (c.status !== 0 || !SHA.test(sha)) return null;
  return git(worktree, ['merge-base', '--is-ancestor', sha, `refs/heads/${branch}`]).status === 0 ? sha : null;
}

const EMPTY_TREE = '4b825dc642cb9eb9a060e54bf8d69288fbee4904';
const MERGE_TARGETS = ['refs/heads/lime/local', 'refs/heads/main', 'refs/heads/master'] as const;

/** Where a landed `sha` forked off its target, as the target stood just before the move that landed it: read from the
 *  target's reflog (the oldest entry at `sha` or a merge of it, and the entry before). Undefined when no reflog shows it. */
function forkBeforeMerge(worktree: string, sha: string): string | undefined {
  const full = git(worktree, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]);
  if (full.status !== 0) return undefined;
  const landed = full.stdout.trim();
  for (const target of MERGE_TARGETS) {
    const log = git(worktree, ['log', '-g', '--format=%H %P', target]);
    if (log.status !== 0) continue;
    const entries = log.stdout.split('\n').filter(Boolean).map((l) => l.split(' '));
    let at = -1;
    entries.forEach(([h, ...parents], i) => { if (h === landed || parents.includes(landed)) at = i; });
    if (at < 0 || at + 1 >= entries.length) continue;
    const mb = git(worktree, ['merge-base', entries[at + 1][0], landed]);
    if (mb.status === 0 && mb.stdout.trim()) return mb.stdout.trim();
  }
  return undefined;
}

/** Files `head` adds or changes on its own branch: diffed from its merge-base with the first of lime/local, main,
 *  master that `head` has not already been merged into (lime/local may have moved past the branch). Throws when git
 *  cannot answer, so a caller can fail closed. */
export function branchChangedFiles(worktree: string, branch: string, head: string, mergedShas: string[] = []): string[] {
  // A card the Boss already merged: its own range runs from where it forked off the target as the target stood before
  // the merge (merge review's range) to the recorded merge sha. Falling through to main would sweep in every other card
  // lime/local gained since main; diffing from head's parent sweeps in the base when the recorded head is the base.
  const own = new Set<string>();
  let ranged = false;
  for (const sha of mergedShas) {
    if (!SHA.test(sha) || git(worktree, ['merge-base', '--is-ancestor', head, sha]).status !== 0) continue;
    const parent = git(worktree, ['rev-parse', '--verify', '-q', `${head}^`]);
    const from = forkBeforeMerge(worktree, sha) ?? (parent.status === 0 ? parent.stdout.trim() : EMPTY_TREE); // root head: empty tree
    const r = git(worktree, ['diff', '--name-only', from, sha]);
    if (r.status !== 0) throw new Error(`git diff failed: ${r.stderr.trim() || `exit ${r.status}`}`);
    ranged = true;
    for (const l of r.stdout.split('\n')) if (l.trim()) own.add(l.trim());
  }
  if (ranged) return [...own];
  for (const base of MERGE_TARGETS) {
    if (base === `refs/heads/${branch}`) continue;
    const mb = git(worktree, ['merge-base', base, head]);
    if (mb.status !== 0) continue;
    const localFork = mb.stdout.trim();
    if (localFork === head) continue;
    // A head already on the upstream has no commits past it: its files are then the ones past the local target.
    const own = cardBase(worktree, base, head, git);
    const fork = own && own !== head ? own : localFork;
    const r = git(worktree, ['diff', '--name-only', fork, head]);
    if (r.status !== 0) throw new Error(`git diff failed: ${r.stderr.trim() || `exit ${r.status}`}`);
    return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  }
  throw new Error(`no base branch (lime/local, main, master) that ${head.slice(0, 8)} forks from`);
}

/** Process claim (test/process-claims.test.cjs): what Lime's "good" on an on_approve ask does. */
export const APPROVED_MERGE_CLAIM = 'a bare "good" then makes the harness preflight, fast-forward and push the target and close the card';

/** The fixed reply line appended to the question, so Lime knows the word that merges. */
export function approveReplyLine(a: Pick<ApproveAction, 'branch' | 'target' | 'head'>): string {
  return `Reply **good** to merge \`${a.branch}\` @ \`${short(a.head)}\` into \`${a.target}\` (fast-forward only, then the harness pushes the target to its upstream, never forced). Any other reply goes to the worker as a change request.`;
}

export { type ApproveClass, APPROVE_ALLOWLIST, classifyApproveAnswer, classifyAskAnswer } from '../shared/askAnswerClass';

/** A git child that stalls (a lock, a dead mount) must not hold the router: it fails the call instead. */
export const GIT_SYNC_TIMEOUT_MS = HOST_HANG_MS / 4;
export type GitResult = { status: number; stdout: string; stderr: string };
export type ApprovedGitRunner = (cwd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv) => GitResult;
/** The real adapter: one spawnSync of git -C cwd. */
export const nodeApprovedGit: ApprovedGitRunner = (cwd, args, input, env) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input, env: { ...gitTextEnv(), ...env }, maxBuffer: GIT_SYNC_MAX_BUFFER, timeout: GIT_SYNC_TIMEOUT_MS });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? r.error.message : '') };
};
let activeGit: ApprovedGitRunner = nodeApprovedGit;
/** Swap the git runner every approvedMerge git call goes through (a fake in unit tests); returns the restore function. */
export function setApprovedGit(runner: ApprovedGitRunner | null): () => void {
  const prev = activeGit;
  activeGit = runner ?? nodeApprovedGit;
  return () => { activeGit = prev; };
}
export const git: ApprovedGitRunner = (cwd, args, input, env) => activeGit(cwd, args, input, env);
const short = (sha: string): string => sha.slice(0, 8);

/** Generated build outputs: a rebase that rebuilds them changes the diff, not what Lime approved (card 928). */
export const GENERATED_PATHSPEC = ['--', '.', ':(exclude,glob)**/*.dll', ':(exclude,glob)**/*.pdb', ':(exclude,glob)**/*.exe'];

/** The merge commits in range that carry content of their own: what was committed is not git's own merge of the parents (a
 *  file added in the merge, a conflict resolved by hand), or there are more than two parents, which git cannot redo to
 *  compare. A merge that only brings the target in is none. Null when git cannot say. */
export function ownContentMerges(repo: string, range: string | readonly string[], withGenerated = false): string[] | null {
  const merges = git(repo, ['rev-list', '--merges', '--parents', ...[range].flat()]);
  if (merges.status !== 0) return null;
  const own: string[] = [];
  for (const line of merges.stdout.split('\n').filter(Boolean)) {
    const [sha, ...parents] = line.split(' ');
    if (parents.length > 2) { own.push(sha); continue; }
    const edits = git(repo, ['show', '--remerge-diff', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--format=', sha, ...(withGenerated ? [] : GENERATED_PATHSPEC)]);
    if (edits.status !== 0) return null;
    if (edits.stdout.trim()) own.push(sha);
  }
  return own;
}

/** What the commits in range change: the patch id of each commit, and the sha of each merge commit with content of its own,
 *  which has no patch id. So two ranges that compare equal hold the same work, and such a merge equals only itself.
 *  Generated binaries are excluded unless withGenerated (the legacy ids older approvals recorded). */
export function patchIds(repo: string, range: string | readonly string[], withGenerated = false, inOrder = false): string[] | null {
  const log = git(repo, ['log', '-p', '--no-color', '--no-merges', '--no-ext-diff', '--format=medium', ...[range].flat(), ...(withGenerated ? [] : GENERATED_PATHSPEC)]);
  if (log.status !== 0) return null;
  const ids = git(repo, ['patch-id', '--stable'], log.stdout);
  if (ids.status !== 0) return null;
  const own = ownContentMerges(repo, range, withGenerated);
  if (!own) return null;
  const found = [...ids.stdout.split('\n').map((l) => l.split(' ')[0]).filter(Boolean), ...own];
  return inOrder ? found : found.sort();
}

/** patchIds of the commits `rev` adds to `target` (cardRevs): upstream commits a behind local target lacks are not counted. */
export function cardPatchIds(repo: string, target: string, rev: string, withGenerated = false, inOrder = false): string[] | null {
  const revs = cardRevs(repo, target, rev, git);
  return revs ? patchIds(repo, revs, withGenerated, inOrder) : null;
}

/** Whether the commits `to` adds to `target` are the ones `from` adds, so a review of `from` stands for `to`. */
export function samePatches(repo: string, target: string, from: string, to: string): boolean {
  const was = cardPatchIds(repo, target, from);
  const now = cardPatchIds(repo, target, to);
  return !!was?.length && !!now && was.join() === now.join();
}

/** Whether `tip`, or a head the gate resolved it from, holds the approved commits: the recorded `ids`, or those of the approved
 *  `head` itself (a record can predate a change in what patch ids list). */
export function holdsApproved(repo: string, target: string, approved: { head: string; ids: readonly string[] }, tip: string, resolutions: readonly GateResolution[] = []): boolean {
  const recorded = [...approved.ids].sort().join();
  return [tip, ...resolvedFromChain(resolutions, tip)].some((sha) => {
    const now = cardPatchIds(repo, target, sha);
    return !!now?.length && (now.join() === recorded || samePatches(repo, target, approved.head, sha));
  });
}

const shortBranch = (b: string): string => b.replace(/^refs\/heads\//, '');

/** The approval to record when Lime answers the merge ask `action`: the pinned head and the patch ids of its commits,
 *  the repo, target and branch it was for, and the card's token net at that moment. */
export function limeApprovalFor(action: { repo: string; target: string; head: string; branch?: string }, answeredAt: string, net?: string): LimeApproval {
  return {
    head: action.head, patchIds: cardPatchIds(action.repo, action.target, action.head) ?? [], answeredAt,
    ...(net ? { net } : {}), repo: action.repo, target: action.target, ...(action.branch ? { branch: shortBranch(action.branch) } : {})
  };
}

type ApprovalCard = { limeApproval?: unknown; tokens?: unknown; gateResolutions?: unknown } | null | undefined;

/** Card 3961 (Lime 12-10: "If I say good on a merge, do not let it come back to ask me"): the approval belongs to the
 *  card, so a later head (a merge-review fix, a send-back, a rebase) is covered too. It stops carrying only when the token
 *  net moved to higher since (and that higher net has no approval of its own), or for another repo or target than the
 *  one approved. A change that now does something materially different is the reviewer's needs_boss: nothing merges
 *  on that verdict, and the Boss asks Lime again. */
export function limeApprovalCarries(card: ApprovalCard, repo: string, target: string): boolean {
  const a = card?.limeApproval;
  if (!a || typeof a !== 'object') return false;
  const rec = a as Partial<LimeApproval>;
  if (typeof rec.repo === 'string' && rec.repo && path.resolve(rec.repo) !== path.resolve(repo)) return false;
  if (typeof rec.target === 'string' && rec.target && rec.target !== target.replace(/^refs\/heads\//, '')) return false;
  const t = card?.tokens && typeof card.tokens === 'object' ? card.tokens as { net?: unknown; limeApproval?: unknown } : undefined;
  const higherNow = t?.net === 'higher' && !(typeof t.limeApproval === 'string' && t.limeApproval.trim());
  return !(higherNow && rec.net !== 'higher');
}

/** True when the card's recorded Lime approval covers `rev` in `repo`: that is the approved head, or a head whose
 *  commits past `target` carry the same patch ids (a rebase or cherry-pick of what Lime approved), or a head the gate resolved
 *  a conflict on from such a head (card.gateResolutions, written only after the inline review passed it). */
export function limeApprovalCovers(card: ApprovalCard, repo: string, target: string, rev: string, branch?: string, allowFindingFix = true): boolean {
  return limeApprovalCoverage(card, repo, target, rev, branch, allowFindingFix) !== null;
}

/** How the recorded approval covers `rev`: the approved head itself, a rebase of it (same patch ids) or a gate conflict
 *  resolution of such a head, carried to a later head of the card (card 3961), or not at all. A later head is carried only
 *  while it adds nothing Lime has not seen (no prompt text, nothing unpriced): the caller says so with allowFindingFix. */
export function limeApprovalCoverage(card: ApprovalCard, repo: string, target: string, rev: string, branch?: string, allowFindingFix = true): 'head' | 'rebase' | 'carried' | null {
  const a = card?.limeApproval;
  if (!a || typeof a !== 'object') return null;
  const { head, patchIds: ids, answeredAt, branch: approvedBranch } = a as Partial<LimeApproval>;
  // A recorded branch must match the branch being merged; approvals without one (older records) and callers without a branch skip the check.
  if (branch && typeof approvedBranch === 'string' && approvedBranch !== '' && shortBranch(branch) !== shortBranch(approvedBranch)) return null;
  // A hold set after Lime answered (the Boss re-held) is not hers to have lifted.
  // A hold with no stamp is a legacy one nobody can date; Lime's answer stamps it when she gives it (hive.ts), so an unstamped hold is not hers to lift.
  // An unstamped hold blocks only a card the Boss marked approvalRequired; a stamped one must predate the answer.
  const heldRaw = (card as { approvalHeldAt?: unknown; approvalRequired?: unknown }).approvalHeldAt;
  const heldAt = Date.parse(String(heldRaw ?? ''));
  if (Number.isFinite(heldAt)) { if (!(heldAt <= Date.parse(String(answeredAt ?? '')))) return null; }
  else if ((card as { approvalRequired?: unknown }).approvalRequired === true) return null;
  const tip = git(repo, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]).stdout.trim();
  if (!tip) return null;
  const wanted = Array.isArray(ids) && ids.length ? ids.map(String).sort().join() : '';
  for (const sha of [tip, ...resolvedFromChain(gateResolutionsOf(card), tip)]) {
    if (typeof head === 'string' && SHA.test(head) && sha.toLowerCase().startsWith(head.toLowerCase())) return sha === tip ? 'head' : 'rebase';
    if (!wanted) continue;
    const now = cardPatchIds(repo, target, sha);
    if (now && now.join() === wanted && limeApprovalCarries(card, repo, target)) return 'rebase';
    const legacy = cardPatchIds(repo, target, sha, true);
    if (legacy && legacy.join() === wanted && limeApprovalCarries(card, repo, target)) return 'rebase';
    // A legacy record held ids that include generated binaries a rebuild changes: judge the approved head the same way as the new one.
    const was = typeof head === 'string' && SHA.test(head) ? cardPatchIds(repo, target, head) : null;
    if (now && was && was.length && now.join() === was.join() && limeApprovalCarries(card, repo, target)) return 'rebase';
  }
  // A later head of the card: not covered once the token net moved to higher, however the head got there,
  // nor when it adds something Lime has not seen (added prompt text, nothing unpriced): the caller says so with allowFindingFix.
  if (!allowFindingFix) return null;
  if (!limeApprovalCarries(card, repo, target)) return null;
  return 'carried';
}

/** The commits of `rev` past `target` that Lime's recorded approval does not cover, when every approved patch id is still
 *  present (a rebase or replay plus new commits). Null when there is no approval, it is not a strict superset, or nothing is new:
 *  the hold then has nothing narrower to say. Lime is asked only about these commits. */
export function limeApprovalNewCommits(card: { limeApproval?: unknown } | null | undefined, repo: string, target: string, rev: string): string[] | null {
  const a = card?.limeApproval;
  if (!a || typeof a !== 'object') return null;
  const approved = (a as Partial<LimeApproval>).patchIds;
  if (!Array.isArray(approved) || !approved.length) return null;
  const range = cardRevs(repo, target, rev, git);
  if (!range) return null;
  const log = git(repo, ['log', '--no-merges', '--format=%H %s', ...range]);
  const merges = ownContentMerges(repo, range);
  const mergeLog = merges?.length ? git(repo, ['log', '--no-walk', '--format=%H %s', ...merges]) : { status: 0, stdout: '' };
  if (log.status !== 0 || !merges || mergeLog.status !== 0) return null;
  const left = approved.map(String);
  const fresh: string[] = [];
  for (const line of [log, mergeLog].flatMap((l) => l.stdout.split('\n')).filter(Boolean)) {
    const sha = line.split(' ')[0];
    const at = [patchIds(repo, `${sha}^!`)?.[0], patchIds(repo, `${sha}^!`, true)?.[0]].reduce((n, id) => n >= 0 || !id ? n : left.indexOf(id), -1);
    const id = at >= 0 ? left[at] : undefined;
    if (at >= 0) left.splice(at, 1);
    else fresh.push(`${short(sha)} ${line.slice(sha.length + 1)}`);
  }
  return left.length === 0 && fresh.length ? fresh : null;
}

/** Hold text appended after the generic approval refusal: names the commits Lime has not seen. */
export function approvalNewCommitsNote(card: { limeApproval?: unknown } | null | undefined, repo: string, target: string, rev: string): string {
  const fresh = repo && target && rev ? limeApprovalNewCommits(card, repo, target, rev) : null;
  return fresh ? ` Lime already approved the rest of this branch; ask her only about the new commit${fresh.length > 1 ? 's' : ''}: ${fresh.join('; ')}.` : '';
}

/** An attempt that has settled: the merge landed, needs the worker, or the harness gave up. */
export type SettledAttempt =
  /** `tip`, set on a cherry-pick, is the branch head whose commits were copied to `head`. */
  | { kind: 'merged'; head: string; before: string; mode?: 'fast-forward' | 'cherry-pick' | 'merge'; tip?: string; worktreeProblem?: WorktreeProblem }
  | { kind: 'already-merged'; head: string; tip: string; worktreeProblem?: WorktreeProblem }
  /** `why` is why the harness could not land the commits itself (a conflict, a red test, a moved target); the worker gets it. */
  | { kind: 'needs-rebase'; approvedHead: string; patchIds: string[]; why: string }
  /** `infra`: the failure is the infrastructure's (card 5370), so Lime's approval is kept and the merge retried. */
  | { kind: 'exception'; reason: string; checks?: PreflightCheck[]; infra?: InfraCause }
  /** The Boss held the card while the tests ran: the tested commits stay off the target. */
  | { kind: 'boss-held'; reason: string }
  /** The approval the run started for no longer stands on the card: nothing lands and nothing is written to it. */
  | { kind: 'superseded'; reason: string };

/** A project's own gate for a merge the harness made. `head` is the commit that lands: the candidate, or one commit of built files on it. */
export interface MergeGate {
  builtFiles: readonly string[];
  run: (plan: { repo: string; base: string; candidate: string }) => Promise<{ ok: true; head: string } | { ok: false; reason: string; infra?: InfraCause }>;
}
/** What a caller must bring to land a branch with merge commits. gateFor is null for a repo with no gate. */
export interface MergeLanding { gateFor: (repo: string) => MergeGate | null; stands: () => boolean }

/** The cherry-picked commits are on the target and their scoped tests are running off the main thread. `done`
 *  settles once the run ends: a green run is merged, a red one is put back and comes back as needs-rebase. The
 *  target stays held until then (the caller keeps other approved merges off that repo). */
export type MergeAttempt = SettledAttempt | ReviewHold | { kind: 'tests-pending'; done: Promise<SettledAttempt> };

/** What the merge review says about one head. `none`: no review has run or started; `pending`: one is running;
 *  `unavailable`: reviews are off, skipped or retired for this repo, so nothing can be waited for. */
export type ReviewStatus =
  | { state: 'clean' | 'pending' | 'none' | 'failed' | 'unavailable' }
  | { state: 'infra'; reason: string }
  | { state: 'blocking'; blocking: string[]; noCodeChange?: true }
  | ({ state: 'writing-hold' } & WritingQuestion);
/** Card 827: what the game-writing gate asks about a head: wording for Lime to keep or cut, or skill loads the Boss checks. */
export interface WritingQuestion { textAsk?: string[]; unknownLoads?: string[] }
export type ReviewLookup = (head: string) => ReviewStatus;

/** The approved head may not land yet: its merge review is not in (`wait`) or has unresolved blocking findings (`blocked`). */
export type ReviewHold =
  | { kind: 'review-wait'; head: string; running: boolean }
  /** No engine could run the review (credit exhausted, refused): no verdict, so the merge is held and the review asked again. */
  | { kind: 'review-unrunnable'; head: string; reason: string }
  | { kind: 'review-blocked'; head: string; blocking: string[]; noCodeChange?: true }
  | ({ kind: 'writing-hold'; head: string } & WritingQuestion);

const writingHold = (head: string, w: WritingQuestion): ReviewHold => ({ kind: 'writing-hold', head, textAsk: w.textAsk, unknownLoads: w.unknownLoads });

/** Whether the merge review lets `tip` land. A rebased tip with the pinned head's patch ids stands on the pinned head's
 *  review when that exists: clean lets it land, blocking findings block it. Null when it may land. */
function reviewHold(action: ApproveAction, tip: string, review: ReviewLookup, repo: string, target: string, resolvedFrom: readonly string[] = []): ReviewHold | { kind: 'exception'; reason: string; infra?: InfraCause } | null {
  const own = review(tip);
  if (own.state === 'clean' || own.state === 'unavailable') return null;
  const blocked = (s: { blocking: string[]; noCodeChange?: true }) => ({ kind: 'review-blocked' as const, head: tip, blocking: s.blocking, ...(s.noCodeChange ? { noCodeChange: true as const } : {}) });
  if (own.state === 'blocking') return blocked(own);
  if (own.state === 'writing-hold') return writingHold(tip, own);
  if (own.state === 'infra') return { kind: 'review-unrunnable', head: tip, reason: own.reason };
  if (own.state === 'failed') return { kind: 'exception', reason: `the merge review of ${short(tip)} failed, so the harness did not land it`, infra: 'review-service' };
  // A head the gate resolved a conflict on stands on the review of the head it was resolved from.
  for (const from of resolvedFrom) {
    const earlier = review(from);
    if (earlier.state === 'clean') return null;
    if (earlier.state === 'blocking') return blocked(earlier);
    if (earlier.state === 'writing-hold') return writingHold(tip, earlier);
  }
  if (!tip.toLowerCase().startsWith(action.head.toLowerCase())) {
    const pinned = review(action.head);
    if (pinned.state === 'clean' || pinned.state === 'blocking' || pinned.state === 'writing-hold') {
      if (samePatches(repo, target, action.head, tip)) {
        if (pinned.state === 'writing-hold') return writingHold(tip, pinned);
        return pinned.state === 'blocking' ? blocked(pinned) : null;
      }
    }
  }
  return { kind: 'review-wait', head: tip, running: own.state === 'pending' };
}

/** Preflight errors that are infrastructure: a host errno or git's index.lock. Anything else (a missing branch, a bad field) goes to the Boss now. */
const PREFLIGHT_INFRA = /\b(?:ENOSPC|EACCES|EMFILE|ENOMEM|EIO|EROFS|EBUSY)\b|\bindex\.lock\b/;
export const preflightIsInfra = (error: string): boolean => PREFLIGHT_INFRA.test(error);
/** git fetch of a branch that is gone; any other fetch failure is held as fetch infra. */
const BRANCH_GONE = /couldn't find remote ref/i;

/** The tree the approved merge's checks run in. The stored worktree can be a reviewer's detached copy that never moves to
 *  the branch tip, which would fail worktree-tip on every retry: the worktree that has the branch checked out is used
 *  instead, else none (a snapshot of the tip). A missing folder or one on a branch is passed through for preflight to judge. */
function checkedWorktree(repo: string, worktree: string, branch: string): string | undefined {
  if (!fs.existsSync(worktree) || git(worktree, ['symbolic-ref', '-q', 'HEAD']).status === 0) return worktree;
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  const tip = git(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).stdout.trim();
  if (!tip || git(worktree, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).stdout.trim() === tip) return worktree;
  const list = git(repo, ['worktree', 'list', '--porcelain']);
  const owner = list.status === 0 ? list.stdout.split(/\n\n+/).find((b) => b.split('\n').includes(`branch ${ref}`)) : undefined;
  return owner ? /^worktree (.+)$/m.exec(owner)?.[1] : undefined;
}

/** One merge attempt for an approved action: merge_preflight (no test run; the Boss
 *  reviewed the tests before asking), then `git merge --ff-only` of the fetched tip in
 *  the target repo. `expectPatchIds` is set on the retry after a rebase: the rebased
 *  commits must carry the same changes Lime approved. Does not push (the caller does). */
export function attemptApprovedMerge(action: ApproveAction, expectPatchIds?: string[], review?: ReviewLookup, resolutions: readonly GateResolution[] = [], held?: () => boolean, landing?: Partial<MergeLanding>): MergeAttempt {
  const invalid = validateApproveAction(action, 'stored');
  if (invalid) return { kind: 'exception', reason: invalid };
  const { repo, worktree, branch, target } = action;
  const current = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
  if (current !== target) return { kind: 'exception', reason: `the target repo is on ${current || 'a detached HEAD'}, not ${target}`, infra: 'target-repo' };

  const pf = mergePreflight({ repo, worktree: checkedWorktree(repo, worktree, branch), branch, target, skipTests: true });
  // Only a worktree-type preflight error is infrastructure; a missing branch or field goes to the Boss now.
  if (pf.error) return { kind: 'exception', reason: pf.error, infra: preflightIsInfra(pf.error) ? classifyInfra('worktree', pf.error) : undefined };
  const ff = pf.checks.find((c) => c.name === 'fast-forward');
  // A branch that is gone is not a fetch outage: it goes to the Boss now rather than waiting out the cap.
  if (!ff || ff.detail.startsWith('git fetch failed')) return { kind: 'exception', reason: ff?.detail ?? 'fetch did not run', checks: pf.checks, infra: BRANCH_GONE.test(ff?.detail ?? '') ? undefined : classifyInfra('fetch', ff?.detail) };
  const tip = pf.tip;
  if (!tip) return { kind: 'exception', reason: `could not read the fetched tip of ${branch}`, checks: pf.checks, infra: 'fetch' };
  const resolvedFrom = resolvedFromChain(resolutions, tip);
  if (!expectPatchIds && !tip.toLowerCase().startsWith(action.head.toLowerCase()) && !resolvedFrom.some((from) => from.startsWith(action.head.toLowerCase()))) {
    return { kind: 'exception', reason: `${branch} head is ${short(tip)}, which moved since the ask, so the approval of ${short(action.head)} does not cover it` };
  }
  const wtCheck = pf.checks.find((c) => c.name === 'worktree');
  const worktreeProblem: WorktreeProblem | undefined = wtCheck?.status === 'fail' ? { detail: wtCheck.detail, broken: wtCheck.broken === true } : undefined;
  if (git(repo, ['merge-base', '--is-ancestor', tip, target]).status === 0) {
    return { kind: 'already-merged', head: git(repo, ['rev-parse', target]).stdout.trim(), tip, ...(worktreeProblem ? { worktreeProblem } : {}) };
  }

  // A cherry-pick landed the handoff under new shas: every commit has a patch-id twin on the target, so there is nothing to merge or rebase.
  if (landedIn(repo, tip, target)) {
    return { kind: 'already-merged', head: git(repo, ['rev-parse', target]).stdout.trim(), tip, ...(worktreeProblem ? { worktreeProblem } : {}) };
  }

  // The head about to land needs a merge review with no unresolved blocking finding; a rebase of reviewed commits reuses it.
  if (review) {
    const hold = reviewHold(action, tip, review, repo, target, resolvedFrom);
    if (hold) return hold;
  }

  // The fast-forward moves the target checkout only, so the worker's tree being edited, untracked
  // or broken does not stop it; a problem there is reported with the result instead.
  const failing = pf.checks.filter((c) => (c.status === 'fail' || c.status === 'no-verdict') && c.name !== 'worktree');
  const others = failing.filter((c) => c.name !== 'fast-forward');
  if (others.length) {
    const reason = others.map((c) => `${c.name}: ${c.detail}`).join('; ');
    // A dirty target repo or a worktree the checks could not use is infrastructure; trailers or stray files are the worker's.
    const infra = others.every(checkInfra) ? classifyInfra(checkInfra(others[0]), reason) : undefined;
    return { kind: 'exception', reason: worktreeProblem ? `${reason}. Separately, ${worktreeProblem.detail}` : reason, checks: pf.checks, ...(infra ? { infra } : {}) };
  }
  // A head resolved from one that carries the approved patch ids stands for them: its own ids are what the checks below expect.
  const same = !expectPatchIds || holdsApproved(repo, target, { head: action.head, ids: expectPatchIds }, tip, resolutions);
  const expected = same && expectPatchIds ? cardPatchIds(repo, target, tip) ?? expectPatchIds : expectPatchIds;
  // The target moved past the branch base: the harness cherry-picks the approved commits itself, as the merge tool does.
  if (ff.status === 'fail') return landByCherryPick(repo, target, tip, branch, expected, worktreeProblem, held, landing);

  if (!same) return { kind: 'exception', reason: `the rebased ${branch} (${short(tip)}) differs from the commits Lime approved, so it needs a fresh review` };
  const before = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  // Card 784: the merge tool moves the same checkout; one writer at a time.
  const lockedMerge = withRepoMergeLock(repo, `gate: ${branch} -> ${target}`, () => git(repo, ['merge', '--ff-only', tip]));
  if (!lockedMerge.ok) return { kind: 'exception', reason: lockedMerge.error, infra: 'git-race' };
  const merge = lockedMerge.value;
  if (merge.status !== 0) return { kind: 'exception', reason: `fast-forward failed: ${(merge.stderr || merge.stdout).trim()}`, infra: classifyInfra('git-race', merge.stderr || merge.stdout) };
  const head = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  if (head !== tip) return { kind: 'exception', reason: `${target} is at ${short(head)} after the merge, expected ${short(tip)}` };
  return { kind: 'merged', head, before, mode: 'fast-forward', ...(worktreeProblem ? { worktreeProblem } : {}) };
}

/** Test files the approved commits (merge-base..tip) add or change and that exist in `repo`. */
function touchedTestFiles(repo: string, base: string, tip: string): string[] {
  const r = git(repo, ['diff', '--name-only', base, tip, '--', 'test']);
  if (r.status !== 0) return [];
  return r.stdout.split('\n').map((l) => l.trim()).filter((f) => /^test\/[^/]+\.test\.cjs$/.test(f) && fs.existsSync(path.join(repo, f)));
}

/** The test files a cherry-pick run covers: the test files the approved commits (base..tip) add or change, or
 *  every test/*.test.cjs in `repo` when none is touched. Exported so the fallback is tested directly. */
export function approvedTestFiles(repo: string, base: string, tip: string): string[] {
  const touched = touchedTestFiles(repo, base, tip);
  if (touched.length) return touched;
  const dir = path.join(repo, 'test');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.cjs')).sort().map((f) => path.join('test', f)) : [];
}

const APPROVED_TEST_TIMEOUT_MS = 15 * 60 * 1000;
const TEST_TAIL_LINES = 12;
const TEST_OUTPUT_KEEP_CHARS = 64 * 1024;
/** A scratch worktree is `<owner>/wt`, <owner> being a campTempDir('approved') folder whose name encodes the Camp that owns
 *  it, so a startup prune removes only those whose Camp is gone. Before that the worktree was `<tmp>/camp-approved-<pid>-<random>`
 *  itself, and the pid in the name was the owner. */
const APPROVED_KIND = 'approved';
const APPROVED_TREE = 'wt';
const APPROVED_SCRATCH_PREFIX = 'camp-approved-';
const OWNED_SCRATCH = /^camp-approved-(\d+)-/;

/** The scoped tests on the target after a cherry-pick, as a child process: the main process keeps running while
 *  it goes. The child leads its own process group, so a timeout kills every process the test files started, and
 *  so does the end of the run. Resolves ok, or not ok with the tail of the output (or the spawn error, or a timeout).
 *  A run that could not start (no node, a spawn error) carries `infra`: that is the host's problem, not the worker's
 *  red test. `node`, `spawn`, `suiteNode` and `timeoutMs` are for tests. */
export function runApprovedTests(repo: string, files: string[], deps: { node?: string; spawn?: typeof spawn; suiteNode?: () => string; timeoutMs?: number } = {}): Promise<{ ok: true } | { ok: false; detail: string; infra?: InfraCause }> {
  // No test file to run is not a red run: merge_preflight skips tests too, and a rebase request would only loop.
  if (!files.length) return Promise.resolve({ ok: true });
  const timeoutMs = deps.timeoutMs ?? APPROVED_TEST_TIMEOUT_MS;
  let node: string;
  try { node = deps.node ?? (deps.suiteNode ?? suiteNode)(); } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return Promise.resolve({ ok: false, detail, infra: classifyInfra('test-run', detail) });
  }
  const env = cleanGitEnv();
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    let out = '';
    const keep = (chunk: Buffer | string) => { out = (out + String(chunk)).slice(-TEST_OUTPUT_KEEP_CHARS); };
    let timedOut = false;
    let settled = false;
    const finish = (r: { ok: true } | { ok: false; detail: string; infra?: InfraCause }): void => { if (!settled) { settled = true; resolve(r); } };
    // Its own process group (POSIX), so the kill reaches what the test files started. On Windows detached opens a console instead.
    const child = (deps.spawn ?? spawn)(node, ['--test', ...files], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const killGroup = (): void => killTestRun(child);
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => { timedOut = true; killGroup(); if (child.pid === undefined) finish({ ok: false, detail: `timed out after ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const detail = e.message;
      finish({ ok: false, detail, infra: classifyInfra('test-run', `${e.code ?? ''} ${detail}`) });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      killGroup(); // anything a test file left running
      if (code === 0 && !timedOut) return finish({ ok: true });
      const tail = out.trim().split('\n').slice(-TEST_TAIL_LINES).join('\n');
      finish({ ok: false, detail: timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : tail || `exited ${code}` });
    });
  });
}

/** Kills a scoped test run: its whole process group on POSIX, the run itself where a group cannot be signalled (Windows,
 *  or a group already gone). `platform` is for tests. */
export function killTestRun(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (child.pid === undefined) return;
  if (platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* no group to signal: fall back to the run itself */ }
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/** The target moved past the branch base. The approved commits (merge-base..tip) are cherry-picked onto the target's tip in a
 *  scratch worktree and their scoped tests run there. Only a green run fast-forwards the target to them, so the live target never
 *  holds an untested commit: a crash, a merge landing meanwhile or a red run leaves it as it was. A conflict or a red test returns
 *  needs-rebase with the reason, so the worker gets the rebase request. A range with merge commits goes to landByMerge.
 *  Does not push (the caller does). */
function landByCherryPick(repo: string, target: string, tip: string, branch: string, expectPatchIds: string[] | undefined, worktreeProblem: WorktreeProblem | undefined, held?: () => boolean, landing?: Partial<MergeLanding>): MergeAttempt {
  const mb = git(repo, ['merge-base', target, tip]);
  const base = mb.stdout.trim();
  if (mb.status !== 0 || !base) return { kind: 'exception', reason: `could not find where ${branch} forks from ${target}` };
  const range = `${base}..${tip}`;
  if (git(repo, ['rev-list', '--count', '--merges', range]).stdout.trim() !== '0') return landByMerge(repo, target, tip, branch, expectPatchIds, worktreeProblem, held, landing);
  const ids = patchIds(repo, range);
  if (!ids) return { kind: 'exception', reason: `could not read the approved commits of ${branch}` };
  // Approved ids leave out upstream commits the local target lacks; the picks below still carry those.
  if (expectPatchIds && cardPatchIds(repo, target, tip)?.join() !== [...expectPatchIds].sort().join()) {
    return { kind: 'exception', reason: `the rebased ${branch} (${short(tip)}) differs from the commits Lime approved, so it needs a fresh review` };
  }
  const start = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  const revs = git(repo, ['rev-list', '--reverse', '--no-merges', range]);
  if (revs.status !== 0 || !start) return { kind: 'exception', reason: `git could not list the commits of ${branch}` };
  const commits = revs.stdout.split('\n').map((s) => s.trim()).filter(Boolean);

  // An untracked file where the picks write would block them (and the fast-forward): the Boss hears it, as the picks did on the target.
  const touched = git(repo, ['diff', '--name-only', base, tip]).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const untracked = touched.length ? git(repo, ['ls-files', '--others', '--', ...touched]).stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  if (untracked.length) return { kind: 'exception', reason: `cherry-pick onto ${target} failed, not a conflict: untracked ${untracked.join(', ')} would be overwritten`, infra: 'target-repo' };

  const scratchOwner = campTempDir(APPROVED_KIND);
  const scratch = path.join(scratchOwner, APPROVED_TREE);
  const opened = git(repo, ['worktree', 'add', '--detach', scratch, start]);
  if (opened.status !== 0) {
    removeTreeSync(scratchOwner);
    return { kind: 'exception', reason: `could not open a scratch worktree at ${short(start)} for ${branch}: ${(opened.stderr || opened.stdout).trim()}`, infra: classifyInfra('worktree', opened.stderr || opened.stdout) };
  }
  let files: string[];
  try {
    // The scratch copy shares the repo's installed packages, so the scoped tests run as they would on the target.
    const nodeModules = path.join(repo, 'node_modules');
    if (fs.existsSync(nodeModules)) fs.symlinkSync(nodeModules, path.join(scratch, 'node_modules'), 'dir');
    const stopped = pickInto(scratch, commits, target, tip, ids);
    if (stopped) {
      dropScratch(repo, scratch);
      return stopped;
    }
    // Every pick was empty: the target already carries the changes, under shas landedIn could not pair.
    if (git(scratch, ['rev-parse', 'HEAD']).stdout.trim() === start) {
      dropScratch(repo, scratch);
      return { kind: 'already-merged', head: start, tip, ...(worktreeProblem ? { worktreeProblem } : {}) };
    }
    files = approvedTestFiles(scratch, base, tip);
  } catch (e) {
    dropScratch(repo, scratch);
    return { kind: 'exception', reason: `the scratch copy for ${branch} failed before its tests ran: ${e instanceof Error ? e.message : String(e)}` };
  }
  // The picks exist only in the scratch copy; its scoped tests run in a child process and the caller gets a pending attempt.
  const done = runApprovedTests(scratch, files).then((suite): SettledAttempt => {
    try {
      // A run that could not start is the host's: the approval is kept and the merge retried (card 5370).
      if (!suite.ok && suite.infra) return { kind: 'exception', reason: `the scoped tests could not run on ${target}: ${suite.detail}`, infra: suite.infra };
      if (!suite.ok) return { kind: 'needs-rebase', approvedHead: tip, patchIds: ids, why: `the scoped tests are red on ${target} with the commits applied: ${suite.detail}` };
      const picked = git(scratch, ['rev-parse', 'HEAD']).stdout.trim();
      if (held?.()) return { kind: 'boss-held', reason: 'the Boss held the card while the scoped tests ran' };
      const lockedFf = withRepoMergeLock(repo, `gate: ${branch} -> ${target}`, () => git(repo, ['merge', '--ff-only', picked]));
      if (!lockedFf.ok) return { kind: 'exception', reason: lockedFf.error, infra: 'git-race' };
      const ff = lockedFf.value;
      if (ff.status !== 0) {
        const now = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
        // The target moved on during the run, so the tested commits do not fit on top of it: the worker rebases them.
        if (now !== start) return { kind: 'needs-rebase', approvedHead: tip, patchIds: ids, why: `${target} moved to ${short(now)} while the scoped tests ran` };
        return { kind: 'exception', reason: `fast-forward to the tested commits failed: ${(ff.stderr || ff.stdout).trim()}`, infra: classifyInfra('git-race', ff.stderr || ff.stdout) };
      }
      const head = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
      if (head !== picked) return { kind: 'exception', reason: `${target} is at ${short(head)} after the merge, expected ${short(picked)}` };
      return { kind: 'merged', head, before: start, mode: 'cherry-pick', tip, ...(worktreeProblem ? { worktreeProblem } : {}) };
    } finally {
      dropScratch(repo, scratch);
    }
  });
  return { kind: 'tests-pending', done };
}

/** A branch with merge commits, which cannot be cherry-picked. The target's HEAD and the approved tip are merged into an
 *  unreferenced commit M, the project's gate (or the scoped tests, where it has none) runs on it, and only a green run on a
 *  target that has not moved, under an approval that still stands, fast-forwards the target. What lands is what was approved:
 *  the tip carries the approved patch ids, git wrote M with no conflict, and the gate may add only built files on top.
 *  Design: docs/design/537-approved-merge-with-merge-commits.md. */
function landByMerge(repo: string, target: string, tip: string, branch: string, expectPatchIds: string[] | undefined, worktreeProblem: WorktreeProblem | undefined, held?: () => boolean, landing?: Partial<MergeLanding>): MergeAttempt {
  const { gateFor, stands } = landing ?? {};
  if (!gateFor) return { kind: 'exception', reason: `${branch} has merge commits and the caller named no gate for them` };
  if (!stands) return { kind: 'exception', reason: `${branch} has merge commits and the caller cannot say the approval still stands` };
  const start = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  const ids = patchIds(repo, `${start}..${tip}`);
  if (!start || !ids) return { kind: 'exception', reason: `could not read the approved commits of ${branch}` };
  if (expectPatchIds && ids.join() !== [...expectPatchIds].sort().join()) return { kind: 'exception', reason: `the rebased ${branch} (${short(tip)}) differs from the commits Lime approved, so it needs a fresh review` };
  const merged = git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', start, tip]);
  const [tree, ...files] = merged.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const rebase = (why: string): SettledAttempt => ({ kind: 'needs-rebase', approvedHead: tip, patchIds: ids, why });
  if (merged.status === 1) return rebase(`${branch} does not merge cleanly into ${target} (a conflict in ${files.join(', ')})`);
  if (merged.status !== 0 || !tree) return { kind: 'exception', reason: `git could not merge ${branch}: ${merged.stderr.trim()}` };
  // A fixed identity and the tip's own date: the same start and tip always give the same M, so a build made for it is found again.
  const date = git(repo, ['show', '-s', '--format=%cI', tip]).stdout.trim();
  const made = git(repo, ['commit-tree', tree, '-p', start, '-p', tip, '-m', `Merge ${branch} into ${target}`], undefined, {
    GIT_AUTHOR_NAME: 'Camp', GIT_AUTHOR_EMAIL: 'camp@localhost', GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: 'Camp', GIT_COMMITTER_EMAIL: 'camp@localhost', GIT_COMMITTER_DATE: date
  });
  const M = made.stdout.trim();
  if (made.status !== 0 || !M) return { kind: 'exception', reason: `git could not commit the merge of ${branch}: ${made.stderr.trim()}` };
  const touched = git(repo, ['diff', '--name-only', start, M]).stdout.split('\n').filter(Boolean);
  const untracked = touched.length ? git(repo, ['ls-files', '--others', '--', ...touched]).stdout.split('\n').filter(Boolean) : [];
  if (untracked.length) return { kind: 'exception', reason: `merge into ${target} blocked, not a conflict: untracked ${untracked.join(', ')} would be overwritten`, infra: 'target-repo' };
  const gate = gateFor(repo);
  const scoped = async (): Promise<Awaited<ReturnType<MergeGate['run']>>> => {
    const owner = campTempDir(APPROVED_KIND);
    const scratch = path.join(owner, APPROVED_TREE);
    const opened = git(repo, ['worktree', 'add', '--detach', scratch, M]);
    if (opened.status !== 0) { removeTreeSync(owner); return { ok: false, reason: opened.stderr, infra: 'worktree' }; }
    try {
      const nodeModules = path.join(repo, 'node_modules');
      if (fs.existsSync(nodeModules)) fs.symlinkSync(nodeModules, path.join(scratch, 'node_modules'), 'dir');
      const suite = await runApprovedTests(scratch, approvedTestFiles(scratch, start, M));
      return suite.ok ? { ok: true, head: M } : { ok: false, reason: `the scoped tests are red on ${target} with the branch merged: ${suite.detail}`, ...(suite.infra ? { infra: suite.infra } : {}) };
    } finally { dropScratch(repo, scratch); }
  };
  const run = async (): Promise<SettledAttempt> => {
    let out: Awaited<ReturnType<MergeGate['run']>>;
    try { out = gate ? await gate.run({ repo, base: start, candidate: M }) : await scoped(); }
    catch (e) { out = { ok: false, reason: e instanceof Error ? e.message : String(e), infra: 'test-run' }; }
    const gone = (): SettledAttempt | null => !stands() ? { kind: 'superseded', reason: 'the approval no longer stands' } : held?.() ? { kind: 'boss-held', reason: 'the Boss held the card while the gate ran' } : null;
    const L = out.ok ? out.head : '';
    if (!out.ok) return gone() ?? (out.infra ? { kind: 'exception', reason: out.reason, infra: out.infra } : rebase(out.reason));
    if (L !== M) {
      const extra = git(repo, ['diff', '--name-only', '--no-renames', M, L]).stdout.split('\n').filter((f) => f && !gate?.builtFiles.includes(f));
      if (extra.length) return { kind: 'exception', reason: `the gate changed more than the built files: ${extra.join(', ')}` };
      if (git(repo, ['rev-list', '--parents', '-n', '1', L]).stdout.trim() !== `${L} ${M}`) return { kind: 'exception', reason: `the gate's commit ${short(L)} is not one commit on the merge it was given` };
    }
    const locked = withRepoMergeLock(repo, `gate: ${branch} -> ${target}`, (): SettledAttempt | null => {
      const stop = gone();
      if (stop) return stop;
      const on = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
      const now = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
      if (on !== target || now !== start) return { kind: 'exception', reason: `${target} moved to ${short(now)} during the run`, infra: 'git-race' };
      const ff = git(repo, ['merge', '--ff-only', L]);
      return ff.status === 0 ? null : { kind: 'exception', reason: ff.stderr.trim(), infra: 'git-race' };
    });
    if (!locked.ok) return { kind: 'exception', reason: locked.error, infra: 'git-race' };
    return locked.value ?? { kind: 'merged', head: L, before: start, mode: 'merge', tip, ...(worktreeProblem ? { worktreeProblem } : {}) };
  };
  return { kind: 'tests-pending', done: run() };
}

/** Cherry-picks `commits` in order into the scratch checkout. A commit the target already carries picks empty and is
 *  skipped. Null when every commit is in; else the attempt to return (the caller drops the scratch). */
function pickInto(scratch: string, commits: string[], target: string, tip: string, ids: string[]): SettledAttempt | null {
  for (const sha of commits) {
    const pick = git(scratch, ['cherry-pick', sha]);
    if (pick.status === 0) continue;
    if (pickIsEmpty(scratch) && git(scratch, ['cherry-pick', '--skip']).status === 0) continue;
    const detail = (pick.stderr || pick.stdout).trim();
    const conflict = git(scratch, ['ls-files', '--unmerged']).stdout.trim() !== '' || /conflict/i.test(detail);
    // A real conflict goes back to the worker; anything else (no identity, a hook, a broken repo) is the Boss's to read.
    if (!conflict) return { kind: 'exception', reason: `cherry-pick of ${short(sha)} onto ${target} failed, not a conflict: ${detail}` };
    return { kind: 'needs-rebase', approvedHead: tip, patchIds: ids, why: `${short(sha)} does not apply cleanly onto ${target} (a conflict)` };
  }
  return null;
}

/** A stopped cherry-pick that would commit nothing ("now empty"): no unmerged path, and the index and tree match HEAD. */
function pickIsEmpty(scratch: string): boolean {
  if (git(scratch, ['rev-parse', '--verify', '-q', 'CHERRY_PICK_HEAD']).status !== 0) return false;
  if (git(scratch, ['ls-files', '--unmerged']).stdout.trim() !== '') return false;
  return git(scratch, ['diff', '--cached', '--quiet']).status === 0 && git(scratch, ['diff', '--quiet']).status === 0;
}

/** Removes a scratch worktree from landByCherryPick. Its node_modules link is unlinked first, so nothing under the repo is removed. */
function dropScratch(repo: string, scratch: string): void {
  const link = path.join(scratch, 'node_modules');
  try { if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link); } catch { /* no link */ }
  removeWorktreeGuarded(scratch, { reason: 'cherry-pick scratch tree', force: 1 }, (a) => git(repo, a));
  removeTreeSync(path.dirname(scratch));
  git(repo, ['worktree', 'prune']);
}

/** True when `pid` is this process or a live one (EPERM: alive, owned by someone else). */
function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Removes the scratch worktrees under `root` that a Camp no longer running left behind (it crashed or quit mid-run;
 *  its in-memory approvedRuns went with it), and drops git's record of each. A scratch whose owning Camp is alive is
 *  kept. Run at startup. Returns the folders removed. */
export function pruneApprovedScratch(root: string = os.tmpdir()): string[] {
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return []; }
  const removed: string[] = [];
  let cwds: string[] | null | undefined;
  for (const name of names) {
    const marked = name.startsWith(`${CAMP_TEMP_PREFIX}${APPROVED_KIND}-`);
    if (!marked && !name.startsWith(APPROVED_SCRATCH_PREFIX)) continue;
    const dir = path.join(root, name);
    if (marked) {
      cwds ??= processCwds();
      if (!isOrphan(dir, false, cwds)) continue;
    } else {
      const owner = OWNED_SCRATCH.exec(name);
      if (owner && pidAlive(Number(owner[1]))) continue;
    }
    const tree = marked ? path.join(dir, APPROVED_TREE) : dir;
    let gitDir: string | null = null;
    try { gitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(tree, '.git'), 'utf8'))?.[1]?.trim() ?? null; } catch { /* not a worktree */ }
    const link = path.join(tree, 'node_modules');
    try { if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link); } catch { /* no link */ }
    try { removeTreeSync(dir); } catch { continue; }
    removed.push(dir);
    // <repo>/.git/worktrees/<name>: with the folder gone, prune drops that record.
    if (gitDir && path.basename(path.dirname(gitDir)) === 'worktrees') git(root, ['--git-dir', path.dirname(path.dirname(gitDir)), 'worktree', 'prune']);
  }
  return removed;
}

export interface CleanupResult {
  removed: boolean;
  reason: string;
  /** Closeout is switched off, so none of the checks ran. */
  disabled?: boolean;
  /** Kept only because an agent or process works in it right now: the same closeout can succeed later. */
  inUse?: boolean;
  /** Kept only because its files are still being compared with the main checkout's: ask again later. */
  comparing?: boolean;
}

export const CLEANUP_DISABLED_REASON = 'post-merge cleanup is off (config harnessMergeCleanup)';

export interface CloseoutOptions {
  repo: string; worktree: string; branch: string; target: string; head: string; workerId: string; scratchRoot: string;
  /** false skips everything and says so; unset counts as on (the caller already chose). */
  enabled?: boolean;
  /** The ledger after the merge: an open card naming the tree keeps it. */
  tasks?: readonly unknown[];
  /** The hive, whose rename record gives the paths a card used before an agent was renamed. */
  hiveRoot?: string | null;
  /** Registered agents: one working in the tree keeps it. */
  agents?: Array<{ id: string; cwd?: string }>;
  /** The branch was cherry-picked onto the target (its tip is not the merged head): it is clean when every commit it adds
   *  has a patch-identical copy in the target, or its tip is `source` and `head` is on the target. */
  picked?: boolean;
  /** A tests-first handoff tree: its branch was copied onto the merged branch, never merged
   *  itself, so instead of a tip at `head` it needs every commit patch-contained in `target`. */
  handoff?: boolean;
  /** A dropped card (closed without a merge): the branch is not merged; its kept local branch holds the tip. */
  dropped?: boolean;
  /** The head the merge was made from. The harness can land it as other commits (a resolved conflict, a cherry-pick),
   *  so a tree still at `source` has landed once `head` is on `target`. */
  source?: string;
  /** Set by the hive host: copies of main's files are compared in the background and the result says `comparing`
   *  until that ends. Unset reads them in place, blocking for up to minutes. */
  mainCopies?: MainCopyMemory;
}

/** The one post-merge closeout. Removes the worker's worktree only when every check holds:
 *  it sits inside `<scratchRoot>/<workerId>/`, git lists it on the merged branch and
 *  unlocked, it has no changes or untracked files, its tip is the merged head and the branch
 *  an ancestor of the target (or its tip is `source` and the merged head is on the target; with `picked`, patch-identical
 *  copies of its commits also do),
 *  no registered agent or running process works in it, no
 *  open card names it, and its ignored files are all regenerable caches or byte-identical to the main
 *  checkout's. That check stays last, so nothing runs between it and the removal. Regenerable Unity noise
 *  (.meta rewrites, embedded package copies, lock drift) does not count as a change. With `dropped`
 *  the merged-into-target checks give way to one: the local branch, which is kept, holds the tip. `git worktree
 *  remove` runs without --force, except for a tree holding submodules, which git refuses
 *  outright: those are checked (clean, every commit on a remote) and then forced. The
 *  branch ref is kept. */
export function cleanupMergedWorktree(o: CloseoutOptions): CleanupResult {
  const keep = (reason: string): CleanupResult => ({ removed: false, reason });
  if (o.enabled === false) return { removed: false, reason: CLEANUP_DISABLED_REASON, disabled: true };
  if (!o.workerId || o.workerId.startsWith('.') || o.workerId.includes(path.sep)) return keep('no owning worker scratch folder is known for it');
  const wt = realpathOrNull(o.worktree);
  const own = realpathOrNull(path.join(o.scratchRoot, o.workerId));
  if (!wt) return keep(`${o.worktree} does not exist`);
  if (!own || !wt.startsWith(own + path.sep)) return keep(`it is outside your own scratch folder ${path.join(o.scratchRoot, o.workerId)}`);
  if (wt === realpathOrNull(o.repo)) return keep('it is the main tree');

  const list = git(o.repo, ['worktree', 'list', '--porcelain']);
  if (list.status !== 0) return keep(`git worktree list failed: ${list.stderr.trim()}`);
  const blocks = list.stdout.split(/\n\n+/).filter(Boolean);
  const idx = blocks.findIndex((b) => {
    const m = /^worktree (.+)$/m.exec(b);
    return !!m && realpathOrNull(m[1]) === wt;
  });
  if (idx < 0) return keep('git does not list it as a worktree of the repo');
  if (idx === 0) return keep('it is the main worktree');
  const block = blocks[idx];
  if (!new RegExp(`^branch refs/heads/${o.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(block)) return keep(`it is not on ${o.branch}`);
  if (/^locked\b/m.test(block)) return keep('it is locked');

  const real = realChangesSync(wt, (args) => { const r = git(wt, args); return r.status === 0 ? r.stdout : null; });
  if (real === null) return keep('git status failed');
  if (real.length) return keep(`it has uncommitted or untracked files: ${describeChanges(real)}`);
  const wtHead = git(wt, ['rev-parse', 'HEAD']).stdout.trim();
  const ref = git(o.repo, ['rev-parse', '--verify', '-q', `refs/heads/${o.branch}`]).stdout.trim();
  let byPatch = true;
  if (o.dropped) {
    if (!wtHead || wtHead !== ref) return keep(`its checkout ${short(wtHead)} is not the tip of ${o.branch} (${short(ref)})`);
  } else if (o.handoff) {
    if (!wtHead || wtHead !== ref) return keep(`its checkout ${short(wtHead)} is not the tip of ${o.branch} (${short(ref)})`);
    // A resolved landing matches no patch id on the target: its handoff is found in what it was made from.
    const viaSource = !!o.source && isAncestor(o.repo, o.head, o.target) && landedIn(o.repo, `refs/heads/${o.branch}`, o.source);
    if (!viaSource && !landedIn(o.repo, `refs/heads/${o.branch}`, o.target)) return keep(`${o.branch} has commits not landed in ${o.target} (no patch-identical copy)`);
  } else if (o.picked) {
    if (!wtHead || wtHead !== ref) return keep(`its checkout ${short(wtHead)} is not the tip of ${o.branch} (${short(ref)})`);
    // A clean pick beside drifted context matches no patch id: the head the harness picked has landed all the same.
    byPatch = landedIn(o.repo, `refs/heads/${o.branch}`, o.target);
    if (!byPatch && !(wtHead === o.source && isAncestor(o.repo, o.head, o.target))) return keep(`${o.branch} has commits not landed in ${o.target} (no patch-identical copy)`);
  } else {
    const atSource = !!o.source && wtHead === o.source && ref === o.source;
    if (!atSource && (wtHead !== o.head || ref !== o.head)) return keep(`its tip moved after the merge (${short(wtHead)}, branch ${short(ref)}, merged ${short(o.head)})`);
    if (!isAncestor(o.repo, atSource ? o.head : `refs/heads/${o.branch}`, o.target)) return keep(`${o.branch} is not merged into ${o.target}`);
  }

  const agents = agentsWithCwdUnder(wt, o.agents ?? []);
  if (agents.length) return { ...keep(`agent ${agents.join(', ')} has its cwd in it`), inUse: true };
  const procs = processCwdsUnder(wt);
  if ('error' in procs) return keep(procs.error);
  if (procs.pids.length) return { ...keep(`process ${procs.pids.slice(0, 5).join(', ')} has its cwd in it (in use)`), inUse: true };
  const cards = openCardsReferencing(o.tasks ?? [], o.worktree, o.hiveRoot);
  if (cards.length) return keep(`open card ${cards.join(', ')} still references it`);
  const ignored = listNonCache(wt, (args) => {
    const r = git(wt, args);
    return r.status === 0 ? r.stdout : null;
  });
  if ('error' in ignored) return keep(ignored.error);
  const files = o.mainCopies ? ignored.list.filesFrom(o.mainCopies) : ignored.list.files();
  if (files === null) return { ...keep('its ignored files are still being compared with the main checkout; the harness checks again later'), comparing: true };
  if (files.length) return keep(`it holds ignored files that are not regenerable caches and need an audit: ${quoteNames(files)}`);

  const rm = removeCleanWorktree(o.repo, wt, git);
  if (!rm.ok) return keep(`git worktree remove refused: ${rm.error}`);
  if (o.dropped) return { removed: true, reason: `dropped card, clean, ${o.branch} kept locally, only regenerable ignored files` };
  if (o.handoff) return { removed: true, reason: 'landed by patch id, clean, only regenerable ignored files' };
  return { removed: true, reason: o.picked ? `cherry-picked onto the target ${byPatch ? 'by patch id' : 'from this head'}, clean, only regenerable ignored files` : 'merged, clean, tip unchanged, only regenerable ignored files' };
}


function isAncestor(repo: string, commit: string, of: string): boolean {
  return git(repo, ['merge-base', '--is-ancestor', commit, of]).status === 0;
}

/** `branch` is in `target`: an ancestor, or every commit it adds has a patch-identical
 *  commit there (`git cherry` marks each '-'). A merge commit has no single patch, so any
 *  one keeps it. Fails closed on a git error. */
function landedIn(repo: string, branch: string, target: string): boolean {
  if (isAncestor(repo, branch, target)) return true;
  const merges = git(repo, ['rev-list', '--count', '--merges', `${target}..${branch}`]);
  if (merges.status !== 0 || parseInt(merges.stdout.trim(), 10) !== 0) return false;
  const cherry = git(repo, ['cherry', target, branch]);
  if (cherry.status !== 0) return false;
  const lines = cherry.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('- '));
}

/** The worktree a card's tests-first handoff declared (testsReady), when it differs from
 *  the tree just merged; its owner is the scratch folder it sits in. */
export function handoffWorktreeOf(card: unknown, merged: string, scratchRoot: string): { worktree: string; branch: string; workerId: string } | null {
  const ready = (card && typeof card === 'object' ? (card as { testsReady?: unknown }).testsReady : null) as { worktree?: unknown; branch?: unknown } | null | undefined;
  if (!ready || typeof ready.worktree !== 'string' || typeof ready.branch !== 'string' || !ready.worktree || !ready.branch) return null;
  const same = (a: string, b: string): boolean => (realpathOrNull(a) ?? path.resolve(a)) === (realpathOrNull(b) ?? path.resolve(b));
  if (same(ready.worktree, merged)) return null;
  const rel = path.relative(realpathOrNull(scratchRoot) ?? path.resolve(scratchRoot), realpathOrNull(ready.worktree) ?? path.resolve(ready.worktree));
  const workerId = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep)[0] : '';
  return { worktree: ready.worktree, branch: ready.branch, workerId };
}

type CardRef = { id: string; title?: string };
type ApprovedPushOutcome = PushOutcome | { push: 'up-to-date' };

/** What happened to the push after an approved merge, for the card result and the mails. */
export function pushedText(p: ApprovedPushOutcome | undefined, target = 'the target'): string {
  if (!p) return 'nothing was pushed';
  if (p.push === 'up-to-date') return `${target} was already up to date with its upstream`;
  if (p.push === 'pushed') return `${target} was pushed to its upstream`;
  if (p.push === 'no-upstream') return `no upstream is set for ${target}, so nothing was pushed`;
  return `push failed, ${target} is merged locally but not pushed (never forced): ${p.pushError || 'no error text'}`;
}

/** The merged notice reaches the worker only when it carries something to do: a worktree problem or a scratch cleanup request. */
export function mergedWorkerMailNeeded(cleanup?: CleanupResult, worktreeProblem?: WorktreeProblem): boolean {
  return !!worktreeProblem || (!!cleanup && !cleanup.disabled);
}

export function mergedWorkerBody(card: CardRef, action: ApproveAction, answer: string, head: string, cleanup?: CleanupResult, worktreeProblem?: WorktreeProblem, mode: 'fast-forward' | 'cherry-pick' | 'merge' = 'fast-forward', pushed?: ApprovedPushOutcome): string {
  // Camp files a failed push as an ASK ME for Lime, so the worker's mail leaves it out.
  const pushLine = pushed?.push === 'failed' ? '' : `; ${pushedText(pushed, action.target)}`;
  const how = mode === 'cherry-pick' ? `cherry-picked onto ${action.target} (now ${short(head)}) after ${action.target} moved, and its scoped tests passed`
    : mode === 'merge' ? `merged as ${short(head)} after ${action.target} moved, and the checks on the merge passed` : `fast-forward to ${short(head)}`;
  const lines = [
    `Lime answered "${answer}" on ${card.id} ("${card.title ?? ''}"). The harness merged ${action.branch} into ${action.target} (${how})${pushLine}. The card is closed as done.`
  ];
  if (worktreeProblem) {
    lines.push(worktreeProblem.broken
      ? `Your worktree needs repair before its next card: ${worktreeProblem.detail}. Run node tools/worktree-submodule-doctor.cjs ${action.repo} from a Camp checkout to relink its submodules.`
      : `Your worktree was not clean at the merge (it did not block it): ${worktreeProblem.detail}.`);
  }
  if (cleanup?.disabled) {
    lines.push(`It kept your worktree ${action.worktree}: ${cleanup.reason}.`);
  } else if (cleanup) {
    lines.push(cleanup.removed
      ? `It removed your worktree ${action.worktree} (${cleanup.reason}); the branch ref is kept.`
      : `It kept your worktree ${action.worktree}: ${cleanup.reason}.`);
    lines.push('Now delete your own non-git scratch for this card (clips, builds, captures). Never touch anything shared or another agent\'s folder. Send the Boss one inform listing what you deleted and the size of each.');
  }
  return lines.join('\n');
}

export function rebaseRequestBody(card: CardRef, action: ApproveAction, why?: string): string {
  const first = why
    ? `Lime approved ${card.id} ("${card.title ?? ''}"), but the harness could not land ${action.branch} on ${action.target}: ${why}.`
    : `Lime approved ${card.id} ("${card.title ?? ''}"), but ${action.target} moved since ${action.branch} was cut, so it no longer fast-forwards.`;
  return [
    first,
    `Rebase ${action.branch} onto ${action.target} in ${action.worktree}, rerun your tests, then send your done to the Boss naming ${card.id} as usual.`,
    'The harness retries the merge itself when that done arrives, as long as the rebased commits carry the same changes Lime approved. It pushes the target after the merge.'
  ].join('\n');
}

export function bossExceptionNote(action: ApproveAction, reason: string): string {
  return `The card carries an approved merge of ${action.branch} into ${action.target}, but the harness did not merge: ${reason}. The card stays blocked; merge it yourself or send it back.`;
}

export function rebaseTimeoutReason(assignee: string, waitedMs: number): string {
  return `${assignee || 'the worker'} sent no done within ${Math.round(waitedMs / 60000)} min of the rebase request, so the harness dropped the held merge`;
}

/** Lime said good to a merge ask whose card tokens changed after the ask: his approval is not recorded, nothing merges. */
export const TOKENS_MOVED_NOTE = 'Lime answered good, but the card\'s Token cost changed after the ask he answered, so the harness did not record his approval or merge. Ask Lime again on the current tokens.';
export const QUESTION_NOTE = 'Lime asked a question instead of answering. The ask stays open and nothing was merged or sent to a worker: answer him on the card.';
export const AMBIGUOUS_NOTE = 'The card carries an approved-merge action, but this answer is not a plain approve, so the harness neither merged nor reopened the card.';

export function awaitingMergeNote(assignee: string, unblocked: boolean): string {
  return `This card was in merge review. The harness ${unblocked ? 'moved it to todo and ' : ''}mailed ${assignee} the answer as a change request.`;
}
