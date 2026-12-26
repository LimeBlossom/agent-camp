import { isBacklogged } from '../shared/backlog';
import { ROUTE_PENDING } from '../shared/reviewWait';
import { hasOpenAsk } from '../shared/openAsk';
import { MIGRATED_ASK_NOTE, liveMergeApproval } from '../shared/liveApproval';
import { getUnmetDependencies, type TaskLike } from '../shared/taskDeps';
import { computeWaitingOn, isCardBlocked, cardColumn, type WaitingOnEntry } from '../shared/waitingOn';
import { AWAITING_MERGE, inReview, latestNoteAwaitingMerge } from './mergeNote';

export { computeWaitingOn, isCardBlocked, cardColumn, type WaitingOnEntry };

export const AWAITING_MERGE_RE = AWAITING_MERGE;

type Raw = Record<string, unknown>;

const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;

/** Notes indicating a card is held pending a human (Lime) decision, direction, or ask. */
export const LIME_ASK_RE =
  /(?:awaiting\b.*?\blime|waiting\b.*?\bon\s+lime|blocked\b.*?\bon\s+lime|blocked\b.*?\buntil\s+lime|lime\b.*?\bask|ask\b.*?\blime|ask\s+me\b|paused\s+by\s+lime|parked\b.*?\blime)/i;

/** Notes indicating a merge has already been recorded on the card. */
export const RECORDED_MERGE_RE =
  /^(?:merged [0-9a-f]{7,40} into \S+|Lime approved .*; harness (?:fast-forwarded|cherry-picked|found) )/im;

/** True when the card has an open (unanswered, undismissed) humanQA question. */
export function hasOpenHumanQA(card: Raw): boolean {
  if (!Array.isArray(card.humanQA)) return false;
  return card.humanQA.some((q) => {
    if (!isRaw(q)) return false;
    return !hasText(q.a) && !q.dismissedAt;
  });
}

/** True when the card was blocked for reasons other than pending dependencies:
 *  a non-dependsOn blockedReason, an open humanQA question, a typed merge
 *  review, a testsReady handoff, a recorded merge, a merge Lime approved that has
 *  not landed, notes indicating an ask or wait on Lime, or being shelved in the Backlog. */
export function isHeldByOtherReason(card: Raw): boolean {
  if (liveMergeApproval(card) !== undefined) return true;
  if (card.blockedReason !== undefined && card.blockedReason !== 'dependsOn') return true;
  if (isBacklogged(card)) return true;
  if (hasOpenHumanQA(card)) return true;
  if (isRaw(card.testsReady)) return true;
  if (Array.isArray(card.merges) && card.merges.length > 0) return true;
  const notesStr = Array.isArray(card.notes)
    ? card.notes.join('\n')
    : typeof card.notes === 'string'
      ? card.notes
      : '';
  if (inReview(card)) return true;
  if (RECORDED_MERGE_RE.test(notesStr)) return true;
  if (LIME_ASK_RE.test(notesStr)) return true;
  return false;
}

/** One-time migration: convert stored status 'blocked' to 'todo' (or parkedFrom), map
 *  legacy review/merge signals to typed `review`, and add `bossTriage` only when no
 *  typed wait explains the block. Idempotent on already-migrated cards. */
/** A stored 'blocked' the migration converts. An open Lime ask is the live hold sweepOpenAskCards (card 2192) writes,
 *  and a merge Lime approved is the harness's to land (resumeApprovedMerges), so neither is a worker's or the Boss's. */
export function isLegacyBlocked(entry: unknown): entry is Record<string, unknown> {
  return isRaw(entry) && entry.status === 'blocked' && !hasOpenAsk(entry) && liveMergeApproval(entry) === undefined;
}

export function migrateBlockedCards(tasks: readonly unknown[], nowIso = new Date().toISOString()): unknown[] {
  return tasks.map((entry) => {
    if (!isLegacyBlocked(entry)) return entry;
    const nextStatus = entry.parkedFrom === 'doing' ? 'doing' : 'todo';
    const { blockedReason: _oldReason, ...withoutReason } = entry;
    const next: Raw = { ...withoutReason, status: nextStatus };

    const notesStr = Array.isArray(entry.notes)
      ? entry.notes.join('\n')
      : typeof entry.notes === 'string'
        ? entry.notes
        : '';
    const hasReviewSignal = latestNoteAwaitingMerge(entry.notes)
      || (Array.isArray(entry.merges) && entry.merges.length > 0)
      || RECORDED_MERGE_RE.test(notesStr)
      || isRaw(entry.testsReady);
    if (!isRaw(next.review) && hasReviewSignal) {
      const head = isRaw(entry.testsReady) && typeof entry.testsReady.head === 'string'
        ? entry.testsReady.head
        : undefined;
      // The wait began when the card last moved, not at migration, so its age is true.
      const since = typeof entry.updatedAt === 'string' && Number.isFinite(Date.parse(entry.updatedAt)) ? entry.updatedAt : nowIso;
      // Card 858: the router gives it a reviewer (or the worker, for a testsReady-only signal) in the next pass.
      const testsReadyOnly = !latestNoteAwaitingMerge(entry.notes) && !(Array.isArray(entry.merges) && entry.merges.length > 0) && !RECORDED_MERGE_RE.test(notesStr);
      next.review = { by: ROUTE_PENDING, cause: 'legacy-review', ...(testsReadyOnly ? { testsReadyOnly: true } : {}), ...(head ? { head } : {}), requestedAt: since };
    }

    if (computeWaitingOn(next, tasks).length === 0) {
      const reason = typeof entry.blockedReason === 'string' && entry.blockedReason.trim().length > 0
        ? entry.blockedReason
        : LIME_ASK_RE.test(notesStr)
          ? MIGRATED_ASK_NOTE
          : undefined;
      return {
        ...next,
        bossTriage: {
          at: nowIso,
          ...(reason ? { reason } : {}),
        },
      };
    }
    return next;
  });
}

/** The blockedReason a card carries while it waits on unfinished dependsOn cards. */
export const DEPENDS_ON_HOLD = 'dependsOn';

const hasDependsOn = (card: Raw): boolean => Array.isArray(card.dependsOn) && card.dependsOn.length > 0;

/** Cleans stale `dependsOn` holds on write: `blocked` is derived from `computeWaitingOn`,
 *  never forced into `status: 'blocked'`. Strips stale `blockedReason: 'dependsOn'` once
 *  a card's dependencies are met or emptied. Returns the same object for unchanged cards. */
export function applyDependsOnHolds(tasks: readonly unknown[]): unknown[] {
  const cards = tasks.filter(isRaw) as TaskLike[];
  return tasks.map((entry) => {
    if (!isRaw(entry) || typeof entry.id !== 'string') return entry;
    const waiting = hasDependsOn(entry) && getUnmetDependencies(entry as TaskLike, cards).length > 0;
    if (entry.blockedReason !== DEPENDS_ON_HOLD) return entry;
    if (waiting) return entry;
    const { blockedReason: _stale, ...rest } = entry;
    return rest;
  });
}

/** Open cards (todo or doing) that hold an unanswered Lime ask: the sweep sets them blocked, so no stored
 *  status wakes a worker on a card that waits on Lime (card 2192). */
export function openAskSweepPlan(tasks: readonly unknown[]): Array<{ id: string; assignee?: string; from: 'todo' | 'doing' }> {
  return tasks.filter(isRaw)
    .filter((c) => typeof c.id === 'string' && (c.status === 'todo' || c.status === 'doing') && hasOpenAsk(c))
    .map((c) => ({ id: c.id as string, ...(typeof c.assignee === 'string' ? { assignee: c.assignee } : {}), from: c.status as 'todo' | 'doing' }));
}

export interface AutoUnblockPlanItem {
  id: string;
  assignee?: string;
  dependsOn: string[];
  patch: { status: 'todo' };
}

/** Check if a single task is eligible to be auto-unblocked to 'todo'. */
export function isAutoUnblockEligible(card: unknown, allTasks: readonly unknown[]): boolean {
  if (!isRaw(card) || typeof card.id !== 'string') return false;
  if (card.status !== 'blocked') return false;
  if (!Array.isArray(card.dependsOn) || card.dependsOn.length === 0) return false;
  if (isHeldByOtherReason(card)) return false;

  // The ledger array itself keys the cached id index; getUnmetDependencies skips non-card entries.
  const unmet = getUnmetDependencies(card as TaskLike, allTasks as readonly TaskLike[]);
  return unmet.length === 0;
}

/** Plan auto-unblocks for all eligible blocked cards whose dependsOn are ALL done
 *  and which are not held for any other reason. Returns the items to patch. */
export function planAutoUnblock(tasks: readonly unknown[]): AutoUnblockPlanItem[] {
  const cards = tasks.filter(isRaw);
  const out: AutoUnblockPlanItem[] = [];

  for (const card of cards) {
    if (typeof card.id !== 'string') continue;
    if (isAutoUnblockEligible(card, tasks)) {
      out.push({
        id: card.id,
        assignee: typeof card.assignee === 'string' ? card.assignee : undefined,
        dependsOn: (card.dependsOn as string[]).slice(),
        patch: { status: 'todo' }
      });
    }
  }

  return out;
}
