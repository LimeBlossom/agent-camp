import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AGENT_PROVIDER_PRESETS } from '../shared/agentProvider';
import type { OpenToolCall } from './restartPending';

// Card task-20261208164242-2417 (restart stage 1a): before a Camp restart tears down, write one row per
// live agent to <hive>/restart-resume.json so the next boot (stage 1b, bootResume.ts) can resume each
// session in place, and drain long tool calls instead of holding the restart for an idle floor.

/** Under the hive root; the next boot renames it to restart-resume.consumed.json once read. */
export const RESTART_RESUME_FILE = 'restart-resume.json';
/** A tool call open longer than this holds the restart; a shorter one is cut. */
export const DRAIN_TOOL_CALL_MS = 30_000;
/** The longest a restart waits for tool calls, counted from the start of its tool phase (the wrap-up). */
export const DRAIN_CAP_MS = 5 * 60_000;
export const DRAIN_POLL_MS = 1_000;
/** A suite lane gate in flight (HiveManager.batchGateRun). */
export interface DrainGate { since: number; branch: string }

/** A live agent as index.ts sees it at restart time. */
export interface ResumeLiveAgent { agentId: string; engine: string; cwd: string; sessionId: string | null; model: string | null; cardId: string | null; step: number | null }
export interface RestartResumeRow {
  agentId: string; isBoss: boolean; engine: string; sessionId: string | null; resumable: boolean; why?: string;
  cardId: string | null; step: number | null; cwd: string; model: string | null;
  openTool: { name: string | null; startedAt: string; openMs: number } | null;
}
export interface RestartResumeFile { version: 1; writtenAt: string; restartToken: string | null; fromSha: string | null; toSha: string | null; agents: RestartResumeRow[] }
export interface RestartMeta { restartToken?: string | null; fromSha?: string | null; toSha?: string | null }
export interface DrainCall { agentId: string; tool: string | null; openMs: number }
export interface DrainVerdict { ready: boolean; capped: boolean; holding: DrainCall[]; cut: DrainCall[]; cancelled?: boolean }
/** What a restart waited for before its tool phase, for the restart-drain row. */
export interface PriorWaits { gateWaitMs: number; settleMs: number }

/** True when the engine's preset can reopen a session by id (a resume flag or subcommand). */
export function engineCanResume(engine: string): boolean {
  const p = AGENT_PROVIDER_PRESETS.find((x) => x.id === engine);
  return !!(p && (p.resumeFlag || p.resumeSubcommand));
}

/** The record: every live agent, resumable or not (`why` says why not), with its open tool call. */
export function buildRestartResume(input: RestartMeta & { nowMs: number; bossId: string | null; live: readonly ResumeLiveAgent[]; inToolCall: readonly OpenToolCall[] }): RestartResumeFile {
  const calls = new Map(input.inToolCall.map((c) => [c.agentId, c]));
  const agents = input.live.map((l): RestartResumeRow => {
    const why = !l.sessionId ? 'no session id' : !engineCanResume(l.engine) ? `engine ${l.engine} cannot resume` : undefined;
    const c = calls.get(l.agentId);
    const openMs = c?.openMs ?? 0;
    return {
      agentId: l.agentId, isBoss: l.agentId === input.bossId, engine: l.engine, sessionId: l.sessionId ?? null, resumable: !why,
      ...(why ? { why } : {}),
      cardId: l.cardId ?? null, step: l.step ?? null, cwd: l.cwd, model: l.model ?? null,
      openTool: c ? { name: c.tools?.[0] ?? null, startedAt: new Date(input.nowMs - openMs).toISOString(), openMs } : null
    };
  });
  return { version: 1, writtenAt: new Date(input.nowMs).toISOString(), restartToken: input.restartToken ?? null, fromSha: input.fromSha ?? null, toSha: input.toSha ?? null, agents };
}

/** Writes the record atomically (temp file, then rename) and returns its path. */
export function writeRestartResume(root: string, file: RestartResumeFile): string {
  mkdirSync(root, { recursive: true });
  const path = join(root, RESTART_RESUME_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
  return path;
}

/** The record, or null when it is missing, unreadable or of another version. */
export function readRestartResume(root: string): RestartResumeFile | null {
  try {
    const f = JSON.parse(readFileSync(join(root, RESTART_RESUME_FILE), 'utf8'));
    return f && f.version === 1 && Array.isArray(f.agents) ? f : null;
  } catch { return null; }
}

/** Ready once no call outside a Unity run has been open over DRAIN_TOOL_CALL_MS, or at the cap.
 *  `cut` lists the calls a restart now would cut. */
export function drainVerdict(input: { inToolCall: readonly OpenToolCall[]; unityAgents: Iterable<string>; requestedAtMs: number; nowMs: number }): DrainVerdict {
  const unity = new Set(input.unityAgents);
  const all = input.inToolCall.map((c): DrainCall => ({ agentId: c.agentId, tool: c.tools?.[0] ?? null, openMs: c.openMs ?? 0 }));
  const holding = all.filter((c) => !unity.has(c.agentId) && c.openMs > DRAIN_TOOL_CALL_MS);
  if (!holding.length) return { ready: true, capped: false, holding: [], cut: all };
  if (input.nowMs - input.requestedAtMs >= DRAIN_CAP_MS) return { ready: true, capped: true, holding: [], cut: all };
  return { ready: false, capped: false, holding, cut: all.filter((c) => !holding.includes(c)) };
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until no suite lane gate is in flight, or the restart is cancelled. It has no cap of its own: each lane ends its
 *  run at its own bound (card 914). */
export async function waitForGate(deps: { gate: () => unknown; isCancelled: () => boolean; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<{ cancelled: boolean; gateWaitMs: number }> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const start = now();
  for (;;) {
    if (deps.isCancelled()) return { cancelled: true, gateWaitMs: now() - start };
    if (!deps.gate()) return { cancelled: false, gateWaitMs: now() - start };
    await sleep(DRAIN_POLL_MS);
  }
}

export interface RestartResumerDeps {
  root: () => string | null; bossId: () => string | null; live: () => ResumeLiveAgent[];
  openCalls: (nowMs: number) => OpenToolCall[]; unityAgents: () => Iterable<string>; log: (e: Record<string, unknown>) => void;
  /** The oldest suite lane gate in flight, or null. */
  batchGate?: () => DrainGate | null;
  now?: () => number; sleep?: (ms: number) => Promise<void>;
}

export class RestartResumer {
  constructor(private readonly deps: RestartResumerDeps) {}
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private snapshot(meta: RestartMeta = {}): RestartResumeFile {
    const nowMs = this.now();
    return buildRestartResume({ ...meta, nowMs, bossId: this.deps.bossId(), live: this.deps.live(), inToolCall: this.deps.openCalls(nowMs) });
  }
  /** The agents a restart now would resume in place. */
  resumable(): Set<string> {
    return new Set(this.snapshot().agents.filter((a) => a.resumable).map((a) => a.agentId));
  }
  /** The gate phase: waits for the suite lane gate in flight. Turns and spawns go on meanwhile. */
  waitGate(isCancelled: () => boolean): Promise<{ cancelled: boolean; gateWaitMs: number }> {
    return waitForGate({ gate: () => this.deps.batchGate?.() ?? null, isCancelled, now: () => this.now(), sleep: this.deps.sleep });
  }
  /** The tool phase: polls until drainVerdict is ready or the restart is cancelled; logs restart-drain once. startedAtMs is
   *  when new turns began to be held. */
  async drainTools(startedAtMs: number, isCancelled: () => boolean = () => false, prior: PriorWaits = { gateWaitMs: 0, settleMs: 0 }): Promise<DrainVerdict> {
    const start = this.now();
    const sleep = this.deps.sleep ?? realSleep;
    for (;;) {
      const nowMs = this.now();
      const v = drainVerdict({ inToolCall: this.deps.openCalls(nowMs), unityAgents: this.deps.unityAgents(), requestedAtMs: startedAtMs, nowMs });
      if (isCancelled()) return { ...v, ready: false, cancelled: true };
      if (v.ready) {
        this.deps.log({ kind: 'restart-drain', waitedMs: nowMs - start, capped: v.capped, cut: v.cut, gateWaitMs: prior.gateWaitMs, settleMs: prior.settleMs, turnHeldMs: nowMs - startedAtMs });
        return v;
      }
      await sleep(DRAIN_POLL_MS);
    }
  }
  /** Writes the record; never throws, so a failed write never blocks the restart. */
  write(meta: RestartMeta = {}): { ok: true; path: string } | { ok: false; error: string } {
    try {
      const root = this.deps.root();
      if (!root) return { ok: false, error: 'No hive root.' };
      const file = this.snapshot(meta);
      const path = writeRestartResume(root, file);
      this.deps.log({ kind: 'restart-resume-record', agents: file.agents.length, resumable: file.agents.filter((a) => a.resumable).map((a) => a.agentId), path });
      return { ok: true, path };
    } catch (error) { return { ok: false, error: String(error) }; }
  }
}
