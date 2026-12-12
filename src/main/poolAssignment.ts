import { isBacklogged } from '../shared/backlog';
import { isCardBlocked } from '../shared/waitingOn';
import { currentStep } from '../shared/cardSteps';
import { isCardNeed } from '../shared/cardNeeds';
import { openCards, sortOpenCards } from '../shared/openCards';
import { doneAwaitsBoss, poolKinds, poolNeeds, queuedPoolCard, stepKind, type PoolCard, type PoolKind } from '../shared/poolCard';
import { isBlockedByDeps } from '../shared/taskDeps';
import { hasOpenAsk } from '../shared/taskLedger';
import { isTestsOnlyRole } from '../shared/agentRole';
import { focusFirst } from './projectFocus';

export interface PoolWorker {
  id: string;
  role?: string;
  dormant: boolean;
  restorable: boolean;
  kinds: readonly PoolKind[];
  projects: readonly string[];
  /** Capabilities (unity, network) this worker may be claimed for; none listed = none. */
  needs?: readonly string[];
  live?: boolean;
  /** Live session is idle at prompt with no active turn and can close cleanly for a new card. */
  idle?: boolean;
  startInFlight?: boolean;
  onHold?: boolean;
  quotaHeld?: boolean;
  wakingMail?: boolean;
}

export interface PoolState {
  closingTime?: boolean;
  restartPending?: boolean;
  workers: readonly PoolWorker[];
  canLaunch?: (worker: PoolWorker, card: PoolCard) => boolean;
  /** Logs a card refused for an unknown need (once per card and need, not on every claim pass). */
  warn?: (line: string) => void;
  /** Project whose cards are tried before any other; other projects' cards still go to a worker no focus card fits. */
  focus?: string | null;
}

/** `card:need` pairs already logged as unknown, so a claim pass that runs every tick logs each once. */
const warnedUnknownNeeds = new Set<string>();

export const POOL_STALLED_MS = 15 * 60_000;

const isWaitingOnLime = hasOpenAsk;

/** Whether a worker's projects, kinds and needs fit one card; planPoolClaim and diagnosePoolNoProposal both use it. */
function workerFitsCard(w: PoolWorker, card: PoolCard): boolean {
  const kind = stepKind(currentStep(card));
  const kinds = poolKinds(card);
  return w.projects.includes(card.project as string) && kinds.every((k) => w.kinds.includes(k)) &&
    poolNeeds(card).every((n) => w.needs?.includes(n)) && kinds.some((k) => k === kind);
}

/** The one test of whether a pool worker is taken; the claim and the reclaim both use it, so neither undoes the other. */
export const workerHasBusyCards = (workerId: string, cards: readonly PoolCard[], exceptId?: string): boolean =>
  openCards(workerId, cards).some((c) => c.id !== exceptId && !(c.status === 'doing' && (isWaitingOnLime(c) || doneAwaitsBoss(c))))
  || cards.some((c) => c.id !== exceptId && c.assignee === workerId && !isBacklogged(c) && !isCardBlocked(c, cards) &&
    ((c.status === 'doing' && !isWaitingOnLime(c) && !doneAwaitsBoss(c)) || (c.status === 'todo' && c.assignment === 'pool' && !isWaitingOnLime(c))));

/** True when the worker holds a doing card whose only wait is an open ask for Lime and nothing else keeps it busy. */
export function workerOnlyWaitsOnLime(workerId: string, cards: readonly PoolCard[]): boolean {
  return cards.some((c) => c.assignee === workerId && c.status === 'doing' && !isBacklogged(c) && isWaitingOnLime(c)) &&
    !workerHasBusyCards(workerId, cards);
}

/** A start (wake, spawn, tool call, dispatch) in flight longer than this is treated as dead (card 2173). */
export const POOL_START_DEADLINE_MS = 10 * 60_000;

/** Times each worker's in-flight start; past POOL_START_DEADLINE_MS it reports not in flight and logs once, so a start that never completes cannot hold the worker forever. */
export class StartInFlightWatch {
  private since = new Map<string, number>();
  private expired = new Set<string>();
  constructor(private readonly log: (line: string) => void = () => {}, private readonly deadlineMs = POOL_START_DEADLINE_MS) {}

  observe(id: string, inFlight: boolean, now: number): boolean {
    if (!inFlight) { this.since.delete(id); this.expired.delete(id); return false; }
    const began = this.since.get(id) ?? now;
    this.since.set(id, began);
    if (now - began < this.deadlineMs) return true;
    if (!this.expired.has(id)) {
      this.expired.add(id);
      this.log(`start for ${id} in flight ${Math.round((now - began) / 60_000)}m past its deadline; cleared`);
    }
    return false;
  }
}

export function planPoolClaim<T extends PoolCard>(cards: readonly T[], state: PoolState) {
  if (state.closingTime || state.restartPending) return null;
  const workers = state.workers.filter((w) => w.restorable && ((w.dormant && !w.live) || (w.live && w.idle)) && !w.startInFlight &&
    !w.onHold && !w.quotaHeld && !w.wakingMail && !isTestsOnlyRole(w.role) &&
    !workerHasBusyCards(w.id, cards))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (!workers.length) return null;

  const startable = (c: PoolCard): boolean => !!c.id && typeof c.project === 'string' && !c.supersededBy && !c.heldAnswer && !isCardBlocked(c, cards) && !isWaitingOnLime(c);
  for (const card of focusFirst(sortOpenCards(cards.filter((c) => c.status === 'todo' && queuedPoolCard(c)), cards), state.focus)) {
    if (!startable(card) || !card.id || typeof card.project !== 'string') continue;

    const unknownNeeds = poolNeeds(card).filter((n) => !isCardNeed(n));
    if (unknownNeeds.length) {
      for (const n of unknownNeeds) {
        const key = `${card.id}:${n}`;
        if (!warnedUnknownNeeds.has(key)) { warnedUnknownNeeds.add(key); state.warn?.(`pool: card ${card.id} needs "${n}", which is not unity, network or chrome; it is not claimed`); }
      }
      continue;
    }
    const eligibleFor = (w: PoolWorker, c: PoolCard): boolean => workerFitsCard(w, c) && (state.canLaunch?.(w, c) ?? true);
    const eligible = (w: PoolWorker): boolean => eligibleFor(w, card);
    const preferred = workers.find((w) => w.id === card.preferredAssignee);
    const worker = preferred && eligible(preferred) ? preferred : workers.find(eligible);
    if (worker) {
      // Card 2478: one card per claim, small cards included; each starts its own fresh session.
      return { cardId: card.id, assignee: worker.id, card, batch: [card] };
    }
  }
  return null;
}

export interface PoolWorkerDiagnosis {
  id: string;
  idle: boolean;
  startInFlight: boolean;
  canLaunch: boolean;
  onHold: boolean;
  quotaHeld: boolean;
  wakingMail: boolean;
  busyCards: boolean;
  kindsMatch: boolean;
  projectsMatch: boolean;
  needsMatch: boolean;
  blockers: string[];
}

export interface PoolNoProposalDiagnosis {
  todoCount: number;
  reason: string;
  workers: PoolWorkerDiagnosis[];
}

/** `probeLaunch: false` skips state.canLaunch (a model pick per worker and card), leaving canLaunch true and no canLaunchFalse blocker. */
export function diagnosePoolNoProposal<T extends PoolCard>(cards: readonly T[], state: PoolState, { probeLaunch = true }: { probeLaunch?: boolean } = {}): PoolNoProposalDiagnosis {
  const queued = sortOpenCards(cards.filter((c) => c.status === 'todo' && queuedPoolCard(c)), cards)
    .filter((card) => card.id && typeof card.project === 'string' && !card.supersededBy && !card.heldAnswer &&
      !isCardBlocked(card, cards) && !isWaitingOnLime(card) &&
      !poolNeeds(card).some((n) => !isCardNeed(n)));

  const workers: PoolWorkerDiagnosis[] = state.workers.map((w) => {
    const idle = !!((w.dormant && !w.live) || (w.live && w.idle));
    const startInFlight = !!w.startInFlight;
    const onHold = !!w.onHold;
    const quotaHeld = !!w.quotaHeld;
    const wakingMail = !!w.wakingMail;
    const busyCards = workerHasBusyCards(w.id, cards);
    const projectsMatch = queued.some((c) => w.projects.includes(c.project as string));
    const kindsMatch = queued.some((c) => {
      const kinds = poolKinds(c);
      const kind = stepKind(currentStep(c));
      return kinds.every((k) => w.kinds.includes(k)) && kinds.some((k) => k === kind);
    });
    const needsMatch = queued.some((c) => poolNeeds(c).every((n) => w.needs?.includes(n)));
    const matchingCards = queued.filter((c) => workerFitsCard(w, c));
    const launchCandidates = matchingCards.length ? matchingCards : queued;
    const canLaunch = probeLaunch && launchCandidates.length ? launchCandidates.some((c) => state.canLaunch?.(w, c) ?? true) : true;

    const blockers: string[] = [];
    if (!w.restorable) blockers.push('notRestorable');
    if (!idle) blockers.push('notIdle');
    if (startInFlight) blockers.push('startInFlight');
    if (onHold) blockers.push('onHold');
    if (quotaHeld) blockers.push('quotaHeld');
    if (wakingMail) blockers.push('wakingMail');
    if (busyCards) blockers.push('busyCards');
    if (queued.length && !projectsMatch) blockers.push('projectsMismatch');
    if (queued.length && !kindsMatch) blockers.push('kindsMismatch');
    if (queued.length && !needsMatch) blockers.push('needsMismatch');
    if (queued.length && !matchingCards.length && projectsMatch && kindsMatch && needsMatch) blockers.push('noSingleCardMatch');
    if (queued.length && !canLaunch) blockers.push('canLaunchFalse');

    return {
      id: w.id,
      idle,
      startInFlight,
      canLaunch,
      onHold,
      quotaHeld,
      wakingMail,
      busyCards,
      kindsMatch,
      projectsMatch,
      needsMatch,
      blockers
    };
  });

  let reason = 'empty-queue';
  if (state.closingTime) reason = 'closingTime';
  else if (state.restartPending) reason = 'restartPending';
  else if (queued.length) {
    const summary = workers
      .filter((w) => w.blockers.length > 0)
      .map((w) => `${w.id}:${w.blockers.join('+')}`)
      .join(', ');
    reason = summary || 'no-eligible-match';
  }

  return { todoCount: queued.length, reason, workers };
}

export interface PoolStallInput {
  todoCount: number;
  idleWorkers: number;
  /** Read only when the stall message is due. */
  reason: string | (() => string);
  claimed: boolean;
  now?: number;
}

/** Emits a single "pool stalled: N todo, M idle workers, reason" signal after 15 min without a claim while workers are idle. */
export class PoolStallWatch {
  private since: number | null = null;
  private emitted = false;

  reset(): void {
    this.since = null;
    this.emitted = false;
  }

  check(input: PoolStallInput): string | null {
    const now = input.now ?? Date.now();
    if (input.claimed || input.todoCount <= 0 || input.idleWorkers <= 0) {
      this.reset();
      return null;
    }
    if (this.since === null) {
      this.since = now;
      this.emitted = false;
      return null;
    }
    if (!this.emitted && now - this.since >= POOL_STALLED_MS) {
      this.emitted = true;
      const reason = typeof input.reason === 'function' ? input.reason() : input.reason;
      return `pool stalled: ${input.todoCount} todo, ${input.idleWorkers} idle workers, ${reason || 'unknown'}`;
    }
    return null;
  }
}

export interface PoolPassOutcomeDeps<T extends PoolCard> {
  cards: readonly T[];
  state: PoolState;
  proposal: { card: T; cardId: string; assignee: string } | null;
  queuedCount: number;
  now: number;
  watch: PoolStallWatch;
  claim: (card: T, assignee: string, state: PoolState) => boolean;
  promoteIdle: (assignee: string, onlyWaitsOnLime: boolean) => void;
  log: (entry: Record<string, unknown>) => void;
  warn: (message: string) => void;
  noteTasksChanged: () => void;
}

/** Everything runPoolPass does after planPoolClaim: claim, promote the claimed worker, and stall reporting. */
export function settlePoolPass<T extends PoolCard>(d: PoolPassOutcomeDeps<T>): boolean {
  const claimed = !!(d.proposal && d.claim(d.proposal.card, d.proposal.assignee, d.state));
  if (claimed && d.proposal) {
    d.promoteIdle(d.proposal.assignee, workerOnlyWaitsOnLime(d.proposal.assignee, d.cards));
    d.log({ kind: 'pool-claimed', card: d.proposal.cardId, agentId: d.proposal.assignee });
    d.noteTasksChanged();
  }
  // canLaunch runs a model pick per worker and card, and only the stall message's reason reads it.
  const diag = !claimed ? diagnosePoolNoProposal(d.cards, d.state, { probeLaunch: false }) : null;
  let full: PoolNoProposalDiagnosis | null = null;
  const reason = (): string => (diag ? (full ??= diagnosePoolNoProposal(d.cards, d.state)).reason : '');
  const idleWorkers = diag ? diag.workers.filter((w) => w.idle && !w.onHold && !w.quotaHeld && !w.busyCards).length : 0;
  const stallMsg = d.watch.check({
    todoCount: diag ? diag.todoCount : d.queuedCount,
    idleWorkers,
    reason,
    claimed,
    now: d.now
  });
  if (stallMsg) {
    d.warn(`[pool] ${stallMsg}`);
    d.log({ kind: 'pool-stalled', message: stallMsg, todoCount: diag?.todoCount ?? d.queuedCount, idleWorkers, reason: reason() });
  }
  return claimed;
}
