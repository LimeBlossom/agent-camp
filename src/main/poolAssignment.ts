import { isBacklogged } from '../shared/backlog';
import { isCardBlocked } from '../shared/waitingOn';
import { currentStep } from '../shared/cardSteps';
import { isCardNeed } from '../shared/cardNeeds';
import { openCards, sortOpenCards } from '../shared/openCards';
import type { IdleReason, IdleReasonCode } from '../shared/poolIdle';
import { doneAwaitsBoss, poolKinds, poolNeeds, poolWorkError, poolStepKind, queuedPoolCard, reservedFor, type PoolCard, type PoolKind } from '../shared/poolCard';
import { isBlockedByDeps } from '../shared/taskDeps';
import { hasOpenAsk } from '../shared/taskLedger';
import { isTestsOnlyRole } from '../shared/agentRole';
import { isWorkerProjects, takesProject, type WorkerProjects } from '../shared/poolProjects';
import { answeredParker } from '../shared/settleHandoff';
import { parsePoolRoles } from '../shared/poolRoles';
import { focusFirst } from './projectFocus';
import { mergeOnlyHolds } from '../shared/mergeOnly';
export { reservedFor };

export interface PoolWorker {
  id: string;
  role?: string;
  dormant: boolean;
  restorable: boolean;
  kinds: readonly PoolKind[];
  projects: WorkerProjects;
  /** Capabilities (unity, network) this worker may be claimed for; none listed = none. */
  needs?: readonly string[];
  live?: boolean;
  /** Live session is idle at prompt with no active turn and can close cleanly for a new card. */
  idle?: boolean;
  startInFlight?: boolean;
  /** A wake or spawn is really on its way; startInFlight is also set by any live session, working or not. */
  startPending?: boolean;
  onHold?: boolean;
  quotaHeld?: boolean;
  wakingMail?: boolean;
  /** For the window's idle line: which limit or switch holds it, and which flag set onHold. */
  quota?: IdleReason;
  holdWhy?: IdleReasonCode;
}

/** Whether a worker's done for a card waits in its outbox for the checks: finished work, which occupies nobody. */
export type DoneHeld = (workerId: string, cardId: string) => boolean;

export interface PoolState {
  doneHeld: DoneHeld;
  /** Whether a card's project is switched off. */
  switchedOff: CardOff | undefined;
  closingTime?: boolean;
  restartPending?: boolean;
  /** Merge-only mode: a todo card with no branch or review behind it is not claimed. */
  mergeOnly?: boolean;
  /** Called with each card merge-only skips, every pass; the caller rate-limits its log. */
  onMergeOnlySkip?: (cardId: string) => void;
  workers: readonly PoolWorker[];
  canLaunch?: (worker: PoolWorker, card: PoolCard) => boolean;
  /** Why canLaunch is false, for the window's idle line. */
  launchRefusal?: (worker: PoolWorker, card: PoolCard) => IdleReason | null;
  /** Logs a card refused for an unknown need (once per card and need, not on every claim pass). */
  warn?: (line: string) => void;
  /** Project whose cards are tried before any other; other projects' cards still go to a worker no focus card fits. */
  focus?: string | null;
  /** Registry agents absent from poolAssignment.workers; each shows in the stall reason as `<id>:notInPool`. */
  notInPool?: readonly string[];
  /** Every worker config.json lists for a real agent, whether or not this pass can claim for it; `workers` when absent. */
  configured?: readonly PoolFit[];
  /** Config values that leave a worker unable to claim, for the Boss. */
  configProblems?: readonly string[];
  /** Configured workers this pass leaves out until someone changes something: pinned, keep-running or with no roster row. */
  absent?: ReadonlySet<string>;
  /** Why a worker that fits a card will never start it: it refused the card, or may not run the card's set engine.
   *  Null for a wait that ends by itself. */
  cannotEverStart?: (workerId: string, card: PoolCard) => 'refused' | 'engine' | null;
  /** `unservableRepeatHours` in ms; the default when absent. */
  repeatMs?: number;
  /** Why cards of a project can start nowhere (no usable projects.json entry), else undefined. */
  projectProblem?: (project: string) => string | undefined;
  /** Clock for preferredUntil reservations; Date.now() when absent. */
  now?: number;
}

/** What decides whether a worker could ever take a card, apart from how busy it is. */
export type PoolFit = Pick<PoolWorker, 'id' | 'role' | 'projects' | 'kinds' | 'needs'>;

export const POOL_UNSERVABLE_REPEAT_HOURS = 24;

/** How long a standing cause stays quiet: config.json `poolAssignment.unservableRepeatHours`, at least 1. */
export function unservableRepeat(raw: unknown): { ms: number; problem?: string } {
  const good = typeof raw === 'number' && Number.isFinite(raw) && raw >= 1;
  return {
    ms: (good ? raw : POOL_UNSERVABLE_REPEAT_HOURS) * 60 * 60_000,
    ...(good || raw === undefined ? {} : { problem: `config.json poolAssignment.unservableRepeatHours must be a number of at least 1, so ${POOL_UNSERVABLE_REPEAT_HOURS} is used` })
  };
}

/** config.json's workers that belong to a live registry agent, and what is wrong with the pool settings. */
export function configuredPoolWorkers(
  assignment: { workers?: Readonly<Record<string, { kinds?: unknown; projects?: unknown; needs?: unknown } | undefined>>; roles?: unknown; unservableRepeatHours?: unknown } | undefined,
  agents: Readonly<Record<string, { role?: string; archived?: boolean; isGod?: boolean; isAssistant?: boolean } | undefined>>,
  godId?: string | null,
  registered?: readonly string[]
): { configured: PoolFit[]; problems: string[]; repeatMs: number } {
  const configured: PoolFit[] = [];
  const repeat = unservableRepeat(assignment?.unservableRepeatHours);
  const problems = [...parsePoolRoles(assignment?.roles).bad, ...(repeat.problem ? [repeat.problem] : [])];
  for (const [id, access] of Object.entries(assignment?.workers ?? {})) {
    const agent = agents[id];
    if (!agent || agent.archived || agent.isGod || id === godId || agent.isAssistant) continue;
    const projects = access?.projects;
    if (!Array.isArray(access?.kinds) || !isWorkerProjects(projects)) {
      problems.push(`pool worker ${id} has a bad "kinds" or "projects" value in config.json, so it claims nothing`);
      continue;
    }
    for (const p of 'except' in projects ? projects.except : []) {
      if (registered && !registered.includes(p)) problems.push(`pool worker ${id} excludes "${p}", which is not a project in projects.json`);
    }
    const needs: unknown[] = Array.isArray(access.needs) ? access.needs : access.needs === undefined ? [] : [access.needs];
    for (const n of needs.filter((x) => !isCardNeed(x as string))) problems.push(`pool worker ${id} lists an unknown need "${String(n)}" in config.json, which is ignored`);
    configured.push({ id, role: agent.role, kinds: access.kinds as PoolKind[], projects, needs: needs.filter((x): x is string => isCardNeed(x as string)) });
  }
  return { configured, problems, repeatMs: repeat.ms };
}

/** The focus control's line for a project no configured worker can take, else undefined. */
export function unservedProjectNote(project: string, configured: readonly PoolFit[], projectProblem?: PoolState['projectProblem']): string | undefined {
  if (projectProblem?.(project)) return `${project} has no usable projects.json entry, so its cards will not start.`;
  if (configured.some((w) => !isTestsOnlyRole(w.role) && takesProject(w.projects, project))) return undefined;
  return `No pool worker takes ${project}, so its cards will not start.`;
}

/** `card:need` pairs already logged as unknown, so a claim pass that runs every tick logs each once. */
const warnedUnknownNeeds = new Set<string>();

export const POOL_STALLED_MS = 15 * 60_000;

const isWaitingOnLime = hasOpenAsk;

export type CardOff = (card: PoolCard) => boolean;

/** Whether a worker's projects, kinds and needs fit one card; planPoolClaim and diagnosePoolNoProposal both use it. */
export function workerFitsCard(w: Pick<PoolWorker, 'projects' | 'kinds' | 'needs'>, card: PoolCard): boolean {
  const kind = poolStepKind(currentStep(card));
  const kinds = poolKinds(card);
  return takesProject(w.projects, card.project as string) && kinds.every((k) => w.kinds.includes(k)) &&
    poolNeeds(card).every((n) => w.needs?.includes(n)) && kinds.some((k) => k === kind);
}

/** The one test of whether a pool worker is taken; the claim and the reclaim both use it, so neither undoes the other.
 *  A done awaiting the Boss holds no worker; card 3390 stores it todo, so that exemption no longer reads status.
 *  A held done frees its card's worker too, except a `live` session's doing card: that session cannot start another
 *  card until the done resolves (TodoNudger.startingNew). */
export const workerHasBusyCards = (workerId: string, cards: readonly PoolCard[], doneHeld: DoneHeld | undefined, live: boolean | undefined, off: CardOff | undefined, exceptId?: string): boolean => {
  // Asked last: it reads the worker's outbox.
  const finished = (c: PoolCard): boolean => !(live && c.status === 'doing') && !!c.id && doneHeld?.(workerId, c.id) === true;
  // A card of a project that is off keeps no worker, whatever its state.
  const held = (c: PoolCard): boolean => off?.(c) === true;
  // A live session waiting on its base check is restarted to implement once it settles (card.baseCheck names its sender).
  const checking = (c: PoolCard): boolean => !!live && c.id !== exceptId && !held(c) && c.baseCheck?.by === workerId && c.testsReady?.then === 'implement';
  return cards.some(checking) || openCards(workerId, cards).some((c) => c.id !== exceptId && !held(c) && !doneAwaitsBoss(c) && !(c.status === 'doing' && isWaitingOnLime(c)) && !finished(c))
    || cards.some((c) => c.id !== exceptId && !held(c) && c.assignee === workerId && !isBacklogged(c) && !isCardBlocked(c, cards) && !doneAwaitsBoss(c) &&
      ((c.status === 'doing' && !isWaitingOnLime(c)) || (c.status === 'todo' && c.assignment === 'pool' && !isWaitingOnLime(c))) && !finished(c));
};

/** True when the worker holds a doing card whose only wait is an open ask for Lime and nothing else keeps it busy.
 *  Asked only about a live session's idle state. */
export function workerOnlyWaitsOnLime(workerId: string, cards: readonly PoolCard[], doneHeld: DoneHeld | undefined, off?: CardOff): boolean {
  return cards.some((c) => c.assignee === workerId && c.status === 'doing' && !isBacklogged(c) && isWaitingOnLime(c) && off?.(c) !== true) &&
    !workerHasBusyCards(workerId, cards, doneHeld, true, off);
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
    !workerHasBusyCards(w.id, cards, state.doneHeld, w.live, state.switchedOff))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (!workers.length) return null;

  const startable = (c: PoolCard): boolean => !!c.id && typeof c.project === 'string' && !c.supersededBy && !c.heldAnswer && !isCardBlocked(c, cards) && !isWaitingOnLime(c) &&
    !(c as { workerWait?: unknown }).workerWait;
  for (const card of focusFirst(sortOpenCards(cards.filter((c) => c.status === 'todo' && queuedPoolCard(c)), cards), state.focus)) {
    if (!startable(card) || !card.id || typeof card.project !== 'string' || state.switchedOff?.(card)) continue;
    if (mergeOnlyHolds(!!state.mergeOnly, card)) { state.onMergeOnlySkip?.(card.id); continue; }

    const unknownNeeds = poolNeeds(card).filter((n) => !isCardNeed(n));
    if (unknownNeeds.length) {
      for (const n of unknownNeeds) {
        const key = `${card.id}:${n}`;
        if (!warnedUnknownNeeds.has(key)) { warnedUnknownNeeds.add(key); state.warn?.(`pool: card ${card.id} needs "${n}", which is not unity, network, chrome or libvirt; it is not claimed`); }
      }
      continue;
    }
    const eligibleFor = (w: PoolWorker, c: PoolCard): boolean => workerFitsCard(w, c) && (state.canLaunch?.(w, c) ?? true);
    const eligible = (w: PoolWorker): boolean => eligibleFor(w, card);
    const preferred = workers.find((w) => w.id === card.preferredAssignee);
    if (reservedFor(card, state.now ?? Date.now()) && !(preferred && eligible(preferred))) continue;
    const worker = preferred && eligible(preferred) ? preferred : workers.find(eligible);
    if (worker) {
      // Card 2478: one card per claim, small cards included; each starts its own fresh session.
      return { cardId: card.id, assignee: worker.id, card, batch: [card] };
    }
  }
  return null;
}

/** Queued cards a claim could start now, apart from which worker takes them; the diagnosis and the idle reasons both count these. */
export function readyPoolCards<T extends PoolCard>(cards: readonly T[], state: PoolState): T[] {
  return sortOpenCards(cards.filter((c) => c.status === 'todo' && queuedPoolCard(c)), cards)
    .filter((card) => card.id && typeof card.project === 'string' && !state.switchedOff?.(card) && !mergeOnlyHolds(!!state.mergeOnly, card) && !card.supersededBy && !card.heldAnswer &&
      !(card as { workerWait?: unknown }).workerWait && !isCardBlocked(card, cards) && !isWaitingOnLime(card) &&
      !poolNeeds(card).some((n) => !isCardNeed(n)));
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
  notInPool: string[];
  todoCount: number;
  reason: string;
  workers: PoolWorkerDiagnosis[];
}

/** `probeLaunch: false` skips state.canLaunch (a model pick per worker and card), leaving canLaunch true and no canLaunchFalse blocker. */
export function diagnosePoolNoProposal<T extends PoolCard>(cards: readonly T[], state: PoolState, { probeLaunch = true }: { probeLaunch?: boolean } = {}): PoolNoProposalDiagnosis {
  const queued = readyPoolCards(cards, state);

  const workers: PoolWorkerDiagnosis[] = state.workers.map((w) => {
    const idle = !!((w.dormant && !w.live) || (w.live && w.idle));
    const startInFlight = !!w.startInFlight;
    const onHold = !!w.onHold;
    const quotaHeld = !!w.quotaHeld;
    const wakingMail = !!w.wakingMail;
    const busyCards = workerHasBusyCards(w.id, cards, state.doneHeld, w.live, state.switchedOff);
    const projectsMatch = queued.some((c) => takesProject(w.projects, c.project as string));
    const kindsMatch = queued.some((c) => {
      const kinds = poolKinds(c);
      const kind = poolStepKind(currentStep(c));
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
  else if (state.restartPending) reason = 'restartPending';  else if (queued.length) {
    const summary = [
      ...workers.filter((w) => w.blockers.length > 0).map((w) => `${w.id}:${w.blockers.join('+')}`),
      ...(state.notInPool ?? []).map((id) => `${id}:notInPool`)
    ].join(', ');
    reason = summary || 'no-eligible-match';
  }

  return { todoCount: queued.length, reason, workers, notInPool: [...(state.notInPool ?? [])] };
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

const waitingPoolCard = (c: PoolCard, cards: readonly PoolCard[]): boolean =>
  c.status === 'todo' && c.assignment === 'pool' && !!c.id && !c.assignee && !c.supersededBy && !c.heldAnswer &&
  !isBacklogged(c) && !isCardBlocked(c, cards) && !isWaitingOnLime(c) &&
    !(c as { workerWait?: unknown }).workerWait;

/** Unblocked todo pool cards the pool refuses outright (poolWorkError), which the claim queue never counts. */
export const refusedPoolCount = (cards: readonly PoolCard[], mergeOnly = false, off?: CardOff): number =>
  cards.filter((c) => !off?.(c) && c.status === 'todo' && c.assignment === 'pool' && !!poolWorkError(c) && !mergeOnlyHolds(mergeOnly, c) && waitingPoolCard(c, cards)).length;

/** Why no configured worker could ever start a pool card, or null when it can start, or waits on something that will end
 *  (blocked, Lime, the Boss, a busy worker). */
function stallCause(c: PoolCard, cards: readonly PoolCard[], state: PoolState): string | null {
  if (state.switchedOff?.(c) || !waitingPoolCard(c, cards) || doneAwaitsBoss(c as Parameters<typeof doneAwaitsBoss>[0])) return null;
  const workers = (state.configured ?? state.workers).filter((w) => !isTestsOnlyRole(w.role));
  // The passed-review sweep keeps the review for its busy parker and hands both back when that worker frees up.
  if (c.reviewPassed && workers.some((w) => w.id === answeredParker(c as Parameters<typeof answeredParker>[0]))) return null;
  const project = typeof c.project === 'string' && c.project ? c.project : 'no project';
  const err = poolWorkError(c);
  if (err) {
    const held = c.approveAction ? 'an approve action' : c.reviewPassed ? 'a passed review' : null;
    return held ? `${project} cards with ${held}, which the pool never claims; assign them by hand` : `${project}: ${err}`;
  }
  if (!queuedPoolCard(c)) return null;
  const unknown = poolNeeds(c).filter((n) => !isCardNeed(n));
  if (unknown.length) return `cards needing ${unknown.join(', ')}, which is not a known need`;
  if (state.projectProblem?.(project)) return `cards in project ${project}, which has no usable projects.json entry`;
  const fitting = workers.filter((w) => workerFitsCard(w, c));
  if (fitting.length) {
    const here = fitting.filter((w) => !state.absent?.has(w.id));
    if (!here.length) return `${project} cards that only pinned, keep-running or rosterless workers can take`;
    const why = here.map((w) => state.cannotEverStart?.(w.id, c) ?? null);
    if (why.includes(null)) return null;
    return why.every((x) => x === 'engine')
      ? `${project} cards set to engine ${String((c as { engine?: unknown }).engine)}, which no worker that fits them may run`
      : `${project} cards that every worker that fits them has refused to start`;
  }
  const missing = poolNeeds(c).find((n) => !workers.some((w) => w.needs?.includes(n)));
  if (missing) return `cards needing ${missing}, which no pool worker has`;
  if (!workers.some((w) => takesProject(w.projects, project))) return `cards in project ${project}, which no pool worker takes`;
  return `${project} cards whose kinds and needs no single pool worker covers`;
}

/** The pool's todo cards it cannot start, grouped by cause, largest first. */
function poolStallGroups(cards: readonly PoolCard[], state: PoolState, skipMergeOnlyHeld: boolean): Array<[string, string[]]> {
  const groups = new Map<string, string[]>();
  for (const c of cards) {
    if (skipMergeOnlyHeld && mergeOnlyHolds(!!state.mergeOnly, c)) continue;
    const cause = stallCause(c, cards, state);
    if (cause) groups.set(cause, [...(groups.get(cause) ?? []), c.id as string]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

/** The groups as lines with a count and a few card ids each. */
export function poolStallCauses(cards: readonly PoolCard[], state: PoolState, skipMergeOnlyHeld = false): string[] {
  return poolStallGroups(cards, state, skipMergeOnlyHeld)
    .map(([cause, ids]) => `${ids.length} ${cause} (${ids.slice(0, STALL_EXAMPLE_IDS).join(', ')}${ids.length > STALL_EXAMPLE_IDS ? ', ...' : ''})`);
}

const STALL_EXAMPLE_IDS = 3;
const MAIL_IDS = 10;

/** When the Boss was last told of each cause for each card, kept across restarts. */
export interface ToldCauses { load(): Record<string, number>; save(told: Record<string, number>): void }
/** A reason cards will not start; no cards for a fault or a bad setting. */
export interface UnservableCause { cause: string; cards: readonly string[] }
/** `fresh`: the cards not told of within the repeat interval. */
export type DueCause = UnservableCause & { fresh: readonly string[] };

const toldKeys = (c: UnservableCause): string[] => (c.cards.length ? c.cards : ['']).map((id) => `${c.cause}\n${id}`);

/** Picks the causes to mail: one with a card not told of within the repeat interval. So a newly stuck card mails at
 *  once, and a standing cause at most once per interval. */
export class PoolStallMail {
  private memory: Record<string, number> | null = null;
  constructor(private readonly store: ToldCauses = { load: () => ({}), save: () => {} }) {}

  due(causes: readonly UnservableCause[], now: number, repeatMs: number): DueCause[] {
    const told = (this.memory ??= this.store.load());
    return causes.flatMap((c) => {
      const keys = toldKeys(c);
      const fresh = keys.filter((k) => !(now - told[k] < repeatMs));
      return fresh.length ? [{ ...c, fresh: c.cards.filter((id) => fresh.includes(`${c.cause}\n${id}`)) }] : [];
    });
  }

  /** Called once the mail is sent, so a failed send is tried again. */
  markTold(causes: readonly UnservableCause[], now: number, repeatMs: number): void {
    const next = Object.fromEntries(Object.entries(this.memory ?? this.store.load()).filter(([, at]) => now - at < repeatMs));
    for (const c of causes) for (const k of toldKeys(c)) next[k] = now;
    this.memory = next;
    this.store.save(next);
  }
}

function mailLine({ cause, cards, fresh }: DueCause): string {
  if (!cards.length) return `- ${cause}`;
  const ids = [...fresh, ...cards.filter((id) => !fresh.includes(id))];
  const listed = `${ids.slice(0, MAIL_IDS).join(', ')}${ids.length > MAIL_IDS ? ', ...' : ''}`;
  const added = fresh.length < cards.length ? `, newly stuck: ${fresh.slice(0, MAIL_IDS).join(', ')}` : '';
  return `- ${cards.length} ${cause} (${listed}${added})`;
}

/** Mails the Boss why waiting cards will never start. Runs on every pass, however busy the workers are. */
export function reportUnservable(d: {
  cards: readonly PoolCard[];
  state: PoolState;
  now?: number;
  stallMail?: PoolStallMail;
  mailBoss?: (subject: string, body: string) => void;
  log: (entry: Record<string, unknown>) => void;
}): void {
  if (d.state.closingTime || d.state.restartPending || !d.stallMail || !d.mailBoss) return;
  // Side work: a failure here never stops the pool pass.
  try {
    const now = d.now ?? Date.now();
    const repeatMs = d.state.repeatMs ?? unservableRepeat(undefined).ms;
    const due = d.stallMail.due([
      ...poolStallGroups(d.cards, d.state, true).map(([cause, cards]) => ({ cause, cards })),
      ...(d.state.configProblems ?? []).map((cause) => ({ cause, cards: [] }))
    ], now, repeatMs);
    if (!due.length) return;
    const lines = due.map(mailLine);
    d.mailBoss('Pool cannot start some cards', `These will not start as things stand. A cause is mailed again when another card joins it, and otherwise every ${repeatMs / 3_600_000} hours while it stands.\n${lines.join('\n')}`);
    d.stallMail.markTold(due, now, repeatMs);
    d.log({ kind: 'pool-unservable', causes: lines });
  } catch (e) {
    console.error('[pool] reporting unservable cards failed:', e);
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
  stallMail?: PoolStallMail;
  mailBoss?: (subject: string, body: string) => void;
}

/** Everything runPoolPass does after planPoolClaim: claim, promote the claimed worker, and stall reporting. */
export function settlePoolPass<T extends PoolCard>(d: PoolPassOutcomeDeps<T>): boolean {
  const claimed = !!(d.proposal && d.claim(d.proposal.card, d.proposal.assignee, d.state));
  if (claimed && d.proposal) {
    d.promoteIdle(d.proposal.assignee, workerOnlyWaitsOnLime(d.proposal.assignee, d.cards, d.state.doneHeld, d.state.switchedOff));
    d.log({ kind: 'pool-claimed', card: d.proposal.cardId, agentId: d.proposal.assignee });
    d.noteTasksChanged();
  }
  reportUnservable(d);
  // canLaunch runs a model pick per worker and card, and only the stall message's reason reads it.
  const diag = !claimed ? diagnosePoolNoProposal(d.cards, d.state, { probeLaunch: false }) : null;
  let full: PoolNoProposalDiagnosis | null = null;
  const reason = (): string => (diag ? (full ??= diagnosePoolNoProposal(d.cards, d.state)).reason : '');
  const idleWorkers = diag ? diag.workers.filter((w) => w.idle && !w.onHold && !w.quotaHeld && !w.busyCards).length : 0;
  const stallMsg = d.watch.check({
    todoCount: diag ? diag.todoCount + refusedPoolCount(d.cards, false, d.state.switchedOff) : d.queuedCount,
    idleWorkers,
    reason,
    claimed,
    now: d.now
  });
  if (stallMsg) {
    d.warn(`[pool] ${stallMsg}`);
    const causes = poolStallCauses(d.cards, d.state);
    d.log({ kind: 'pool-stalled', message: stallMsg, todoCount: diag?.todoCount ?? d.queuedCount, idleWorkers, reason: reason(), ...(causes.length ? { causes } : {}) });
  }
  return claimed;
}
