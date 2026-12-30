import { isBacklogged } from './backlog';
import { classifyBossHold } from './bossHold';
import { doneAwaitsBoss, poolWorkError, reservedFor, type PoolCard } from './poolCard';

/** Card 3390: when the card's done went to the Boss and who handed it off. by is null when the card was reassigned
 *  after the hand-off (or in the same write), so no agent's run binds it. */
export interface HandedOff {
  at: string;
  by: string | null;
}

type Card = {
  status?: unknown; assignee?: unknown; handedOff?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; testsReady?: unknown;
  approvalHandoff?: unknown; approvalRequired?: unknown; bossTriage?: unknown; humanQA?: unknown; sendBackHistory?: unknown;
  workerWait?: unknown; assignment?: unknown; preferredAssignee?: unknown; releasedBy?: unknown; claimId?: unknown; claimedAt?: unknown; claimStartedAt?: unknown;
};

/** Names a wording hold in bossTriage.reason. It lives here, not in playerTextGate: taskPatch reads it, and an import
 *  from there closes a cycle through hiveDocs back to harnessFfMerge. */
export const PLAYER_TEXT_HOLD_SUBJECT = 'wording the card did not ask for';

/** The pool claim fields a hand-off releases (rule e). */
export const CLAIM_FIELDS = ['claimId', 'claimedAt', 'claimStartedAt'] as const;

/** Card 3390: the card's done is with the Boss: doneAwaitsBoss, except a merge ask held for a rebase
 *  (approveAction.pendingRebase), which is the worker's own rebase work and runs as doing. A testsReady is read through
 *  the review it brings: a then:handoff testsReady sets review {head} in the same patch (taskPatch withAppends), and a
 *  then:implement one is the same worker's next step, live work that stays doing until its done adds a review. */
export function handedOffWait(card: { kind?: unknown; assignee?: unknown; heldAsk?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; askHold?: unknown; bossTriage?: unknown }): boolean {
  // Card 919: a review card is the wait itself; one that waited on review would wait on itself and never wake its reviewer.
  if (card.kind === 'review') return false;
  if (card.review || card.verifying) return true;
  // A done held for approval stays handed off once the Boss has it. A card still doing is its worker's live work.
  const hold = card as { status?: unknown; approvalHandoff?: { source?: unknown }; bossTriage?: unknown };
  if (hold.status === 'todo' && hold.approvalHandoff?.source && hold.bossTriage) return true;
  const ask = card.approveAction as { pendingRebase?: unknown } | undefined;
  return doneAwaitsBoss(card) && !ask?.pendingRebase;
}

/** The card's worker has it: doing, or a todo card with an assignee, that waits on no review, ask or Boss hold. */
export function workerHasCard(card: { status?: unknown; assignee?: unknown; bossTriage?: unknown; humanQA?: unknown; review?: unknown }): boolean {
  if (card.review) return false;
  const asks = (card.humanQA ?? []) as { a?: unknown; dismissedAt?: unknown }[];
  if (asks.some((e) => !e.a && !e.dismissedAt)) return false;
  return card.status === 'doing' || (card.status === 'todo' && !!card.assignee && !card.bossTriage);
}

function sendBackCount(c: Card): number {
  return Array.isArray(c.sendBackHistory) ? c.sendBackHistory.length : 0;
}

/** Whether this write ends the card's approval hand-off, so only a new done starts another: its worker took it back, it
 *  was sent back, given to a new owner, backlogged or closed. Checked on every ledger write, since a send-back to the pool
 *  skips patchTask. A hand-off this same write recorded is not ended by it. */
function endsHandoff(before: Card | undefined, out: Card): boolean {
  if (!before || JSON.stringify(before.approvalHandoff) !== JSON.stringify(out.approvalHandoff)) return false;
  // Taking a card back is a change: a hold deferred on a card its worker never let go of stays.
  if ((out.approvalHandoff as { source?: unknown }).source && workerHasCard(out) && !workerHasCard(before)) return true;
  const owner = cardOwner(before);
  return sendBackCount(out) > sendBackCount(before)
    || (!!owner && !!assigneeOf(out) && assigneeOf(out) !== owner)
    || (isBacklogged(out as never) && !isBacklogged(before as never))
    || (out.status === 'done' && before.status !== 'done');
}

/** Whether this write takes the approval requirement off a card whose hand-off is recorded. The record stays, since the
 *  card can still wait on the Boss; the mark keeps a later cost change or a finished review from mailing the hold again. */
function releasesHandoff(before: Card | undefined, out: Card): boolean {
  if (!before || JSON.stringify(before.approvalHandoff) !== JSON.stringify(out.approvalHandoff)) return false;
  return (before.approvalRequired === true && out.approvalRequired !== true) || (out.approvalRequired === false && before.approvalRequired !== false);
}

function reviewRound(card: Card | undefined): number {
  const r = card?.review as { round?: unknown } | undefined;
  return r && typeof r.round === 'number' ? r.round : 0;
}

function handoffHead(card: Card | undefined): string | null {
  const tr = card?.testsReady as { head?: unknown; then?: unknown } | undefined;
  return tr && tr.then === 'handoff' && typeof tr.head === 'string' ? tr.head : null;
}

/** Card 3390 (A2): a run of an agent with no doing card binds the card it handed off inside the run, the latest when
 *  several; a hand-off before the run starts, or one whose by is null (reassigned), binds nothing. */
export function handedOffInRun<T extends Card>(cards: readonly T[], run: { agentId: string; start: string; end: string }): T | undefined {
  const start = Date.parse(run.start);
  const end = Date.parse(run.end);
  let best: { card: T; at: number } | undefined;
  for (const c of cards) {
    const h = c?.handedOff as HandedOff | undefined;
    if (!h || h.by !== run.agentId || c.status === 'done') continue;
    const at = Date.parse(h.at);
    if (!(at >= start && at <= end)) continue;
    if (!best || at > best.at) best = { card: c, at };
  }
  return best?.card;
}

function assigneeOf(card: Card | undefined): string | null {
  return typeof card?.assignee === 'string' && card.assignee ? card.assignee : null;
}

/** Card 3523: the worker rule e released the card from, kept after its wait ended, for the next hand-off's stamp.
 *  preferredAssignee is only a hint (a Boss or a router may set it on a never-worked card), so it never names an author. */
function releasedByOf(card: Card | undefined): string | null {
  const by = card?.releasedBy;
  return typeof by === 'string' && by ? by : null;
}

/** Card 3523: the worker a card belongs to for a send-back: its assignee, or once a hand-off released the assignee, the
 *  author stamped on handedOff.by. '' when neither. */
export function cardOwner(card: Card | undefined, mapId: (id: string) => string = (id) => id): string {
  const by = (card?.handedOff as HandedOff | undefined)?.by;
  return assigneeOf(card) ?? (typeof by === 'string' && by ? mapId(by) : '');
}

/** Card 3523: the worker a released card's work belongs to, for closing it: its owner, else the worker rule e released
 *  it from. Never the preferredAssignee hint: a never-worked pool card with a hint has no author. */
export function cardAuthor(card: Card | undefined): string {
  return cardOwner(card) || (releasedByOf(card) ?? '');
}

/** The worker an accepted done is replayed from: the card's author, else the sender of the done under review. A card
 *  can lose every other trace of its author (a pool release before the hand-off stamp nulled by), and the replay must
 *  still go out under a worker the router binds it to. '' when none. */
export function replayAuthor(card: Card | undefined): string {
  const from = (card?.review as { done?: { from?: unknown } } | undefined)?.done?.from;
  return cardAuthor(card) || (typeof from === 'string' ? from : '');
}

/** A released card a later write routed away from its parker: a hint for someone else, or no longer the pool's. */
function routedElsewhere(card: Card, parker: string): boolean {
  return card.assignment !== 'pool' || (!!card.preferredAssignee && card.preferredAssignee !== parker);
}

/** The worker to give a card back to once its park has ended: the one rule e released it from. '' while the card is
 *  done, still waits, somebody holds it, or it was routed elsewhere. */
export function answeredParker(card: Card): string {
  if (card.status === 'done' || card.workerWait || card.handedOff || handedOffWait(card) || assigneeOf(card)) return '';
  const parker = releasedByOf(card) ?? '';
  return routedElsewhere(card, parker) ? '' : parker;
}

/** A card this worker parked and nobody holds, still parked or held for it since the park ended: its patch takes it back. */
export function ownParkedCard(card: Card, agentId: string, now: number): boolean {
  if (card.status === 'done' || card.handedOff || handedOffWait(card) || assigneeOf(card) || releasedByOf(card) !== agentId || routedElsewhere(card, agentId)) return false;
  return !!card.workerWait || reservedFor(card, now) === agentId;
}

/** Card 3523: whether the pool could claim this card once rule e releases it (a project, generic steps, no netAllow).
 *  The merge ask and passed review a waiting card carries do not count. */
export function poolReleasable(card: Card): boolean {
  return !poolWorkError({ ...card, approveAction: undefined, reviewPassed: undefined } as unknown as PoolCard);
}

/** The claimIds two or more open cards hold: a small batch's one claim (hiveReview smallBatchOf, card 2195). */
export function sharedClaimIds(cards: readonly unknown[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const c of cards as Array<Card | null>) {
    const id = c?.claimId;
    if (!c || c.status === 'done' || typeof id !== 'string' || !id) continue;
    if (seen.has(id)) shared.add(id);
    seen.add(id);
  }
  return shared;
}

/** Card 3390: raw status doing means an agent works the card now, so a card whose done waits on the Boss
 *  (doneAwaitsBoss) is never stored doing. Run on every card a write changes; `before` is its stored copy (undefined
 *  for a new card). Rules, in order: b clears handedOff off a closed or no-longer-waiting card; a flips doing to todo;
 *  a2 stamps an open waiting card that has no stamp; c re-stamps when the hand-off restarts from the worker (a new
 *  review round or a new then:handoff testsReady head); d nulls by when the assignee changed. Returns the settled card
 *  and whether rule a flipped it. Rule e then releases the pool claim of a card that left doing, waits on the Boss or
 *  is parked. Invariants afterwards: an open card has handedOff iff it is doneAwaitsBoss, and no open card that is not
 *  doing holds a claim of its own while it waits. */
export function settleHandoff<T extends Card>(before: Card | undefined, card: T, now: string, opts: { sharedClaim?: boolean } = {}): { card: T; flipped: boolean; released: boolean } {
  const out: Card = { ...card } as Card;
  // Read before rule a, so a park that flips doing to todo in this write counts as its worker's.
  const held = out.approvalHandoff as { source?: unknown; cycle: number } | undefined;
  if (held && endsHandoff(before, out)) {
    out.approvalHandoff = { cycle: held.cycle + 1 };
    if (out.bossTriage && (held.source || classifyBossHold(out as never) === 'approval')) delete out.bossTriage;
  } else if (held?.source && releasesHandoff(before, out)) {
    out.approvalHandoff = { ...held, released: true };
  } else if (!held && before && sendBackCount(out) > sendBackCount(before)) {
    // The count starts on a card never handed off too: the held-work mail id reads it.
    out.approvalHandoff = { cycle: 1 };
  }
  const waits = handedOffWait(out);
  let flipped = false;
  // 3523: a released card that closes keeps its author as assignee, so done cards stay attributed.
  if (out.status === 'done' && !assigneeOf(out)) {
    const author = cardAuthor(out) || cardOwner(before);
    if (author) out.assignee = author;
  }
  // b (3523: a released card whose wait ends keeps its author as the pool's hint)
  const stampBy = (out.handedOff as HandedOff | undefined)?.by;
  if (out.status !== 'done' && !waits && !assigneeOf(out) && typeof stampBy === 'string' && stampBy && !out.preferredAssignee) out.preferredAssignee = stampBy;
  if (out.status === 'done' || !waits) delete out.handedOff;
  // a
  if (out.status === 'doing' && waits) {
    out.status = 'todo';
    flipped = true;
  }
  if (out.status !== 'done' && waits) {
    const stamp = out.handedOff as HandedOff | undefined;
    if (!stamp) {
      // a2 (card 3523: the author is the assignee before the write when this write already cleared it)
      out.handedOff = { at: now, by: assigneeOf(out) ?? assigneeOf(before) ?? releasedByOf(out) };
    } else {
      // c
      const head = handoffHead(out);
      const restarted = !before || !handedOffWait(before) || reviewRound(out) > reviewRound(before) ||
        (head !== null && head !== handoffHead(before));
      if (restarted) out.handedOff = { at: now, by: assigneeOf(out) ?? assigneeOf(before) ?? stamp.by ?? releasedByOf(out) };
    }
    // d (card 3523): only a different agent taking the card nulls by; the hand-off's own release keeps the author.
    const taker = assigneeOf(out);
    const by = (out.handedOff as HandedOff).by;
    if (before && taker && taker !== assigneeOf(before) && taker !== by) out.handedOff = { ...(out.handedOff as HandedOff), by: null };
  }
  // e: a hand-off releases the pool claim in the same write. The card left doing here (rule a, a park, a shelve, a
  // send-back to todo, closing time), or it waits on the Boss or a park, so no session holds it. A claimId another open
  // card shares is a small batch's (smallBatchOf groups by it), so it stays until the batch is triaged.
  let released = false;
  const leftDoing = before?.status === 'doing' && out.status !== 'doing';
  if (out.status !== 'done' && !opts.sharedClaim && (leftDoing || waits || !!out.workerWait)) {
    for (const f of CLAIM_FIELDS) {
      if (out[f] === undefined) continue;
      delete out[f];
      released = true;
    }
  }
  // Card 3523 (Lime 12-09): a worker does not keep a card it handed off. A card that waits on the Boss or is parked
  // drops its assignee in the same write and is a pool card; whatever comes next is the pool's to give out.
  // A card the pool could never claim (no project, a step kind that needs a chosen worker, a network allow list) stays
  // with its worker: released, nobody would pick it up. The merge ask and passed review a waiting card carries do not count.
  if (out.status !== 'done' && !opts.sharedClaim && poolReleasable(out) && (waits || !!out.workerWait) && assigneeOf(out)) {
    out.releasedBy = assigneeOf(out);
    // A hint from before the park is spent; one this write or a later one sets is routing.
    if (out.workerWait && out.preferredAssignee === before?.preferredAssignee) {
      delete out.preferredAssignee;
      delete (out as { preferredUntil?: unknown }).preferredUntil;
    }
    out.assignee = '';
    out.assignment = 'pool';
    released = true;
    // A parked card whose worker is released has no session either, so it leaves doing too.
    if (out.status === 'doing') {
      out.status = 'todo';
      flipped = true;
    }
  }
  return { card: out as T, flipped, released };
}

type ReaderCard = { status?: unknown; handedOff?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; workerWait?: unknown };

/** Card 3390 readers: the card is handed off (stamped, waiting on the Boss, or parked by its worker), so it holds no
 *  worker whatever its stored status. writeTasks stores these as todo, but a ledger read before the startup migration,
 *  or written outside writeTasks, can still say doing. */
export function handedOffCard(card: ReaderCard): boolean {
  return !!card.handedOff || handedOffWait(card) || !!card.workerWait;
}

/** Card 3390 readers: the one test of a card that keeps its worker busy: doing and not handed off. */
export function holdsWorker(card: ReaderCard): boolean {
  return card.status === 'doing' && !handedOffCard(card);
}

/** Card 3390 readers: the agent's cards that keep it busy (holdsWorker, not backlogged). agentAtRest and closing
 *  time's doingCards read this. */
export function heldCards<T extends ReaderCard & { assignee?: unknown; backloggedAt?: unknown }>(agentId: string, tasks: readonly T[]): T[] {
  return tasks.filter((t) => !!t && t.assignee === agentId && holdsWorker(t) && !isBacklogged(t));
}

/** Card 3390 readers: each worker's pool claim the beat shows (a claimed todo pool card), skipping a handed-off card
 *  that kept a small batch's shared claimId. */
export function poolClaimsOf<T extends ReaderCard & { id?: unknown; assignee?: unknown; assignment?: unknown; claimId?: unknown }>(tasks: readonly T[]): Map<string, string> {
  return new Map(tasks
    .filter((card) => !!card && card.assignment === 'pool' && card.status === 'todo' && !!card.claimId && typeof card.assignee === 'string' && card.assignee !== '' && typeof card.id === 'string' && !handedOffCard(card))
    .map((card) => [card.assignee as string, card.id as string]));
}
