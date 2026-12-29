/**
 * TodoNudger: what a live worker does next when its turn ends (Stop) with todo/doing
 * cards, and when a card lands on it while it sits idle.
 *
 * - Starting a new card closes the session (deps.close): main puts the worker to sleep
 *   and wakes it fresh at once, so the balancer picks the engine for that card and its
 *   start prompt names it. A session is for one card, the first its start prompt names
 *   (card 2478): any open card is new once that card left doing or the open set (done,
 *   blocked, sent back, handed on). Never while that card is doing, never
 *   mid-turn, never when facts.canClose is false (keep running, spawn-request worker).
 *   A done report plus a durable handoff also closes the last card, parking the worker
 *   until its next assignment or mail wakes it fresh.
 * - mayStart() refuses a worker's own move of a card to "doing" when its session was
 *   not started for that card, so a worker cannot chain onto its next card in the turn
 *   that finished the last one; its Stop then closes it for that card. A card that left
 *   doing and came back (a send-back, a rebase, its own block) is refused the same way:
 *   hive.ts hands it to the fresh-start hook, so the next round starts clean.
 * - Otherwise, with no unread mail (the inbox nudge covers that), it is told once to
 *   start its cards (deps.nudge); the same unchanged set at a later Stop means the
 *   nudge was ignored: report it once (deps.ignored), then stay quiet until it changes.
 *   This is what keeps a fresh session that has not touched its cards from looping.
 * - A Stop schedules the check a few seconds out, so the limit beat (which reads the
 *   turn that just ended) can hold the agent first. A turn hook, a permission prompt or
 *   terminal input cancels it and marks the agent busy until its next Stop.
 * - cardsChanged() re-checks idle agents for a close only, for a card assigned to a
 *   worker between turns.
 *
 * No electron import, so the rule is unit-testable.
 */

import { classifyHook } from './workerWake';
import { taskPatchHowTo } from './taskPatch';
import { campToolCall, type CampToolEngine } from '../shared/campToolCall';
import { inReview } from './mergeNote';
import { isCompactionCommand } from '../shared/providerAutomation';
import { openCards, sortOpenCards } from '../shared/openCards';

/** Work order lives in shared/openCards.ts so the renderer's current card reads the same order. */
export { openCards, sortOpenCards };

/** Hook events that mean a turn is running. Stop ends one; Notification is handled apart.
 *  PreInvocation/PostInvocation are agy's, once per model call and several times a turn,
 *  so neither ends a turn: agy 1.2 sends Stop when the turn ends, and none at exit
 *  (test/fixtures/agy-hook-turns.txt). */
export const TURN_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SubagentStop', 'PreInvocation', 'PostInvocation']);

const PASTE_MARKERS = /\x1b\[20[01]~/g;
const ENTER_ONLY = /^\r+$/;

/** xterm's focus in/out reports: the human clicking the window, not input. */
export const FOCUS_REPORT = /^(?:\x1b\[[IO])+$/;
const TERMINAL_REPLY = /^(?:\x1b\]1[01];[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\?997;[12]n|\x1b\[[0-9]+;[0-9]+R|\x1b\[[?>]?[0-9;]+c)+$/;

export function isTerminalUserInput(data: string): boolean {
  return !FOCUS_REPORT.test(data) && !TERMINAL_REPLY.test(data);
}

export function codexTurnBoundary(text: string): { idle: boolean; atMs: number } | null {
  let latest: { idle: boolean; atMs: number } | null = null;
  for (const line of text.split('\n')) {
    try {
      const row = JSON.parse(line);
      if (row.type !== 'event_msg' || !['task_started', 'task_complete', 'user_message'].includes(row.payload?.type)) continue;
      const atMs = Date.parse(row.timestamp);
      if (Number.isFinite(atMs)) latest = { idle: row.payload.type === 'task_complete', atMs };
    } catch { /* a bounded tail may begin with a partial line */ }
  }
  return latest;
}

export interface NudgeScheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** The subset of a tasks.json card the nudge reads. */
export interface NudgeCard {
  id?: string;
  title?: string;
  assignee?: string;
  status?: string;
  project?: string;
  dependsOn?: string[];
  priority?: unknown;
  difficulty?: unknown;
  kind?: unknown;
  createdAt?: string;
  updatedAt?: string;
  notes?: unknown;
  humanQA?: unknown;
  description?: string;
  brief?: string;
}

export interface TodoNudgeFacts {
  /** Live worker: not the Boss or prep assistant, not on hold, limit-held, paused
   *  or archived, and not closing time. */
  eligible: boolean;
  /** Any unread inbox file. A close goes ahead regardless: the fresh start lists it. */
  hasMail: boolean;
  /** openCards(agentId, ledger), less `heldCards`. */
  cards: NudgeCard[];
  /** Open cards whose done still waits in the outbox (hive.offerCards): never nudged, started or closed for,
   *  and one in doing still keeps its session. */
  heldCards?: NudgeCard[];
  /** May be closed and woken fresh: not keep-running, not a spawn-request worker. */
  canClose?: boolean;
  /** The agent's testsReady is being checked: no close and no nudge until the checkpoint has run. */
  awaitingCheck?: boolean;
  /** The session's card left the agent and the next one starts in another folder (hive.sessionStranded). */
  stranded?: boolean;
  /** Opted-in resident worker: stays on one PTY across idle and card boundaries. */
  resident?: boolean;
  /** Assigned blocked/done cards, including their durable handoff. */
  finishedCards?: NudgeCard[];
  /** memory.md was saved during this live session. */
  memoryUpdated?: boolean;
  /** True when outbox messages, patches or work activity was observed main-side. */
  hasWork?: boolean;
  /** Timestamp (ms) of the latest work observed main-side. */
  lastWorkAt?: number;
  /** A guard denied the agent's outbox send (lostSend.ts): the nudge names it, and it counts as new for the loop guard. */
  lostSend?: string;
}

/** What todoNudgeEligible reads about one agent, gathered by main. */
export interface TodoNudgeAgentState {
  hiveEnabled: boolean;
  closingTime: boolean;
  hasPty: boolean;
  registered: boolean;
  archived?: boolean;
  isBoss: boolean;
  isAssistant?: boolean;
  onHold?: boolean;
  limitHeld: boolean;
  paused?: boolean;
  halted?: boolean;
  autoDeliveryPaused?: boolean;
}

export function todoNudgeEligible(s: TodoNudgeAgentState): boolean {
  return s.hiveEnabled && !s.closingTime && s.hasPty && s.registered && !s.archived && !s.isBoss
    && !s.isAssistant && !s.onHold && !s.limitHeld && !s.paused && !s.halted && !s.autoDeliveryPaused;
}

export interface TodoNudgeDeps {
  facts: (agentId: string) => TodoNudgeFacts;
  /** Deliver the nudge; false (or a Promise resolving to false) when it could not be queued,
   *  so nudgedKey stays unlatched and the next retry/Stop tries again. */
  nudge: (agentId: string, cards: NudgeCard[]) => boolean | Promise<boolean>;
  ignored: (agentId: string, cards: NudgeCard[]) => void;
  /** Close the session at a card boundary; false when it could not be
   *  proposed. Cards requiring a fresh session stay on the close path rather
   *  than falling back to nudge. Unset = never close. */
  close?: (agentId: string, cards: NudgeCard[]) => boolean;
  delayMs?: number;
  retryMs?: number;
  refused?: (agentId: string, reason: string) => void;
  /** A Camp restart is pending: no card that is not already doing may start. */
  newWorkHeld?: () => boolean;
  scheduler?: NudgeScheduler;
}

/** Identity of a card set for the loop guard. Cards carry no reliable updatedAt, so a
 *  status change, a notes edit or a new humanQA entry is what counts as a change. */
export function cardSetKey(cards: readonly NudgeCard[]): string {
  return cards
    .map((c) => {
      const notes = typeof c.notes === 'string' ? c.notes.length : c.notes === undefined ? 0 : JSON.stringify(c.notes).length;
      const asks = Array.isArray(c.humanQA) ? c.humanQA.length : 0;
      return `${c.id}:${c.status}:${notes}:${asks}:${c.updatedAt ?? ''}`;
    })
    .sort()
    .join('|');
}

/** A card left waiting in todo or doing keeps its worker nudged, and a doing one stops the restart onto the next card.
 *  A park (task-patch waitingOn, card 2400) takes it out of the worker's open cards until the wait ends. */
export const waitingCardLine = (engine: CampToolEngine): string => `If a card cannot move until something outside you happens, do not leave it todo or doing: park it, and the harness brings it back when the wait ends. With ${campToolCall('patch_my_card', engine)} park the card: for a Camp restart {"id":"<card-id>","waitingOn":{"kind":"restart","why":"<what the restart brings>"}}; for another card use "kind":"card" with "id" naming that card; for a date use "kind":"date" with "until" an ISO time that names its zone (2026-12-09T15:00:00Z). If it waits on a pick from Lime, message boss the decision in one or two sentences instead, so it reaches the ASK ME board. The harness then moves you to your next card.`;

/** Card 2401: a refusal the worker cannot get past goes to the Boss instead of waiting for the next nudge. */
export const HARNESS_REFUSED_LINE = 'If the harness refuses something your instructions told you to do, or you cannot move a card and nothing you do will change that, message boss with what you tried and the refusal instead of waiting for the next nudge.';

/** Process claim (test/process-claims.test.cjs): one card per session. Prompts and docs interpolate it. */
export const NEXT_CARD_CLAIM = 'Once you finish or park a card, end your turn: each card starts in its own fresh session, and the harness restarts you on the next one.';
export const CARD_START_CLAIM = 'Setting that next card to "doing" yourself is refused.';

/** The refusal of a card start that needs a fresh session. A doing card the worker keeps would stop that restart for good, so it is named. */
export function cardStartRefusal(cardId: string, doing: readonly string[], engine: CampToolEngine): string {
  const hold = doing.length
    ? ` The harness cannot restart you while you hold cards in doing: ${doing.map((id) => `\`${id}\``).join(', ')}. For each: call ${campToolCall('finish_card', engine)} if it is finished, or park it with ${campToolCall('patch_my_card', engine)} waitingOn {"kind":"restart","why":"<what the restart brings>"} (or "kind":"card" with "id", or "kind":"date" with "until"); if it waits on Lime, message boss the decision. Then end your turn.`
    : ' End your turn.';
  return `${cardId} starts in a fresh session. Do not work on it here.${hold} The harness closes this session and starts you fresh on ${cardId}. If you are reading this in that fresh session, ignore it.`;
}

const MAX_LISTED = 12;
const clip = (s: string | undefined, n: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** What the worker is told. outboxDir is the agent's absolute, native outbox path. */
export function todoNudgeText(
  cards: readonly NudgeCard[],
  outboxDir: string,
  opts: { engine: CampToolEngine; resident?: boolean; workdir?: string; branch?: string; branchNote?: string; lostSend?: string }
): string {
  const engine = opts?.engine;
  const list = cards.slice(0, MAX_LISTED).map((c) => `- \`${c.id}\` (${c.status}): ${clip(c.title, 120)}`);
  if (cards.length > MAX_LISTED) list.push(`- and ${cards.length - MAX_LISTED} more in your my-tasks.md.`);
  const workspaceLine = opts?.workdir
    ? [`Prepared workspace: \`${opts.workdir}\`${opts.branch ? ` (branch \`${opts.branch}\`)` : ''}.`]
    : [];
  const sessionLine = opts?.resident
    ? 'This resident session stays warm across cards and compacts in place when needed.'
    : NEXT_CARD_CLAIM;
  return [
    ...(opts?.lostSend ? [opts.lostSend] : []),
    'NEXT CARD: your turn ended, and these cards are still assigned to you (in order):',
    ...list,
    ...workspaceLine,
    ...(opts?.branchNote ? [opts.branchNote] : []),
    'Start the first one now (continue it if it is "doing"); set a card to "doing" when you start it.',
    waitingCardLine(engine),
    HARNESS_REFUSED_LINE,
    `If a card is finished, call ${campToolCall('finish_card', engine)} (do not set status "blocked"; the harness runs merge review, then merges it).`,
    sessionLine,
    taskPatchHowTo(engine),
  ].join('\n');
}

export async function deliverResidentTodoNudge(deps: {
  agentId: string;
  cards: readonly NudgeCard[];
  outboxDir: string;
  engine: CampToolEngine;
  prepareCard: () => Promise<{ ok: boolean; cwd?: string; branch?: string; branchNote?: string; error?: string }>;
  isAliveAndIdle: () => boolean;
  jailAllowsCwd?: (cwd: string) => boolean;
  remountRestart?: (cwd: string) => Promise<void> | void;
  sendNudge: (text: string) => boolean;
  lostSend?: string;
}): Promise<boolean> {
  const prep = await deps.prepareCard();
  if (!prep.ok || !deps.isAliveAndIdle()) return false;
  if (prep.cwd && deps.jailAllowsCwd && !deps.jailAllowsCwd(prep.cwd)) {
    await deps.remountRestart?.(prep.cwd);
    return false;
  }
  const text = todoNudgeText(deps.cards, deps.outboxDir, {
    engine: deps.engine,
    resident: true,
    workdir: prep.cwd,
    branch: prep.branch,
    ...(prep.branchNote ? { branchNote: prep.branchNote } : {}),
    ...(deps.lostSend ? { lostSend: deps.lostSend } : {})
  });
  return deps.sendNudge(text);
}

/** The text sent to the boss when an agent is reported for not starting cards.
 *  States each card's real status instead of hardcoding 'todo'. */
export function ignoredTodoNudgeBody(name: string, agentId: string, cards: readonly NudgeCard[]): string {
  const list = cards.map((c) => `${c.id} (${c.status ?? 'todo'})`).join(', ');
  return `${name} (${agentId}) has cards ${list} but is not starting them. It was nudged once and ended its next turn with the same cards unchanged. Check whether they are blocked or need reassigning.`;
}

export const TODO_NUDGE_DELAY_MS = 4000;
export const QUIET_START_IDLE_MS = 30_000;
/** A worker whose only open cards wait on Lime counts as idle for the pool after this long without activity, even when its last hook was a needs-human Notification and no Stop followed (card 2173). */
export const LIME_WAIT_IDLE_MS = 2 * 60_000;

/** Every open card, for the guards that keep a session: a held one in doing is still under way. */
export const withHeld = (f: TodoNudgeFacts): NudgeCard[] => [...f.cards, ...(f.heldCards ?? [])];

const realScheduler: NudgeScheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
};

export class TodoNudger {
  private pending = new Map<string, unknown>();
  /** In-flight async nudge deliveries by agent; prevents duplicate preps and stale latches. */
  private nudging = new Map<string, symbol>();
  /** The card set each agent was last nudged for. */
  private nudgedKey = new Map<string, string>();
  /** Agents already reported to the Boss for their current nudgedKey. */
  private reported = new Set<string>();
  /** Activity sequence number when the nudge was sent. */
  private nudgedSeq = new Map<string, number>();
  /** Timestamp (ms) when the nudge was sent. */
  private nudgedAt = new Map<string, number>();
  /** Timestamp (ms) of the last work observed when the nudge was sent. */
  private nudgedWorkAt = new Map<string, number>();
  /** The open card ids each agent's session was started for. */
  private startedFor = new Map<string, Set<string>>();
  private doneReported = new Set<string>();
  /** Cards this session has worked: doing at its start, or patched by it since. */
  private worked = new Map<string, Set<string>>();
  /** Agents whose last turn ended (Stop) with nothing running since. */
  private idle = new Set<string>();
  /** Agents whose engine last said it waits at the prompt (an idle Notification): a session
   *  typed into that never ran a turn sends no Stop. */
  private promptWaiting = new Set<string>();
  /** Compactions begun while idle: restore idle at their end, since no Stop follows. */
  private compacting = new Set<string>();
  /** Idle agents a close was proposed for; any activity withdraws it. */
  private closing = new Set<string>();
  private closeFailures = new Map<string, { key: string; count: number }>();
  private queuedRefused = new Set<string>();
  private activityAt = new Map<string, number>();
  private activitySeq = new Map<string, number>();
  private sessionBoundaryAt = new Map<string, number>();
  private begunAt = new Map<string, number>();
  /** Cards already doing when the session began: work it may hold, so they keep it open. */
  private begunDoing = new Map<string, Set<string>>();
  private turnSeen = new Set<string>();
  private readonly scheduler: NudgeScheduler;
  private readonly delayMs: number;

  constructor(private readonly deps: TodoNudgeDeps) {
    this.scheduler = deps.scheduler ?? realScheduler;
    this.delayMs = deps.delayMs ?? TODO_NUDGE_DELAY_MS;
  }

  noteHook(agentId: string | undefined, event: string | undefined, message?: string, source?: string): void {
    if (!agentId || !event) return;
    if (event === 'Stop') this.onStop(agentId);
    else if (event === 'PreCompact') this.startCompaction(agentId);
    else if (event === 'PostCompact' || (event === 'SessionStart' && source === 'compact')) this.endCompaction(agentId);
    // The queued /compact submits a prompt without starting a work turn.
    else if (event === 'UserPromptSubmit' && this.compacting.has(agentId)) return;
    else if (TURN_EVENTS.has(event)) this.busy(agentId);
    else if (event === 'Notification' && classifyHook(event, message) === 'needsHuman') this.busy(agentId);
    else if (event === 'Notification') this.promptWaiting.add(agentId);
  }

  /** Bytes written to the agent's terminal from the UI. */
  noteInput(agentId: string | undefined, data = ''): void {
    if (!agentId || !isTerminalUserInput(data)) return;
    // The queue types the command and Enter separately, and may retry Enter.
    if (this.compacting.has(agentId) && ENTER_ONLY.test(data)) return;
    if (this.idle.has(agentId) && isCompactionCommand(data.replace(PASTE_MARKERS, ''))) {
      this.startCompaction(agentId);
      return;
    }
    this.busy(agentId);
  }

  /** Drop a scheduled check; the loop-guard memory stays. */
  cancel(agentId: string): void {
    const h = this.pending.get(agentId);
    if (h !== undefined) this.scheduler.clear(h);
    this.pending.delete(agentId);
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  /** An ended session: nothing about it carries over. */
  forget(agentId: string): void {
    this.cancel(agentId);
    this.nudging.delete(agentId);
    this.nudgedKey.delete(agentId);
    this.reported.delete(agentId);
    this.nudgedSeq.delete(agentId);
    this.nudgedAt.delete(agentId);
    this.nudgedWorkAt.delete(agentId);
    this.startedFor.delete(agentId);
    this.closeFailures.delete(agentId);
    this.queuedRefused.delete(agentId);
    this.activityAt.delete(agentId);
    this.activitySeq.delete(agentId);
    this.sessionBoundaryAt.delete(agentId);
    this.begunAt.delete(agentId);
    this.begunDoing.delete(agentId);
    this.turnSeen.delete(agentId);
    this.doneReported.delete(agentId);
    this.worked.delete(agentId);
    this.idle.delete(agentId);
    this.promptWaiting.delete(agentId);
    this.closing.delete(agentId);
    this.compacting.delete(agentId);
  }

  /** A session starts, handed its open cards in start-prompt order; `doing` ones are already in progress.
   *  Card 2478: the session is for the first card only (the one its start prompt names). */
  begin(agentId: string, cardIds: readonly string[], doing: readonly string[] = [], nowMs = Date.now()): void {
    this.forget(agentId);
    this.startedFor.set(agentId, new Set(cardIds.slice(0, 1)));
    this.worked.set(agentId, new Set(doing.filter((id) => id === cardIds[0])));
    this.begunDoing.set(agentId, new Set(doing));
    this.begunAt.set(agentId, nowMs);
  }

  /** May this worker's session work on `cardId`, given its open cards before the edit?
   *  An untracked session (none begun) may. Card 2478: a session works only the card it was
   *  started for, and only while that card stays doing: one that left doing and came back
   *  (a send-back, a rebase, its own block) needs a fresh session. */
  mayWork(agentId: string, cardId: string, open: readonly NudgeCard[]): boolean {
    const started = this.startedFor.get(agentId);
    const worked = this.worked.get(agentId);
    if (!started || !worked) return true;
    if (this.deps.facts(agentId).resident) {
      worked.add(cardId);
      return true;
    }
    const stillDoing = open.some((c) => String(c.id) === cardId && c.status === 'doing');
    if (!started.has(cardId) || (worked.has(cardId) && !stillDoing)) {
      this.closeFailures.delete(agentId);
      if (this.idle.has(agentId) && !this.pending.has(agentId) && !this.closing.has(agentId)) {
        this.pending.set(agentId, this.scheduler.set(() => {
          this.pending.delete(agentId);
          if (this.idle.has(agentId)) this.check(agentId, true);
        }, this.delayMs));
      }
      return false;
    }
    worked.add(cardId);
    return true;
  }

  /** Ms since the agent's last observed activity or, with none this session, since the session
   *  began (a session that never starts a turn sends no turn event); null when untracked. */
  quietMs(agentId: string, nowMs = Date.now()): number | null {
    const at = this.activityAt.get(agentId) ?? this.begunAt.get(agentId);
    return at === undefined ? null : Math.max(0, nowMs - at);
  }

  isIdle(agentId: string): boolean {
    return this.idle.has(agentId);
  }

  /** True when a live worker is idle for pool claiming: Stop seen, idle Notification received,
   *  or quiet startup with no turn activity for QUIET_START_IDLE_MS. */
  isIdleForPool(agentId: string, nowMs = Date.now(), onlyWaitsOnLime = false): boolean {
    if (this.idle.has(agentId)) return true;
    if (this.compacting.has(agentId) || this.closing.has(agentId)) return false;
    if (!this.startedFor.has(agentId)) return false;
    if (onlyWaitsOnLime) {
      const quiet = this.quietMs(agentId, nowMs);
      if (quiet !== null && quiet >= LIME_WAIT_IDLE_MS) return true;
    }
    if (this.promptWaiting.has(agentId)) return true;
    if (this.turnSeen.has(agentId)) return false;
    // A session handed cards is on its first turn, which may run long with no hook yet.
    if (this.startedFor.get(agentId)?.size) return false;
    const begun = this.begunAt.get(agentId);
    if (begun === undefined) return false;
    if (nowMs < begun) {
      this.begunAt.set(agentId, nowMs);
      return false;
    }
    return nowMs - begun >= QUIET_START_IDLE_MS;
  }

  /** Promote a quiet-start / promptWaiting worker into `idle` so cardsChanged() can close it on claim. */
  promoteIdleForPool(agentId: string, nowMs = Date.now(), onlyWaitsOnLime = false): boolean {
    if (this.idle.has(agentId)) return true;
    if (!this.isIdleForPool(agentId, nowMs, onlyWaitsOnLime)) return false;
    this.idle.add(agentId);
    return true;
  }

  /** Safe compaction boundary: only after Stop or completed idle compaction, never mid-turn,
   *  at startup before the first Stop, while compaction is already in flight, or while closing. */
  canCompact(agentId: string): boolean {
    return this.idle.has(agentId) && !this.compacting.has(agentId) && !this.closing.has(agentId);
  }

  /** Between turns, for a restart or a branch release: its last turn ended, or, holding no
   *  doing card, its engine's last word was that it waits at the prompt. */
  atRest(agentId: string, holdsDoingCard: boolean): boolean {
    return this.idle.has(agentId) || (!holdsDoingCard && this.promptWaiting.has(agentId));
  }

  /** Accept each session boundary once; old completion cannot erase newer input. */
  noteSession(agentId: string, text: string): void {
    const boundary = codexTurnBoundary(text);
    if (!boundary || boundary.atMs <= (this.sessionBoundaryAt.get(agentId) ?? 0)) return;
    this.sessionBoundaryAt.set(agentId, boundary.atMs);
    if (boundary.atMs < (this.activityAt.get(agentId) ?? 0)) return;
    if (boundary.idle) {
      if (!this.idle.has(agentId)) this.onStop(agentId);
    } else this.busy(agentId, boundary.atMs);
  }

  closeRefused(agentId: string, reason: string): boolean {
    if (!this.closing.delete(agentId)) return false;
    this.cancel(agentId);
    this.deps.refused?.(agentId, reason);
    if (reason === 'queued-message') {
      this.queuedRefused.add(agentId);
    } else {
      const f = this.facts(agentId);
      const key = cardSetKey(f.cards);
      const old = this.closeFailures.get(agentId);
      const count = (old?.key === key ? old.count : 0) + 1;
      this.closeFailures.set(agentId, { key, count });
      if (this.idle.has(agentId) && count >= 2) { this.check(agentId, false); return true; }
    }
    if (!this.idle.has(agentId)) return true;
    this.pending.set(agentId, this.scheduler.set(() => {
      this.pending.delete(agentId);
      if (this.idle.has(agentId)) this.check(agentId, false);
    }, this.deps.retryMs ?? 60_000));
    return true;
  }

  /** Renderer message queue emptied after a queued-message close refusal: re-propose now if still idle. */
  queueCleared(agentId: string): void {
    if (!this.queuedRefused.delete(agentId)) return;
    if (!this.idle.has(agentId) || this.closing.has(agentId)) return;
    this.cancel(agentId);
    this.check(agentId, true);
  }

  /** tasks.json changed: an idle agent handed a new card closes for it now. */
  cardsChanged(): void {
    for (const id of this.idle) if (!this.pending.has(id) && !this.closing.has(id)) this.check(id, true);
  }

  /** Mail is about to be typed into this agent. An idle agent that should close for a
   *  new card closes first, so the card gets a fresh session and engine pick; typing the
   *  mail would start a turn on the old session and withdraw the close. True = hold it. */
  holdMail(agentId: string): boolean {
    if (this.closing.has(agentId)) return true;
    if (!this.idle.has(agentId)) return false;
    if (this.pending.has(agentId)) {
      if (!this.shouldClose(agentId)) return false;
      this.cancel(agentId);
    }
    this.check(agentId, true);
    return this.closing.has(agentId);
  }

  /** The proposed close still stands: the agent has done nothing since. */
  closeStands(agentId: string): boolean {
    return this.closing.has(agentId) && this.idle.has(agentId);
  }

  isPending(agentId: string): boolean {
    return this.pending.has(agentId);
  }

  /** A routed done report may arrive after Stop; it must not invent a new turn. */
  noteDone(agentId: string): void {
    this.doneReported.add(agentId);
    this.closeFailures.delete(agentId);
    this.queuedRefused.delete(agentId);
    if (this.idle.has(agentId) && !this.pending.has(agentId) && !this.closing.has(agentId)) {
      this.pending.set(agentId, this.scheduler.set(() => {
        this.pending.delete(agentId);
        if (this.idle.has(agentId)) this.check(agentId, true);
      }, this.delayMs));
    }
  }

  /** Re-read the handoff at proposal and acceptance; active work always wins. */
  finished(agentId: string, f = this.deps.facts(agentId)): boolean {
    if (!f.eligible || withHeld(f).some((c) => c.status === 'doing')
      || !this.doneReported.has(agentId) || !f.memoryUpdated) return false;
    const worked = this.worked.get(agentId);
    return !!f.finishedCards?.some((c) => c.status === 'done'
      || (worked?.has(String(c.id)) && typeof c.brief === 'string' && !!c.brief.trim()
        && inReview(c)));
  }

  shouldClose(agentId: string, f = this.deps.facts(agentId)): boolean {
    if (f.resident || f.awaitingCheck) return false;
    return this.startingNew(agentId, f) || this.finished(agentId, f);
  }

  /** Note work activity by the agent (outbox message, task-patch, commit, etc.). */
  noteWork(agentId: string, atMs = Date.now()): void {
    this.busy(agentId, atMs);
  }

  private busy(agentId: string, atMs = Date.now()): void {
    this.turnSeen.add(agentId);
    this.activityAt.set(agentId, atMs);
    this.activitySeq.set(agentId, (this.activitySeq.get(agentId) ?? 0) + 1);
    this.idle.delete(agentId);
    this.promptWaiting.delete(agentId);
    this.compacting.delete(agentId);
    if (this.closing.has(agentId)) this.closeRefused(agentId, 'agent-activity');
    this.cancel(agentId);
    this.closing.delete(agentId);
  }

  private startCompaction(agentId: string): void {
    if (!this.idle.has(agentId)) return;
    if (this.closing.has(agentId)) this.closeRefused(agentId, 'agent-activity');
    this.cancel(agentId);
    this.idle.delete(agentId);
    this.promptWaiting.delete(agentId);
    this.closing.delete(agentId);
    this.compacting.add(agentId);
  }

  private endCompaction(agentId: string): void {
    if (!this.compacting.delete(agentId)) return;
    this.idle.add(agentId);
    this.check(agentId, true);
  }

  private onStop(agentId: string): void {
    this.turnSeen.add(agentId);
    this.compacting.delete(agentId);
    this.promptWaiting.delete(agentId);
    this.cancel(agentId);
    this.idle.add(agentId);
    this.closing.delete(agentId);
    this.closeFailures.delete(agentId);
    this.queuedRefused.delete(agentId);
    this.pending.set(agentId, this.scheduler.set(() => { this.pending.delete(agentId); this.check(agentId, false); }, this.delayMs));
  }

  /** The agent's next card needs a fresh session (card 2478: one card per session). Once the
   *  session's card left doing, or never was its to start (gone from the open set), any open
   *  card is new, the session's own returning card included. Never while its card is doing.
   *  A stranded session's next card is new even when it was already doing. */
  startingNew(agentId: string, given = this.deps.facts(agentId)): boolean {
    const f = this.visible(given);
    if (!f.eligible) return false;
    // Even a card already in doing cannot be finished from another card's folder.
    if (f.stranded && f.canClose) return true;
    const worked = this.worked.get(agentId);
    // A session never begun treats every doing card as its own.
    if (!worked) return f.cards.some((c) => c.status === 'todo') && !withHeld(f).some((c) => c.status === 'doing');
    // Its own card, or one already doing when it began, may be under work here: never close mid-card.
    if (withHeld(f).some((c) => this.ownDoing(agentId, c) || (c.status === 'doing' && !!this.begunDoing.get(agentId)?.has(String(c.id))))) return false;
    return f.cards.length > 0 && !this.ownPending(agentId, f.cards);
  }

  /** The session's card, in doing: work in progress that keeps the session. */
  private ownDoing(agentId: string, c: NudgeCard): boolean {
    return c.status === 'doing' && !!this.startedFor.get(agentId)?.has(String(c.id));
  }

  /** The session's card is open and the gate would still let this session start it. */
  private ownPending(agentId: string, cards: readonly NudgeCard[]): boolean {
    const own = cards.find((c) => this.startedFor.get(agentId)?.has(String(c.id)));
    return !!own && (own.status === 'doing' || !this.worked.get(agentId)?.has(String(own.id)));
  }

  /** The cards a nudge into this session may name (2392: the nudge and the gate read the same card):
   *  only the session's own card while it may still start it; every card for an untracked or resident session. */
  nudgeCards<T extends NudgeCard>(agentId: string, cards: readonly T[]): T[] {
    if (!this.worked.has(agentId) || this.deps.facts(agentId).resident) return [...cards];
    return this.ownPending(agentId, cards) ? cards.filter((c) => this.startedFor.get(agentId)?.has(String(c.id))) : [];
  }

  /** While a restart is pending Camp starts no turn: no nudge, no close, whatever the card. */
  private visible(f: TodoNudgeFacts): TodoNudgeFacts {
    return this.deps.newWorkHeld?.() ? { ...f, eligible: false } : f;
  }

  private facts(agentId: string): TodoNudgeFacts {
    return this.visible(this.deps.facts(agentId));
  }

  private latchNudge(agentId: string, key: string, lastWorkAt: number | undefined): void {
    this.nudgedKey.set(agentId, key);
    this.reported.delete(agentId);
    this.nudgedSeq.set(agentId, this.activitySeq.get(agentId) ?? 0);
    this.nudgedAt.set(agentId, Date.now());
    if (typeof lastWorkAt === 'number') this.nudgedWorkAt.set(agentId, lastWorkAt);
  }

  private scheduleNudgeRetry(agentId: string): void {
    if (!this.idle.has(agentId) || this.pending.has(agentId) || this.closing.has(agentId)) return;
    this.pending.set(agentId, this.scheduler.set(() => {
      this.pending.delete(agentId);
      if (this.idle.has(agentId)) this.check(agentId, false);
    }, this.deps.retryMs ?? 60_000));
  }

  private check(agentId: string, closeOnly: boolean): void {
    const f = this.facts(agentId);
    if (!f.eligible) return;
    // The check's end sends no turn event of its own, so look again.
    if (f.awaitingCheck) { this.scheduleNudgeRetry(agentId); return; }
    const closeAllowed = !f.resident && !!f.canClose && !!this.deps.close;
    const startingNew = this.startingNew(agentId, f);
    const closeDue = !f.resident && (startingNew || this.finished(agentId, f));
    const requiresFreshSession = startingNew && closeAllowed;
    const failures = this.closeFailures.get(agentId);
    const exhausted = failures?.key === cardSetKey(f.cards) && failures.count >= 2;
    if (closeDue && !exhausted && closeAllowed && this.deps.close) {
      if (this.deps.close(agentId, f.cards)) {
        this.closing.add(agentId);
        this.pending.set(agentId, this.scheduler.set(() => {
          this.pending.delete(agentId);
          this.closeRefused(agentId, 'renderer-timeout');
        }, this.deps.retryMs ?? 60_000));
        return;
      }
      if (requiresFreshSession) {
        this.pending.set(agentId, this.scheduler.set(() => {
          this.pending.delete(agentId);
          if (this.idle.has(agentId)) this.check(agentId, true);
        }, this.deps.retryMs ?? 60_000));
        return;
      }
    }
    if (requiresFreshSession) return;
    if ((closeOnly && !closeDue && !(f.resident && startingNew)) || f.hasMail) return;
    if (!f.cards.length) {
      this.nudgedKey.delete(agentId);
      this.reported.delete(agentId);
      this.nudgedSeq.delete(agentId);
      this.nudgedAt.delete(agentId);
      this.nudgedWorkAt.delete(agentId);
      // A refused done sends no turn event of its own here, so look again.
      if (f.heldCards?.length) this.scheduleNudgeRetry(agentId);
      return;
    }
    if (this.nudging.has(agentId)) return;
    // Card 2478: no NEXT CARD into a session working its own card, and a nudge names only the card the gate allows.
    const cards = closeAllowed ? this.nudgeCards(agentId, f.cards) : f.cards;
    if (closeAllowed && (!cards.length || withHeld(f).some((c) => this.ownDoing(agentId, c)))) return;
    const key = f.lostSend ? `${cardSetKey(cards)}|lost-send` : cardSetKey(cards);
    if (this.nudgedKey.get(agentId) !== key) {
      const res = this.deps.nudge(agentId, cards);
      if (typeof res === 'boolean') {
        if (!res) {
          this.scheduleNudgeRetry(agentId);
          return;
        }
        this.latchNudge(agentId, key, f.lastWorkAt);
        return;
      }
      const token = Symbol('nudge');
      this.nudging.set(agentId, token);
      void Promise.resolve(res).then((delivered) => {
        if (this.nudging.get(agentId) !== token) return;
        this.nudging.delete(agentId);
        if (delivered) {
          this.latchNudge(agentId, key, f.lastWorkAt);
        } else {
          this.scheduleNudgeRetry(agentId);
        }
      }, () => {
        if (this.nudging.get(agentId) !== token) return;
        this.nudging.delete(agentId);
        this.scheduleNudgeRetry(agentId);
      });
      return;
    }
    if (closeOnly || this.reported.has(agentId)) return;
    const hasTodo = cards.some((c) => c.status === 'todo');
    const hasDoing = cards.some((c) => c.status === 'doing');
    if (!hasTodo || hasDoing) return;

    const currentSeq = this.activitySeq.get(agentId) ?? 0;
    const nudgedSeq = this.nudgedSeq.get(agentId) ?? 0;
    const currentActAt = this.activityAt.get(agentId) ?? 0;
    const nudgedAt = this.nudgedAt.get(agentId) ?? 0;
    const prevWorkAt = this.nudgedWorkAt.get(agentId) ?? 0;
    const showedWork = currentSeq > nudgedSeq
      || currentActAt > nudgedAt
      || !!f.hasWork
      || (typeof f.lastWorkAt === 'number' && f.lastWorkAt > Math.max(nudgedAt, prevWorkAt));
    if (showedWork) {
      this.nudgedSeq.set(agentId, currentSeq);
      this.nudgedAt.set(agentId, Date.now());
      if (typeof f.lastWorkAt === 'number') this.nudgedWorkAt.set(agentId, f.lastWorkAt);
      return;
    }

    this.reported.add(agentId);
    this.deps.ignored(agentId, cards);
  }
}
