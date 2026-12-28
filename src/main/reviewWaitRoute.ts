/** Card 858: no card waits on a bare Boss review. Every review wait names who acts next (review.by): a reviewer agent
 *  holding an open review card of the card, or 'lime' with an open ASK ME. A wait the harness could not settle goes to
 *  the next actor instead: the worker (with the reason), a reviewer, Lime, or the pool. With no live reviewer the card
 *  waits for one (review.stage 'no-reviewer'); Lime is never asked to find one. rerouteBareReviews runs at startup and
 *  after every router pass, so a wait that stops being valid (reviewer gone, review card closed, ask lost or answered,
 *  persisted legacy wait) is rerouted within one pass. */
import { hasOpenAsk } from '../shared/openAsk';
import { classifyAskAnswer } from '../shared/askAnswerClass';
import { liveMergeApproval } from '../shared/liveApproval';
import { ROUTE_PENDING } from '../shared/reviewWait';
import { isBacklogged } from '../shared/backlog';
import { isReviewerRole } from '../shared/reviewReport';
import { replayAuthor } from '../shared/settleHandoff';
import { branchInWorkerNamespace } from './doneCard';
import { poolWorkError } from '../shared/poolCard';
import { joinNote, planTaskMessage } from './taskPatch';
import { askCostKey, costKey, costLine, costMarker, withCost } from './askCost';
import { heldWork, type HeldBranch, type HiveTask, type ReviewWait } from './hiveTypes';
import type { HiveManager } from './hive';
import { dropSentBackWork } from './sentBackWork';

export type ReviewWaitCause = 'close-declined' | 'close-refused' | 'close-declined-late' | 'legacy-review' | 'approved-merge-failed' | 'infra-hold-cap'
  | 'net-higher-hold' | 'auto-merge-refused' | 'done-deferred' | 'ambiguous-approve' | 'approval-no-action' | 'done-auto-block' | 'tests-ready'
  | 'review-passed-lost' | 'lime-answered' | 'lime-ask-lost' | 'unrouted';
/** 'awaiting-reviewer': no reviewer is live, so the card waits for one. 'boss': no review, worker or pool could take it. */
export type ReviewRoute = 'worker' | 'reviewer' | 'awaiting-reviewer' | 'lime' | 'pool' | 'boss';
export type ReviewWaitEvent = 'reassigned' | 'review-card-closed' | 'lime-answered' | 'lime-ask-lost';

export { ROUTE_PENDING };

const WORKER_CAUSES = new Set<string>(['close-declined', 'close-refused', 'close-declined-late', 'review-passed-lost']);
const LIME_CAUSES = new Set<string>(['approved-merge-failed', 'infra-hold-cap', 'net-higher-hold', 'ambiguous-approve']);
const POOL_CAUSES = new Set<string>(['tests-ready']);
/** A lost Lime ask is asked again once; a second loss sends the card to its worker. */
const LIME_ASK_LIMIT = 2;
const ASK_REASON = 'Why it needs you:';
/** What the router's ask promises Lime a yes does; acceptMergesByAsk reads it back, so the promise and the merge stay one rule. */
const ACCEPT_MERGES = '(an accept merges through the gate)';
/** Asks written before card 663 start with the card id and this tag; they are still withdrawn. */
const LEGACY_ASK_TAG = 'review wait:';
/** How older builds began the reason of an ask that only said no reviewer was live; the sweep retires those asks. */
const NO_REVIEWER_REASON = 'no reviewer available';
const NO_REVIEWER_NOTE = 'Retired: Camp waits for a reviewer itself, so there is nothing to answer.';
/** A parked done (done-auto-block) or a tests handoff marks the card while its done still routes (merge evaluation,
 *  Camp suite, reviewer): that flow settles the wait. Only one still pending after this long is routed by the sweep. */
export const PENDING_GRACE_MS = 2 * 60 * 60 * 1000;
const IN_FLIGHT_CAUSES = new Set<string>(['done-auto-block', 'tests-ready']);

/** `bossKnows`: the caller mails the Boss about this card itself, so a missing reviewer adds no second mail. */
type Opts = { cause: ReviewWaitCause | string; reason?: string; head?: string; testsReadyOnly?: boolean; bossKnows?: boolean; work?: HeldBranch };

const notesText = (n: unknown): string => (Array.isArray(n) ? n.join('\n') : typeof n === 'string' ? n : '');
const closed = (c: HiveTask): boolean => c.status === 'done' || isBacklogged(c as never) || (c as { archived?: unknown }).archived === true;

function cardOf(hive: HiveManager, id: string): HiveTask | undefined {
  return hive.reviewLedger().find((t) => t?.id === id);
}

function routeFor(cause: string, opts: Opts): ReviewRoute {
  if (WORKER_CAUSES.has(cause)) return 'worker';
  if (LIME_CAUSES.has(cause)) return 'lime';
  if (POOL_CAUSES.has(cause)) return 'pool';
  if (cause === 'legacy-review' && opts.testsReadyOnly) return 'worker';
  return 'reviewer';
}

/** True when the card's review wait has an owner who will act: 'lime' with an open ask, or a live reviewer holding an
 *  open review card of it. The merge-review job stage needs only a live reviewer; the no-reviewer stage holds while no
 *  reviewer is live (a returning reviewer makes it invalid, so the sweep opens the review). */
export function validReviewWait(this: HiveManager, card: { id?: unknown; review?: unknown; humanQA?: unknown; project?: unknown } | null | undefined): boolean {
  const r = card?.review as Partial<ReviewWait> | undefined;
  if (r && typeof r === 'object' && r.by === ROUTE_PENDING && typeof r.cause === 'string' && IN_FLIGHT_CAUSES.has(r.cause)) {
    const at = Date.parse(String(r.requestedAt ?? ''));
    return Number.isFinite(at) && Date.now() - at < PENDING_GRACE_MS;
  }
  if (!r || typeof r !== 'object' || typeof r.by !== 'string' || !r.by || r.by === 'boss' || r.by === ROUTE_PENDING) return false;
  if (r.by === 'lime') return hasOpenAsk(card as { humanQA?: unknown });
  // An accept at this head (reviewPassed): the reviewer is done and the merge or the replayed done (resumeReviewWaits) owns the card.
  const passed = (card as { reviewPassed?: { head?: unknown } } | null | undefined)?.reviewPassed;
  if (r.head && passed && passed.head === r.head) return true;
  if (r.stage === 'no-reviewer') return !this.reviewerId(typeof card?.project === 'string' ? card.project : undefined);
  if (!this.reviewerLive(r.by)) return false;
  if (r.stage === 'merge-review') return true;
  return typeof card?.id === 'string' && this.openReviewCardsOf(card.id).some((rc) => rc.assignee === r.by);
}

/** The pool worker a pooled card's work belongs to: its author, else the sender of the done under review, else the live worker
 *  whose own namespace the card's branch is in (tepig/x -> Tepig). '' when none: a resend never goes to an arbitrary worker. */
export function resendOwner(hive: HiveManager, card: HiveTask): string {
  const known = replayAuthor(card as never);
  if (known) return known;
  const branch = typeof (card as { branch?: unknown }).branch === 'string' ? (card as { branch: string }).branch : '';
  if (!branch) return '';
  const agents = hive.registry().agents;
  return Object.keys(agents).find((id) => !agents[id].archived && !agents[id].isGod && !isReviewerRole(agents[id].role) && branchInWorkerNamespace(branch, id, agents[id].name)) ?? '';
}

/** The worker a card goes back to, or '' when it goes to the pool. Card 3523: a handed-off card has no assignee. It goes
 *  back to its author only when the pool could not claim it (a passed review or an approve action needs its branch holder). */
function ownWorker(hive: HiveManager, card: HiveTask): string {
  const held = typeof card.assignee === 'string' ? card.assignee : '';
  const id = held || (poolWorkError(card as never) ? resendOwner(hive, card) : '');
  const agent = id ? hive.registry().agents[id] : undefined;
  return !agent || agent.isGod || agent.archived || id === hive.bossId() || isReviewerRole(agent.role) ? '' : id;
}

/** Hands a card whose review the harness could not settle to the next actor; returns the route taken. */
export function routeReviewWait(this: HiveManager, cardId: string, opts: Opts): ReviewRoute | 'kept' | undefined {
  const card = cardOf(this, cardId);
  if (!card) return undefined;
  if (closed(card)) { this.clearReviewWait(cardId); return undefined; }
  let route = routeFor(opts.cause, opts);
  const worker = route === 'worker' ? ownWorker(this, card) : '';
  if (route === 'worker' && !worker) route = 'pool';
  const from = (card.review as { by?: unknown } | undefined)?.by;
  const reason = opts.reason?.trim() || defaultReason(opts.cause);
  let taken: ReviewRoute | 'kept' | undefined = route;
  if (route === 'worker') toWorker(this, card, worker, opts.cause, reason);
  else if (route === 'pool') toPool(this, card, reason);
  else if (route === 'lime') taken = toLime(this, card, reason, opts.head, opts.cause);
  else taken = toReviewer(this, card, reason, opts);
  this.appendLog({ kind: 'review-wait-routed', id: cardId, cause: opts.cause, route: taken ?? null, from: typeof from === 'string' ? from : null });
  return taken;
}

function defaultReason(cause: string): string {
  switch (cause) {
    case 'review-passed-lost': return 'your review passed but Camp restarted before your done was replayed: send done again';
    case 'tests-ready': return 'tests are ready; the implement step goes back to the pool';
    case 'approved-merge-failed': return 'the approved merge did not land';
    default: return `review wait (${cause}) routed`;
  }
}

function toWorker(hive: HiveManager, card: HiveTask, worker: string, cause: string, reason: string): void {
  const line = `harness: review wait (${cause}) back to you: ${reason}`;
  const repeat = notesText((card as { notes?: unknown }).notes).split('\n').includes(line);
  hive.patchTask(card.id, { status: 'todo', review: undefined, ...(card.assignee ? {} : { assignee: worker }), ...(repeat ? {} : { notes: joinNote((card as { notes?: unknown }).notes, line) }) } as Partial<Omit<HiveTask, 'id'>>);
  // A declined Boss close mails the worker nothing (card 1962): the todo card and its note reach the worker on its next start.
  if (repeat || cause.startsWith('close-')) return;
  hive.send({ to: worker, act: 'inform', cardId: card.id, subject: `${card.id}: back to you (${cause})`, body: `${card.id} is not waiting on a review any more: ${reason}. It is todo on your board; fix what the reason names and send your done again.` } as never, 'harness');
}

function toPool(hive: HiveManager, card: HiveTask, reason: string): void {
  // Card 3523: a handed-off card has no assignee; its author is the pool's claim hint (as cardMove does), never a hold.
  const author = resendOwner(hive, card);
  const hint = !card.assignee && !card.preferredAssignee && author && hive.knownPoolWorkers().has(author) ? { preferredAssignee: author } : {};
  // Card 887: an ownerless pool card with an author requeues whole (reviewPassed and review cleared), the way a declined one does.
  if (card.assignment === 'pool' && !card.assignee && author && hive.requeuePoolCard(card.id, `harness: back to the pool: ${reason}`, hint as Partial<HiveTask>)) return;
  hive.patchTask(card.id, { status: 'todo', assignee: undefined, review: undefined, reviewPassed: undefined, ...hint, notes: joinNote((card as { notes?: unknown }).notes, `harness: back to the pool: ${reason}`) } as unknown as Partial<Omit<HiveTask, 'id'>>);
}

/** Causes about a merge Lime already approved: the card no longer waits for that look. */
const AFTER_APPROVAL_CAUSES = new Set<string>(['approved-merge-failed', 'infra-hold-cap']);

function toLime(hive: HiveManager, card: HiveTask, reason: string, head?: string, cause = ''): ReviewRoute {
  const now = new Date().toISOString();
  const prev = card.review as Partial<ReviewWait> | undefined;
  const asks = (prev?.by === 'lime' && typeof prev.asks === 'number' ? prev.asks : 0) + 1;
  const at = head ?? prev?.head;
  const work = heldWork(prev, at);
  const keep = { ...(at ? { head: at } : {}), ...(work ? { work } : {}), ...(prev?.done ? { done: prev.done } : {}) };
  if (hasOpenAsk(card)) {
    hive.patchTask(card.id, { review: { by: 'lime', requestedAt: now, asks, ...keep }, notes: joinNote((card as { notes?: unknown }).notes, `harness: waits on Lime's answer: ${reason}`) } as Partial<Omit<HiveTask, 'id'>>);
    // Card 663: the open ask states the cost it was written with; a changed cost rewrites it (a Boss ask is left alone).
    hive.refreshReviewWaitAsk(card.id);
    return 'lime';
  }
  const who = card.assignee || resendOwner(hive, card) || '';
  // Card 596: a card held for Lime's look gets the merge ask under its media rules, never "send it to a reviewer?".
  if (card.approvalRequired === true && !AFTER_APPROVAL_CAUSES.has(cause)) {
    const routed = hive.routeBossHold(card.id, 'approval', { reason, source: hive.reviewMergeInfo(card) });
    const after = cardOf(hive, card.id);
    if (after && hasOpenAsk(after)) return 'lime';
    if (routed) return 'worker';
    const none = `${reason}; the harness found no branch to ask Lime about, so name it in your done`;
    if (!who) { toPool(hive, card, none); return 'pool'; }
    toWorker(hive, card, who, 'no-merge-source', none);
    return 'worker';
  }
  const title = typeof card.title === 'string' && card.title.trim() ? card.title.trim() : card.id;
  const cost = costLine(card.tokens);
  const q = `**${title}: send it to a reviewer?**\n\n${ASK_REASON} ${reason}.${cost ? `\n\n${cost}` : ''}\n\nYes sends it to a reviewer ${ACCEPT_MERGES}. No: send it back to ${who || 'the Boss'}.\n\n${costMarker(card.tokens)}`;
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: hive.reviewLedger(), now, body: { id: card.id, humanQAAppend: { q, answers: ['Yes', 'No'] } } });
  if (!p.ok || p.kind !== 'patch') {
    // Never rebuild the whole humanQA from this snapshot: it could overwrite a Boss ask appended since. The card goes back to its worker.
    hive.appendLog({ kind: 'review-ask-refused', id: card.id, reason: p.ok ? 'no patch' : p.reason });
    if (who) toWorker(hive, card, who, 'ask-refused', `the ask to Lime could not be written (${p.ok ? 'no patch' : p.reason})`);
    return who ? 'worker' : 'lime';
  }
  const askPatch = p.patch as Partial<HiveTask>;
  // An ambiguous answer to an approved-merge ask is asked again: a plain yes on the new ask still runs that merge.
  const action = card.approveAction ? { approveAction: { ...card.approveAction, q, infraHold: card.approveAction.infraHold } } : {};
  hive.patchTask(card.id, { ...askPatch, ...action, review: { by: 'lime', requestedAt: now, asks, ...keep } } as Partial<Omit<HiveTask, 'id'>>);
  return 'lime';
}

function toReviewer(hive: HiveManager, card: HiveTask, reason: string, opts: Pick<Opts, 'head' | 'bossKnows' | 'work'>): ReviewRoute | 'kept' | undefined {
  const prev = card.review as Partial<ReviewWait> | undefined;
  // The caller's held work wins: without it a reopened card is read from its old branch, which may already be merged.
  const h = opts.head ?? prev?.head;
  const passed = opts.work ?? heldWork(prev, h) ?? (card.reviewPassed as HeldBranch | undefined);
  // A sent-back head waits on its worker: neither a reviewer nor Lime is asked about it.
  if (dropSentBackWork(hive, 'review-open', { cardId: card.id, head: h, dir: passed?.worktree ?? passed?.repo })) return 'kept';
  const id = hive.openReviewCard(card.id, { ...(h ? { head: h } : {}), ...(passed?.repo ? { repo: passed.repo, branch: passed.branch, worktree: passed.worktree, target: passed.target } : {}), note: `Routed to review: ${reason}`, ...(opts.bossKnows ? { bossKnows: true } : {}) });
  return settleOpenedReview(hive, card.id, id, reason, h);
}

/** Where a card stands after openReviewCard (`id` is what it returned): with a reviewer, waiting for one, or, when no
 *  review may open on it (tests step, sent-back head, review loop), back with its worker, the pool or the Boss. */
function settleOpenedReview(hive: HiveManager, cardId: string, id: string | undefined, reason: string, head?: string): ReviewRoute | undefined {
  const card = cardOf(hive, cardId);
  if (!card || closed(card)) return undefined;
  const valid = hive.validReviewWait(card);
  if (id && valid) return 'reviewer';
  if (valid && card.review?.stage === 'no-reviewer') return 'awaiting-reviewer';
  // Someone else's ask is open: the card waits on that answer, and toLime writes no ask of its own.
  if (hasOpenAsk(card)) { toLime(hive, card, reason, head); return 'lime'; }
  const at = head ?? hive.reviewMergeInfo(card, card.review?.done).head ?? '';
  // openReviewCard already mailed the Boss about a loop, and another done would only run into it again.
  if ((card.bossExceptions ?? []).some((e) => e.key === `review_loop:${cardId}:${at}`)) { toBoss(hive, cardId, `review loop stopped: ${reason}`); return 'boss'; }
  const back = `no review could open on it (${reason}); finish the card's current step and send your done again`;
  const worker = ownWorker(hive, card);
  if (worker) { toWorker(hive, card, worker, 'review-not-opened', back); return 'worker'; }
  toPool(hive, card, back);
  const after = cardOf(hive, cardId);
  if (!after?.review) return 'pool';
  // The pool refused the card and it names no worker.
  toBoss(hive, cardId, `no review could open on it, and it has no worker to go back to (${reason})`);
  return 'boss';
}

function toBoss(hive: HiveManager, cardId: string, reason: string): void {
  hive.patchTask(cardId, { review: undefined, bossTriage: { at: new Date().toISOString(), reason } });
}

/** Re-checks a card's review wait after something it depends on changed; reroutes it when it no longer holds. */
export function revalidateReviewWait(this: HiveManager, cardId: string, event: ReviewWaitEvent): ReviewRoute | 'kept' | undefined {
  const card = cardOf(this, cardId);
  if (!card || !card.review) return undefined;
  if (closed(card)) { this.clearReviewWait(cardId); return undefined; }
  const r = card.review as Partial<ReviewWait>;
  if (r.by === 'lime') {
    if (hasOpenAsk(card)) { this.refreshReviewWaitAsk(cardId); return 'kept'; }
    const answered = lastAnswer(card, r.requestedAt);
    // Card 663: a yes to an ask written at another cost approves nothing; the ask is written again at the current cost.
    const key = askCostKey(lastAnswerEntry(card, r.requestedAt)?.q);
    if (answered !== undefined && key !== undefined && key !== costKey(card.tokens)) {
      toLime(this, card, 'the cost changed after the earlier ask', r.head);
      this.appendLog({ kind: 'review-wait-revalidated', id: cardId, event, from: 'lime', to: 'lime' });
      return 'lime';
    }
    let to: ReviewRoute | 'kept' | undefined;
    if (answered !== undefined) {
      to = /^\s*(yes|y|ok|okay|approve[ds]?|go|merge|ship)\b/i.test(answered)
        ? this.routeReviewWait(cardId, { cause: 'lime-answered', reason: `Lime said: ${answered.slice(0, 200)}` })
        : this.routeReviewWait(cardId, { cause: 'close-declined', reason: `Lime answered: ${answered.slice(0, 200)}` });
    } else if ((typeof r.asks === 'number' ? r.asks : 1) < LIME_ASK_LIMIT) {
      toLime(this, card, `asked again, the earlier ask was closed without an answer`, r.head);
      to = 'lime';
    } else {
      to = this.routeReviewWait(cardId, { cause: 'close-declined', reason: 'the Lime ask was closed twice without an answer' });
    }
    this.appendLog({ kind: 'review-wait-revalidated', id: cardId, event, from: 'lime', to: to ?? null });
    return to;
  }
  if (this.validReviewWait(card)) return 'kept';
  const from = typeof r.by === 'string' ? r.by : null;
  const open = this.openReviewCardsOf(cardId);
  const live = open.find((rc) => typeof rc.assignee === 'string' && this.reviewerLive(rc.assignee));
  let to: ReviewRoute | 'kept' | undefined;
  if (live) {
    this.patchTask(cardId, { review: { ...(r as ReviewWait), by: live.assignee as string, stage: 'reviewer', reviewCard: live.id } });
    to = 'reviewer';
  } else if (open.length) {
    // A review card on a gone reviewer: a newer done re-points or supersedes it (openReviewCard, card 1452). Within the
    // grace window the wait is left for that; after it, the sweep runs the same re-point at the stored head and done.
    // A card that waited for a reviewer ('no-reviewer') goes to the one that returned at once.
    const at = Date.parse(String(r.requestedAt ?? ''));
    if (r.stage !== 'no-reviewer' && this.reviewerId(card.project) && Number.isFinite(at) && Date.now() - at < PENDING_GRACE_MS) return 'kept';
    const id = this.openReviewCard(cardId, { ...(r.head ? { head: r.head } : {}), ...(r.done ? { done: r.done } : {}) } as Parameters<HiveManager['openReviewCard']>[1]);
    to = settleOpenedReview(this, cardId, id, 'its reviewer is gone', r.head);
  } else if (this.settleDeadReview(cardId, 'revalidate') !== 'none') {
    const after = cardOf(this, cardId);
    to = after && this.validReviewWait(after) ? 'reviewer' : undefined;
  } else {
    to = this.routeReviewWait(cardId, { cause: 'auto-merge-refused', reason: r.stage === 'no-reviewer' ? 'a reviewer is available again' : `the review card closed without a verdict (${event})`, ...(r.head ? { head: r.head } : {}) });
  }
  this.appendLog({ kind: 'review-wait-revalidated', id: cardId, event, from, to: to ?? null });
  return to;
}

function lastAnswerEntry(card: HiveTask, since?: string): { q?: string; a?: string } | undefined {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const s = since ? Date.parse(since) : NaN;
  for (let i = qa.length - 1; i >= 0; i--) {
    const e = qa[i];
    if (!e || typeof e.a !== 'string' || !e.a.trim() || e.dismissedAt) continue;
    if (Number.isFinite(s) && e.answeredAt && Date.parse(e.answeredAt) < s) return undefined;
    return e;
  }
  return undefined;
}

/** Card 658: Lime's yes on this router's ask, whose text says an accept merges. Undefined when his latest answer is to
 *  another ask or is not a yes, an ask is open, the cost moved since, or a hold is undated or newer than the answer. */
export function acceptMergesByAsk(card: HiveTask): { q: string; a: string } | undefined {
  if (hasOpenAsk(card)) return undefined;
  const e = lastAnswerEntry(card) as { q?: string; a?: string; answeredAt?: string; approves?: unknown } | undefined;
  if (typeof e?.q !== 'string' || typeof e.a !== 'string' || !e.q.includes(ACCEPT_MERGES)) return undefined;
  if (askCostKey(e.q) !== costKey(card.tokens) || classifyAskAnswer(e, e.a) !== 'approve') return undefined;
  if ((card.approvalRequired === true || card.approvalHeldAt) && !(Date.parse(card.approvalHeldAt ?? '') <= Date.parse(e.answeredAt ?? ''))) return undefined;
  return { q: e.q, a: e.a };
}

function lastAnswer(card: HiveTask, since?: string): string | undefined {
  return lastAnswerEntry(card, since)?.a;
}

/** The source card closed, failed, archived or was backlogged: its review wait goes, its open review cards close
 *  (no mail to the reviewer) and the ask this router opened is withdrawn. */
export function clearReviewWait(this: HiveManager, cardId: string): void {
  const card = cardOf(this, cardId);
  if (!card) return;
  for (const rc of this.openReviewCardsOf(cardId)) this.patchTask(rc.id, { status: 'done', merge: false, result: `source closed: ${cardId} closed while this review was open` });
  withdrawAsks(this, card, true);
  this.appendLog({ kind: 'review-wait-cleared', id: cardId });
}

/** An open ask this router wrote on the card whose reason starts with `reason` (any reason when it is ''). */
function openRouterAsk(cardId: string, e: { q?: unknown; a?: unknown; dismissedAt?: unknown } | null | undefined, reason = ''): boolean {
  if (!e || e.a || e.dismissedAt || typeof e.q !== 'string') return false;
  const lead = reason ? ` ${reason}` : '';
  return e.q.startsWith(`${cardId} ${LEGACY_ASK_TAG}${lead}`) || (askCostKey(e.q) !== undefined && e.q.includes(`${ASK_REASON}${lead}`));
}

/** Retires the open asks that only told Lime no reviewer was live. True when that ask was all the card waited on, so it
 *  now needs a route: its wait is left ROUTE_PENDING, never by 'lime', which the sweep would ask again as a lost ask. */
function retireNoReviewerAsks(hive: HiveManager, card: HiveTask): boolean {
  const stale = (e: Parameters<typeof openRouterAsk>[1]): boolean => openRouterAsk(card.id, e, NO_REVIEWER_REASON);
  const now = new Date().toISOString();
  // supersededBy marks a harness retirement: without it patchTask mails the Boss that Lime dismissed the ask.
  const humanQA = (card.humanQA ?? []).map((e) => (stale(e) ? { ...e, dismissedAt: now, supersededBy: now, note: NO_REVIEWER_NOTE } : e));
  const r = card.review as Partial<ReviewWait> | undefined;
  const route = !hasOpenAsk({ humanQA }) && (r ? r.by === 'lime' : card.status === 'blocked');
  // approveAction is left out: its question was the ask retired here, so it must not send the card to Lime again.
  const { cause, reason } = route ? sweepCause(hive, { ...card, approveAction: undefined }) : { cause: '', reason: undefined };
  const review = { ...(r ?? {}), requestedAt: r?.requestedAt ?? now, by: ROUTE_PENDING, cause, ...(reason ? { reason } : {}), asks: undefined };
  if (!hive.patchTask(card.id, { humanQA, ...(route ? { review } : {}) } as Partial<Omit<HiveTask, 'id'>>)) return false;
  hive.appendLog({ kind: 'review-ask-retired', id: card.id, routed: route });
  return route;
}

/** Dismisses the router's own open review-wait asks on a card; clears its review too when `all`, else only a Lime wait. */
function withdrawAsks(hive: HiveManager, card: HiveTask, all: boolean): void {
  const tagged = (e: Parameters<typeof openRouterAsk>[1]): boolean => openRouterAsk(card.id, e);
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const now = new Date().toISOString();
  const patch: Partial<HiveTask> = {};
  if (card.review && (all || card.review.by === 'lime')) patch.review = undefined;
  if (qa.some(tagged)) patch.humanQA = qa.map((e) => (tagged(e) ? { ...e, dismissedAt: now } : e));
  if (Object.keys(patch).length) hive.patchTask(card.id, patch as Partial<Omit<HiveTask, 'id'>>);
}

/** The Boss passed the review itself (reviewPassed): a Lime ask the router opened for this wait is moot, so it is withdrawn. */
export function withdrawReviewWaitAsk(this: HiveManager, cardId: string): void {
  const card = cardOf(this, cardId);
  if (card) withdrawAsks(this, card, false);
}

/** The cause a persisted wait with no route gets: its own pending cause, an approve action (Lime), a passed review
 *  whose held done was lost (worker), a tests-ready handoff at the review head (pool), else a reviewer. */
function sweepCause(hive: HiveManager, card: HiveTask): Opts {
  const r = (card.review ?? {}) as Partial<ReviewWait> & { cause?: string };
  if (r.by === ROUTE_PENDING && typeof r.cause === 'string') return { cause: r.cause, ...(r.reason ? { reason: r.reason } : {}), ...(r.head ? { head: r.head } : {}), ...(r.testsReadyOnly ? { testsReadyOnly: true } : {}) };
  if (card.reviewPassed && !hive.reviewHeldDones.has(card.id)) return { cause: 'review-passed-lost', reason: 'send done again: your review passed but the held done was lost on a Camp restart' };
  if (card.approveAction && r.stage !== 'no-reviewer') return { cause: 'approved-merge-failed', reason: 'an approved merge is waiting on your yes' };
  const tr = card.testsReady as { head?: string; then?: string } | undefined;
  if (tr && tr.then === 'handoff' && (!r.head || r.head === tr.head)) return { cause: 'tests-ready' };
  return { cause: 'unrouted', reason: 'a review wait with no reviewer was rerouted' };
}

/** Reroutes every card whose review wait does not hold (no by, 'boss', a dead or unknown agent, no open review card,
 *  a lost or answered Lime ask, a pending planner route), and retires the open asks that only said no reviewer was live.
 *  Idempotent: each route leaves a valid wait or none. */
export function rerouteBareReviews(this: HiveManager): { count: number; routed: Array<{ id: string; route: string }> } {
  const routed: Array<{ id: string; route: string }> = [];
  const ledger = this.reviewLedger();
  for (const c of ledger) {
    if (!c || typeof c !== 'object' || (c as { kind?: unknown }).kind === 'review' || c.verifying) continue;
    const asked = c.status !== 'done' && Array.isArray(c.humanQA) && c.humanQA.some((e) => openRouterAsk(c.id, e, NO_REVIEWER_REASON));
    if (!asked && (!c.review || this.validReviewWait(c))) continue;
    const live = cardOf(this, c.id);
    const retired = asked && !!live && retireNoReviewerAsks(this, live);
    const card = asked ? cardOf(this, c.id) : live;
    if (!card || !card.review || (asked && !retired && this.validReviewWait(card))) continue;
    let route: string | undefined;
    if (closed(card)) { this.clearReviewWait(card.id); route = 'cleared'; }
    else {
      const r = card.review as Partial<ReviewWait>;
      const known = typeof r.by === 'string' && r.by !== 'boss' && r.by !== ROUTE_PENDING && (r.by === 'lime' || isReviewerRole(this.registry().agents[r.by]?.role));
      if (known && !(card.reviewPassed && !this.reviewHeldDones.has(card.id))) {
        const ev: ReviewWaitEvent = r.by === 'lime' ? (lastAnswer(card, r.requestedAt) !== undefined ? 'lime-answered' : 'lime-ask-lost') : 'review-card-closed';
        const to = this.revalidateReviewWait(card.id, ev);
        route = to === 'kept' ? undefined : to;
      } else {
        // Card 658: a merge Lime approved is the harness's to land (resumeApprovedMerges), never the worker's or a second ask.
        if (liveMergeApproval(card) !== undefined) continue;
        route = this.routeReviewWait(card.id, sweepCause(this, card));
      }
    }
    if (retired) {
      // The open ask is what held the stored status at blocked (sweepOpenAskCards).
      const after = cardOf(this, card.id);
      if (after?.status === 'blocked' && !hasOpenAsk(after)) this.patchTask(card.id, { status: 'todo' });
    }
    if (!route) continue;
    routed.push({ id: card.id, route });
    const was = c.review as { by?: unknown; cause?: unknown } | undefined;
    this.appendLog({ kind: 'bare-review-rerouted', id: card.id, from: typeof was?.by === 'string' ? was.by : null, route, cause: was?.cause ?? null });
  }
  return { count: routed.length, routed };
}

/** Card 663: rewrites the one open harness ask when the card's Token cost moved since it was written. Reads the live
 *  ledger and writes in one patch (old ask dismissed, new ask appended), so a Boss ask, an answer or a closed card seen
 *  now is never overwritten. A Boss ask (no costKey) is never dismissed. */
export function refreshReviewWaitAsk(this: HiveManager, cardId: string): { wrote: boolean; reason?: string } {
  const card = cardOf(this, cardId);
  if (!card || closed(card) || (card as { supersededBy?: unknown }).supersededBy) return { wrote: false, reason: 'card closed or superseded' };
  const r = card.review as Partial<ReviewWait> | undefined;
  if (r?.by !== 'lime' && !card.approveAction) return { wrote: false, reason: 'card is not waiting on Lime' };
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const open = qa.filter((e) => e && !e.answeredAt && !e.dismissedAt && !(typeof e.a === 'string' && e.a.trim()));
  if (open.length !== 1) return { wrote: false, reason: open.length ? 'several open asks' : 'no open ask' };
  const ask = open[0];
  const key = askCostKey(ask.q);
  if (key === undefined) return { wrote: false, reason: 'the open ask is not a harness ask' };
  if (key === costKey(card.tokens)) return { wrote: false, reason: 'cost unchanged' };
  const now = new Date().toISOString();
  const q = withCost(String(ask.q), card.tokens);
  const { a: _a, answeredAt: _aa, dismissedAt: _d, ...rest } = ask as unknown as Record<string, unknown>;
  const humanQA = qa.map((e) => (e === ask ? { ...e, dismissedAt: now } : e)).concat([{ ...rest, q, askedAt: now } as never]);
  const approve = card.approveAction && card.approveAction.q === ask.q ? { approveAction: { ...card.approveAction, q, infraHold: card.approveAction.infraHold } } : {};
  const wrote = this.patchTask(cardId, { humanQA, ...approve } as Partial<Omit<HiveTask, 'id'>>);
  if (wrote) this.appendLog({ kind: 'review-ask-refreshed', id: cardId });
  return wrote ? { wrote } : { wrote, reason: 'the patch was refused' };
}
