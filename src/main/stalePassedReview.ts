// Card 5567: a todo pool card holding a passed review sat out of the pool for good (poolWorkError asks for manual
// assignment). The pool pass sweeps them: a review whose commits already landed in the card's target closes the card
// when it covered the card's last step; every other one is cleared so the pool claims the card normally.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { cardSteps, currentStep, type StepsCard } from '../shared/cardSteps';
import { joinNote } from './taskPatch';
import { answeredParker, handedOffWait } from '../shared/settleHandoff';
import { isCardBlocked } from '../shared/waitingOn';

export type GitRun = (cwd: string, args: string[]) => { status: number; stdout: string; stderr: string };

export interface PassedReviewCtx {
  /** The repo and integration branch the card merges into now (not the reviewed rp.target). */
  targetFor(card: SweepCard): { repo: string; target: string };
  knownPoolWorkers(): Set<string>;
  isOff(id: string): boolean;
  /** Removed for good, so nothing is kept for it; off, held or paused is not. */
  isArchived(id: string): boolean;
  /** The worker holds other work now, so a card given to it would be re-queued at once. */
  isBusy(id: string, cardId: string): boolean;
}

export interface SweepCard {
  id: string;
  status?: unknown;
  assignment?: unknown;
  assignee?: unknown;
  claimId?: unknown;
  updatedAt?: unknown;
  preferredAssignee?: unknown;
  reviewPassed?: unknown;
  [k: string]: unknown;
}

export type PassedReviewVerdict = 'landed' | 'stale' | 'gone' | 'unreadable';

export interface PassedReviewCloseout { repo: string; worktree: string; branch: string; target: string; head: string }

export interface SweepEntry {
  id: string;
  verdict: PassedReviewVerdict;
  patch: Record<string, unknown>;
  /** The card fields the write must still find unchanged (compare-and-set). */
  expect: { status: unknown; assignee: unknown; claimId: unknown; updatedAt: unknown; reviewPassed: string };
  /** The worker the card went back to, started once the write is stored. */
  start?: string;
}

interface Rp { repo?: unknown; worktree?: unknown; branch?: unknown; target?: unknown; head?: unknown; step?: unknown }

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const fullRef = (b: string): string => (b.startsWith('refs/') ? b : `refs/heads/${b}`);

class GitFailed extends Error {}

function run(git: GitRun, cwd: string, args: string[], ok: readonly number[] = [0]): { status: number; stdout: string } {
  const r = git(cwd, args);
  if (!ok.includes(r.status)) throw new GitFailed(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r;
}

/** `git cherry` skips merge commits, so this proves each one in `target..subject` separately: it is git's own conflict-free
 *  merge of its two parents, holding nothing that was made by hand. Replaying the merge does not depend on what the target
 *  has done since. */
function mergesAddNothing(git: GitRun, repo: string, subject: string, target: string): boolean {
  return run(git, repo, ['rev-list', '--parents', '--merges', `${target}..${subject}`]).stdout.split('\n').filter(Boolean).every((line) => {
    const [sha, ...parents] = line.trim().split(' ');
    if (parents.length !== 2) return false;
    const replayed = run(git, repo, ['merge-tree', '--write-tree', ...parents], [0, 1]);
    return replayed.status === 0 && replayed.stdout.split('\n')[0].trim() === run(git, repo, ['rev-parse', '--verify', `${sha}^{tree}`]).stdout.trim();
  });
}

/** `commit`'s change is on `target` now: applying it there again gives exactly the target's tree. A conflict is a no. */
function changeStillOn(git: GitRun, repo: string, commit: string, target: string): boolean {
  const applied = run(git, repo, ['merge-tree', '--write-tree', `--merge-base=${commit}^`, target, commit], [0, 1]);
  return applied.status === 0 && applied.stdout.split('\n')[0].trim() === run(git, repo, ['rev-parse', '--verify', `${target}^{tree}`]).stdout.trim();
}

/** `subject` is in `target`: an ancestor, or every commit it adds has a patch-identical copy there. With a merge commit among
 *  them, history can pair a commit with a copy the target has since reverted, so only the target's tree is asked: every other
 *  commit's change is still on it, and the merges add nothing of their own. */
export function landedIn(git: GitRun, repo: string, subject: string, target: string): boolean {
  if (run(git, repo, ['rev-parse', '--verify', '-q', `${target}^{commit}`], [0, 1]).status !== 0) return false;
  if (run(git, repo, ['merge-base', '--is-ancestor', subject, target], [0, 1]).status === 0) return true;
  if (run(git, repo, ['rev-list', '--count', '--merges', `${target}..${subject}`]).stdout.trim() !== '0') {
    return mergesAddNothing(git, repo, subject, target) && run(git, repo, ['rev-list', '--no-merges', `${target}..${subject}`])
      .stdout.split('\n').filter(Boolean).every((commit) => changeStillOn(git, repo, commit, target));
  }
  const lines = run(git, repo, ['cherry', target, subject]).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('- '));
}

/** The agent whose scratch folder holds the reviewed worktree (<scratch>/<agent>/<tree>), when it is a live pool worker. */
function reviewAgent(rp: Rp, ctx: PassedReviewCtx): string | undefined {
  const wt = str(rp.worktree);
  if (!wt) return undefined;
  const id = path.basename(path.dirname(wt));
  if (!id || id === '.' || id === path.sep) return undefined;
  return ctx.knownPoolWorkers().has(id) && !ctx.isOff(id) ? id : undefined;
}

/** Card camp-park-drops-passed-review: an accepted pool card that starts waiting with no owner names the branch holder
 *  (the reviewed worktree's folder) as releasedBy, so the end of any wait finds who to give it back to. A card that
 *  never waited names nobody, and the sweep clears it (card 5567). */
export function nameBranchHolder<T>(card: T, cards: readonly unknown[], known: () => Set<string>): T {
  const c = card as SweepCard;
  const rp = c.reviewPassed as Rp | undefined;
  if (!rp || c.status === 'done' || c.assignment !== 'pool' || c.assignee || c.releasedBy) return card;
  if (!handedOffWait(c as Parameters<typeof handedOffWait>[0]) && !isCardBlocked(c, cards)) return card;
  const holder = closeoutWorker(str(rp.worktree));
  return known().has(holder) ? { ...card, releasedBy: holder } : card;
}

/** A landed review closes the card only when it covered the card's last step and that step is current. */
function coversLastStep(card: SweepCard, rp: Rp): boolean {
  const steps = cardSteps(card as StepsCard);
  if (typeof rp.step !== 'number') return steps.length === 1;
  const cur = currentStep(card as StepsCard);
  return rp.step === cur.number && cur.number === steps.length;
}

export function classifyPassedReview(card: SweepCard, git: GitRun, ctx: PassedReviewCtx): { verdict: PassedReviewVerdict; close: boolean; preferredAssignee?: string } {
  const rp = (card.reviewPassed && typeof card.reviewPassed === 'object' ? card.reviewPassed : {}) as Rp;
  const { repo, target } = ctx.targetFor(card);
  if (!repo || !existsSync(repo)) return { verdict: 'gone', close: false };
  let verdict: PassedReviewVerdict;
  try {
    const branch = str(rp.branch);
    const tip = branch ? run(git, repo, ['rev-parse', '--verify', '-q', `${fullRef(branch)}^{commit}`], [0, 1]).stdout.trim() : '';
    const rawHead = str(rp.head);
    const head = rawHead && run(git, repo, ['cat-file', '-e', `${rawHead}^{commit}`], [0, 1, 128]).status === 0 ? rawHead : '';
    // Landed needs the reviewed head in the target: a branch reset or recreated at the target reads as landed on its
    // tip alone, and the closeout would delete the reviewed commits. With no readable head the review cannot close.
    const into = fullRef(target);
    if (!tip && !head) verdict = 'gone';
    else verdict = head && landedIn(git, repo, head, into) && (!tip || landedIn(git, repo, tip, into)) ? 'landed' : 'stale';
  } catch {
    return { verdict: 'unreadable', close: false };
  }
  const close = verdict === 'landed' && coversLastStep(card, rp);
  const agent = verdict === 'gone' || close ? undefined : reviewAgent(rp, ctx);
  return { verdict, close, ...(agent ? { preferredAssignee: agent } : {}) };
}

// Card 3523: a handed-off card is unassigned while its done waits on the review or merge; its passed review is live.
// handedOffWait also covers the merge ask, which isCardBlocked does not.
const isWaitingPoolCard = (c: SweepCard): boolean =>
  c.status === 'todo' && c.assignment === 'pool' && !c.assignee && !!c.reviewPassed && typeof c.reviewPassed === 'object' &&
  !handedOffWait(c as Parameters<typeof handedOffWait>[0]);

const CARD = 'card 5567';

/** One entry per waiting pool card whose passed review can be settled now; a git error leaves the card for the next pass. */
export function passedReviewSweep(cards: readonly unknown[], git: GitRun, ctx: PassedReviewCtx): SweepEntry[] {
  const out: SweepEntry[] = [];
  const given = new Set<string>();
  for (const raw of cards) {
    const card = raw as SweepCard;
    // A card that still waits (park, ask, dependency, hold) keeps its review until the wait ends.
    if (!card || typeof card !== 'object' || !isWaitingPoolCard(card) || isCardBlocked(card, cards)) continue;
    const v = classifyPassedReview(card, git, ctx);
    if (v.verdict === 'unreadable') continue;
    const rp = card.reviewPassed as Rp;
    const { repo, target } = ctx.targetFor(card);
    // The worker whose wait released the card gets it back with the review; an off or busy one later.
    // Only an unmerged review is worth keeping: landed or gone ones are closed or cleared.
    const parker = v.verdict !== 'stale' ? '' : answeredParker(card as Parameters<typeof answeredParker>[0]);
    const holder = parker && ctx.knownPoolWorkers().has(parker) && !ctx.isArchived(parker) ? parker : '';
    if (holder && (ctx.isOff(holder) || given.has(holder) || ctx.isBusy(holder, card.id))) continue;
    let patch: Record<string, unknown>;
    if (holder) {
      given.add(holder);
      patch = { assignee: holder, releasedBy: null, preferredUntil: null, notesAppend: `wait over, back to ${holder} with its passed review (${CARD})` };
    } else if (v.close) {
      const closeout: PassedReviewCloseout = { repo, worktree: str(rp.worktree), branch: str(rp.branch), target, head: str(rp.head) };
      patch = { status: 'done', reviewPassed: null, passedReviewCloseout: closeout, notesAppend: `passed review's commits already in ${target} (${CARD})` };
    } else {
      const why = v.verdict === 'gone' ? `its branch and reviewed head are gone`
        : v.verdict === 'landed' ? `it landed in ${target} but did not cover the card's last step`
          : `${target} does not hold the branch's work`;
      patch = {
        reviewPassed: null,
        notesAppend: `passed review cleared, back to the pool: ${why} (${CARD})`,
        ...(v.preferredAssignee && !card.preferredAssignee ? { preferredAssignee: v.preferredAssignee } : {})
      };
    }
    out.push({
      id: card.id,
      verdict: v.verdict,
      patch,
      ...(holder ? { start: holder } : {}),
      expect: { status: card.status, assignee: card.assignee, claimId: card.claimId, updatedAt: card.updatedAt, reviewPassed: JSON.stringify(card.reviewPassed) }
    });
  }
  return out;
}

/** The card still holds what the sweep classified. */
export function sweepExpectHolds(card: SweepCard, expect: SweepEntry['expect']): boolean {
  return card.status === expect.status && card.assignee === expect.assignee && card.claimId === expect.claimId
    && card.updatedAt === expect.updatedAt && JSON.stringify(card.reviewPassed) === expect.reviewPassed;
}

/** The sweep's patch as a patchTask patch for this card: notesAppend joined onto its notes, null as undefined. */
export function sweepTaskPatch(card: SweepCard, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'notesAppend') {
      const joined = joinNote(card.notes, String(v));
      if (joined !== undefined) out.notes = joined;
    } else out[k] = v === null ? undefined : v;
  }
  return out;
}

/** The agent whose scratch folder holds a closeout's worktree. */
export function closeoutWorker(worktree: string): string {
  return worktree ? path.basename(path.dirname(worktree)) : '';
}
