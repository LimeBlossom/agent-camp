#!/usr/bin/env node
// Worker context measurement (card task-20261208092826-2395): per worker, over a fixed
// window, mean context per API request, the share of context in long sessions, and the
// characters of tool output entering context by tool. Re-run with the same flags for the
// 7-day follow-up so the two windows compare like with like.
//
//   node scripts/worker-context-measure.mjs --end 2026-12-08T09:20:00Z [--days 7]
//     [--agents charmander-mv1d931e,grookey-muh33iy6,bulbasaur-muek49ok]
//     [--projects ~/.claude/projects] [--log <hive>/log.jsonl] [--json out.json]
//
// Context per request = input + cache_read + cache_creation tokens of the request,
// deduplicated by request id. Sidechain (subagent) records are excluded. A session is
// one top-level transcript file; it belongs to the agent whose scratch folder names its
// project directory (-hive-scratch-<agent-id>...).
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

export const DEFAULT_AGENTS = ['charmander-mv1d931e', 'grookey-muh33iy6', 'bulbasaur-muek49ok'];
export const LONG_SESSION_REQUESTS = 101;
const DAY_MS = 86_400_000;
// Rough token cost of tool-result text, for the tool-result share of cache reads.
export const CHARS_PER_TOKEN = 4;

function arg(argv, name, fallback) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

function blockChars(content) {
  if (typeof content === 'string') return { text: content.length, images: 0 };
  let text = 0; let images = 0;
  for (const b of Array.isArray(content) ? content : []) {
    if (b?.type === 'text') text += (b.text ?? '').length;
    else if (b?.type === 'image') images += 1;
  }
  return { text, images };
}

function isRealUser(e) {
  if (e.type !== 'user') return false;
  const c = e.message?.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.length > 0 && !c.every((b) => b?.type === 'tool_result');
}

/** End-turn text (card task-20261210072008-lo3num): per turn (a real user record to the next), the text of the
 * last assistant record when it ends on text. A turn whose last assistant record ends on a tool call has no closing text and is counted apart. */
export function endTurnStats(sessions, startMs, endMs) {
  const lens = []; let noText = 0;
  for (const records of sessions) {
    let last = null;
    const close = () => {
      if (!last) return;
      const t = Date.parse(last.timestamp ?? '');
      if (t >= startMs && t < endMs) {
        const c = last.message.content;
        const blocks = Array.isArray(c) ? c : [];
        const final = blocks[blocks.length - 1];
        if (final?.type === 'text') lens.push(blockChars(blocks.filter((b) => b?.type === 'text')).text);
        else noText += 1;
      }
      last = null;
    };
    for (const e of records) {
      if (e.isSidechain) continue;
      if (isRealUser(e)) close();
      else if (e.type === 'assistant' && e.message?.content) last = e;
    }
    close();
  }
  const total = lens.reduce((n, x) => n + x, 0);
  const sorted = [...lens].sort((a, b) => a - b);
  return {
    turns: lens.length, noTextTurns: noText,
    meanChars: lens.length ? Math.round(total / lens.length) : 0,
    medianChars: sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0,
    over200Share: lens.length ? lens.filter((x) => x > 200).length / lens.length : 0,
  };
}

/** Measure one agent's sessions from parsed transcript records, window [startMs, endMs). */
export function measureRecords(sessions, startMs, endMs) {
  const seen = new Set();
  const perSession = [];
  const toolChars = {};
  const toolCalls = {};
  let images = 0;
  let cacheRead = 0; let resultRead = 0;
  for (const records of sessions) {
    const names = {};
    let requests = 0; let context = 0;
    let liveResultTokens = 0; // tokens of tool results already in this session's context
    for (const e of records) {
      if (e.isSidechain) continue;
      const t = Date.parse(e.timestamp ?? '');
      const c = e.message?.content;
      if (e.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) if (b?.type === 'tool_use') names[b.id] = b.name;
      }
      if (!(t >= startMs && t < endMs)) continue;
      if (e.type === 'assistant' && e.message?.usage) {
        const id = e.requestId ?? e.message.id;
        if (id && !seen.has(id)) {
          seen.add(id);
          const u = e.message.usage;
          requests += 1;
          cacheRead += u.cache_read_input_tokens ?? 0;
          resultRead += Math.min(liveResultTokens, u.cache_read_input_tokens ?? 0);
          context += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        }
      }
      if (e.type === 'user' && Array.isArray(c)) {
        for (const b of c) {
          if (b?.type !== 'tool_result') continue;
          const name = names[b.tool_use_id] ?? 'unknown';
          const { text, images: im } = blockChars(b.content);
          toolChars[name] = (toolChars[name] ?? 0) + text;
          toolCalls[name] = (toolCalls[name] ?? 0) + 1;
          images += im;
          liveResultTokens += text / CHARS_PER_TOKEN;
        }
      }
      if (e.type === 'attachment' && e.attachment?.type === 'poll_events') {
        const len = (e.attachment.envelopes ?? []).reduce((n, s) => n + String(s).length, 0);
        toolChars['poll_events'] = (toolChars['poll_events'] ?? 0) + len;
        toolCalls['poll_events'] = (toolCalls['poll_events'] ?? 0) + 1;
        liveResultTokens += len / CHARS_PER_TOKEN;
      }
    }
    if (requests) perSession.push({ requests, context });
  }
  const requests = perSession.reduce((n, s) => n + s.requests, 0);
  const context = perSession.reduce((n, s) => n + s.context, 0);
  const long = perSession.filter((s) => s.requests >= LONG_SESSION_REQUESTS);
  return {
    sessions: perSession.length,
    requests,
    meanContextPerRequest: requests ? Math.round(context / requests) : 0,
    longSessionShare: perSession.length ? long.length / perSession.length : 0,
    longSessionContextShare: context ? long.reduce((n, s) => n + s.context, 0) / context : 0,
    cacheReadTokens: cacheRead,
    // Estimate: each tool result (chars/4) is re-read by every later request of its session, capped at that request's cache read. Ignores compaction, so an upper bound.
    toolResultCacheReadTokens: Math.round(resultRead),
    toolResultCacheReadShare: cacheRead ? resultRead / cacheRead : 0,
    toolChars,
    toolCalls,
    images
  };
}

function readJsonl(path) {
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  return out;
}

/** Send-backs in the window: log.jsonl "rework" records (a card sent back to its assignee).
 *  rework-ignored and other rework-named kinds are not send-backs. */
export function countSendBacks(logPath, agents, startMs, endMs) {
  const counts = Object.fromEntries(agents.map((a) => [a, 0]));
  if (!logPath || !existsSync(logPath)) return counts;
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.includes('rework')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const t = typeof e.ts === 'number' ? e.ts : Date.parse(e.ts ?? e.at ?? '');
    if (!(t >= startMs && t < endMs)) continue;
    if (e.kind !== 'rework') continue;
    const who = e.assignee ?? e.agentId ?? e.to;
    if (who in counts) counts[who] += 1;
  }
  return counts;
}

export function main(argv) {
  const end = arg(argv, 'end', new Date().toISOString());
  const days = Number(arg(argv, 'days', '7'));
  const endMs = Date.parse(end);
  const startMs = endMs - days * DAY_MS;
  const agents = arg(argv, 'agents', DEFAULT_AGENTS.join(',')).split(',');
  const projects = arg(argv, 'projects', join(homedir(), '.claude', 'projects'));
  const hive = process.env.HIVE_ROOT ?? join(homedir(), 'HarnessAgents', 'hive');
  const logPath = arg(argv, 'log', join(hive, 'log.jsonl'));
  const result = { window: { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(), days }, agents: {} };
  for (const agent of agents) {
    const sessions = [];
    for (const d of readdirSync(projects)) {
      if (!d.includes('-hive-scratch-' + agent)) continue;
      for (const f of readdirSync(join(projects, d))) {
        if (!f.endsWith('.jsonl')) continue;
        const p = join(projects, d, f);
        if (statSync(p).mtimeMs < startMs) continue;
        sessions.push(readJsonl(p));
      }
    }
    result.agents[agent] = { ...measureRecords(sessions, startMs, endMs), endTurn: endTurnStats(sessions, startMs, endMs) };
  }
  result.sendBacks = countSendBacks(logPath, agents, startMs, endMs);
  const out = arg(argv, 'json', '');
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
  return result;
}

// The loader names this module by its real path, URL-escaped; argv[1] is the path as typed (maybe a symlink).
function invokedDirectly() {
  try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (invokedDirectly()) {
  const r = main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
}
