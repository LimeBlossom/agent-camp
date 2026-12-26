// Card 869: what each Review-column card is waiting on, as a pure read of the card, the ledger and the suite queue.
import { TASK_PRIORITIES, priorityRank } from './taskPriority';
import { cardColumnsOf } from './waitingOn';
import { hasOpenAsk } from './openAsk';

/** review.by a pure planner writes (taskPatch, the legacy migration) when it has no HiveManager to route with (card 858):
 *  the router settles it by review.cause at the end of the same pass (reviewWaitRoute.ts rerouteBareReviews). */
export const ROUTE_PENDING = 'camp-route';

/** The card that handles rerouting stranded cards; this module only points at it. */
export const STRANDED_SEE = 'task-20261214052744-858';

export type WaitReason =
  | { kind: 'merge-suite'; lane: 'camp' | 'gt'; pos: number; of: number }
  | { kind: 'merge-review' }
  | { kind: 'reviewer'; agent: string; reviewCard: string }
  | { kind: 'boss-review' }
  | { kind: 'merge-approval' }
  | { kind: 'stranded'; why: string; see: string };

export type WaitKind = WaitReason['kind'];
export const WAIT_KINDS: readonly WaitKind[] = ['merge-suite', 'merge-review', 'reviewer', 'boss-review', 'merge-approval', 'stranded'];

type Card = {
  id?: string; status?: string; verifying?: unknown; approveAction?: unknown; approvalRequired?: unknown; bossTriage?: unknown; askHold?: unknown;
  priority?: unknown; dependsOn?: unknown;
  review?: { head?: string; requestedAt?: string; by?: string; stage?: string; reviewCard?: string; round?: number };
  reviewOf?: unknown; humanQA?: unknown; reviewPassed?: unknown; reviewReport?: unknown; owedVerdictsFor?: unknown; assignee?: unknown;
};
type Job = { cardId?: string; branch?: string; gtRepo?: string; passedOver?: number };

/** A review card in one of these statuses will never review again. */
export const REVIEW_CARD_TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'declined', 'cancelled', 'reassigned']);

/** The open card collecting the merge-review verdicts that `cardId` owes, or undefined. */
export function owedVerdictsCardOf<T extends { status?: unknown; owedVerdictsFor?: unknown }>(ledger: readonly T[], cardId: string | undefined): T | undefined {
  return cardId ? ledger.find((t) => Array.isArray(t?.owedVerdictsFor) && t.owedVerdictsFor.includes(cardId) && !REVIEW_CARD_TERMINAL.has(String(t.status))) : undefined;
}

export type SuiteCap = 'same-tip' | 'repeat-declined';
export type SuiteOrderCtx = { batchOrder?: readonly string[]; priority: ReadonlyMap<string, unknown>; depended: ReadonlySet<string>; passedOverMax?: number; capOf?: (job: any) => SuiteCap | undefined; skip?: (job: any) => boolean };
/** What the picker knows beyond the ledger: its batch landing order per lane, the starvation bound and the decline caps (card 798). */
export type SuiteOrderInputs = { batchOrder?: (gtLane: boolean) => readonly string[] | undefined; passedOverMax?: number; capOf?: (job: any) => SuiteCap | undefined; skip?: (job: any) => boolean };

/** The ids an open card depends on: what the merge queue and the Unity queue both run first. */
export function dependedOnIds(ledger: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const t of ledger as readonly Card[]) {
    if (t?.status === 'done' || !Array.isArray(t?.dependsOn)) continue;
    for (const id of t.dependsOn as string[]) out.add(id);
  }
  return out;
}

/** The pick rank nextCampSuiteJob uses: depended-on cards first, then card priority (lower runs first). A declined job (cap) ranks as low (same tip) or no higher than medium. */
export function suiteRank(job: { cardId?: string }, ctx: Pick<SuiteOrderCtx, 'priority' | 'depended'>, cap?: SuiteCap): number {
  const own = priorityRank(job.cardId ? ctx.priority.get(job.cardId) : undefined);
  if (cap) return TASK_PRIORITIES.length + Math.max(own, priorityRank(cap === 'same-tip' ? 'low' : 'medium'));
  return (job.cardId && ctx.depended.has(job.cardId) ? 0 : TASK_PRIORITIES.length) + own;
}

/** One lane of the suite queue in the order nextCampSuiteJob would run it: batch landing order, then a starved head,
 *  then rank (strictly lower wins, oldest first on ties); every pick passes over the older jobs. Read-only. */
export function suiteLaneOrder<J extends Job>(jobs: readonly J[], ctx: SuiteOrderCtx, gtLane: boolean): J[] {
  const lane = jobs.filter((j) => !!j.gtRepo === gtLane);
  // The picker skips a job on a running target (never ranked, never counted); such jobs wait behind every runnable one.
  const blocked = ctx.skip && !gtLane ? lane.filter((j) => ctx.skip!(j)) : [];
  let rest = blocked.length ? lane.filter((j) => !blocked.includes(j)) : lane;
  const passed = new Map<J, number>(rest.map((j) => [j, j.passedOver ?? 0]));
  const batch = [...(ctx.batchOrder ?? [])];
  const out: J[] = [];
  const take = (i: number): void => {
    for (let k = 0; k < i; k++) passed.set(rest[k], (passed.get(rest[k]) ?? 0) + 1);
    out.push(rest[i]); rest = rest.filter((_, k) => k !== i);
  };
  while (rest.length) {
    let picked = false;
    while (batch.length && !picked) {
      const branch = batch.shift();
      const i = rest.findIndex((j) => j.branch === branch);
      if (i >= 0) { take(i); picked = true; }
    }
    if (picked) continue;
    const rank = (j: J): number => suiteRank(j, ctx, ctx.capOf?.(j));
    let best = 0;
    if (!(ctx.passedOverMax !== undefined && (passed.get(rest[0]) ?? 0) >= ctx.passedOverMax)) {
      for (let i = 1; i < rest.length; i++) if (rank(rest[i]) < rank(rest[best])) best = i;
    }
    take(best);
  }
  if (blocked.length) out.push(...suiteLaneOrder(blocked, { ...ctx, skip: undefined }, gtLane));
  return out;
}

const inReview = (c: Card): boolean => c.status !== 'done' && !c.verifying && (!!c.review || !!c.approveAction);

/** Why a Review-column card waits and who must act; null for a card outside the Review column. */
export function reviewWait(card: Card, ledger: readonly Card[], queue: readonly Job[], inputs: SuiteOrderInputs = {}): WaitReason | null {
  if (!card || !inReview(card)) return null;
  const stranded = (why: string): WaitReason => ({ kind: 'stranded', why, see: STRANDED_SEE });
  if (card.id && queue.some((j) => j.cardId === card.id)) {
    const priority = new Map<string, unknown>(); const depended = dependedOnIds(ledger);
    for (const t of ledger) if (t?.id) priority.set(t.id, t.priority);
    const mine = queue.find((j) => j.cardId === card.id) as Job;
    const lane = !!mine.gtRepo;
    const order = suiteLaneOrder(queue, { priority, depended, batchOrder: inputs.batchOrder?.(lane), passedOverMax: inputs.passedOverMax, capOf: inputs.capOf, skip: inputs.skip }, lane);
    return { kind: 'merge-suite', lane: lane ? 'gt' : 'camp', pos: order.indexOf(mine) + 1, of: order.length };
  }
  const r = card.review;
  if (card.approvalRequired === true || (card.approveAction && !r)) return { kind: 'merge-approval' };
  if (r?.by === 'lime' && hasOpenAsk(card)) return { kind: 'merge-approval' };
  if (card.bossTriage || card.askHold) return { kind: 'boss-review' };
  if (r?.stage === 'reviewer') {
    const rc = r.reviewCard ? ledger.find((t) => t?.id === r.reviewCard) : undefined;
    if (rc && !REVIEW_CARD_TERMINAL.has(String(rc.status))) return { kind: 'reviewer', agent: String(r.by ?? ''), reviewCard: String(r.reviewCard) };
    const owed = owedVerdictsCardOf(ledger, card.id);
    if (owed) return { kind: 'reviewer', agent: String(owed.assignee ?? ''), reviewCard: String(owed.id) };
    return stranded('stale reviewer stamp: its review card is closed or missing');
  }
  if (r?.stage === 'no-reviewer') return stranded('no reviewer seat to take the review');
  // Before its accept a card is in the merge review that opens its review card; after it, only the queue is left.
  if (r?.stage === 'merge-review') return card.reviewPassed ? stranded('accepted, not queued for the merge suite') : { kind: 'merge-review' };
  if (r?.by === 'lime') return stranded('Lime stamp without an open ask');
  if (r) return { kind: 'boss-review' };
  return { kind: 'merge-approval' };
}

/** One line for a Review card or phone row. */
export function waitReasonLine(r: WaitReason): string {
  switch (r.kind) {
    case 'merge-suite': return `Merge suite (${r.lane}): ${r.pos} of ${r.of}`;
    case 'merge-review': return 'Merge review running, before the queue';
    case 'reviewer': return `Reviewer ${r.agent} on ${r.reviewCard}`;
    case 'boss-review': return 'Boss review';
    case 'merge-approval': return 'Merge approval (Lime)';
    case 'stranded': return `Stranded: ${r.why} (see ${r.see})`;
    default: {
      const unmapped: never = r;
      return unmapped;
    }
  }
}

/** Count of Review cards per reason; every kind is present. */
export function waitReasonCounts(rs: readonly (WaitReason | null)[]): Record<WaitKind, number> {
  const out = Object.fromEntries(WAIT_KINDS.map((k) => [k, 0])) as Record<WaitKind, number>;
  for (const r of rs) if (r) out[r.kind]++;
  return out;
}

/** The merge replay reads review.by while an accepted review has not merged: a pass on the card, or an accept report at the open round. */
const stampNeeded = (t: Card): boolean => {
  if (t.reviewPassed) return true;
  const rep = t.reviewReport as { verdict?: unknown; round?: unknown } | undefined;
  return rep?.verdict === 'accept' && rep.round === t.review?.round;
};

const clearStamp = <T extends Card>(t: T): T => {
  const { by: _by, stage: _stage, reviewCard: _rc, ...keep } = (t.review ?? {}) as Record<string, unknown>;
  return { ...t, review: keep as Card['review'] };
};

/** The parent's reviewer stamp is dropped when review card rcId closes (kept while reviewPassed: the merge replay reads review.by); only that card's own stamp, only on an open parent. */
export function clearReviewerStampFor<T extends Card>(ledger: readonly T[], parentId: string, rcId: string): T[] {
  const p = ledger.find((t) => t?.id === parentId);
  if (!p || p.status === 'done' || stampNeeded(p) || p.review?.stage !== 'reviewer' || p.review.reviewCard !== rcId) return ledger as T[];
  return ledger.map((t) => (t === p ? clearStamp(t) : t));
}

export type DeadReviewSettle = { action: 'none' } | { action: 'accept' | 'reissue' } | { action: 'send_back'; report: Record<string, unknown> };

/** Card 453: what a reviewer-stage record owes when its review card is missing or closed. A stored verdict at the
 *  open round and head is applied (accept, send_back); anything else clears the record so the review is reissued.
 *  'none': the card is closed, not in the reviewer stage, passed, or its review card is still live. */
export function settleDeadReview(ledger: readonly Card[], source: string): DeadReviewSettle {
  const p = ledger.find((t) => t?.id === source);
  const none: DeadReviewSettle = { action: 'none' };
  if (!p || p.status === 'done' || REVIEW_CARD_TERMINAL.has(String(p.status)) || p.reviewPassed || p.review?.stage !== 'reviewer') return none;
  const rc = p.review.reviewCard ? ledger.find((x) => x?.id === p.review?.reviewCard) : undefined;
  if (rc && !REVIEW_CARD_TERMINAL.has(String(rc.status))) return none;
  if (!p.review.reviewCard && stampNeeded(p)) return none; // an accept already applied: the stamp stays for the merge replay
  const rep = p.reviewReport as { verdict?: unknown; round?: unknown; head?: unknown } | undefined;
  const sameRound = !!rep && rep.round === p.review.round && (!p.review.head || rep.head === p.review.head);
  if (sameRound && rep.verdict === 'accept' && p.review.by && p.review.reviewCard) return { action: 'accept' };
  if (sameRound && rep.verdict === 'send_back') return { action: 'send_back', report: rep as Record<string, unknown> };
  return { action: 'reissue' };
}

/** Startup sweep: drops every reviewer stamp whose review card is missing or closed. Idempotent. */
export function clearDeadReviewerStamps<T extends Card>(ledger: readonly T[]): { ledger: T[]; cleared: string[] } {
  const cleared: string[] = [];
  const out = ledger.map((t) => {
    if (!t || t.status === 'done' || stampNeeded(t) || t.review?.stage !== 'reviewer') return t;
    const rc = t.review.reviewCard ? ledger.find((x) => x?.id === t.review?.reviewCard) : undefined;
    if (rc && !REVIEW_CARD_TERMINAL.has(String(rc.status))) return t;
    cleared.push(String(t.id));
    return clearStamp(t);
  });
  return { ledger: out, cleared };
}

export type ReviewWaitView = { byCard: Record<string, { kind: WaitKind; line: string; see?: string }>; counts: Record<WaitKind, number> };

/** The wait reason line of every Review-column card on the board, and the per-reason counts for the column header. */
export function reviewWaitView(tasks: readonly Card[], queue: readonly Job[], inputs: SuiteOrderInputs = {}): ReviewWaitView {
  const columnOf = cardColumnsOf(tasks);
  const byCard: ReviewWaitView['byCard'] = {};
  const reasons: WaitReason[] = [];
  for (const t of tasks) {
    if (!t?.id || columnOf(t) !== 'review') continue;
    const r = reviewWait(t, tasks, queue, inputs);
    if (!r) continue;
    reasons.push(r);
    byCard[t.id] = { kind: r.kind, line: waitReasonLine(r), ...(r.kind === 'stranded' ? { see: r.see } : {}) };
  }
  return { byCard, counts: waitReasonCounts(reasons) };
}

/** Short labels for the Review column header chips. */
export const WAIT_KIND_LABEL: Record<WaitKind, string> = {
  'merge-suite': 'suite', 'merge-review': 'review', reviewer: 'reviewer', 'boss-review': 'Boss', 'merge-approval': 'approval', stranded: 'stranded',
};
