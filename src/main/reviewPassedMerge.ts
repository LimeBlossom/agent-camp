/**
 * A Boss review that passed at head H, kept on the card so a rebase-only follow-up merges
 * without a second Boss pass. The harness merges only when the worker's rebased tip carries
 * the same changes as H (equal `git patch-id --stable` sets), the done quotes a green
 * verbatim suite summary, and the branch fast-forwards; anything else is left to the Boss.
 */

import { coverageError, tokensError, type CoverageEntry, type TokensField } from '../shared/closeFields';
import type { CardStep } from '../shared/cardSteps';
import type { GateResolution } from './gateResolution';
import { attemptApprovedMerge, cardPatchIds, validateApproveAction, type ApproveAction, type MergeLanding, type SettledAttempt } from './approvedMerge';
import { extractVerbatimTestLine } from './harnessFfMerge';

export interface ReviewPassed {
  repo: string;
  worktree: string;
  branch: string;
  target: string;
  /** The branch tip the Boss reviewed. */
  head: string;
  /** The Boss's typed Token cost, carried onto the closing card. */
  tokens?: TokensField;
  /** The Boss's typed coverage ({step, evidence} per numbered step), carried onto the closing card. */
  coverage?: CoverageEntry[];
  /** The card step (1-based) the review passed on, stamped by the harness (card 5567): a later step is not covered. */
  step?: number;
}

const TEXT_KEYS = ['tokens', 'coverage'] as const;
const KEYS = new Set<string>(['repo', 'worktree', 'branch', 'target', 'head', 'step', ...TEXT_KEYS]);

/** Null when `v` is a usable passed-review record, else why not. */
export function validateReviewPassed(v: unknown, steps: readonly CardStep[]): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'reviewPassed must be an object {repo, worktree, branch, target, head, tokens?, coverage?}';
  const r = v as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !KEYS.has(k));
  if (extra.length) return `reviewPassed field not allowed: ${extra.join(', ')}`;
  if (r.step !== undefined && !(Number.isInteger(r.step) && (r.step as number) >= 1 && (r.step as number) <= steps.length)) return `reviewPassed step must be a step number from 1 to ${steps.length}`;
  if (r.tokens !== undefined) { const e = tokensError(r.tokens); if (e) return `reviewPassed ${e}`; }
  if (r.coverage !== undefined) {
    const error = coverageError(r.coverage, steps.length, steps.map((step) => step.title));
    if (error) return `reviewPassed ${error}`;
  }
  const bad = validateApproveAction({ type: 'merge', repo: r.repo, worktree: r.worktree, branch: r.branch, target: r.target, head: r.head });
  return bad ? bad.replace(/on_approve/g, 'reviewPassed') : null;
}

export type ReviewPassedAttempt =
  | { kind: 'merged'; head: string; before?: string; mode: 'fast-forward' | 'cherry-pick' | 'merge' | 'already-merged'; tip?: string }
  | { kind: 'fallback'; reason: string }
  /** The commits were cherry-picked and their tests run off the main thread; `done` settles with the outcome. */
  | { kind: 'tests-pending'; done: Promise<ReviewPassedAttempt> };

/** One attempt for a worker's done on a card with a passed review. Never pushes. `held` says whether the Boss holds the card:
 *  asked before anything runs, and again before a run lands. */
export function attemptReviewPassedMerge(rp: ReviewPassed, doneText: string, steps: readonly CardStep[], resolutions: readonly GateResolution[] = [], held?: () => boolean, landing?: MergeLanding): ReviewPassedAttempt {
  const fallback = (reason: string): ReviewPassedAttempt => ({ kind: 'fallback', reason });
  if (held?.()) return fallback('the Boss held the card before the done');
  const tests = extractVerbatimTestLine(doneText);
  if (!tests.ok) return fallback(tests.reason ?? 'the done has no verbatim green test summary');
  if (!/^#\s*fail\s+0\s*$/m.test(doneText)) return fallback('the done has no verbatim "# fail 0" line from the full suite');
  const invalid = validateReviewPassed(rp, steps);
  if (invalid) return fallback(invalid);
  const reviewed = cardPatchIds(rp.worktree, rp.target, rp.head);
  if (!reviewed || !reviewed.length) return fallback(`could not read the reviewed commits at ${rp.head.slice(0, 8)}`);
  const action: ApproveAction = { type: 'merge', repo: rp.repo, worktree: rp.worktree, branch: rp.branch, target: rp.target, head: rp.head };
  const attempt = attemptApprovedMerge(action, reviewed, undefined, resolutions, held, landing);
  if (attempt.kind === 'review-wait' || attempt.kind === 'review-blocked' || attempt.kind === 'review-unrunnable' || attempt.kind === 'writing-hold') return fallback('the merge review holds this head'); // no lookup is passed here, so unreachable
  if (attempt.kind === 'tests-pending') return { kind: 'tests-pending', done: attempt.done.then((a) => settleReviewPassed(a, rp)) };
  return settleReviewPassed(attempt, rp);
}

/** The review-passed outcome of an approved-merge attempt that has settled. */
function settleReviewPassed(attempt: SettledAttempt, rp: ReviewPassed): ReviewPassedAttempt {
  if (attempt.kind === 'merged') return { kind: 'merged', head: attempt.head, before: attempt.before, mode: attempt.mode ?? 'fast-forward', tip: attempt.tip };
  if (attempt.kind === 'already-merged') return { kind: 'merged', head: attempt.head, mode: 'already-merged' };
  if (attempt.kind === 'needs-rebase') return { kind: 'fallback', reason: `${rp.branch} does not land on ${rp.target}: ${attempt.why ?? 'it does not fast-forward'}` };
  return { kind: 'fallback', reason: attempt.reason };
}
