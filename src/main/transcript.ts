import { closeSync, cpSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateCostUsd, normalizeModel } from './pricing';

/** Claude Code's project key: the absolute cwd with EVERY non-alphanumeric
 *  character turned into a dash — the leading slash and any dots included.
 *  /Users/me/app → -Users-me-app, /Users/me/MDv0.3.0 → -Users-me-MDv0-3-0,
 *  C:\Users\me\app → C--Users-me-app.
 *
 *  One rule for every platform. The Windows branch always used it; POSIX had its
 *  own narrower spelling, and that divergence is what broke — see projectDir. */
function projectKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** The pre-2026 POSIX key: leading slash DROPPED, only slashes dashed, so dots
 *  survived (/Users/me/MDv0.3.0 → Users-me-MDv0.3.0). Kept solely so transcripts
 *  written before the change stay readable. */
function legacyProjectKey(cwd: string): string {
  return process.platform === 'win32'
    ? projectKey(cwd)
    : cwd.replace(/^\//, '').replaceAll('/', '-');
}

/** Resolve the Claude Code transcript directory for a given working directory:
 *  ~/.claude/projects keyed by cwd.
 *
 *  We used to emit the legacy key unconditionally on POSIX, which silently
 *  stopped matching once Claude Code moved to dashing every non-alphanumeric.
 *  Nothing errored — every caller reads an absent directory as "no transcripts
 *  yet" — so the miss cost months of dead memory condensation (a long run of
 *  `condense-abort`s with zero successes) and a usage reconciler quietly reading
 *  nothing at all.
 *
 *  Prefer the CURRENT spelling; fall back to the legacy one only when it exists
 *  and the current one does not, so pre-change installs stay readable. That order
 *  is not cosmetic: this harness itself created legacy-named directories by
 *  copying transcripts into them, so a fallback-first resolver would keep reading
 *  our own stale copies forever. When neither exists we return the CURRENT
 *  spelling, because callers that go on to create the directory must create the
 *  one Claude Code will actually read. */
export function projectDir(cwd: string): string {
  const root = path.join(os.homedir(), '.claude/projects');
  const current = path.join(root, projectKey(cwd));
  if (existsSync(current)) return current;
  // For cwd '/' the legacy key is the empty string, and path.join(root, '')
  // collapses to the projects ROOT — which always exists, so the fallback would
  // hand back a directory holding every project rather than one, and callers
  // would read/seed `~/.claude/projects/<session>.jsonl`. An empty key is not a
  // project name; treat it as no legacy candidate at all.
  const legacyKey = legacyProjectKey(cwd);
  if (!legacyKey) return current;
  const legacy = path.join(root, legacyKey);
  return existsSync(legacy) ? legacy : current;
}

/** Ensure session `<sessionId>.jsonl` exists in `cwd`'s Claude project dir so a
 *  `claude --resume <sessionId>` spawn in that cwd can find it. Claude keys
 *  transcripts by cwd, so a session started elsewhere is invisible until its
 *  `.jsonl` is seeded across.
 *
 *  - Already present in the target project dir → no-op, returns true.
 *  - Found under a DIFFERENT project dir (resumed from another cwd — the Add
 *    Agent "resume session" flow, #2) → copied across, returns true.
 *  - Not found anywhere → returns false, so the caller can fall back to a fresh
 *    session instead of launching a broken `--resume`.
 *
 *  Best-effort: any fs error yields false rather than throwing into the spawn. */
/** A Claude session id is a UUID. Renderer-supplied ids flow into `path.join`, so
 *  reject anything outside this charset before using one as a path component (a
 *  crafted id like `../../x` would otherwise traverse out of the project dirs). */
const VALID_SESSION_ID = /^[A-Za-z0-9_-]+$/;

export function seedSessionTranscript(cwd: string, sessionId: string): boolean {
  try {
    if (!sessionId || !VALID_SESSION_ID.test(sessionId)) return false;
    const target = path.join(projectDir(cwd), `${sessionId}.jsonl`);
    if (existsSync(target)) return true;
    const projectsRoot = path.join(os.homedir(), '.claude/projects');
    if (!existsSync(projectsRoot)) return false;
    for (const dir of readdirSync(projectsRoot)) {
      const candidate = path.join(projectsRoot, dir, `${sessionId}.jsonl`);
      if (existsSync(candidate)) {
        mkdirSync(path.dirname(target), { recursive: true });
        cpSync(candidate, target);
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Resolve a session id to the ORIGINAL working directory it ran in, for the Add
 *  Agent "resume session" auto-fill. The cwd is read from a transcript RECORD
 *  (every line carries a `cwd` field) — deliberately NOT by un-dashing the
 *  project-dir name, which is lossy when the path itself contains dashes. Searches
 *  every `~/.claude/projects/<dir>/<sessionId>.jsonl`; if more than one matches
 *  (shouldn't — session ids are unique UUIDs) the most-recently-modified wins.
 *  Returns the cwd string, or null if not found / unreadable / no cwd record. */
export function resolveSessionCwd(sessionId: string): string | null {
  try {
    if (!sessionId || !VALID_SESSION_ID.test(sessionId)) return null;
    const projectsRoot = path.join(os.homedir(), '.claude/projects');
    if (!existsSync(projectsRoot)) return null;
    let best: { file: string; mtime: number } | null = null;
    for (const dir of readdirSync(projectsRoot)) {
      const candidate = path.join(projectsRoot, dir, `${sessionId}.jsonl`);
      try {
        const st = statSync(candidate);
        if (!best || st.mtimeMs > best.mtime) best = { file: candidate, mtime: st.mtimeMs };
      } catch { /* not present in this project dir */ }
    }
    if (!best) return null;
    const text = readFileSync(best.file, 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as { cwd?: unknown };
        if (typeof rec.cwd === 'string' && rec.cwd) return rec.cwd;
      } catch { /* skip a malformed line */ }
    }
    return null;
  } catch {
    return null;
  }
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  /** The most-recently-seen model id (normalized, e.g. `claude-opus-5-5`), or
   *  undefined if no priced record was found. Lets the UI label the row. */
  model?: string;
}

function zero(): AgentUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0 };
}

/** Incremental parse state for one session's transcript. Transcripts are
 *  append-only JSONL, so a parsed byte range's totals never change: a repeat
 *  read only stats the file and parses the appended tail. */
interface FileUsageEntry {
  size: number;
  mtimeMs: number;
  /** Bytes parsed so far. Always ends on a newline boundary, so a torn
   *  trailing line is re-read once the writer completes it. */
  offset: number;
  usage: AgentUsage;
}

const usageCache = new Map<string, FileUsageEntry>();
/** Soft bound; when crossed, the oldest-inserted half is dropped (entries
 *  rebuild on demand from their own file only). */
const USAGE_CACHE_MAX = 2048;

/** Parse complete JSONL lines into `usage`, counting only assistant records
 *  stamped with `sessionId`. A record with no sessionId belongs to no session. */
function parseUsageLines(text: string, sessionId: string, usage: AgentUsage): void {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: {
      type?: unknown;
      sessionId?: unknown;
      message?: { model?: unknown; usage?: Record<string, unknown> };
    };
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (rec.type !== 'assistant' || rec.sessionId !== sessionId) continue;
    const u = rec.message?.usage;
    if (!u) continue;
    const model = typeof rec.message?.model === 'string' ? normalizeModel(rec.message.model) : undefined;
    const rIn = num(u.input_tokens);
    const rOut = num(u.output_tokens);
    const rCacheWrite = num(u.cache_creation_input_tokens);
    const rCacheRead = num(u.cache_read_input_tokens);
    // Price THIS record by its own model, so a mixed-model session is costed per record.
    usage.estimatedCostUsd += estimateCostUsd(model, {
      inputTokens: rIn,
      outputTokens: rOut,
      cacheReadTokens: rCacheRead,
      cacheWriteTokens: rCacheWrite
    });
    if (model) usage.model = model;
    usage.inputTokens += rIn;
    usage.outputTokens += rOut;
    usage.cacheWriteTokens += rCacheWrite;
    usage.cacheReadTokens += rCacheRead;
  }
}

/** Real token usage of ONE Claude Code session, read from that session's own
 *  transcript (`<projectDir(cwd)>/<sessionId>.jsonl`; Claude Code names each
 *  transcript for its session and appends only that session's records to it).
 *  Each assistant record is priced by its own model. Never reads the rest of
 *  the project dir: a shared cwd can hold gigabytes of other sessions, and
 *  this runs synchronously on the breaker beat.
 *
 *  Cached per file and refreshed incrementally: unchanged size+mtime is a hit
 *  with no read; grown parses only the appended tail; shrunk re-parses. Any
 *  unreadable file or malformed line yields zeros rather than a throw. */
export function readSessionUsage(cwd: string, sessionId: string): AgentUsage {
  if (!sessionId || sessionId.includes('/') || sessionId.includes('\\') || sessionId.startsWith('.')) return zero();
  const full = path.join(projectDir(cwd), `${sessionId}.jsonl`);
  let st: { size: number; mtimeMs: number };
  try { st = statSync(full); } catch { usageCache.delete(full); return zero(); }
  const cached = usageCache.get(full);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return { ...cached.usage };
  const fromScratch = !cached || st.size < cached.offset;
  const entry: FileUsageEntry = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    offset: fromScratch ? 0 : cached!.offset,
    usage: fromScratch ? zero() : { ...cached!.usage }
  };
  try {
    const fd = openSync(full, 'r');
    try {
      const len = st.size - entry.offset;
      if (len > 0) {
        const buf = Buffer.alloc(len);
        const read = readSync(fd, buf, 0, len, entry.offset);
        const text = buf.subarray(0, read).toString('utf8');
        // Consume only up to the last complete line; a torn trailing line
        // stays unparsed until the writer finishes it, then counts once.
        const lastNl = text.lastIndexOf('\n');
        if (lastNl !== -1) {
          const complete = text.slice(0, lastNl + 1);
          parseUsageLines(complete, sessionId, entry.usage);
          entry.offset += Buffer.byteLength(complete, 'utf8');
        }
      }
    } finally { closeSync(fd); }
  } catch {
    // Unreadable right now: keep what we have; totals refresh on the next call.
  }
  usageCache.set(full, entry);
  if (usageCache.size > USAGE_CACHE_MAX) {
    let drop = usageCache.size - USAGE_CACHE_MAX / 2;
    for (const k of usageCache.keys()) { if (drop-- <= 0) break; usageCache.delete(k); }
  }
  return { ...entry.usage };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Current context size (tokens) of a live session: the token accounting of the
 *  LAST assistant message in its transcript — input + cache read/write is what
 *  the model just consumed as context, plus its output which joins the context
 *  for the next turn. Tail-reads the file (transcripts grow to many MB), so a
 *  poll stays cheap. Returns null when the transcript is missing/unreadable or
 *  holds no assistant message yet. */
const CONTEXT_TAIL_BYTES = 256 * 1024;

export function readContextTokens(transcriptPath: string): number | null {
  try {
    if (!existsSync(transcriptPath)) return null;
    const fd = openSync(transcriptPath, 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, CONTEXT_TAIL_BYTES);
      if (len === 0) return null;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      // Scan from the end; the very first chunk line may be cut mid-record and
      // simply fails to parse, which is fine.
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        let rec: { type?: unknown; message?: { usage?: Record<string, unknown> } };
        try {
          rec = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (rec.type !== 'assistant') continue;
        const u = rec.message?.usage;
        if (!u) continue;
        return num(u.input_tokens) + num(u.output_tokens)
          + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
      }
      return null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Context read by a session since `sinceMs`: the summed per-call context size
 *  (input + cache read/write) of every assistant message, and how many calls
 *  that was. Claude Code writes one record per content block with the SAME
 *  message id and usage, so each id counts once. Reads incrementally: a path's
 *  cache keeps its byte offset, so a repeat call parses only what was appended. */
interface ContextReadCache { offset: number; seen: Set<string>; calls: Array<[number, number]> }
const contextReadCaches = new Map<string, ContextReadCache>();
const READ_CHUNK_BYTES = 8 * 1024 * 1024;

function addContextReadLine(c: ContextReadCache, line: string): void {
  if (!line.includes('"assistant"')) return;
  let rec: { type?: unknown; timestamp?: unknown; message?: { id?: unknown; usage?: Record<string, unknown> } };
  try { rec = JSON.parse(line); } catch { return; }
  if (rec.type !== 'assistant') return;
  const u = rec.message?.usage;
  if (!u) return;
  const id = rec.message?.id;
  if (typeof id === 'string') {
    if (c.seen.has(id)) return;
    c.seen.add(id);
  }
  const ts = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
  if (!Number.isFinite(ts)) return;
  c.calls.push([ts, num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens)]);
}

export function readContextReadSince(transcriptPath: string, sinceMs: number): { tokens: number; calls: number } | null {
  try {
    if (!existsSync(transcriptPath)) return null;
    const size = statSync(transcriptPath).size;
    let c = contextReadCaches.get(transcriptPath);
    if (!c || size < c.offset) {
      c = { offset: 0, seen: new Set(), calls: [] };
      contextReadCaches.set(transcriptPath, c);
    }
    if (size > c.offset) {
      const fd = openSync(transcriptPath, 'r');
      try {
        let pos = c.offset;
        let carry = Buffer.alloc(0);
        while (pos < size) {
          const len = Math.min(READ_CHUNK_BYTES, size - pos);
          const buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, pos);
          pos += len;
          const data = carry.length ? Buffer.concat([carry, buf]) : buf;
          const lastNl = data.lastIndexOf(0x0a);
          if (lastNl < 0) { carry = data; continue; }
          for (const line of data.subarray(0, lastNl).toString('utf8').split('\n')) addContextReadLine(c, line);
          carry = data.subarray(lastNl + 1);
        }
        // An unterminated last record is still being written; reread it next time.
        c.offset = size - carry.length;
      } finally {
        closeSync(fd);
      }
    }
    c.calls = c.calls.filter(([ts]) => ts >= sinceMs);
    let tokens = 0;
    for (const [, n] of c.calls) tokens += n;
    return { tokens, calls: c.calls.length };
  } catch {
    return null;
  }
}

const REPLY_MAX_CHARS = 6000;

/** The text of the last assistant message in a Claude Code transcript, or null.
 *  Claude Code writes one record per content block, all sharing the message id,
 *  so the reply is every text block of the last assistant message joined. */
export function readLastAssistantText(transcriptPath: string): string | null {
  try {
    if (!existsSync(transcriptPath)) return null;
    const fd = openSync(transcriptPath, 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, CONTEXT_TAIL_BYTES);
      if (len === 0) return null;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      let id: string | undefined;
      const parts: string[] = [];
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        let rec: { type?: unknown; message?: { id?: string; content?: unknown } };
        try { rec = JSON.parse(trimmed); } catch { continue; }
        if (rec.type !== 'assistant' || !Array.isArray(rec.message?.content)) continue;
        const texts = (rec.message!.content as { type?: string; text?: unknown }[])
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text as string);
        if (id === undefined) {
          if (!texts.length) continue;
          id = rec.message!.id ?? '';
        } else if ((rec.message!.id ?? '') !== id) {
          break;
        }
        parts.unshift(...texts);
      }
      const text = parts.join('\n\n').trim();
      if (!text) return null;
      return text.length > REPLY_MAX_CHARS ? text.slice(0, REPLY_MAX_CHARS - 1) + '…' : text;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
