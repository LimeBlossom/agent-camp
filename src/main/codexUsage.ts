/**
 * Activity for Codex agents, which leave no Claude transcript for the telemetry
 * collector: the roster showed them at 0 tokens and "no activity yet", and the
 * no-model-progress watchdog fired on agents that were committing.
 *
 * Codex appends every event to a rollout file named `rollout-<local time>-<sessionId>.jsonl`.
 * The registry's sessionId is that id. The tail of the file gives the cumulative
 * `token_count.total_token_usage`, the newest event time, and the last tool call.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentUsageSample } from './usage';
import { recentDateDirs, sessionRoots } from './codexLimits';

export interface CodexActivity { input: number; output: number; cacheRead: number; ts: number; lastTool: string | null }
export interface CodexContextReading { tokens: number; limit: number; atMs: number }

/** Current-window accounting and the completed turn that produced it, if visible in the tail. */
export function codexContextState(text: string, truncated = false) {
  let reading: CodexContextReading | null = null;
  let readingBelongsToTurn = false;
  // Only the first boundary in a clipped suffix can have lost its start.
  // A sample before that completion is in the same turn unless a boundary
  // or reset intervenes. An intact file must prove its start explicitly.
  let mayHaveClippedStart = truncated;
  let turn: { id: string; startedAt: number; completedAt?: number } | null = null;
  for (const line of text.split('\n')) {
    if (!/"(?:session_meta|token_count|task_started|turn_started|user_message|task_complete|turn_complete|turn_aborted|compacted|context_compacted)"/.test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const atMs = Date.parse(row.timestamp);
    if (!Number.isFinite(atMs)) continue;
    const p = row.payload;
    if (row.type === 'session_meta') mayHaveClippedStart = false;
    if (row.type === 'compacted' || (row.type === 'event_msg' && p?.type === 'context_compacted')) {
      mayHaveClippedStart = false;
      reading = null;
      continue;
    }
    if (row.type !== 'event_msg') continue;
    if (p?.type === 'task_started' || p?.type === 'turn_started') {
      mayHaveClippedStart = false;
      if (!turn || p.turn_id !== turn.id) {
        turn = typeof p.turn_id === 'string' ? { id: p.turn_id, startedAt: atMs } : null;
        readingBelongsToTurn = false;
      }
    } else if (p?.type === 'task_complete' || p?.type === 'turn_complete') {
      if (mayHaveClippedStart && reading && typeof p.turn_id === 'string') {
        turn = { id: p.turn_id, startedAt: reading.atMs };
      }
      mayHaveClippedStart = false;
      if (turn?.id !== p.turn_id) turn = null;
      if (turn && turn.completedAt === undefined) turn.completedAt = atMs;
    } else if (p?.type === 'turn_aborted' || p?.type === 'user_message') {
      mayHaveClippedStart = false;
      if (p.type === 'turn_aborted' || turn?.completedAt !== undefined) turn = null;
    } else if (p?.type === 'token_count' && p.info) {
      // last_token_usage.input_tokens already includes the cache hit. A zero
      // last-call count after compaction is a reset, and quota-only rows have no info.
      const tokens = p.info.last_token_usage?.input_tokens;
      const limit = p.info.model_context_window;
      reading = Number.isSafeInteger(tokens) && tokens > 0 && Number.isSafeInteger(limit) && limit > 0
        ? { tokens, limit, atMs }
        : null;
      readingBelongsToTurn = mayHaveClippedStart || (!!turn && turn.completedAt === undefined);
    }
  }
  const completedAt = turn?.completedAt;
  return {
    reading,
    completedAt: readingBelongsToTurn && reading && turn && completedAt !== undefined
      && reading.atMs >= turn.startedAt && reading.atMs <= completedAt ? completedAt : null
  };
}

export function codexContextFromTail(text: string, sinceMs = 0): CodexContextReading | null {
  const { reading } = codexContextState(text);
  return reading && reading.atMs >= sinceMs ? reading : null;
}

const TAIL_BYTES = 512 * 1024;
const SESSION_ID = /^[0-9a-f-]{36}$/i;

/** The rollout file for one session, searched over the recent date folders of every root. */
export function codexRolloutPath(sessionId: string, roots: string[], nowMs = Date.now()): string | null {
  if (!SESSION_ID.test(sessionId)) return null;
  const suffix = `-${sessionId}.jsonl`;
  for (const root of roots) {
    for (const day of recentDateDirs(nowMs, 3)) {
      let names: string[];
      try { names = readdirSync(join(root, day)); } catch { continue; }
      const hit = names.find((n) => n.startsWith('rollout-') && n.endsWith(suffix));
      if (hit) return join(root, day, hit);
    }
  }
  return null;
}

/** Fold a file tail (first line may be cut) into the newest activity it shows, or null. */
export function codexActivityFromTail(text: string, fallbackTs: number): CodexActivity | null {
  interface Total { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number }
  let total = null as Total | null;
  let ts = 0;
  let lastTool: string | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: { timestamp?: string; type?: string; payload?: { type?: string; name?: string; info?: { total_token_usage?: Total } | null } };
    try { o = JSON.parse(line); } catch { continue; }
    const t = o.timestamp ? Date.parse(o.timestamp) : NaN;
    if (Number.isFinite(t) && t > ts) ts = t;
    const p = o.payload;
    if (o.type === 'event_msg' && p?.type === 'token_count' && p.info?.total_token_usage) total = p.info.total_token_usage;
    else if (o.type === 'response_item' && (p?.type === 'custom_tool_call' || p?.type === 'function_call') && p.name) lastTool = p.name;
  }
  if (!ts && !total) return null;
  const cached = total?.cached_input_tokens ?? 0;
  return {
    // Codex counts cached tokens inside input_tokens; Claude's sample keeps them apart.
    input: Math.max(0, (total?.input_tokens ?? 0) - cached), output: total?.output_tokens ?? 0, cacheRead: cached,
    ts: ts || fallbackTs, lastTool,
  };
}

function readTail(path: string): { text: string; mtime: number } | null {
  try {
    const size = statSync(path).size, mtime = statSync(path).mtimeMs;
    const len = Math.min(size, TAIL_BYTES);
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return { text: buf.toString('utf8'), mtime };
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** The last TAIL_BYTES of a session's rollout, or null when it cannot be read. */
export function codexRolloutTail(sessionId: string | undefined, roots: string[], nowMs = Date.now()): { text: string; mtime: number } | null {
  if (!sessionId) return null;
  const path = codexRolloutPath(sessionId, roots, nowMs);
  return path ? readTail(path) : null;
}

export function codexActivity(sessionId: string | undefined, roots: string[], nowMs = Date.now()): CodexActivity | null {
  const tail = codexRolloutTail(sessionId, roots, nowMs);
  return tail ? codexActivityFromTail(tail.text, tail.mtime) : null;
}

/** A usage sample for a Codex agent, or undefined when its rollout is unreadable. `usd` is 0:
 *  Codex runs on a subscription, so there is no per-token price to report. */
export function codexUsageSample(
  agentId: string, provider: string | undefined, sessionId: string | undefined,
  hiveRoot: string | null, nowMs = Date.now(), codexHome = join(homedir(), '.codex'),
): (AgentUsageSample & { lastTool: string | null }) | undefined {
  if (provider !== 'codex' || !sessionId) return undefined;
  const a = codexActivity(sessionId, sessionRoots(codexHome, hiveRoot), nowMs);
  if (!a) return undefined;
  return { agentId, sessionId, ts: a.ts, input: a.input, output: a.output, cacheRead: a.cacheRead, cacheCreation: 0, model: null, usd: 0, lastTool: a.lastTool };
}
