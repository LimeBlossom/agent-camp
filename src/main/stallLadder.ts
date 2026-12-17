import { handedOffCard } from '../shared/settleHandoff';
import type { NoProgressWatch } from './quotaWatch';
import { joinNote } from './taskPatch';

/** The rungs a stalled agent climbs, in order: one nudge, a fresh session, release of its unstarted cards, then the Boss mail. */
export type StallState = 'ok' | 'stalled' | 'nudged' | 'restarted' | 'released' | 'escalated';
export type StallAction = 'none' | 'nudge' | 'restart' | 'release' | 'escalate';

interface Episode { state: StallState; since: number; activity: number; ran: StallAction[] }

export interface StallFacts {
  id: string;
  now: number;
  /** Newest model activity the beat computed for the agent; a value above the episode's start clears it. */
  activity: number;
  /** A live session exists (an inbox or todo nudge can reach it). */
  live: boolean;
  isBoss: boolean;
  quotaBlocked: boolean;
}

/** Per-agent stall ladder (card 2233, docs/STALL-LADDER.md). Pure: the clock is passed in, the side effects are the caller's. */
export class StallLadder {
  private readonly episodes = new Map<string, Episode>();
  constructor(private readonly opts: { rungMs: number }) {}

  /** A stall the watch confirmed starts an episode at its rung 1. */
  start(id: string, now: number, activity: number): void {
    this.episodes.set(id, { state: 'stalled', since: now, activity, ran: [] });
  }

  step(facts: StallFacts): StallAction {
    const ep = this.episodes.get(facts.id);
    if (!ep || ep.state === 'ok' || ep.state === 'escalated') return 'none';
    if (facts.activity > ep.activity) { this.episodes.delete(facts.id); return 'none'; }
    // The Boss is never restarted or released, and a quota stall is not fixed by a restart: straight to the mail.
    if (facts.isBoss || facts.quotaBlocked) return this.advance(ep, 'escalated', 'escalate', facts.now);
    if (ep.state === 'stalled') {
      if (!facts.live) return this.advance(ep, 'restarted', 'restart', facts.now);
      return this.advance(ep, 'nudged', 'nudge', facts.now);
    }
    if (facts.now - ep.since < this.opts.rungMs) return 'none';
    if (ep.state === 'nudged') return this.advance(ep, 'restarted', 'restart', facts.now);
    if (ep.state === 'restarted') return this.advance(ep, 'released', 'release', facts.now);
    return this.advance(ep, 'escalated', 'escalate', facts.now);
  }

  /** The rungs this episode has taken so far, in order. */
  rungsRun(id: string): StallAction[] {
    return [...(this.episodes.get(id)?.ran ?? [])];
  }

  /** The nudge rung typed nothing (no session, or nothing left to send): the rung is not spent waiting, the episode
   *  moves straight on to the restart. True when the caller should run that restart now. */
  nudgeMissed(id: string, now: number): boolean {
    const ep = this.episodes.get(id);
    if (!ep || ep.state !== 'nudged') return false;
    this.advance(ep, 'restarted', 'restart', now);
    return true;
  }

  state(id: string): StallState {
    return this.episodes.get(id)?.state ?? 'ok';
  }

  clear(id: string): void {
    this.episodes.delete(id);
  }

  /** Clears an active episode immediately when real activity exceeds the episode's baseline. */
  clearIfActivity(id: string, activity: number): boolean {
    const ep = this.episodes.get(id);
    if (!ep || activity <= ep.activity) return false;
    this.episodes.delete(id);
    return true;
  }

  private advance(ep: Episode, state: StallState, action: StallAction, now: number): StallAction {
    ep.state = state;
    ep.since = now;
    ep.ran.push(action);
    return action;
  }
}

/** What a ladder nudge saw: the pending work and its card states, when it was sent, and the agent's last work then. */
export interface LadderNudge { key: string; at: number; workAt: number }

/** The agent ran a turn after the ladder nudged it, is at rest again, and did no work on the same unchanged cards: its
 *  cards wait on something outside it, so more nudges, a restart or a release would not move them. */
export function answeredWithoutWork(rec: LadderNudge | undefined, key: string, lastActivityAt: number, workAt: number, atRest: boolean): boolean {
  return !!rec && atRest && rec.key === key && lastActivityAt > rec.at && workAt <= rec.workAt;
}

/** The short idle window applies once per pending set, to a live non-Boss worker at rest whose work the ladder still watches. */
export function usesIdleWindow(o: { watched: boolean; isBoss: boolean; live: boolean; atRest: () => boolean; nudgedKey: string | undefined; pendingKey: string }): boolean {
  return o.watched && !o.isBoss && o.live && o.nudgedKey !== o.pendingKey && o.atRest();
}

/** One beat's per-agent gate: whether the agent answered its nudge with no work (quiet, so the ladder stops watching it),
 *  the pending work the ladder still watches, and whether the short idle window applies. atRest and answered are thunks
 *  that run only when the cheaper conditions hold, and atRest runs at most once. */
export function stallGate<P>(o: { pending: P | null; isBoss: boolean; live: boolean; nudgedKey: string | undefined; pendingKey: string; atRest: () => boolean; answered: () => boolean }): { quiet: boolean; ladderPending: P | null; idleFirst: boolean } {
  let rest: boolean | undefined;
  const atRest = (): boolean => (rest ??= o.atRest());
  const quiet = o.pending !== null && !o.isBoss && o.live && atRest() && o.answered();
  const ladderPending = quiet ? null : o.pending;
  const idleFirst = usesIdleWindow({ watched: ladderPending !== null, isBoss: o.isBoss, live: o.live, atRest, nudgedKey: o.nudgedKey, pendingKey: o.pendingKey });
  return { quiet, ladderPending, idleFirst };
}

interface TodoCard { id?: unknown; status?: unknown; assignee?: unknown; startedAt?: unknown; backloggedAt?: unknown; handedOff?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; workerWait?: unknown }

/** Cards a stalled agent still holds but never started, which the release rung returns to the pool. A card waiting on a
 *  run or a Lime answer is not stalled, so it is left with its owner. */
export function unstartedTodoCardIds(agentId: string, tasks: readonly TodoCard[], waitingSet: ReadonlySet<string>): string[] {
  const ids: string[] = [];
  for (const t of tasks) {
    if (typeof t.id === 'string' && t.assignee === agentId && t.status === 'todo' && !t.startedAt && !t.backloggedAt && !handedOffCard(t) && !waitingSet.has(t.id)) ids.push(t.id);
  }
  return ids;
}

export interface StallRow<T> {
  id: string;
  /** The work the agent waits on, or null when it has none (or is paused). */
  pending: T | null;
  activity: number;
  /** The quiet window before the watch fires; unset is NO_PROGRESS_MS. */
  thresholdMs?: number;
  live: boolean;
  isBoss: boolean;
  /** Read only when the watch fires, so a healthy agent pays nothing for it. */
  quotaBlocked: boolean;
  /** Evaluated only when the watch fires: the stall reason, or undefined when the stream is healthy. */
  reason: () => string | undefined;
  unstarted: () => string[];
  act: {
    /** Whether a nudge was actually delivered; false (now or once settled) skips to the restart rung. */
    nudge: (reason: string) => boolean | Promise<boolean>;
    /** A restart that cannot be issued (no god id) is logged once by the caller; the ladder still counts the rung, so the next rung follows after the window instead of retrying every beat. */
    restart: (reason: string) => boolean | void;
    release: (ids: string[]) => void;
    escalate: (reason: string, pending: T) => void;
  };
}

/** The per-beat ladder check. The watch fires once per stall window; each firing either finds the stream healthy (the
 *  ladder clears) or climbs the ladder by one rung when its time is due. The watch is released after every firing so the
 *  next beat re-checks the same stall, and the ladder, not the watch, decides when the next rung is taken. */
export function runStallLadderBeat<T>(watch: NoProgressWatch, ladder: StallLadder, now: number, rows: Iterable<StallRow<T>>, gate: { held: boolean | (() => boolean) }): void {
  const held = typeof gate.held === 'function' ? gate.held : (): boolean => gate.held as boolean;
  const heldAtStart = held();
  for (const row of rows) {
    // Held (a restart or shutdown is pending): no rung starts a turn, and a lifted hold times a fresh window.
    const pending = heldAtStart ? null : row.pending;
    const fired = watch.check(row.id, pending !== null, row.activity, now, row.thresholdMs);
    if (pending === null) { ladder.clear(row.id); continue; }
    if (!fired) { ladder.clearIfActivity(row.id, row.activity); continue; }
    const reason = row.reason();
    watch.release(row.id);
    if (reason === undefined) { ladder.clear(row.id); continue; }
    if (ladder.state(row.id) === 'ok') ladder.start(row.id, now, row.activity);
    const action = ladder.step({ id: row.id, now, activity: row.activity, live: row.live, isBoss: row.isBoss, quotaBlocked: row.quotaBlocked });
    if (action === 'nudge') {
      // A hold set after the beat began (during the proxy probe, say) makes the nudge type nothing: that is the hold, not
      // a missed nudge, so the episode ends instead of climbing to the restart.
      const missed = (): void => {
        if (held()) { ladder.clear(row.id); return; }
        if (ladder.nudgeMissed(row.id, now)) row.act.restart(reason);
      };
      const sent = row.act.nudge(reason);
      if (sent === false) missed();
      else if (sent instanceof Promise) sent.then((ok) => { if (!ok) missed(); }, missed);
    }
    else if (action === 'restart') row.act.restart(reason);
    else if (action === 'release') { const ids = row.unstarted(); if (ids.length) row.act.release(ids); }
    else if (action === 'escalate') row.act.escalate(reason, pending);
  }
}

export interface CampFailureFilerDeps {
  addTask: (card: Record<string, unknown>) => boolean;
  mailBoss: (subject: string, body: string) => void;
  priority: string;
  now?: () => number;
}

/** Files a pool card for a Camp build or restart failure with a collision-free id, falling back to Boss mail if refused. */
export function createCampFailureFiler(deps: CampFailureFilerDeps): (subject: string, body: string) => void {
  let seq = 0;
  const now = deps.now ?? Date.now;
  return (subject: string, body: string): void => {
    const ms = now();
    const card = {
      id: `camp-failure-${ms.toString(36)}-${(++seq).toString(36)}`,
      title: subject,
      description: body,
      status: 'todo',
      assignment: 'pool',
      dependsOn: [],
      priority: deps.priority,
      createdAt: new Date(ms).toISOString()
    };
    if (!deps.addTask(card)) deps.mailBoss(subject, body);
  };
}

/** Rung 2 helper: logs and issues a forced session restart for a stalled agent. */
export function restartStalledAgent(
  agentId: string,
  reason: string,
  godId: string | undefined,
  restart: (god: string, opts: { agentId: string; reason: string; force: true }) => Promise<unknown>,
  log: (agentId: string, rung: 'restart' | 'restart-skipped', extra: Record<string, unknown>) => void,
  onError: (err: unknown) => void
): boolean {
  if (!godId) { log(agentId, 'restart-skipped', { reason, why: 'no god id' }); return false; }
  log(agentId, 'restart', { reason });
  void restart(godId, { agentId, reason: `Camp stall ladder: ${reason}`, force: true }).catch(onError);
  return true;
}

/** The note a released card carries: who stalled, when, and the rungs that ran before the release. */
export function releaseNote(agentId: string, stalledAt: string, rungsBefore: readonly StallAction[]): string {
  return `Stall ladder released this card to the pool: ${agentId} stalled (${stalledAt}); rungs run before the release: ${rungsBefore.length ? rungsBefore.join(', ') : 'none'}`;
}

/** Adds a note to the card with this id, keeping prior notes (a string or a list of lines) above it. A card not found still gets the note alone. */
export function appendCardNote(
  cards: readonly { id?: string; notes?: unknown }[],
  id: string,
  note: string,
  patchTask: (id: string, patch: Record<string, unknown>) => void
): void {
  const card = cards.find((t) => t?.id === id);
  const next = joinNote(card?.notes, note);
  if (next === undefined) return;
  patchTask(id, { notes: next });
}

/** Rung 3 helper: returns each unstarted todo card to the pool, writes the release note on it and records a stall-ladder release row. */
export function releaseStalledCards(
  agentId: string,
  ids: readonly string[],
  patchTask: (id: string, patch: Record<string, unknown>) => void,
  log: (agentId: string, rung: 'release', extra: Record<string, unknown>) => void,
  releasePatch: () => Record<string, unknown>,
  note: string,
  appendNote: (id: string, note: string) => void
): void {
  for (const id of ids) {
    patchTask(id, { ...releasePatch(), assignment: 'pool' });
    appendNote(id, note);
    log(agentId, 'release', { card: id });
  }
}

export interface ProxyHealthDeps {
  probe: () => Promise<{ ok: boolean; reason?: string; durationMs: number; unreachable?: boolean }>;
  restartProxy: () => Promise<string | null>;
  nudge: () => void;
  logProxyRestart: (details: { probeError?: string; durationMs: number; restartError?: string | null }) => void;
}

/** On "no model activity", health-checks the worker's jail proxy before nudging: if dead, restarts the proxy and logs it instead of nudging the model. */
export async function nudgeOrRestartDeadProxy(
  reason: string,
  deps: ProxyHealthDeps
): Promise<'nudge' | 'proxy-restarted'> {
  if (reason !== 'no model activity') {
    deps.nudge();
    return 'nudge';
  }
  const result = await deps.probe();
  // An upstream 502/504/403 means the proxy is alive; restarting it would kill live model streams.
  if (result.ok || !result.unreachable) {
    deps.nudge();
    return 'nudge';
  }
  const restartError = await deps.restartProxy();
  deps.logProxyRestart({
    probeError: result.reason,
    durationMs: result.durationMs,
    ...(restartError ? { restartError } : {})
  });
  return 'proxy-restarted';
}

export interface StallNudgeSnapshot {
  live: boolean;
  pending: { taskIds: string[]; messageIds: string[] } | null;
  pendingKey: string;
  waitKey: string;
  activityAt: number;
  workAt: number;
  now: number;
}

export interface StallProxyRef {
  ptyId: string;
  sock: string;
  provider: string;
  localOnly: boolean;
}

export interface StallNudgeHandlerDeps {
  getProxy: (agentId: string) => StallProxyRef | undefined;
  probe: (sock: string) => Promise<{ ok: boolean; reason?: string; durationMs: number; unreachable?: boolean }>;
  restartProxy: (agentId: string, expectedPtyId: string) => Promise<string | null>;
  readState: (agentId: string) => StallNudgeSnapshot;
  recordIdleNudged: (agentId: string, pendingKey: string) => void;
  recordLadderNudge: (agentId: string, record: { key: string; at: number; workAt: number }) => void;
  /** Whether anything was typed into the session. */
  sendNudge: (agentId: string, reason: string, pending: { taskIds: string[]; messageIds: string[] }) => boolean | Promise<boolean>;
  logProxyRestart: (agentId: string, details: { reason: string; probeError?: string; durationMs: number; restartError?: string | null }) => void;
  onError?: (agentId: string, err: unknown) => void;
}

/** undelivered: nothing could be typed (no live session, or no nudge left to send), so the ladder moves to its restart. */
export type StallNudgeOutcome = 'nudge' | 'proxy-restarted' | 'skipped' | 'undelivered';

export interface StallNudgeHandler {
  nudge: (agentId: string, reason: string) => Promise<StallNudgeOutcome>;
  isInFlight: (agentId: string) => boolean;
  inFlightPromise: (agentId: string) => Promise<StallNudgeOutcome> | undefined;
}

/** Coordinates stall-ladder rung-1 nudges with an async jail-proxy liveness probe:
 *  - one in-flight probe/restart per agent (re-entrancy guard),
 *  - sets idleStallNudged/ladderNudges only when a nudge is actually sent (never on proxy-restart),
 *  - re-reads live agent state and checks PTY/proxy ownership after the async probe await. */
export function createStallNudgeHandler(deps: StallNudgeHandlerDeps): StallNudgeHandler {
  const inFlight = new Map<string, Promise<StallNudgeOutcome>>();

  const applyNudge = async (agentId: string, reason: string, st: StallNudgeSnapshot): Promise<StallNudgeOutcome> => {
    if (!st.pending) return 'skipped';
    if (!st.live) return 'undelivered';
    if (!(await deps.sendNudge(agentId, reason, st.pending))) return 'undelivered';
    deps.recordIdleNudged(agentId, st.pendingKey);
    deps.recordLadderNudge(agentId, { key: st.waitKey, at: st.now, workAt: st.workAt });
    return 'nudge';
  };

  return {
    isInFlight: (agentId) => inFlight.has(agentId),
    inFlightPromise: (agentId) => inFlight.get(agentId),
    nudge: (agentId, reason) => {
      if (inFlight.has(agentId)) return Promise.resolve('skipped');
      const proxyEntry = deps.getProxy(agentId);
      if (reason !== 'no model activity' || !proxyEntry || proxyEntry.localOnly) {
        return applyNudge(agentId, reason, deps.readState(agentId));
      }
      const initialPtyId = proxyEntry.ptyId;
      const initialSock = proxyEntry.sock;
      const initialActivityAt = deps.readState(agentId).activityAt;
      const run = (async (): Promise<StallNudgeOutcome> => {
        let probeResult: { ok: boolean; reason?: string; durationMs: number; unreachable?: boolean };
        try {
          probeResult = await deps.probe(initialSock);
        } catch (err) {
          deps.onError?.(agentId, err);
          probeResult = { ok: false, reason: String(err), durationMs: 0, unreachable: false };
        }
        const currentProxy = deps.getProxy(agentId);
        if (!currentProxy || currentProxy.ptyId !== initialPtyId) return 'skipped';
        const fresh = deps.readState(agentId);
        if (!fresh.live || !fresh.pending || fresh.activityAt > initialActivityAt) return 'skipped';
        if (!probeResult.ok && probeResult.unreachable) {
          const restartError = await deps.restartProxy(agentId, initialPtyId);
          deps.logProxyRestart(agentId, {
            reason,
            probeError: probeResult.reason,
            durationMs: probeResult.durationMs,
            ...(restartError ? { restartError } : {})
          });
          return 'proxy-restarted';
        }
        return applyNudge(agentId, reason, fresh);
      })().finally(() => {
        if (inFlight.get(agentId) === run) inFlight.delete(agentId);
      });
      inFlight.set(agentId, run);
      return run;
    }
  };
}

export interface StallNudgeSendDeps<C> {
  /** The agent's live pty, if any: with none, nothing can be typed. */
  pty: (agentId: string) => string | undefined;
  /** The pending cards a todo nudge may still name (the todo nudger's guard already applied). */
  todoCards: (agentId: string, taskIds: string[]) => C[];
  sendTodo: (agentId: string, cards: C[]) => boolean | Promise<boolean>;
  sendInbox: (pty: string, agentId: string, messageIds: string[]) => boolean | Promise<boolean>;
  log: (agentId: string, rung: 'nudge', extra: Record<string, unknown>) => void;
  logUndelivered: (agentId: string, extra: Record<string, unknown>) => void;
}

/** Rung 1: the guarded todo nudge for pending cards and the inbox nudge for pending mail, typed into a live session.
 *  The nudge rung row is logged only when something was sent; the result tells the ladder whether the rung counts. */
export async function deliverStallNudge<C>(agentId: string, reason: string, work: { taskIds: string[]; messageIds: string[] }, deps: StallNudgeSendDeps<C>): Promise<boolean> {
  const pty = deps.pty(agentId);
  let cards = 0;
  let messages = false;
  if (pty) {
    const todo = work.taskIds.length ? deps.todoCards(agentId, work.taskIds) : [];
    if (todo.length && await deps.sendTodo(agentId, todo)) cards = todo.length;
    if (work.messageIds.length && await deps.sendInbox(pty, agentId, work.messageIds)) messages = true;
  }
  const extra = { reason, cards: work.taskIds, messages: work.messageIds };
  if (!cards && !messages) { deps.logUndelivered(agentId, { ...extra, pty: !!pty }); return false; }
  deps.log(agentId, 'nudge', extra);
  return true;
}

export interface StallActDeps<T> {
  nudger: Pick<StallNudgeHandler, 'nudge'>;
  restart: (agentId: string, reason: string) => boolean | void;
  release: (agentId: string, ids: string[]) => void;
  escalate: (agentId: string, reason: string, work: T) => void;
}

/** The ladder's side effects for one agent's row, as Camp wires them. */
export function createStallActs<T>(agentId: string, deps: StallActDeps<T>): StallRow<T>['act'] {
  return {
    nudge: (reason) => deps.nudger.nudge(agentId, reason).then((o) => o !== 'undelivered'),
    restart: (reason) => deps.restart(agentId, reason),
    release: (ids) => deps.release(agentId, ids),
    escalate: (reason, work) => deps.escalate(agentId, reason, work)
  };
}
