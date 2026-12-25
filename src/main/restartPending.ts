import { agentClock } from './agentTime';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isBacklogged } from '../shared/backlog';
import { hasOpenAsk } from '../shared/openAsk';
import { type RestartPhase, restartPendingStatus, restartPhaseText } from '../shared/restartPendingStatus';

/** Published in the hive root for the Boss's floor tool; main owns the switch itself. */
export const RESTART_PENDING_FILE = 'restart-pending.json';

/** `busy`: the floor is not idle after all (a worker or maintenance the idle check did not see); the switch stays on. */
type Result = { ok: true } | { ok: false; error: string; busy?: true };

export interface RestartPendingWorker {
  agentId: string;
  cards: string[];
  /** What holds the restart: 'mid-turn', 'in a tool call' or 'waiting on Unity'. */
  why?: string;
  /** The reading behind it: how long it has been quiet, or which tool call has been open how long. */
  detail?: string;
  /** The long job it waits on (a Unity run, a shell call with a declared timeout), when its end is known. */
  job?: string;
  /** When that job ends at the latest, as a clock in the configured zone ("16:00 CST"). */
  eta?: string;
}

/** A live agent with no open tool call, quiet this long, is parked at its prompt
 *  (a refused card start leaves it so): its session ends and it counts as idle. */
export const PARKED_QUIET_MS = 60_000;

/** An open tool call whose terminal has written nothing this long is a count its engine never
 *  closed: a running call redraws its spinner every second. Longer than PARKED_QUIET_MS because
 *  a restart that lands mid-call costs far more than a few minutes' wait. */
export const STALE_TOOL_CALL_MS = 5 * 60_000;

const MS_PER_SEC = 1_000;
const MS_PER_MIN = 60_000;

/** One agent's open tool calls, from the hook stream. */
export interface OpenToolCall {
  agentId: string;
  /** The tools of the calls still open, oldest first; a hook that named none adds nothing. */
  tools?: string[];
  /** Ms since the oldest still-open call began. */
  openMs?: number;
  /** The timed call ending last: its detail (else its tool) and when its declared timeout returns it. */
  job?: string;
  endsAtMs?: number;
}

/** What a PreToolUse hook knows about the call it opens. */
export interface ToolCallStart {
  detail?: string;
  /** A shell call's declared timeout: the call returns by then at the latest. */
  timeoutMs?: number;
}

/** A live session as the floor sees it. */
export interface FloorLive {
  agentId: string;
  idle: boolean;
  /** Ms since its last hook-seen activity, or since its session began when none was seen; null when untracked. */
  quietMs?: number | null;
  /** Ms since its terminal last wrote: a running turn redraws its spinner, tool calls included. */
  outputQuietMs?: number | null;
}

/** Adds each agent with a headless SDK wake in flight to the live set as mid-turn: it has no PTY,
 *  but its turn would be lost to a restart. An agent already live keeps its own entry. */
export function withRunningSdkWakes(live: readonly FloorLive[], agentIds: Iterable<string>, isRunning: (agentId: string) => boolean): FloorLive[] {
  const out = [...live];
  for (const agentId of agentIds) {
    if (isRunning(agentId) && !out.some((l) => l.agentId === agentId)) out.push({ agentId, idle: false, quietMs: 0 });
  }
  return out;
}

/** What the switch ends with: a shutdown (quit). A restart no longer waits for idle: agents resume after it (card 2420). */
export type RestartPendingKind = 'shutdown';

export interface RestartPendingState {
  since: string;
  by: string;
  /** Absent or 'restart' on a switch written before card 2420: it holds nothing. */
  kind?: RestartPendingKind | 'restart';
  /** Cards doing or blocked when the switch went on: a rework or answer may restart them. */
  inFlight: string[];
  /** The last floor snapshot, for the banner. */
  working: RestartPendingWorker[];
  /** Open tool calls and maintenance, each naming who holds it, for the banner. */
  waiting?: string[];
  /** 'gate' while a merge test runs: only the suite lanes are held. Absent on an older switch: it holds turns. */
  phase?: Exclude<RestartPhase, 'settle'>;
  firedAt?: string;
}

export interface FloorWork {
  working: RestartPendingWorker[];
  /** Live agents with only todo or blocked cards, quiet: their sessions end so the floor can idle. */
  parked?: string[];
  inToolCall: string[];
  /** Merge, autobuild or wrap-up in progress. */
  maintenance: string[];
  /** Branches of the merge tests in flight. */
  gates?: string[];
}

interface Card { id?: unknown; status?: unknown; assignee?: unknown; humanQA?: unknown; backloggedAt?: unknown; verifying?: unknown }

function durationText(ms: number): string {
  return ms < MS_PER_MIN ? `${Math.round(ms / MS_PER_SEC)}s` : `${Math.round(ms / MS_PER_MIN)}m`;
}

/** The newest activity of any kind: hook-seen work or terminal output. */
function quietOf(l: FloorLive): number | null {
  const readings = [l.quietMs, l.outputQuietMs].filter((v): v is number => typeof v === 'number');
  return readings.length ? Math.min(...readings) : null;
}

function toolCallDetail(call: OpenToolCall, unityRun: string | undefined): string {
  return [
    ...(call.tools?.length ? [call.tools.join(', ')] : []),
    ...(typeof call.openMs === 'number' ? [`open ${durationText(call.openMs)}`] : []),
    ...(unityRun ? [`Unity run ${unityRun}`] : [])
  ].join(', ');
}

export function floorWork(input: {
  live: readonly FloorLive[];
  bossId: string | null;
  tasks: readonly Card[];
  agents: Record<string, { archived?: boolean } | undefined>;
  inToolCall: readonly OpenToolCall[];
  /** Unity broker runs in flight: an agent waiting on its own run holds however quiet it is. */
  unityRuns?: ReadonlyArray<{ agentId: string; id: string; startedMs?: number; timeoutSec?: number }>;
  maintenance: readonly string[];
}): FloorWork {
  // A doing card is durable (tasks.json, handoff brief, branch): it holds nothing and resumes after the restart.
  // Only a session mid-turn holds, and a quiet one inside an open tool call (a long job) is mid-turn.
  const liveBy = new Map(input.live.map((l) => [l.agentId, l]));
  const unity = new Map((input.unityRuns ?? []).map((r) => [r.agentId, r.id]));
  const unityEnd = new Map((input.unityRuns ?? []).flatMap((r) => (
    typeof r.startedMs === 'number' && typeof r.timeoutSec === 'number' ? [[r.agentId, { job: `Unity run ${r.id}`, endsAtMs: r.startedMs + r.timeoutSec * MS_PER_SEC }] as const] : []
  )));
  const calls = new Map(input.inToolCall.filter((c) => {
    const silent = liveBy.get(c.agentId)?.outputQuietMs;
    return unity.has(c.agentId) || !(typeof silent === 'number' && silent >= STALE_TOOL_CALL_MS);
  }).map((c) => [c.agentId, c]));
  const working: RestartPendingWorker[] = [];
  const parked: string[] = [];
  for (const l of input.live) {
    if (l.idle || l.agentId === input.bossId) continue;
    const call = calls.get(l.agentId);
    const run = unity.get(l.agentId);
    const quiet = quietOf(l);
    // The broker kills a Unity run at its timeout, so its end wins over the shell call waiting on it.
    const long = unityEnd.get(l.agentId) ?? (call?.job && typeof call.endsAtMs === 'number' ? { job: call.job, endsAtMs: call.endsAtMs } : undefined);
    const eta = long ? { job: long.job, eta: agentClock(long.endsAtMs) } : {};
    if (call) working.push({ agentId: l.agentId, cards: [], why: 'in a tool call', detail: toolCallDetail(call, run), ...eta });
    else if (run) working.push({ agentId: l.agentId, cards: [], why: 'waiting on Unity', detail: `run ${run}`, ...eta });
    else if (quiet !== null && quiet >= PARKED_QUIET_MS) parked.push(l.agentId);
    else working.push({ agentId: l.agentId, cards: [], why: 'mid-turn', detail: quiet === null ? 'no activity reading' : `quiet ${durationText(quiet)}` });
  }
  return {
    working: working.sort((a, b) => a.agentId.localeCompare(b.agentId)),
    parked: parked.sort(),
    inToolCall: [...calls.keys()].sort(),
    maintenance: [...input.maintenance]
  };
}

export function floorIdle(work: FloorWork): boolean {
  return !work.working.length && !work.inToolCall.length && !work.maintenance.length;
}

/** What holds the floor besides workers, each line naming its holder. */
export function maintenanceReasons(f: {
  mergesBy: readonly string[];
  /** 'queue': Camp's own build queue; 'lock': the build lock held by a process outside Camp. */
  autobuild: 'queue' | 'lock' | null;
  /** For 'queue': the sha and age of the build, so a stale flag is recognisable. */
  autobuildDetail?: string;
  spawning: readonly string[];
  wrapUp: boolean;
  /** Branches of batch gate suites in flight: a quit would kill them mid-run. */
  gates?: readonly string[];
}): string[] {
  const reasons = f.mergesBy.map((by) => `A merge by ${by} is in progress.`);
  if (f.autobuild === 'queue') reasons.push(`Camp's autobuild is in progress${f.autobuildDetail ? ` (${f.autobuildDetail})` : ''}.`);
  if (f.autobuild === 'lock') reasons.push('An autobuild outside Camp holds the build lock.');
  for (const id of f.spawning) reasons.push(`${id} is starting: a spawn or checkout is in flight.`);
  for (const branch of f.gates ?? []) reasons.push(`A batch gate suite for ${branch} is running.`);
  if (f.wrapUp) reasons.push('Wrap-up is running.');
  return reasons;
}

/** Spawns from their start (fetch, worktree add) until the session runs or the spawn fails:
 *  an agent with no PTY yet is invisible to the live list. */
export class SpawnTracker {
  private open = new Map<string, number>();

  /** The release runs once, however often it is called. */
  begin(agentId: string): () => void {
    this.open.set(agentId, (this.open.get(agentId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.open.get(agentId) ?? 0) - 1;
      if (n > 0) this.open.set(agentId, n); else this.open.delete(agentId);
    };
  }

  active(): string[] {
    return [...this.open.keys()].sort();
  }
}

/** Hook-stream open tool calls per agent. A call a PreToolUse hook denied
 *  gets no PostToolUse, so the turn's Stop closes whatever is still open. */
export class ToolCallTracker {
  private open = new Map<string, Array<{ tool: string | undefined; at: number } & ToolCallStart>>();

  note(agentId: string | undefined, event: string | undefined, tool?: string, atMs = Date.now(), call?: ToolCallStart): void {
    if (!agentId || !event) return;
    if (event === 'PreToolUse') this.open.set(agentId, [...(this.open.get(agentId) ?? []), { tool, at: atMs, ...call }]);
    else if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
      const calls = this.open.get(agentId);
      if (!calls) return;
      // Hooks carry no call id: close the oldest open call of this tool, else the oldest.
      const i = calls.findIndex((c) => c.tool === tool);
      calls.splice(i >= 0 ? i : 0, 1);
      if (!calls.length) this.open.delete(agentId);
    } else if (event === 'Stop' || event === 'SessionStart' || event === 'SessionEnd') this.open.delete(agentId);
  }

  /** Each agent's open calls: the tools, how long the oldest has been open, and the timed call ending last. */
  calls(nowMs = Date.now()): OpenToolCall[] {
    return [...this.open.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([agentId, calls]) => {
      const [last] = calls.flatMap((c) => (typeof c.timeoutMs === 'number' ? [{ call: c, endsAtMs: c.at + c.timeoutMs }] : []))
        .sort((a, b) => b.endsAtMs - a.endsAtMs);
      return {
        agentId,
        tools: calls.flatMap((c) => (c.tool ? [c.tool] : [])),
        openMs: Math.max(0, nowMs - calls[0].at),
        ...(last ? { job: last.call.detail ?? last.call.tool ?? 'a tool call', endsAtMs: last.endsAtMs } : {})
      };
    });
  }

  forget(agentId: string): void {
    this.open.delete(agentId);
  }

  active(): string[] {
    return [...this.open.keys()].sort();
  }
}

export const RESTART_PENDING_REFUSAL = 'A Camp shutdown is pending: new cards wait until Camp starts again. Do not start this card; finish or block the card you are on, then end your turn. The harness starts it after the next start.';

/** A live worker's own start (status to doing) of a card in any status but doing (todo, blocked, rework, review, done: a reopen is a start too), while the switch is on. */
export function restartPendingRefusal(state: RestartPendingState | null, cardId: string, patch: { status?: unknown }, ledger: readonly Card[]): string | null {
  if (!newTurnHeld(state) || patch.status !== 'doing') return null;
  const card = ledger.find((t) => t?.id === cardId);
  if (!card || card.status === 'doing') return null;
  return RESTART_PENDING_REFUSAL;
}

/** The one check every wake path asks: once a pending shutdown has no merge test left to wait for, no new turn starts. A
 *  running turn finishes. */
export function newTurnHeld(state: RestartPendingState | null): boolean {
  return state?.kind === 'shutdown' && state.phase !== 'gate';
}

/** The lanes are held from the request, so once the last gate has ended no other starts and 'tools' is final. */
function phaseWith(phase: RestartPendingState['phase'], work: FloorWork): NonNullable<RestartPendingState['phase']> {
  return phase !== 'tools' && work.gates?.length ? 'gate' : 'tools';
}

/** The parked sessions to end now: none while a merge test runs, since work goes on until it ends. */
export function parkedToEnd(state: RestartPendingState | null, work: FloorWork): string[] {
  return !state || phaseWith(state.phase, work) === 'gate' ? [] : work.parked ?? [];
}

/** Every dormant wake is held while a shutdown is pending: mail and doing cards queue until the next start. */
export function holdsDormantWake(state: RestartPendingState | null, f: { live: boolean; hasMail: boolean; cards: readonly Card[] }): boolean {
  return newTurnHeld(state) && !f.live;
}

/** Why a start is refused while a restart is pending, or null: the one rule spawnAgentCore applies to every start. */
export function spawnHeldByRestart(state: RestartPendingState | null, f: { hasMail: boolean; cards: readonly Card[] }): string | null {
  return holdsDormantWake(state, { live: false, ...f })
    ? 'A Camp shutdown is pending: this start is held and is replayed if the shutdown is cancelled.'
    : null;
}

export function restartPendingLines(state: RestartPendingState | null): string[] {
  if (!state) return [];
  const phase = `${restartPhaseText(state.phase ?? 'tools')} Then`;
  return [
    state.kind === 'shutdown'
      ? `SHUTDOWN PENDING (set by ${state.by} at ${agentClock(state.since)}): ${phase} Camp quits at the first turn boundary, and doing cards resume after the next start.`
      : `RESTART PENDING (set by ${state.by} at ${agentClock(state.since)}): ${phase} Camp restarts at the first turn boundary, and doing cards resume in fresh sessions after it.`,
    restartPendingStatus(state)
  ];
}

export function readRestartPending(root: string): RestartPendingState | null {
  try {
    const parsed = JSON.parse(readFileSync(join(root, RESTART_PENDING_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' && typeof parsed.since === 'string' ? parsed as RestartPendingState : null;
  } catch { return null; }
}

/** A switch left on disk belongs to the process that just ended. */
export function clearRestartPendingAtStart(root: string): boolean {
  const file = join(root, RESTART_PENDING_FILE);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

export interface RestartPendingDeps {
  root: () => string | null;
  /** The restart or shutdown itself; `by` is who set the switch. */
  fire: (by: string, kind: RestartPendingKind, work: FloorWork) => Result | Promise<Result>;
  /** The hold lifted without a restart: start the queued work. */
  released: () => void;
  mailBoss: (subject: string, body: string) => void;
  /** Files a failed restart as a pool card (card 2233); absent, the failure is mailed. */
  fileFailure?: (subject: string, body: string) => void;
  log: (event: Record<string, unknown>) => void;
  /** The published state changed (null = cleared), for the floor view. */
  changed?: (state: RestartPendingState | null) => void;
  now?: () => Date;
}

export class RestartPending {
  private current: RestartPendingState | null = null;

  constructor(private readonly deps: RestartPendingDeps) {}

  state(): RestartPendingState | null {
    return this.current;
  }

  isOn(): boolean {
    return newTurnHeld(this.current);
  }

  /** One switch at a time: a restart and a shutdown never both wait on the floor. */
  set(by: string, ledger: readonly Card[], work: FloorWork, kind: RestartPendingKind): { ok: true; already: boolean } | { ok: false; error: string } {
    if (kind !== 'shutdown') return { ok: false, error: 'Only a shutdown waits for the floor to go idle: restart Camp now, agents resume after it.' };
    if (this.current) {
      if (this.current.kind === kind) return { ok: true, already: true };
      return { ok: false, error: 'A Camp restart is already pending: cancel it before shutting Camp down.' };
    }
    const inFlight = ledger.flatMap((t) => (t && typeof t.id === 'string' && !isBacklogged(t) && (t.status === 'doing' || t.status === 'blocked' || (t.status === 'todo' && !!t.verifying)) ? [t.id] : []));
    this.current = { since: this.now().toISOString(), by, kind, inFlight, working: work.working, phase: phaseWith(undefined, work) };
    this.publish();
    this.deps.log({ kind: 'restart-pending', by, pendingKind: kind, phase: this.current.phase, working: work.working.map((w) => w.agentId) });
    this.check(work);
    return { ok: true, already: false };
  }

  cancel(by: string, reason = 'cancelled'): boolean {
    if (!this.current) return false;
    this.current = null;
    this.publish();
    this.deps.log({ kind: 'restart-pending-cleared', by, reason });
    this.deps.released();
    return true;
  }

  /** Fires the restart the first time the floor is idle; true when this call fired it. */
  check(work: FloorWork): boolean {
    const state = this.current;
    if (!state || state.firedAt) return false;
    const waiting = [...work.inToolCall.map((id) => `${id} is in a tool call.`), ...work.maintenance];
    const phase = phaseWith(state.phase, work);
    if (state.phase !== phase || JSON.stringify(state.working) !== JSON.stringify(work.working) || JSON.stringify(state.waiting ?? []) !== JSON.stringify(waiting)) {
      state.working = work.working;
      state.waiting = waiting;
      state.phase = phase;
      this.publish();
    }
    if (phase === 'gate' || !floorIdle(work)) return false;
    state.firedAt = this.now().toISOString();
    this.publish();
    const kind: RestartPendingKind = 'shutdown';
    this.deps.log({ kind: 'restart-pending-fire', by: state.by, pendingKind: kind });
    const failed = (error: string, busy = false): void => {
      if (this.current !== state) return;
      if (busy) {
        state.firedAt = undefined;
        this.publish();
        this.deps.log({ kind: 'restart-pending-refused', by: state.by, error });
        return;
      }
      this.cancel(state.by, 'restart-failed');
      const fail = this.deps.fileFailure ?? this.deps.mailBoss;
      fail('Camp shutdown did not start', `The floor went idle but the ${kind} was refused: ${error} New work is released.`);
    };
    try {
      const result = this.deps.fire(state.by, kind, work);
      if (result instanceof Promise) void result.then((r) => { if (!r.ok) failed(r.error, r.busy === true); }, (e) => failed(String(e)));
      else if (!result.ok) failed(result.error, result.busy === true);
    } catch (e) { failed(String(e)); }
    return true;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private publish(): void {
    try { this.deps.changed?.(this.current); } catch (e) { console.error('[restart-pending] change listener failed:', e); }
    const root = this.deps.root();
    if (!root) return;
    const file = join(root, RESTART_PENDING_FILE);
    try {
      if (!this.current) { rmSync(file, { force: true }); return; }
      writeFileSync(`${file}.tmp`, JSON.stringify(this.current, null, 2));
      renameSync(`${file}.tmp`, file);
    } catch (e) { console.error('[restart-pending] could not publish:', e); }
  }
}
