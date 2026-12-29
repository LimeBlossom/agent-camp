import { isBacklogged } from './backlog';
import { cardHold } from './owedQuestion';
import { doneAwaitsBoss } from './poolCard';
import { getUnmetDependencies, type TaskLike } from './taskDeps';

type Raw = Record<string, unknown>;

const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
const hasDependsOn = (card: Raw): boolean => Array.isArray(card.dependsOn) && card.dependsOn.length > 0;

export type WaitingOnEntry =
  | { kind: 'card'; id: string }
  | { kind: 'restart'; why?: string }
  | { kind: 'date'; until: string }
  | { kind: 'engine'; engine: WaitEngine }
  | { kind: 'lime'; askedAt: string }
  | { kind: 'review'; reviewer: string; head?: string; reviewCard?: string; requestedAt: string }
  | { kind: 'verifying'; branch: string; since: string }
  /** Card 734: an accepted merge waits for these files' uncommitted edits in the main tree to go; Camp lands it then. */
  | { kind: 'merge'; files: string[]; since: string }
  | { kind: 'resource'; name: string }
  | { kind: 'backlog'; at: string }
  | { kind: 'closing-time'; at: string }
  | { kind: 'boss-triage'; at: string; reason?: string }
  /** The harness is running the card's new tests against the merge base (card 2504): the worker waits for the checkpoint's fresh session. */
  | { kind: 'harness-check'; check: 'red-on-base'; since: string }
  /** Another worker's uncommitted work blocks the start (never the assignee's own): mustAct names who clears it (the holder commits, or the Boss records keep or discard). */
  | { kind: 'dirty-worktree'; mustAct: 'holder' | 'boss'; holder: string; path: string; since: string }
  /** A live agent's worktree holds the card's branch: the pool waits for that agent instead of reclaiming the card every pass. */
  | { kind: 'branch-held'; holder: string; path: string; since: string }
  /** The start needs a new Unity checkout and the drive is low; the harness clears it when space returns. */
  | { kind: 'low-disk'; freeGb: number; limitGb: number; since: string };

/** A wait a worker declared on its own card with a task-patch waitingOn (card 2400), stored as the card's
 *  workerWait. A restart wait holds until the next Camp start, a date wait until that time, and a card wait
 *  only while the named card is open; releaseWorkerWaitsPlan says when the harness lifts each. */
export type WorkerWait =
  | { kind: 'restart'; why?: string; at?: string }
  | { kind: 'card'; id: string; at?: string }
  | { kind: 'date'; until: string; at?: string }
  | { kind: 'engine'; engine: WaitEngine; at?: string };

/** Engines an engine wait can name: those whose turns Camp reads (Antigravity's context reading). */
export const WAIT_ENGINES = ['antigravity'] as const;
export type WaitEngine = (typeof WAIT_ENGINES)[number];

/** The park forms a worker may send, named in every refusal of one. */
export const WORKER_WAIT_FORMS = 'waitingOn {"kind":"restart","why":"<what the restart brings>"} (released at the next Camp start), {"kind":"card","id":"<card-id>"} (an open card other than this one; released when it is done), {"kind":"date","until":"<future ISO time>"} (released once it passes) or {"kind":"engine","engine":"antigravity"} (released at the first Antigravity turn Camp reads after the park)';

const WORKER_WAIT_KEYS: Record<WorkerWait['kind'], readonly string[]> = { restart: ['kind', 'why'], card: ['kind', 'id'], date: ['kind', 'until'], engine: ['kind', 'engine'] };
/** A date alone is UTC midnight; a time of day must name its zone, since Date.parse reads a zone-less time as the host's local time. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;
const isoMs = (v: unknown): number => (typeof v === 'string' && ISO_TIME.test(v.trim()) ? Date.parse(v.trim()) : NaN);

/** Why a sent waitingOn object is not a park form, or null when its shape is one (ledger checks come later). */
export function workerWaitShapeError(v: unknown): string | null {
  if (!isRaw(v)) return `waitingOn must be "unity" or a park: ${WORKER_WAIT_FORMS}`;
  const kind = v.kind;
  if (kind !== 'restart' && kind !== 'card' && kind !== 'date' && kind !== 'engine') return `waitingOn kind must be "restart", "card", "date" or "engine": ${WORKER_WAIT_FORMS}`;
  const extra = Object.keys(v).filter((k) => !WORKER_WAIT_KEYS[kind].includes(k));
  if (extra.length) return `waitingOn ${kind} takes only ${WORKER_WAIT_KEYS[kind].join(', ')} (not ${extra.join(', ')}): ${WORKER_WAIT_FORMS}`;
  if (kind === 'restart' && v.why !== undefined && !hasText(v.why)) return 'waitingOn restart why must be non-empty text';
  if (kind === 'card' && !hasText(v.id)) return `waitingOn card needs the id of the card it waits on: ${WORKER_WAIT_FORMS}`;
  if (kind === 'date' && !Number.isFinite(isoMs(v.until))) return `waitingOn date until must be an ISO time with a zone, such as 2026-12-09T15:00:00Z or 2026-12-09T09:00:00-06:00: ${WORKER_WAIT_FORMS}`;
  if (kind === 'engine' && !(WAIT_ENGINES as readonly unknown[]).includes(v.engine)) return `waitingOn engine must name one of ${WAIT_ENGINES.join(', ')}: ${WORKER_WAIT_FORMS}`;
  return null;
}

/** The card's stored worker wait, or null when it has none or the stored value is not a park form. */
export function workerWaitOf(card: unknown): WorkerWait | null {
  if (!isRaw(card) || !isRaw(card.workerWait) || workerWaitShapeError(stripAt(card.workerWait))) return null;
  return card.workerWait as WorkerWait;
}

const stripAt = (w: Raw): Raw => { const { at: _at, ...rest } = w; return rest; };

/** Whether a card a worker waits on is still open: it exists and is not done. */
const cardOpen = (id: string, cards: readonly Raw[]): boolean => cards.some((c) => c.id === id && c.status !== 'done');

/** How waitsIn sees the rest of the board: a card's unmet dependsOn ids, and whether a card id is open. */
type BoardIndex = { unmetDeps: (card: Raw) => string[]; isOpen: (id: string) => boolean; cards: readonly unknown[] };

/** For one card: getUnmetDependencies keeps its id index cached per ledger array, so a per-card call does not rescan the board. */
const ledgerBoard = (allTasks: readonly unknown[]): BoardIndex => ({
  // The ledger array itself is the index key; getUnmetDependencies skips non-card entries.
  unmetDeps: (card) => getUnmetDependencies(card as TaskLike, allTasks as readonly TaskLike[]),
  isOpen: (id) => openInLedger(id, allTasks),
  cards: allTasks,
});

/** id -> positions in one ledger array, so a per-card isOpen does not rescan the board. Each hit is checked against the
 *  array as it is now (a slot may be replaced in place), and a miss or a moved card falls back to the full scan. */
const ledgerPositions = new WeakMap<readonly unknown[], { length: number; at: Map<string, number[]> }>();
export const ledgerPositionStats = { builds: 0 };
function openInLedger(id: string, allTasks: readonly unknown[]): boolean {
  let hit = ledgerPositions.get(allTasks);
  if (!hit || hit.length !== allTasks.length) {
    const at = new Map<string, number[]>();
    allTasks.forEach((c, i) => { if (isRaw(c) && typeof c.id === 'string') at.set(c.id, [...(at.get(c.id) ?? []), i]); });
    hit = { length: allTasks.length, at };
    ledgerPositions.set(allTasks, hit);
    ledgerPositionStats.builds++;
  }
  const cards = (hit.at.get(id) ?? []).map((i) => allTasks[i]);
  if (!cards.length || cards.some((c) => !isRaw(c) || c.id !== id)) {
    ledgerPositions.delete(allTasks);
    return cardOpen(id, allTasks.filter(isRaw));
  }
  return cards.some((c) => (c as Raw).status !== 'done');
}

/** For a pass over many cards: the board read once, each id's last card (the one getUnmetDependencies would key) and the ids of open cards. */
const indexBoard = (allTasks: readonly unknown[]): BoardIndex => {
  const byId = new Map<string, Raw>();
  const openIds = new Set<unknown>();
  for (const c of allTasks) {
    if (!isRaw(c)) continue;
    if (typeof c.id === 'string') byId.set(c.id, c);
    if (c.status !== 'done') openIds.add(c.id);
  }
  return {
    unmetDeps: (card) => (card.dependsOn as string[]).filter((id) => byId.get(id)?.status !== 'done'),
    isOpen: (id) => openIds.has(id),
    cards: allTasks,
  };
};

/** Compute typed waits from existing card fields (never stored as a second copy). */
export function computeWaitingOn(card: unknown, allTasks: readonly unknown[]): WaitingOnEntry[] {
  return waitsIn(card, ledgerBoard(allTasks));
}

function waitsIn(card: unknown, board: BoardIndex): WaitingOnEntry[] {
  if (!isRaw(card)) return [];
  const waits: WaitingOnEntry[] = [];

  if (hasDependsOn(card)) {
    for (const id of board.unmetDeps(card)) {
      waits.push({ kind: 'card', id });
    }
  }

  const worker = workerWaitOf(card);
  if (worker?.kind === 'restart') waits.push({ kind: 'restart', ...(hasText(worker.why) ? { why: worker.why } : {}) });
  if (worker?.kind === 'card' && board.isOpen(worker.id) && !waits.some((w) => w.kind === 'card' && w.id === worker.id)) {
    waits.push({ kind: 'card', id: worker.id });
  }
  if (worker?.kind === 'date') waits.push({ kind: 'date', until: worker.until });
  if (worker?.kind === 'engine') waits.push({ kind: 'engine', engine: worker.engine });

  if (Array.isArray(card.humanQA)) {
    for (const q of card.humanQA) {
      if (isRaw(q) && !hasText(q.a) && !q.dismissedAt) {
        waits.push({ kind: 'lime', askedAt: typeof q.askedAt === 'string' ? q.askedAt : '' });
      }
    }
  }

  // Card 858: every review names who acts; one that does not is shown as '(unrouted)' until the next router pass reroutes it.
  if (isRaw(card.review)) {
    // Card 2441: the reviewer agent owns the close-out review; its review card (or the reviewer's return) is the wait.
    waits.push({
      kind: 'review',
      reviewer: typeof card.review.by === 'string' && card.review.by && card.review.by !== 'boss' ? card.review.by : '(unrouted)',
      ...(typeof card.review.head === 'string' ? { head: card.review.head } : {}),
      ...(typeof card.review.reviewCard === 'string' ? { reviewCard: card.review.reviewCard } : {}),
      requestedAt: typeof card.review.requestedAt === 'string' ? card.review.requestedAt : '',
    });
  }

  if (isRaw(card.verifying)) {
    waits.push({
      kind: 'verifying',
      branch: typeof card.verifying.branch === 'string' ? card.verifying.branch : '',
      since: typeof card.verifying.since === 'string' ? card.verifying.since : '',
    });
  }

  if (isRaw(card.mergeWait)) {
    waits.push({
      kind: 'merge',
      files: Array.isArray(card.mergeWait.files) ? card.mergeWait.files.filter((f): f is string => typeof f === 'string') : [],
      since: typeof card.mergeWait.since === 'string' ? card.mergeWait.since : '',
    });
  }

  if (isRaw(card.unityBroker) || card.openBrokerRequest === true) {
    waits.push({ kind: 'resource', name: 'unity-broker' });
  }

  if (isBacklogged(card)) {
    waits.push({ kind: 'backlog', at: typeof card.backloggedAt === 'string' ? card.backloggedAt : '' });
  }

  if (typeof card.parkedAt === 'string' && card.parkedAt.trim().length > 0) {
    waits.push({ kind: 'closing-time', at: card.parkedAt });
  }

  const hold = cardHold(card, board.cards);
  if (hold) {
    waits.push({
      kind: 'boss-triage',
      at: typeof hold.at === 'string' ? hold.at : '',
      ...(typeof hold.reason === 'string' ? { reason: hold.reason } : {}),
    });
  }

  if (isRaw(card.baseCheck)) {
    waits.push({ kind: 'harness-check', check: 'red-on-base', since: typeof card.baseCheck.since === 'string' ? card.baseCheck.since : '' });
  }

  const dirty = card.dirtyWorktreeWait;
  if (isRaw(dirty) && !dirtyResolved(card) && !holderIsAssignee(card, dirty)) {
    waits.push({
      kind: 'dirty-worktree',
      // Files in a worker's own folder are on no branch of theirs to commit: only an answer moves them.
      mustAct: dirty.deadHolder === true || dirty.own === true ? 'boss' : 'holder',
      holder: typeof dirty.holder === 'string' ? dirty.holder : '',
      path: typeof dirty.path === 'string' ? dirty.path : '',
      since: typeof dirty.since === 'string' ? dirty.since : '',
    });
  }

  const low = card.lowDiskWait;
  if (isRaw(low)) waits.push({ kind: 'low-disk', freeGb: Number(low.freeGb), limitGb: Number(low.limitGb), since: String(low.since ?? '') });
  const held = card.branchHeldWait;
  if (isRaw(held)) {
    waits.push({
      kind: 'branch-held',
      holder: typeof held.holder === 'string' ? held.holder : '',
      path: typeof held.path === 'string' ? held.path : '',
      since: typeof held.since === 'string' ? held.since : '',
    });
  }

  return waits;
}

/** An unanswered, undismissed humanQA question: the card waits on Lime, not on a review or merge. */
const limeAskOpen = (card: Raw): boolean =>
  Array.isArray(card.humanQA) && card.humanQA.some((q) => isRaw(q) && !hasText(q.a) && !q.dismissedAt);

/** One wait as a short label: a card wait is its id, a dirty-worktree wait names who must act, any other its kind. */
export function waitLabel(w: WaitingOnEntry): string {
  if (w.kind === 'card') return `\`${w.id}\``;
  if (w.kind === 'resource') return w.name;
  if (w.kind === 'date') return `date ${w.until}`;
  if (w.kind === 'engine') return `${w.engine} turn`;
  if (w.kind === 'harness-check') return `harness check ${w.check}`;
  if (w.kind === 'merge') return `merge (uncommitted edits in the main tree: ${w.files.join(', ')})`;
  if (w.kind === 'low-disk') return `disk space (${w.freeGb} GB free, limit ${w.limitGb} GB)`;
  if (w.kind === 'branch-held') return `branch held by ${w.holder}`;
  if (w.kind === 'dirty-worktree') return w.mustAct === 'boss' ? 'dirty-worktree (Boss must record keep or discard)' : `dirty-worktree (${w.holder} must commit)`;
  return w.kind;
}

/** A recorded keep or discard ends the dirty-worktree wait. */
const dirtyResolved = (card: Raw): boolean => card.dirtyWorktreeResolution === 'keep' || card.dirtyWorktreeResolution === 'discard';

/** The card is assigned to the worker whose files these are: it starts in that worktree, so it waits on nobody. */
const holderIsAssignee = (card: Raw, dirty: Raw): boolean => hasText(dirty.holder) && dirty.holder === card.assignee;

/** Derived blocked state: any non-done card with at least one active wait. */
export function isCardBlocked(card: unknown, allTasks: readonly unknown[]): boolean {
  return blockedIn(card, ledgerBoard(allTasks));
}

const blockedIn = (card: unknown, board: BoardIndex): boolean =>
  isRaw(card) && card.status !== 'done' && waitsIn(card, board).length > 0;

/** Derived kanban column for a card: done stays done; a handed-off card waiting on a review, the merge gate or a merge ask
 *  is in 'review' (ahead of any other wait it also has, except an open Lime ask, which is 'blocked'); any other non-done card with an active wait
 *  (or legacy stored status 'blocked') is in 'blocked'; otherwise doing or todo. */
export function cardColumn(card: unknown, allTasks: readonly unknown[]): CardColumn {
  return columnIn(card, ledgerBoard(allTasks));
}

/** cardColumn for many cards of one board: reads the board once, then each card costs only its own waits. */
export function cardColumnsOf(allTasks: readonly unknown[]): (card: unknown) => CardColumn {
  const board = indexBoard(allTasks);
  return (card) => columnIn(card, board);
}

export type CardColumn = 'todo' | 'doing' | 'review' | 'merging' | 'blocked' | 'done';

function columnIn(card: unknown, board: BoardIndex): CardColumn {
  if (!isRaw(card)) return 'todo';
  if (card.status === 'done') return 'done';
  if (card.verifying && !limeAskOpen(card)) return 'merging';
  if (doneAwaitsBoss(card) && !limeAskOpen(card)) return 'review';
  if (card.status === 'blocked' || blockedIn(card, board)) return 'blocked';
  return card.status === 'doing' ? 'doing' : 'todo';
}

/** The open cards `id` waits on: its unmet dependsOn plus a worker card park. */
const cardWaitTargets = (c: Raw | undefined, cards: readonly Raw[]): string[] => {
  if (!c) return [];
  const ids = getUnmetDependencies(c as TaskLike, cards as unknown as TaskLike[]);
  const parked = workerWaitOf(c);
  if (parked?.kind === 'card' && cardOpen(parked.id, cards)) ids.push(parked.id);
  return ids;
};

/** The chain cardId -> next -> ... -> cardId when parking `cardId` on `next` would let the two wait on each other, else null. */
export function cardWaitCycle(cardId: string, next: string, cards: readonly Raw[]): string[] | null {
  const seen = new Set<string>();
  const walk = (id: string, path: string[]): string[] | null => {
    if (id === cardId) return path;
    if (seen.has(id)) return null;
    seen.add(id);
    for (const n of cardWaitTargets(cards.find((c) => c.id === id), cards)) {
      const hit = walk(n, [...path, n]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(next, [cardId, next]);
}

/** Why a worker cannot park `cardId` on `wait` (a shape-checked waitingOn object), or the workerWait to store. */
export function planWorkerWait(wait: Raw, cardId: string, allTasks: readonly unknown[], now: string): WorkerWait | string {
  const shape = workerWaitShapeError(wait);
  if (shape) return shape;
  const cards = allTasks.filter(isRaw);
  if (wait.kind === 'restart') return { kind: 'restart', ...(hasText(wait.why) ? { why: String(wait.why).trim() } : {}), at: now };
  if (wait.kind === 'card') {
    const id = String(wait.id).trim();
    if (id === cardId) return `waitingOn card cannot name ${cardId} itself: ${WORKER_WAIT_FORMS}`;
    const named = cards.find((c) => c.id === id);
    if (!named) return `waitingOn card names no card ${id}: ${WORKER_WAIT_FORMS}`;
    if (named.status === 'done') return `waitingOn card ${id} is already done, so nothing holds ${cardId}: start it, or park it on what it does wait on with ${WORKER_WAIT_FORMS}`;
    const loop = cardWaitCycle(cardId, id, cards);
    if (loop) return `waitingOn card ${id} would close a wait cycle (${loop.join(' -> ')}): neither could ever finish, so park ${cardId} on what ${id} waits on instead, or ask the Boss`;
    return { kind: 'card', id, at: now };
  }
  if (wait.kind === 'engine') return { kind: 'engine', engine: wait.engine as WaitEngine, at: now };
  const until = new Date(isoMs(wait.until)).toISOString();
  if (Date.parse(until) <= Date.parse(now)) return `waitingOn date ${String(wait.until)} has already passed: ${WORKER_WAIT_FORMS}`;
  return { kind: 'date', until, at: now };
}

/** Epoch ms of the latest turn Camp read from each engine. */
export type EngineTurns = Readonly<Partial<Record<WaitEngine, number>>>;

/** A worker wait the harness lifts, with the note that says what changed. */
export interface WorkerWaitRelease { id: string; note: string }

/** The worker waits that end now: every restart wait at a Camp start, a date wait once `now` reaches it, a
 *  card wait once the named card is done or gone, and an engine wait once `engineTurns` (epoch ms of each
 *  engine's latest turn Camp read) passes the park. Done cards are skipped; their wait no longer matters. */
export function releaseWorkerWaitsPlan(allTasks: readonly unknown[], opts: { now: string; appStart?: boolean; engineTurns?: EngineTurns; runHeld?: ReadonlySet<string> }): WorkerWaitRelease[] {
  const cards = allTasks.filter(isRaw);
  const nowMs = Date.parse(opts.now);
  const out: WorkerWaitRelease[] = [];
  for (const c of cards) {
    const w = workerWaitOf(c);
    if (!w || c.status === 'done' || typeof c.id !== 'string') continue;
    // Card 564: a restart park whose Unity run is still in flight stays; the run's result ends it.
    if (w.kind === 'restart' && opts.appStart && !opts.runHeld?.has(c.id)) out.push({ id: c.id, note: `park released: Camp restarted, which this card waited on${hasText(w.why) ? ` (${w.why})` : ''}.` });
    if (w.kind === 'date' && Number.isFinite(nowMs) && nowMs >= Date.parse(w.until)) out.push({ id: c.id, note: `park released: the date it waited on (${w.until}) has passed.` });
    if (w.kind === 'card' && !cardOpen(w.id, cards)) out.push({ id: c.id, note: `park released: card ${w.id}, which this card waited on, is done.` });
    const turn = w.kind === 'engine' ? opts.engineTurns?.[w.engine] : undefined;
    if (w.kind === 'engine' && turn !== undefined && turn > (Date.parse(w.at ?? '') || 0)) out.push({ id: c.id, note: `park released: Camp read an ${w.engine} turn at ${new Date(turn).toISOString()}, which this card waited on.` });
  }
  return out;
}
