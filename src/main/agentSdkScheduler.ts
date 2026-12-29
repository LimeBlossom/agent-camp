/**
 * Wake trigger for the opt-in `agent-sdk` worker engine. Wakes on this engine have no PTY: a
 * main-side beat calls tick(), which wakes every enrolled agent that has work (a todo/doing
 * card, a rework, wake-worthy mail) through AgentSdkWorkerEngine.wake(), one wake per agent at
 * a time, and streams the runner's lines to the agent's pane. Only agents named in the
 * `agentSdkAgents` config list are enrolled; nobody else is ever woken here.
 */

import type { EffortLevel } from '../shared/effort';
import { createHash } from 'node:crypto';
import { currentStep, type StepsCard } from '../shared/cardSteps';
import { dormantWakeReason, START_WORK_LIST_LIMIT, type WakeMessage, type WakeTask } from '../shared/dormantWake';
import type { AgentSdkWakeKind, AgentSdkWakeRequest, AgentSdkWakeResult, WorkerStreamEvent } from './agentSdkWorker';
import { bossFallbackState } from './engineChoice';
import { SdkCostTotals } from './sdkCostTotals';
import { estimateCostUsd } from './pricing';
import { SdkTranscriptBuffer, type SdkTranscriptEntry } from '../shared/sdkTranscript';
import { toolLabel, type SdkContext, type SdkLastWake, type SdkWakeStep } from '../shared/sdkAgentView';

interface SdkTask extends WakeTask, StepsCard {
  createdAt?: string;
  title?: string;
  project?: string;
  description?: string;
  brief?: string;
  sendBacks?: number;
  engine?: string;
}

type SdkMessage = WakeMessage & { rework?: string; subject?: string };

const MS_PER_SEC = 1000;
const COMPLETED_WORK_VERSION = 1;
// Per hive and agent, keep the most recently dispatched card IDs and mail IDs.
export const COMPLETED_WORK_HISTORY_LIMIT = 4096;

/** A card whose last successful wake left it open and unchanged: attempts so far, and when its next retry is due. */
type Retries = Map<string, { count: number; until: number }>;

interface CompletedWork {
  version: typeof COMPLETED_WORK_VERSION;
  tasks: Array<[id: string, fingerprint: string]>;
  messages: string[];
  /** Optional, so receipts written before retries existed still read. */
  incomplete?: Array<[id: string, count: number, until: number]>;
}

function readRetries(value: unknown): Retries {
  const list = Array.isArray(value) ? value : [];
  return new Map(list.filter((e): e is [string, number, number] =>
    Array.isArray(e) && e.length === 3 && typeof e[0] === 'string' && typeof e[1] === 'number' && typeof e[2] === 'number')
    .map(([id, count, until]) => [id, { count, until }]));
}

function readCompletedWork(value: unknown): CompletedWork {
  const work = value as Partial<CompletedWork> | null | undefined;
  if (work?.version === COMPLETED_WORK_VERSION
      && Array.isArray(work.tasks) && work.tasks.every((entry) =>
        Array.isArray(entry) && entry.length === 2 && entry.every((part) => typeof part === 'string'))
      && Array.isArray(work.messages) && work.messages.every((id) => typeof id === 'string')) {
    return { version: COMPLETED_WORK_VERSION, tasks: work.tasks, messages: work.messages, incomplete: [...readRetries(work.incomplete)].map(([id, v]) => [id, v.count, v.until]) };
  }
  return { version: COMPLETED_WORK_VERSION, tasks: [], messages: [], incomplete: [] };
}

function taskFingerprint(task: SdkTask): string {
  // Bookkeeping (notes, result, updatedAt, handoff) can change even on a turn that finished the work.
  const work = [task.createdAt, task.assignee, task.assignment, task.claimId, task.status,
    currentStep(task), task.sendBacks ?? 0, task.title, task.project, task.description];
  return createHash('sha256').update(JSON.stringify(work)).digest('hex');
}

/** The receipt to store, each part capped at its newest entries. */
function completedWorkOf(receipts: ReadonlyMap<string, string>, delivered: ReadonlySet<string>, retries: ReadonlyMap<string, { count: number; until: number }>): CompletedWork {
  return {
    version: COMPLETED_WORK_VERSION,
    tasks: [...receipts].slice(-COMPLETED_WORK_HISTORY_LIMIT),
    messages: [...delivered].slice(-COMPLETED_WORK_HISTORY_LIMIT),
    incomplete: [...retries].slice(-COMPLETED_WORK_HISTORY_LIMIT).map(([id, v]) => [id, v.count, v.until])
  };
}

/** A give-up record ends with the card: closed, or no longer this agent's. A blocked card keeps it. */
function givenUpIsOver(card: SdkTask, agentId: string): boolean {
  return card.assignee !== agentId || card.status === 'done';
}

export interface AgentSdkWorkPick {
  kind: AgentSdkWakeKind;
  taskIds: string[];
  messageIds: string[];
  /** A headless Boss wake: the Boss prompt and tools, not the worker's. Absent for a worker. */
  boss?: boolean;
}

/** A PTY spawn of the Boss waits while its headless SDK wake runs: two Boss sessions must not share the inbox. Returns
 *  the logged reason, or null when the spawn may proceed. A worker spawn is never held here. */
export function bossPtySpawnHold(input: { isBoss: boolean; sdkBossRunning: boolean }): string | null {
  return input.isBoss && input.sdkBossRunning ? 'the Boss headless SDK wake is running; its PTY session starts once that wake ends' : null;
}

/** The Boss's headless fallback state: its PTY rungs are all exhausted or refused, and whether a PTY Boss session is live. */
export interface BossSdkGate {
  id: string;
  exhausted: boolean;
  ptyLive: boolean;
}

/** What wakes `agentId`, or null when it has nothing to do. A rework mail wins, then a doing card, then a todo card, then plain mail. */
export function pickAgentSdkWake(
  agentId: string,
  tasks: readonly WakeTask[],
  inbox: readonly SdkMessage[]
): AgentSdkWorkPick | null {
  const why = dormantWakeReason(agentId, tasks, inbox);
  if (!why) return null;
  return { kind: wakeKind(
    tasks.filter((t) => why.taskIds.includes(String(t.id ?? '?'))),
    inbox.filter((m) => why.messageIds.includes(String(m.id ?? '?')))
  ), ...why };
}

function wakeKind(tasks: readonly WakeTask[], messages: readonly SdkMessage[]): AgentSdkWakeKind {
  if (messages.some(isRework)) return 'rework';
  if (tasks.some((t) => t.status === 'doing')) return 'doing';
  return tasks.length ? 'todo' : 'inbox';
}

function isRework(message: SdkMessage): boolean {
  return typeof message.rework === 'string' && message.rework.trim().length > 0;
}

/** The pane text for a streamed line: xterm needs CRLF line ends. */
export function toPaneText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

/** A running wake's cost so far: the priced turns it has streamed, summed. */
function usdOfWake(p?: { priced: Map<string, number> }): number {
  let total = 0;
  for (const v of p?.priced.values() ?? []) total += v;
  return total;
}

export interface AgentSdkSchedulerDeps {
  /** Agents explicitly enrolled in the engine (config `agentSdkAgents`). */
  enrolled: () => string[];
  /** The model for this wake; `card` is its lead card, absent when only mail woke the agent. */
  modelOf?: (agentId: string, card?: SdkTask) => string | undefined;
  /** The effort for this wake, read for the same lead card as the model. */
  effortOf?: (agentId: string, card?: SdkTask) => EffortLevel;
  /** Why the wake must wait for the engine set on its lead card, or null when it may start. Asked on every beat, so it
   *  must not write a pick row. */
  engineWait?: (agentId: string, card?: SdkTask) => string | null;
  /** True while the agent must not be woken (closing time, a held limit, paused). */
  held?: (agentId: string) => boolean;
  /** True while the agent's done for the card waits in its outbox: finished work, no reason to wake. */
  doneHeld?: (agentId: string, cardId: string) => boolean;
  /** True while the card's project is switched off. */
  heldOff?: (cardId: string) => boolean;
  /** The settled spend per worker, persisted by the app; in memory when none is given. */
  costs?: SdkCostTotals;
  /** The agent's worktree, or undefined when it has none usable. */
  cwdOf: (agentId: string) => string | undefined;
  tasks: () => SdkTask[];
  inbox: (agentId: string) => SdkMessage[];
  /** Optional version key for tasks+inbox; when unchanged between beats, tick() skips per-agent sync IO. Receives the current beat's bossSdk gate so callers do not compute it twice. */
  stateVersion?: (boss?: BossSdkGate) => string;
  /** Hive identity captured at dispatch, so a wake finishing after a hive switch writes to its original hive. */
  workScope?: () => string;
  loadCompletedWork?: (agentId: string, scope: string) => unknown;
  saveCompletedWork?: (agentId: string, value: CompletedWork, scope: string) => void;
  /** The wake prompt for the agent, its pick, and the cards whose last wake ended without done. */
  prompt: (agentId: string, pick: AgentSdkWorkPick, work: { tasks: SdkTask[]; messages: SdkMessage[]; retry: string[] }) => string;
  wake: (req: AgentSdkWakeRequest) => Promise<AgentSdkWakeResult>;
  /** The Boss (Pikachu) as a headless fallback: undefined when Camp has no Boss to consider. */
  bossSdk?: () => BossSdkGate | undefined;
  /** The agent's xterm pane (renderer IPC) and its log file. */
  pane: (agentId: string, text: string) => void;
  log: (event: Record<string, unknown>) => void;
  now?: () => number;
  /** Why the promo-credit reserve (creditsReservedFor) holds every SDK wake now, or null: no wake starts while it does. */
  reserveRefusal?: () => string | null;
  /** Called once when a card is given up after its unfinished wakes: the host mails the Boss and blocks the card. */
  giveUp?: (info: SdkGiveUp) => void;
  /** Called when the scheduler refuses to wake an agent (no worktree, or wake returned exit: 'refused'). */
  onRefused?: (agentId: string) => void;
}

/** A card the scheduler stopped waking: which, after how many unfinished wakes, and the last failed wake's error. */
export interface SdkGiveUp { agentId: string; cardId: string; attempts: number; lastError: string }

/** A failed wake holds the agent for 1 min, doubling per consecutive failure up to 30 min; a refusal (no key, spent ledger) holds at least 5 min. */
export const AGENT_SDK_FAIL_BACKOFF_MS = 60_000;
export const AGENT_SDK_REFUSED_BACKOFF_MS = 300_000;
export const AGENT_SDK_MAX_BACKOFF_MS = 1_800_000;

/** A successful wake that ends with its card still open and unchanged is retried this long after it ended. */
export const AGENT_SDK_INCOMPLETE_RETRY_MS = 600_000;
/** Retries per card before the give-up row: the card then waits for the Boss's no-progress alert, not another wake. */
export const AGENT_SDK_INCOMPLETE_MAX_RETRIES = 3;

/** Context window assumed until a wake's result reports the model's own, and the long-context window a prompt past it implies. */
const SDK_DEFAULT_CONTEXT_WINDOW = 200_000;
const SDK_LONG_CONTEXT_WINDOW = 1_000_000;

/** A running wake that has streamed nothing for this long is stalled for real (matches the no-progress watchdog). */
export const SDK_WAKE_STALL_MS = 600_000;

export interface SdkWakeActivity {
  running: boolean;
  /** Last runner output (or the wake's start); the no-progress watchdog reads this as activity. */
  lastStreamAt: number | null;
  /** Mail that arrived after this wake began: queued for one later serial wake, not lost. */
  queuedMessageIds: string[];
  stalled: boolean;
}

export function sdkWakeActivity(s: Pick<AgentSdkScheduler, 'isRunning' | 'lastStreamAt' | 'queuedMessageIds'>, agentId: string, now: number): SdkWakeActivity {
  const running = s.isRunning(agentId);
  const last = running ? s.lastStreamAt(agentId) : null;
  return { running, lastStreamAt: last, queuedMessageIds: running ? s.queuedMessageIds(agentId) : [], stalled: running && last !== null && now - last > SDK_WAKE_STALL_MS };
}

/** Fleet activity for one agent. A live headless wake streams output that no transcript holds, so its last
 *  stream counts as activity, and a running wake is never "activity unknown" (the codex fallback is for
 *  a codex agent with no reading at all). The newer of the transcript and the stream wins. */
export function fleetActivity(input: {
  provider: string | undefined;
  hasUsage: boolean;
  usageTs: number | undefined;
  sdk: SdkWakeActivity | undefined;
  now: number;
}): { lastActiveSecAgo: number | null; activityUnknown: boolean } {
  const stamps: number[] = [];
  if (typeof input.usageTs === 'number') stamps.push(input.usageTs);
  if (input.sdk?.running && input.sdk.lastStreamAt !== null) stamps.push(input.sdk.lastStreamAt);
  if (stamps.length) return { lastActiveSecAgo: Math.round((input.now - Math.max(...stamps)) / MS_PER_SEC), activityUnknown: false };
  return { lastActiveSecAgo: null, activityUnknown: input.provider === 'codex' && !input.hasUsage };
}

/** The model a headless wake runs on: the tier pick when it is a claude model, else the configured
 *  `agentSdkModels` fallback (the SDK child only speaks claude models). */
export function sdkWakeModel(pick: { provider: string; model?: string } | null | undefined, configured: string | undefined): string | undefined {
  const picked = pick?.provider === 'claude' ? pick.model?.trim() : undefined;
  return picked || configured;
}

/** The fleet activity fields for one agent, reading the live SDK wake from the scheduler. */
export function fleetActivityFor(
  agentId: string,
  provider: string | undefined,
  usage: { ts: number } | undefined,
  now: number,
  s: Pick<AgentSdkScheduler, 'isRunning' | 'lastStreamAt' | 'queuedMessageIds'>
): { lastActiveSecAgo: number | null; activityUnknown: boolean } {
  return fleetActivity({ provider, hasUsage: !!usage, usageTs: usage?.ts, sdk: s.isRunning(agentId) ? sdkWakeActivity(s, agentId, now) : undefined, now });
}

import type { AgentPickRequest, PickCard } from './agentPick';
import type { AgentModelEntry } from '../shared/modelEntry';

export interface SdkWakeModelDeps {
  /** The static `agentSdkModels` entry for the agent. */
  configured: (agentId: string) => string | undefined;
  localOnly: (agentId: string) => boolean;
  /** The roster, read once per call. */
  roster: () => ReadonlyArray<{ id: string; isGod?: boolean; current?: AgentModelEntry }>;
  /** The agent picker, called silently (no boss mail for an ignored pin). */
  choose: (req: AgentPickRequest & { report: false }) => { entry: AgentModelEntry | null };
  /** For a wake with no card: the card to pick for instead of the agent's next one, when that one waits on its set engine. */
  cardlessPick?: (agentId: string) => PickCard | undefined;
  /** Moves a wake's model off Sonnet when the agent's work never runs on it. */
  lift(agentId: string, model: string | undefined): string | undefined;
  /** A failed pick falls back to the configured model; this is told once per agent. */
  onError: (agentId: string, error: unknown) => void;
}

/** The model a headless wake runs on: the picker's entry for the agent (with the Boss's own tier walk when it is the Boss),
 *  else the configured `agentSdkModels` fallback. Never throws: a failed pick must not fail the wake.
 *  A wait for a card's set engine is decided before the wake starts (AgentSdkSchedulerDeps.engineWait), which leaves
 *  that card out; a wake left with mail alone must not be picked for it either (cardlessPick). */
export function sdkWakeModelFor(agentId: string, d: SdkWakeModelDeps, card?: PickCard): string | undefined {
  const configured = d.configured(agentId);
  if (d.localOnly(agentId)) return configured;
  try {
    const view = d.roster().find((v) => v.id === agentId);
    const own = card ?? d.cardlessPick?.(agentId);
    const model = sdkWakeModel(d.choose({ agentId, isGod: view?.isGod === true, current: view?.current, report: false, ...(own ? { card: own } : {}) }).entry, configured);
    return d.lift ? d.lift(agentId, model) : model;
  } catch (e) {
    d.onError(agentId, e);
    return configured;
  }
}

export class AgentSdkScheduler {
  /** The last reserve refusal logged, so a held queue logs once per reason, not per beat. */
  private reservedLogged: string | null = null;
  private readonly running = new Set<string>();
  private readonly streamAt = new Map<string, number>();
  private readonly picked = new Map<string, Set<string>>();
  private readonly failures = new Map<string, { count: number; until: number }>();
  private readonly lastFailure = new Map<string, { exit: string; error: string; at: number }>();
  private readonly completed = new Map<string, CompletedWork>();
  /** The error of each agent's last failed wake, kept past later good wakes so a give-up can name it. */
  private readonly lastError = new Map<string, string>();
  private readonly givenUpCards = new Map<string, { cardId: string; attempts: number; lastError: string; blocked?: boolean }>();
  /** What each running wake is doing: its kind, card, assistant turns so far and latest step. */
  private readonly progress = new Map<string, { wake: AgentSdkWakeKind; cardId: string | null; turns: number; current: SdkWakeStep | null; priced: Map<string, number> }>();
  private readonly transcripts = new SdkTranscriptBuffer();
  /** The cards each running wake was given, lead first: a worker's done during the wake belongs to them (card 1899). */
  private readonly wakeCards = new Map<string, string[]>();
  /** Recent wakes per agent with the time each ran, kept after it ends (card 1914). */
  private readonly wakeSpans = new Map<string, Array<{ startMs: number; endMs?: number; cards: string[] }>>();
  /** The hold reason last logged for each Boss, so a held Boss logs once per hold (card 1904). */
  private readonly bossHeldReason = new Map<string, string>();
  /** The reason last logged for each agent's card waiting on its set engine (keyed agent|card), so a wait logs once. */
  private readonly engineWaitLogged = new Map<string, string>();
  /** How each worker's last wake ended, shown while it is idle. */
  private readonly outcomes = new Map<string, SdkLastWake>();
  private readonly costs: SdkCostTotals;
  constructor(private readonly deps: AgentSdkSchedulerDeps) {
    this.costs = deps.costs ?? new SdkCostTotals({ load: () => ({}), save: () => {} });
  }

  /** The worker's settled spend over its finished wakes. */
  totalUsdOf(agentId: string): number { return this.costs.usdFor(agentId); }

  isRunning(agentId: string): boolean { return this.running.has(agentId); }

  /** The abort handle of each running wake, so the user's Stop can end it. */
  private readonly stops = new Map<string, AbortController>();

  /** Stops the agent's running (or stalled) wake: its runner is killed and the wake ends 'aborted', which holds the
   *  agent back like any failed wake so it is not woken straight again. False when no wake runs. */
  stop(agentId: string): boolean {
    const ac = this.stops.get(agentId);
    if (!ac || ac.signal.aborted) return false;
    ac.abort();
    return true;
  }

  /** A stream event of the running wake: a turn counts, a tool call or reply becomes the current step. */
  /** Context of each worker's latest turn, kept after its wake ends so an idle card still shows it. */
  private readonly contexts = new Map<string, SdkContext>();
  contextOf(agentId: string): SdkContext | undefined { const c = this.contexts.get(agentId); return c && { ...c }; }

  noteEvent(agentId: string, ev: WorkerStreamEvent): void {
    if (ev.t === 'turn' && ev.ctx !== undefined) {
      // The window arrives with the wake's result; until then use the last known one, widening when the prompt outgrows it.
      const known = this.contexts.get(agentId)?.limit ?? SDK_DEFAULT_CONTEXT_WINDOW;
      this.contexts.set(agentId, { tokens: ev.ctx, limit: ev.ctx > known ? SDK_LONG_CONTEXT_WINDOW : known });
    } else if (ev.t === 'context') this.contexts.set(agentId, { tokens: ev.tokens, limit: ev.limit });
    const p = this.progress.get(agentId);
    // Only a running wake streams into the transcript; a stray event after it ended is dropped.
    if (!p) return;
    this.transcripts.append(agentId, ev, (this.deps.now ?? Date.now)());
    if (ev.t === 'usage') {
      // Priced once per message id: a repeated piece of the same message replaces its own figure.
      p.priced.set(ev.messageId, estimateCostUsd(ev.model, { inputTokens: ev.input, outputTokens: ev.output, cacheReadTokens: ev.cacheRead, cacheWriteTokens: ev.cacheCreation }));
      return;
    }
    const at = (this.deps.now ?? Date.now)();
    if (ev.t === 'turn') p.turns += 1;
    else if (ev.t === 'tool') p.current = { label: toolLabel(ev.name, ev.detail), at };
    else if (ev.t === 'text') p.current = { label: 'writing its reply', at };
  }

  progressOf(agentId: string): { wake: string; cardId: string | null; turns: number; current: SdkWakeStep | null; usd: number } | undefined {
    const p = this.progress.get(agentId);
    return p && { wake: p.wake, cardId: p.cardId, turns: p.turns, current: p.current, usd: usdOfWake(p) };
  }

  /** The displayable stream of this agent's latest wake (bounded; a new wake replaces it). */
  transcriptOf(agentId: string): SdkTranscriptEntry[] { return this.transcripts.entries(agentId); }

  lastOutcomeOf(agentId: string): SdkLastWake | undefined { return this.outcomes.get(agentId); }

  /** The cards of this agent's running wake, lead first; [] when no wake runs. */
  wakeCardsOf(agentId: string): string[] { return [...(this.wakeCards.get(agentId) ?? [])]; }

  /** The cards of the wake that was running for `agentId` at `atMs` (a done's file time), even when it has ended since. */
  wakeCardsAt(agentId: string, atMs: number): string[] {
    const spans = this.wakeSpans.get(agentId) ?? [];
    for (let i = spans.length - 1; i >= 0; i--) {
      const s = spans[i];
      if (s.startMs <= atMs && (s.endMs === undefined || atMs <= s.endMs)) return [...s.cards];
    }
    return [];
  }

  /** The runner printed something for this agent's wake: it is alive and progressing. */
  noteStream(agentId: string): void {
    if (this.running.has(agentId)) this.streamAt.set(agentId, (this.deps.now ?? Date.now)());
  }

  lastStreamAt(agentId: string): number | null { return this.streamAt.get(agentId) ?? null; }

  /** Inbox mail that was not part of the running wake's pick. */
  queuedMessageIds(agentId: string): string[] {
    const mine = this.picked.get(agentId);
    if (!mine) return [];
    return this.deps.inbox(agentId).map((m) => String(m.id ?? '?')).filter((id) => !mine.has(id));
  }

  /** Ms left on the agent's failure/refusal hold, 0 when it may be woken. */
  holdRemainingMs(agentId: string): number {
    const f = this.failures.get(agentId);
    return f ? Math.max(0, f.until - (this.deps.now ?? Date.now)()) : 0;
  }

  /** Drop backoff entries that are long expired (a full max-backoff past their hold, so doubling still applies to quick repeat failures) or belong to agents no longer enrolled, so the map cannot grow unbounded. */
  private pruneFailures(enrolled: ReadonlySet<string>): void {
    const now = (this.deps.now ?? Date.now)();
    for (const [id, f] of this.failures) {
      if (!enrolled.has(id) || (f.until + AGENT_SDK_MAX_BACKOFF_MS <= now && !this.running.has(id))) this.failures.delete(id);
    }
    for (const id of this.lastFailure.keys()) if (!enrolled.has(id)) this.lastFailure.delete(id);
  }

  /** The last wake of this agent that did not finish, until a successful wake clears it; the stall notice names it. */
  lastWakeFailure(agentId: string): { exit: string; error: string; at: number } | undefined {
    return this.lastFailure.get(agentId);
  }

  /** The card this agent's scheduler gave up on, while it is open (todo or doing) and so counts as pending work.
   *  The record outlives the block the give-up puts on the card: a card reopened unchanged still matches its
   *  receipt and is not woken, and this is what says why. It ends when the card is dispatched again, closed or
   *  reassigned. */
  givenUp(agentId: string): { cardId: string; attempts: number; lastError: string } | undefined {
    const gaveUpOn = this.givenUpCards.get(agentId);
    if (!gaveUpOn) return undefined;
    // The task view can be partial: a card absent from it keeps its record.
    const card = this.deps.tasks().find((t) => String(t.id ?? '?') === gaveUpOn.cardId);
    if (card && givenUpIsOver(card, agentId)) { this.givenUpCards.delete(agentId); return undefined; }
    if (card && gaveUpOn.blocked && (card.status === 'todo' || card.status === 'doing')) return undefined;
    if (!card || card.status === 'todo' || card.status === 'doing') {
      const { cardId, attempts, lastError } = gaveUpOn;
      return { cardId, attempts, lastError };
    }
    return undefined;
  }

  private hold(agentId: string, refused: boolean): number {
    const count = (this.failures.get(agentId)?.count ?? 0) + 1;
    const base = refused ? AGENT_SDK_REFUSED_BACKOFF_MS : AGENT_SDK_FAIL_BACKOFF_MS;
    const ms = Math.min(AGENT_SDK_MAX_BACKOFF_MS, base * 2 ** (count - 1));
    this.failures.set(agentId, { count, until: (this.deps.now ?? Date.now)() + ms });
    return ms;
  }

  /** True while `card` must wait for the engine set on it. A check that throws holds the card too:
   *  starting could put it on an engine Lime did not choose. */
  private waitsForCardEngine(agentId: string, card: SdkTask): boolean {
    let reason: string | null;
    try { reason = this.deps.engineWait?.(agentId, card) ?? null; }
    catch (e) { reason = `the card engine check failed: ${e instanceof Error ? e.message : String(e)}`; }
    const key = `${agentId}|${card.id ?? ''}`;
    if (!reason) { this.engineWaitLogged.delete(key); return false; }
    if (this.engineWaitLogged.get(key) !== reason) {
      this.engineWaitLogged.set(key, reason);
      this.deps.log({ kind: 'agent-sdk-engine-wait', agentId, ...(card.id ? { card: card.id } : {}), reason });
    }
    return true;
  }

  private saveCompleted(agentId: string, scope: string, key: string, work: CompletedWork): void {
    this.completed.set(key, work);
    try {
      this.deps.saveCompletedWork?.(agentId, work, scope);
    } catch (e) {
      // Keep the receipt for this process even when storage is temporarily unavailable.
      this.deps.log({ kind: 'agent-sdk-receipt-error', agentId, error: String(e) });
    }
  }

  private recordOutcome(agentId: string, cardId: string | null, exit: string, turns: number, costUsd?: number): void {
    this.outcomes.set(agentId, { exit, cardId, turns, costUsd: costUsd ?? null, at: (this.deps.now ?? Date.now)() });
  }

  /** Start a wake for each enrolled agent with work. Resolves with the ids woken once their wakes end. */
  private lastIdleVersion: string | null = null;
  async tick(): Promise<string[]> {
    const d = this.deps;
    const boss = d.bossSdk?.();
    // Before the early returns, so a removed agent's transcript does not linger through an idle or refused stretch.
    this.transcripts.retain(new Set([...d.enrolled(), ...(boss ? [boss.id] : []), ...this.running]));
    const version = d.stateVersion?.(boss);
    if (version !== undefined && version === this.lastIdleVersion) return [];
    const reserved = d.reserveRefusal?.() ?? null;
    if (reserved) {
      this.lastIdleVersion = null;
      if (this.reservedLogged !== reserved) {
        this.reservedLogged = reserved;
        d.log({ kind: 'agent-sdk-wake', ok: false, exit: 'refused', error: reserved });
      }
      return [];
    }
    this.reservedLogged = null;
    const woken: Array<Promise<void>> = [];
    const ids: string[] = [];
    const tasks = d.tasks();
    const now = (d.now ?? Date.now)();
    const scope = d.workScope?.() ?? '';
    const enrolled = new Set(d.enrolled());
    // The Boss is considered even when not enrolled: its headless wake is a fallback, not a config choice.
    if (boss) enrolled.add(boss.id);
    this.pruneFailures(enrolled);
    let anyTransientSkip = false;
    for (const agentId of enrolled) {
      if (this.running.has(agentId) || d.held?.(agentId) || this.holdRemainingMs(agentId) > 0) {
        anyTransientSkip = true;
        continue;
      }
      const isBoss = boss !== undefined && agentId === boss.id;
      const inbox = d.inbox(agentId);
      const why = dormantWakeReason(agentId, tasks, inbox, (id) => d.heldOff?.(id) === true || d.doneHeld?.(agentId, id) === true);
      const taskIds = new Set(why?.taskIds);
      const messageIds = new Set(why?.messageIds);
      const runnable = tasks.filter((t) => taskIds.has(String(t.id ?? '?')));
      const fingerprints = new Map(runnable.map((t) => [String(t.id ?? '?'), taskFingerprint(t)]));
      const key = JSON.stringify([scope, agentId]);
      const completed = this.completed.get(key) ?? readCompletedWork(d.loadCompletedWork?.(agentId, scope));
      this.completed.set(key, completed);
      // The task and inbox views can be partial. Absence from either says nothing about a receipt.
      const receipts = new Map(completed.tasks);
      const delivered = new Set(completed.messages);
      const retries = readRetries(completed.incomplete);
      // A retry is for an open card of this agent. A card absent from a partial view keeps its entry (the cap bounds those).
      const byId = new Map(tasks.map((t) => [String(t.id ?? '?'), t]));
      const gaveUpOn = this.givenUpCards.get(agentId);
      if (gaveUpOn) {
        const t = byId.get(gaveUpOn.cardId);
        if (t && givenUpIsOver(t, agentId)) this.givenUpCards.delete(agentId);
        else if (t && t.status === 'blocked') gaveUpOn.blocked = true;
        else if (t && gaveUpOn.blocked && (t.status === 'todo' || t.status === 'doing')) {
          receipts.delete(gaveUpOn.cardId);
          this.givenUpCards.delete(agentId);
          this.saveCompleted(agentId, scope, key, completedWorkOf(receipts, delivered, retries));
        }
      }
      // A held done ends the wait of an earlier wake: if it leaves the outbox unaccepted, its card is startable at once.
      // Saved, so a done withdrawn while Camp is down frees its card too. The attempt count stays.
      const finished = [...receipts.keys()].filter((id) => byId.get(id)?.assignee === agentId && d.doneHeld?.(agentId, id) === true);
      if (finished.length) {
        for (const id of finished) receipts.delete(id);
        this.saveCompleted(agentId, scope, key, completedWorkOf(receipts, delivered, retries));
      }
      for (const id of [...retries.keys()]) {
        const t = byId.get(id);
        if (t && (t.assignee !== agentId || (t.status !== 'todo' && t.status !== 'doing'))) retries.delete(id);
      }
      const newMail = inbox.filter((m) => {
        const id = String(m.id ?? '?');
        return messageIds.has(id) && !delivered.has(id);
      });
      // A card waiting on its set engine is left out of the wake; the agent's other cards and mail still go.
      const waits = (card: SdkTask): boolean => {
        const held = this.waitsForCardEngine(agentId, card);
        // The engine can come back with no card or mail change, so the wait must not count as an idle beat.
        if (held) anyTransientSkip = true;
        return held;
      };
      const rework = newMail.find((m) => isRework(m) && !runnable.some((t) => t.id === m.rework && waits(t)));
      const reworkCard = rework && runnable.find((t) => t.id === rework.rework);
      // The first card is the one the start prompt directs the worker to take.
      // Keep other rework targets queued for their own fresh wake.
      const messages = newMail.filter((m) => m !== rework && (!isRework(m) || m.rework === rework?.rework));
      if (rework) messages.unshift(rework);
      // Changed work is eligible at once. An unchanged card is eligible only as a due retry of an unfinished wake.
      const dueRetry = (id: string) => (retries.get(id)?.until ?? Infinity) <= now;
      const work = runnable.filter((t) => {
        const id = String(t.id ?? '?');
        const unchanged = receipts.get(id) === fingerprints.get(id);
        return t !== reworkCard && (!unchanged || (retries.has(id) && dueRetry(id))) && !waits(t);
      });
      if (reworkCard) work.unshift(reworkCard);
      const retry = work.map((t) => String(t.id ?? '?')).filter((id) => retries.has(id) && receipts.get(id) === fingerprints.get(id));
      if (!work.length && !messages.length) { this.bossHeldReason.delete(agentId); continue; }
      if (isBoss && !(boss.exhausted && !boss.ptyLive)) {
        // A PTY Boss session owns the inbox while one is live; a free PTY rung is taken before the headless one.
        // One row per hold, not one per tick: a row is written when the hold begins or its reason changes (card 1904).
        const reason = boss.ptyLive ? 'pty-live' : 'pty-not-exhausted';
        if (this.bossHeldReason.get(agentId) !== reason) {
          d.log({ kind: 'agent-sdk-boss-held', agentId, reason });
          this.bossHeldReason.set(agentId, reason);
        }
        continue;
      }
      this.bossHeldReason.delete(agentId);
      const pick: AgentSdkWorkPick = {
        kind: wakeKind(work, messages),
        taskIds: work.map((t) => String(t.id ?? '?')),
        messageIds: messages.map((m) => String(m.id ?? '?')),
        ...(isBoss ? { boss: true } : {})
      };
      // A given-up card that is eligible again (changed work, a rework) is no longer one the scheduler stopped waking.
      if (gaveUpOn && pick.taskIds.includes(gaveUpOn.cardId)) this.givenUpCards.delete(agentId);
      const cwd = d.cwdOf(agentId);
      if (!cwd) {
        const error = 'no worktree for this agent';
        d.log({ kind: 'agent-sdk-wake', agentId, wake: pick.kind, ok: false, exit: 'refused', error });
        this.lastFailure.set(agentId, { exit: 'refused', error, at: (d.now ?? Date.now)() });
        this.hold(agentId, true);
        d.onRefused?.(agentId);
        continue;
      }
      const stopper = new AbortController();
      this.stops.set(agentId, stopper);
      this.running.add(agentId);
      this.streamAt.set(agentId, (this.deps.now ?? Date.now)());
      this.picked.set(agentId, new Set(inbox.map((m) => String(m.id ?? '?'))));
      this.progress.set(agentId, { wake: pick.kind, cardId: pick.taskIds[0] ?? null, turns: 0, current: null, priced: new Map() });
      this.transcripts.reset(agentId);
      this.wakeCards.set(agentId, [...pick.taskIds]);
      const spans = (this.wakeSpans.get(agentId) ?? []).concat([{ startMs: (this.deps.now ?? Date.now)(), cards: [...pick.taskIds] }]).slice(-8);
      this.wakeSpans.set(agentId, spans);
      ids.push(agentId);
      d.pane(agentId, toPaneText(`\n── agent-sdk wake: ${pick.kind} ──\n`));
      woken.push((async () => {
        try {
          const res = await d.wake({ agentId, wake: pick.kind, cwd, prompt: d.prompt(agentId, pick, { tasks: work, messages, retry }), model: d.modelOf?.(agentId, work[0]), effort: d.effortOf?.(agentId, work[0]), fresh: pick.kind === 'rework', signal: stopper.signal, ...(pick.boss ? { boss: true } : {}), ...(pick.taskIds[0] ? { cardId: pick.taskIds[0] } : {}) });
          if (res.ok) {
            this.failures.delete(agentId);
            this.lastFailure.delete(agentId);
            // The lead (the first listed card, the one the start prompt directs the worker to take) is the only card
            // the wake works, so only it counts an attempt toward the cap. A card the wake never reached cannot be
            // given up without being led.
            const lead = pick.taskIds[0];
            const after = new Map(d.tasks().map((t) => [String(t.id ?? '?'), t]));
            // Only the cards the prompt listed (it shows at most START_WORK_LIST_LIMIT). Each gets its dispatch
            // snapshot, lead or not, so an unfinished one is held for its retry interval. Mail or a new card
            // phase arriving mid-wake is still eligible.
            const listed = pick.taskIds.slice(0, START_WORK_LIST_LIMIT);
            // A card whose done is held gets none: the outbox holds it, and it is startable once the done leaves unaccepted.
            const finished = new Set(listed.filter((id) => d.doneHeld?.(agentId, id) === true));
            for (const id of listed) {
              const fingerprint = fingerprints.get(id);
              if (fingerprint) {
                receipts.delete(id);
                if (!finished.has(id)) receipts.set(id, fingerprint);
              }
            }
            const ended = (d.now ?? Date.now)();
            for (const id of listed) {
              const card = after.get(id);
              const dispatched = fingerprints.get(id);
              const unfinished = !!card && (card.status === 'todo' || card.status === 'doing')
                && dispatched !== undefined && taskFingerprint(card) === dispatched;
              if (!unfinished) { retries.delete(id); this.lastError.delete(`${agentId}\0${id}`); continue; }
              if (finished.has(id)) { this.lastError.delete(`${agentId}\0${id}`); continue; }
              // A non-lead keeps its count and gets its retry deadline: it is held, not re-picked every beat,
              // and is led once it is due and first in line.
              if (id !== lead) { retries.set(id, { count: retries.get(id)?.count ?? 0, until: ended + AGENT_SDK_INCOMPLETE_RETRY_MS }); continue; }
              const attempt = (retries.get(id)?.count ?? 0) + 1;
              d.log({ kind: 'agent-sdk-wake-incomplete', agentId, wake: pick.kind, taskIds: [id], attempt });
              retries.delete(id);
              if (attempt > AGENT_SDK_INCOMPLETE_MAX_RETRIES) {
                d.log({ kind: 'agent-sdk-incomplete-giveup', agentId, taskIds: [id], attempts: attempt });
                const info = { agentId, cardId: id, attempts: attempt, lastError: this.lastError.get(`${agentId}\0${id}`) ?? '' };
                this.givenUpCards.set(agentId, { cardId: id, attempts: attempt, lastError: info.lastError });
                try { d.giveUp?.(info); } catch (e) { d.log({ kind: 'agent-sdk-giveup-error', agentId, error: e instanceof Error ? e.message : String(e) }); }
              }
              else retries.set(id, { count: attempt, until: ended + AGENT_SDK_INCOMPLETE_RETRY_MS });
            }
            for (const id of pick.messageIds.slice(0, START_WORK_LIST_LIMIT)) delivered.add(id);
            this.saveCompleted(agentId, scope, key, completedWorkOf(receipts, delivered, retries));
          } else {
            this.lastFailure.set(agentId, { exit: res.exit, error: res.error ?? '', at: (this.deps.now ?? Date.now)() });
            if (pick.taskIds[0]) this.lastError.set(`${agentId}\0${pick.taskIds[0]}`, res.error ?? '');
            const ms = this.hold(agentId, res.exit === 'refused');
            if (res.exit === 'refused') d.onRefused?.(agentId);
            d.log({ kind: 'agent-sdk-backoff', agentId, exit: res.exit, holdMs: ms });
          }
          this.recordOutcome(agentId, pick.taskIds[0] ?? null, res.exit, res.turns, res.costUsd);
          // The wake's real cost settles the total; a wake with no result is charged what its turns priced to.
          this.costs.add(agentId, res.costUsd ?? usdOfWake(this.progress.get(agentId)));
          d.pane(agentId, toPaneText(`\n── ${res.ok ? (res.dormant ? 'done, dormant' : 'done') : `${res.exit}: ${res.error ?? ''}`}${res.costUsd !== undefined ? ` ($${res.costUsd.toFixed(2)}, ${res.turns} turns)` : ''} ──\n`));
        } catch (e) {
          this.hold(agentId, false);
          const error = e instanceof Error ? e.message : String(e);
          this.lastFailure.set(agentId, { exit: 'error', error, at: (this.deps.now ?? Date.now)() });
          if (pick.taskIds[0]) this.lastError.set(`${agentId}\0${pick.taskIds[0]}`, error);
          d.log({ kind: 'agent-sdk-wake', agentId, wake: pick.kind, ok: false, exit: 'error', error });
          this.recordOutcome(agentId, pick.taskIds[0] ?? null, 'error', 0);
          this.costs.add(agentId, usdOfWake(this.progress.get(agentId)));
        } finally { this.stops.delete(agentId); this.running.delete(agentId); this.streamAt.delete(agentId); this.picked.delete(agentId); this.progress.delete(agentId); this.wakeCards.delete(agentId);
          const last = this.wakeSpans.get(agentId)?.at(-1);
          if (last && last.endMs === undefined) last.endMs = (this.deps.now ?? Date.now)(); }
      })());
    }
    this.lastIdleVersion = (version !== undefined && ids.length === 0 && !anyTransientSkip) ? version : null;
    await Promise.all(woken);
    return ids;
  }
}

/** The engine:chooseForAgent answer for an agent-sdk worker: no fresh-start pick, and not a quota wait.
 *  The renderer's freshEngine keeps the current engine on a null entry; the scheduler picks the model at each wake. */
export const SDK_AGENT_MODEL_CHOICE = Object.freeze({
  entry: null,
  quotaBlocked: false,
  reason: 'headless agent-sdk engine: the scheduler picks the model at each wake',
  excluded: [] as never[]
});

export const SDK_AGENT_SPAWN_REFUSAL = 'This agent runs headless on the agent-sdk engine (Console key); it has no terminal to spawn.';

export interface SdkAgentSpawnDeps {
  /** A wake for this agent is in flight (AgentSdkScheduler.isRunning). */
  running: (agentId: string) => boolean;
  /** Start one scheduler beat. */
  beat: () => void;
  log: (event: Record<string, unknown>) => void;
  /** Agents already given their audit row this app run. */
  logged: Set<string>;
}

/** The spawn deps for an SDK agent: the scheduler says whether its wake is in flight, and the beat starts one. */
export function sdkAgentSpawnDeps(scheduler: Pick<AgentSdkScheduler, 'isRunning'>, beat: () => void, log: (event: Record<string, unknown>) => void, logged: Set<string>): SdkAgentSpawnDeps {
  return { running: (agentId) => scheduler.isRunning(agentId), beat, log, logged };
}

/** A PTY spawn for an agent-sdk worker is refused. The scheduler is its route to work, so this starts a beat
 *  unless the agent's wake is already in flight, and writes one spawn-refused row per agent per app run. */
export function routeSdkAgentSpawn(agentId: string, d: SdkAgentSpawnDeps): { ok: false; error: string } {
  if (!d.logged.has(agentId)) {
    try {
      d.log({ kind: 'spawn-refused', agentId, routing: true, reason: 'agent runs headless on the agent-sdk engine (no PTY); routed to the SDK scheduler, logged once per app run' });
      d.logged.add(agentId);
    } catch {
      // The row was not written, so the next refused spawn tries again. The beat below still starts.
    }
  }
  if (!d.running(agentId)) d.beat();
  return { ok: false, error: SDK_AGENT_SPAWN_REFUSAL };
}

/** The Boss's gate for the scheduler: a PTY session that is live or still spawning (unregistered) counts as live (card 1904). */
export function bossSdkGateFor(g: { id: string; exhausted: boolean; ptyLive: boolean; spawning: boolean }): BossSdkGate {
  return { id: g.id, exhausted: g.exhausted, ptyLive: g.ptyLive || g.spawning };
}

/** The Boss's headless fallback gate: exhausted once the shared ladder finds no usable PTY rung (card 1904). */
export function bossSdkGateOf(d: Parameters<typeof bossFallbackState>[0] & { id: string; ptyLive: boolean; spawning: boolean }): BossSdkGate {
  const { exhausted } = bossFallbackState(d);
  return bossSdkGateFor({ id: d.id, exhausted, ptyLive: d.ptyLive, spawning: d.spawning });
}

/** The PTY spawn gate for one start: a Boss start is held while the headless Boss wake runs (card 1904). */
export function bossSpawnHoldFor(bossId: string | null | undefined, isRunning: (id: string) => boolean): (opts: { hive?: { id: string }; id: string }) => string | null {
  return (opts) => bossPtySpawnHold({
    isBoss: !!bossId && (opts.hive?.id ?? opts.id) === bossId,
    sdkBossRunning: !!bossId && isRunning(bossId)
  });
}
