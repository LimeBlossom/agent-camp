/**
 * The `agent-sdk` worker engine: one wake of a persistent worker (todo / doing / rework /
 * inbox) runs headless through resources/agent-sdk-worker-runner.mjs, billed strictly to the
 * stored Console key (CAMP_CONSOLE_KEY, via CreditsJobBroker.runCamp). It never falls back to
 * the Claude Code subscription or OAuth: with no key, or a spent CreditsLedger, a wake is
 * refused. The worker keeps its lifecycle through its own tools exactly as on the CLI engines
 * (Bash runs the hive CLI for outbox mail, stepDone and testsReady checkpoints); this module
 * only carries the session (resume by tracked sessionId), the per-wake budget/turn cap, the
 * pane stream, credits-usage metering, and dormant/exit handling.
 */

import type { EffortLevel } from '../shared/effort';
import { join } from 'node:path';
import type { JailPlan } from './agentJail';

export type AgentSdkWakeKind = 'todo' | 'doing' | 'rework' | 'inbox';
export const AGENT_SDK_WAKE_KINDS: readonly AgentSdkWakeKind[] = ['todo', 'doing', 'rework', 'inbox'];
export const AGENT_SDK_DEFAULT_MODEL = 'claude-sonnet-5-6';
export const AGENT_SDK_DEFAULT_MAX_BUDGET_USD = 1;
export const AGENT_SDK_DEFAULT_MAX_TURNS = 40;
export const AGENT_SDK_DEFAULT_TIMEOUT_SEC = 1500;
const EVENT_PREFIX = 'WORKER_EVENT ';
const USAGE_PREFIX = 'CREDITS_USAGE ';

export interface AgentSdkWakeRequest {
  agentId: string;
  wake: AgentSdkWakeKind;
  /** The worker's worktree. */
  cwd: string;
  /** The wake prompt: the hive protocol plus the task / inbox mail that woke it. */
  prompt: string;
  /** Aborts the running wake (the user's Stop): the runner child is killed and the wake ends 'aborted'. */
  signal?: AbortSignal;
  systemPrompt?: string;
  model?: string;
  maxBudgetUsd?: number;
  maxTurns?: number;
  /** Start a fresh session instead of resuming the tracked one (a rework restarts on a fresh session). */
  fresh?: boolean;
  /** Extra non-credential env for the run (hive socket, etc.). */
  env?: Record<string, string>;
  /** A headless Boss wake (Pikachu, the PTY ladder exhausted): the Boss prompt and the camp MCP tools. */
  boss?: boolean;
  /** The lead card this wake was woken for: it moves to doing when the wake starts. */
  cardId?: string;
  /** MCP servers the run gets, passed through to the runner payload. Only a Boss wake carries them. */
  mcpServers?: Record<string, unknown>;
  /** CLAUDE_CODE_AUTO_COMPACT_WINDOW for the run (the Boss budget); the runner drops CLAUDE_* keys from env. */
  autoCompactWindow?: number;
  effort?: EffortLevel;
}

export type AgentSdkExit = 'done' | 'error' | 'refused' | 'aborted';

export interface AgentSdkWakeResult {
  ok: boolean;
  exit: AgentSdkExit;
  text: string;
  sessionId?: string;
  costUsd?: number;
  turns: number;
  error?: string;
  resumed: boolean;
  /** The worker has no further work after this wake, so it was set dormant. */
  dormant: boolean;
}

export interface AgentSdkRunRecord {
  agentId: string;
  wake: string;
  models: string[];
  /** No model came back from the runner; `models` is the requested one. */
  requestedOnly?: boolean;
  /** The effort the wake launched with. */
  effort?: EffortLevel;
  start: string;
  end: string;
}

export interface AgentSdkWorkerDeps {
  hasKey: () => boolean;
  /** Why the promo-credit reserve (creditsReservedFor) refuses an SDK wake now, or null. */
  reserveRefusal?: () => string | null;
  runnerScript: () => string;
  sdkDir: () => string;
  /** Per-agent persistent HOME for the SDK session store (holds no login). */
  agentHome: (agentId: string) => string;
  scratchRoot: () => string;
  /** Bills usage rows to `agentId` in log.jsonl as `credits-usage` and the ledger. */
  runCamp: (
    script: string,
    args: string[],
    timeoutSec: number,
    jobId: string,
    opts: { agentId: string; onData: (chunk: string) => void; signal?: AbortSignal; jail?: JailPlan }
  ) => Promise<{ ok: boolean; stdout: string; /** The run was cut short by opts.signal. */ aborted?: boolean; /** Metered spend of this run (cumulative session rows reduced to deltas). */ costUsd?: number }>;
  writePayload: (file: string, json: string) => void;
  removePayload: (file: string) => void;
  getSession: (agentId: string) => string | undefined;
  recordSession: (agentId: string, sessionId: string) => void;
  clearSession?: (agentId: string) => void;
  /** One finished wake: the models it actually ran on and when, for the card record. */
  onRun?: (run: AgentSdkRunRecord) => void;
  /** Worker pane / log sink for streamed lines. */
  pane: (agentId: string, text: string) => void;
  /** Each parsed stream event of a running wake (the live action and turn count the floor shows). */
  event?: (agentId: string, ev: WorkerStreamEvent) => void;
  log: (event: Record<string, unknown>) => void;
  /** A wake that runs (past the refusals) has started on its lead card: the card moves to doing. */
  started?: (agentId: string, cardId: string) => void;
  /** True while the worker still has todo/doing/rework tasks or wake-worthy mail. */
  hasMoreWork?: (agentId: string) => boolean;
  setDormant?: (agentId: string) => void;
  /** A failed or refused wake: the worker is exited, not dormant. */
  onExit?: (agentId: string, reason: string) => void;
  /** The worker jail for this wake (card 3122): no plan for an agent outside sandboxedAgents; an
   *  error refuses the wake, which never runs unjailed. release() stops the jail's proxy. */
  jail?: (agentId: string, cwd: string) => Promise<{ ok: true; plan?: JailPlan; release: () => void } | { ok: false; error: string }>;
  /** A wake that ran has ended, however it ended: its session's card state is dropped. */
  sessionEnded?: (agentId: string) => void;
  defaults?: () => { maxBudgetUsd?: number; maxTurns?: number; model?: string; timeoutSec?: number };
  now?: () => number;
}

export interface AgentSdkPayload {
  agentId: string;
  wake: AgentSdkWakeKind;
  cwd: string;
  homeDir: string;
  prompt: string;
  systemPrompt?: string;
  model: string;
  maxBudgetUsd: number;
  maxTurns: number;
  sessionId?: string;
  env?: Record<string, string>;
  mcpServers?: Record<string, unknown>;
  autoCompactWindow?: number;
  effort?: EffortLevel;
}

const posNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);

/** The runner payload for one wake. Pure: the spawn/resume contract the tests pin. */
export function buildAgentSdkPayload(
  req: AgentSdkWakeRequest,
  opts: { homeDir: string; sessionId?: string; defaults?: { maxBudgetUsd?: number; maxTurns?: number; model?: string } }
): AgentSdkPayload {
  const d = opts.defaults ?? {};
  return {
    agentId: req.agentId,
    wake: req.wake,
    cwd: req.cwd,
    homeDir: opts.homeDir,
    prompt: req.prompt,
    ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
    model: req.model?.trim() || d.model?.trim() || AGENT_SDK_DEFAULT_MODEL,
    maxBudgetUsd: posNum(req.maxBudgetUsd) ?? posNum(d.maxBudgetUsd) ?? AGENT_SDK_DEFAULT_MAX_BUDGET_USD,
    maxTurns: posInt(req.maxTurns) ?? posInt(d.maxTurns) ?? AGENT_SDK_DEFAULT_MAX_TURNS,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(req.env ? { env: req.env } : {}),
    ...(req.mcpServers ? { mcpServers: req.mcpServers } : {}),
    ...(req.autoCompactWindow !== undefined ? { autoCompactWindow: req.autoCompactWindow } : {}),
    ...(req.effort ? { effort: req.effort } : {})
  };
}

/** One runner stream event: the session id, an assistant turn, a reply text, or a tool call (its input's detail line). */
export type WorkerStreamEvent =
  | { t: 'session'; sessionId: string }
  | { t: 'turn'; ctx?: number }
  | { t: 'context'; tokens: number; limit: number }
  | { t: 'text'; text: string }
  | { t: 'tool'; name: string; detail?: string }
  /** One assistant message's usage, keyed by its message id (a message can arrive in several stream pieces). */
  | { t: 'usage'; messageId: string; model: string; input: number; output: number; cacheRead: number; cacheCreation: number }
  | { t: 'result'; text: string; isError: boolean };

/** A WORKER_EVENT line as a typed event, or null for any other line. */
export function parseWorkerEvent(line: string): WorkerStreamEvent | null {
  if (!line.startsWith(EVENT_PREFIX)) return null;
  try {
    const ev = JSON.parse(line.slice(EVENT_PREFIX.length)) as Record<string, unknown>;
    if (ev.t === 'turn') return { t: 'turn', ...(typeof ev.ctx === 'number' && Number.isFinite(ev.ctx) && ev.ctx >= 0 ? { ctx: ev.ctx } : {}) };
    if (ev.t === 'context' && typeof ev.tokens === 'number' && typeof ev.limit === 'number' && ev.tokens >= 0 && ev.limit > 0) return { t: 'context', tokens: ev.tokens, limit: ev.limit };
    if (ev.t === 'session' && typeof ev.sessionId === 'string') return { t: 'session', sessionId: ev.sessionId };
    if (ev.t === 'text' && typeof ev.text === 'string') return { t: 'text', text: ev.text };
    if (ev.t === 'usage' && typeof ev.messageId === 'string' && ev.messageId && typeof ev.model === 'string') {
      const count = (k: string): number => { const v = ev[k]; return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0; };
      return { t: 'usage', messageId: ev.messageId, model: ev.model, input: count('input'), output: count('output'), cacheRead: count('cacheRead'), cacheCreation: count('cacheCreation') };
    }
    if (ev.t === 'tool' && typeof ev.name === 'string') return { t: 'tool', name: ev.name, ...(typeof ev.detail === 'string' ? { detail: ev.detail } : {}) };
    if (ev.t === 'result' && typeof ev.text === 'string') return { t: 'result', text: ev.text, isError: ev.isError === true };
    return null;
  } catch { return null; }
}

export interface ParsedWorkerOutput {
  text: string;
  sessionId?: string;
  costUsd?: number;
  turns: number;
  isError: boolean;
  error?: string;
  usage?: Record<string, unknown>;
  /** The models the session actually ran on, as the runner read them from the SDK result. */
  models?: string[];
}

export function parseAgentSdkOutput(stdout: string): ParsedWorkerOutput {
  const lines = stdout.split(/\r?\n/);
  const begin = lines.indexOf('WORKER_RESULT_BEGIN');
  const end = begin >= 0 ? lines.lastIndexOf('WORKER_RESULT_END') : -1;
  const text = begin >= 0 && end > begin ? lines.slice(begin + 1, end).join('\n').trim() : '';
  let sessionId: string | undefined;
  let costUsd: number | undefined;
  let turns = 0;
  let isError = false;
  let error: string | undefined;
  let usage: Record<string, unknown> | undefined;
  let models: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith(EVENT_PREFIX)) {
      try {
        const ev = JSON.parse(line.slice(EVENT_PREFIX.length)) as { t?: string; sessionId?: unknown };
        if (ev.t === 'session' && typeof ev.sessionId === 'string' && ev.sessionId) sessionId = ev.sessionId;
      } catch { /* not an event */ }
    } else if (line.startsWith(USAGE_PREFIX)) {
      try {
        const u = JSON.parse(line.slice(USAGE_PREFIX.length)) as Record<string, unknown>;
        usage = u;
        if (Array.isArray(u.models_used)) models = [...new Set([...(models ?? []), ...u.models_used.filter((m): m is string => typeof m === 'string' && !!m.trim())])];
        if (typeof u.session_id === 'string' && u.session_id) sessionId = u.session_id;
        if (typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd)) costUsd = (costUsd ?? 0) + u.cost_usd;
        if (typeof u.num_turns === 'number' && Number.isFinite(u.num_turns)) turns += u.num_turns;
        if (u.is_error === true) isError = true;
        if (typeof u.error === 'string' && u.error.trim()) { isError = true; error = u.error.trim(); }
        if (typeof u.subtype === 'string' && u.subtype.startsWith('error')) { isError = true; error ??= u.subtype; }
      } catch { /* not usage */ }
    }
  }
  return { text, ...(sessionId ? { sessionId } : {}), ...(costUsd !== undefined ? { costUsd } : {}), turns, isError, ...(error ? { error } : {}), ...(usage ? { usage } : {}), ...(models?.length ? { models } : {}) };
}

/** One pane line for a streamed runner line, or null for a line that is not an event. */
export function formatPaneLine(line: string): string | null {
  if (!line.startsWith(EVENT_PREFIX)) return null;
  try {
    const ev = JSON.parse(line.slice(EVENT_PREFIX.length)) as { t?: string; text?: string; name?: string; input?: string };
    if (ev.t === 'text' && ev.text) return ev.text;
    if (ev.t === 'tool') return `[${ev.name}] ${ev.input ?? ''}`;
    if (ev.t === 'session') return null;
  } catch { /* fallthrough */ }
  return null;
}

const RESUME_MISS_RE = /no conversation found|session.*not found|could not resume/i;

export class AgentSdkWorkerEngine {
  /** Running wakes: agent id to the folder the run works in. */
  private readonly active = new Map<string, string>();

  constructor(private readonly deps: AgentSdkWorkerDeps) {}

  /** True while this agent's headless wake is running (the PTY Boss spawn waits on it). */
  isActive(agentId: string): boolean {
    return this.active.has(agentId);
  }

  /** The folder this agent's running wake works in, or null. */
  runCwd(agentId: string): string | null {
    return this.active.get(agentId) ?? null;
  }

  async wake(req: AgentSdkWakeRequest): Promise<AgentSdkWakeResult> {
    const d = this.deps;
    const refuse = (error: string): AgentSdkWakeResult => {
      d.log({ kind: 'agent-sdk-wake', agentId: req.agentId, wake: req.wake, ok: false, exit: 'refused', error });
      d.onExit?.(req.agentId, error);
      return { ok: false, exit: 'refused', text: '', turns: 0, error, resumed: false, dormant: false };
    };
    if (!req.agentId || !AGENT_SDK_WAKE_KINDS.includes(req.wake)) return refuse(`invalid wake request (${req.agentId || 'no agent'}, ${req.wake})`);
    if (this.active.has(req.agentId)) return refuse(`agent ${req.agentId} already has an agent-sdk wake in progress`);
    const reserved = d.reserveRefusal?.();
    if (reserved) return refuse(`agent-sdk worker refused: ${reserved}`);
    if (!d.hasKey()) return refuse('agent-sdk worker refused: no Console key is stored as apikey:anthropic, and it never falls back to the subscription');
    const defaults = d.defaults?.() ?? {};

    this.active.set(req.agentId, req.cwd);
    let jail: { plan?: JailPlan; release: () => void } | undefined;
    try {
      // A headless Boss wake is not a worker: it never takes the worker jail.
      if (d.jail && !req.boss) {
        const j = await d.jail(req.agentId, req.cwd);
        if (!j.ok) return refuse(`agent-sdk worker refused: Agent sandbox: ${j.error}`);
        jail = j;
      }
      if (req.cardId) d.started?.(req.agentId, req.cardId);
      const startedAt = new Date((d.now ?? Date.now)()).toISOString();
      let session = req.fresh ? undefined : d.getSession(req.agentId);
      let out = await this.runOnce(req, session, defaults, jail?.plan);
      // A resume-miss retry is a second metered run: its cost and turns add to the first, as the ledger was charged both.
      let earlier: { costUsd?: number; turns: number } = { turns: 0 };
      if (out.aborted) return this.abortedResult(req, out.parsed, !!session);
      if (session && out.parsed.isError && RESUME_MISS_RE.test(`${out.parsed.error ?? ''} ${out.stdout}`)) {
        d.clearSession?.(req.agentId);
        d.log({ kind: 'agent-sdk-resume-miss', agentId: req.agentId, sessionId: session });
        session = undefined;
        earlier = { costUsd: out.parsed.costUsd, turns: out.parsed.turns };
        out = await this.runOnce(req, undefined, defaults, jail?.plan);
        if (out.aborted) return this.abortedResult(req, out.parsed, false);
      }
      const { parsed, ok: procOk } = out;
      if (earlier.costUsd !== undefined) parsed.costUsd = (parsed.costUsd ?? 0) + earlier.costUsd;
      parsed.turns += earlier.turns;
      const ok = procOk && !parsed.isError;
      if (parsed.sessionId) d.recordSession(req.agentId, parsed.sessionId);
      const error = ok ? undefined : (parsed.error || out.stdout.trim().slice(0, 300) || 'agent-sdk wake failed');
      d.log({
        kind: 'agent-sdk-wake', agentId: req.agentId, wake: req.wake, ok, exit: ok ? 'done' : 'error',
        resumed: !!session, turns: parsed.turns, ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
        ...(error ? { error } : {})
      });
      try {
        const named = parsed.models?.length ? parsed.models : undefined;
        const asked = req.model?.trim() || defaults.model?.trim() || AGENT_SDK_DEFAULT_MODEL;
        d.onRun?.({ agentId: req.agentId, wake: req.wake, models: named ?? [asked], ...(named ? {} : { requestedOnly: true }), ...(req.effort ? { effort: req.effort } : {}), start: startedAt, end: new Date((d.now ?? Date.now)()).toISOString() });
      } catch { /* the card record never fails a wake */ }
      let dormant = false;
      if (ok) {
        if (d.hasMoreWork && !d.hasMoreWork(req.agentId)) { d.setDormant?.(req.agentId); dormant = !!d.setDormant; }
      } else {
        d.onExit?.(req.agentId, error ?? 'agent-sdk wake failed');
      }
      return {
        ok, exit: ok ? 'done' : 'error', text: parsed.text, ...(parsed.sessionId ?? session ? { sessionId: parsed.sessionId ?? session } : {}),
        ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}), turns: parsed.turns,
        ...(error ? { error } : {}), resumed: !!session, dormant
      };
    } catch (e) {
      return refuse(e instanceof Error ? e.message : String(e));
    } finally {
      this.active.delete(req.agentId);
      try { jail?.release(); } catch { /* the wake's result stands */ }
      try { d.sessionEnded?.(req.agentId); } catch { /* bookkeeping never fails a wake */ }
    }
  }

  /** A wake the user stopped: logged, not an engine failure (no onExit), and its spend so far is already metered. */
  private abortedResult(req: AgentSdkWakeRequest, parsed: ReturnType<typeof parseAgentSdkOutput>, resumed: boolean): AgentSdkWakeResult {
    const error = 'stopped by the user';
    this.deps.log({ kind: 'agent-sdk-wake', agentId: req.agentId, wake: req.wake, ok: false, exit: 'aborted', turns: parsed.turns, ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}), error });
    return { ok: false, exit: 'aborted', text: parsed.text, turns: parsed.turns, ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}), error, resumed, dormant: false };
  }

  private async runOnce(req: AgentSdkWakeRequest, sessionId: string | undefined, defaults: NonNullable<ReturnType<NonNullable<AgentSdkWorkerDeps['defaults']>>>, jail?: JailPlan) {
    const d = this.deps;
    const payload = buildAgentSdkPayload(req, { homeDir: d.agentHome(req.agentId), sessionId, defaults });
    const started = (d.now ?? Date.now)();
    const safe = req.agentId.replace(/[^A-Za-z0-9._-]/g, '_');
    const jobId = `agent-sdk-${safe}-${started}`;
    const file = join(d.scratchRoot(), 'agent-sdk-wakes', `${jobId}.json`);
    d.writePayload(file, JSON.stringify(payload));
    let carry = '';
    const onData = (chunk: string): void => {
      carry += chunk;
      const lines = carry.split('\n');
      carry = lines.pop() ?? '';
      for (const l of lines) {
        const ev = parseWorkerEvent(l);
        if (ev) d.event?.(req.agentId, ev);
        const p = formatPaneLine(l);
        if (p) d.pane(req.agentId, p + '\n');
      }
    };
    try {
      const res = await d.runCamp(d.runnerScript(), [file, d.sdkDir()], defaults.timeoutSec ?? AGENT_SDK_DEFAULT_TIMEOUT_SEC, jobId, { agentId: req.agentId, onData, ...(req.signal ? { signal: req.signal } : {}), ...(jail ? { jail } : {}) });
      onData('\n');
      const parsed = parseAgentSdkOutput(res.stdout);
      // Result rows of a resumed session are cumulative: the metered delta replaces their sum.
      if (res.costUsd !== undefined) parsed.costUsd = res.costUsd;
      return { ok: res.ok, stdout: res.stdout, parsed, aborted: res.aborted === true };
    } finally {
      try { d.removePayload(file); } catch { /* best effort */ }
    }
  }
}
