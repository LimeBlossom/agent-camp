import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

export interface ClaudeQuotaSnapshot {
  observedAt: string;
  source: string;
  response: 'ok' | 'limit' | 'missing' | 'error';
  meters: Record<string, { percent: number; resetsAt?: string | number } | undefined> | null;
  limit?: { model?: string; status?: number; resetAt?: string };
  error?: string;
}

const DEFAULT_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;
/** How often a long-running process drops rows that aged past retention since it loaded the file. */
const PRUNE_EVERY_MS = DAY_MS;

function parseLines(text: string): ClaudeQuotaSnapshot[] {
  return text.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as ClaudeQuotaSnapshot]; } catch { return []; }
  });
}

function parseFile(file: string): ClaudeQuotaSnapshot[] {
  try { return parseLines(readFileSync(file, 'utf8')); } catch { return []; }
}

export function readClaudeQuotaHistory(file: string, options: { from?: string; to?: string; now?: number; retentionDays?: number } = {}): ClaudeQuotaSnapshot[] {
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const from = options.from ? Date.parse(`${options.from}T00:00:00Z`) : now - retentionDays * DAY_MS;
  const to = options.to ? Date.parse(`${options.to}T23:59:59.999Z`) : now;
  return parseFile(file).filter((row) => {
    const at = Date.parse(row.observedAt);
    return Number.isFinite(at) && at >= from && at <= to;
  }).sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
}

/** What this process knows the history file holds, so a repeated or new snapshot costs a stat, not a re-read (card 2281). */
interface HistoryState {
  /** The file as this process last read or wrote it; any other value means another writer touched it. */
  stamp: string;
  /** Digests of every row in the file. */
  rows: Set<string>;
  prunedAt: number;
}

const states = new Map<string, HistoryState>();

const digest = (row: string): string => createHash('sha1').update(row).digest('base64');

function stampOf(file: string): string {
  try {
    const s = statSync(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch { return 'missing'; }
}

/** Reads the file once, drops rows past retention (rewriting only when some were dropped), and remembers the rest. */
function load(file: string, cutoff: number, now: number): HistoryState {
  let raw = '';
  try { raw = readFileSync(file, 'utf8'); } catch { /* no history yet */ }
  const kept = parseLines(raw).filter((row) => Date.parse(row.observedAt) >= cutoff).map((row) => JSON.stringify(row));
  const canonical = kept.length ? kept.join('\n') + '\n' : '';
  if (raw !== canonical) {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${process.pid}`;
    writeFileSync(temporary, canonical, 'utf8');
    renameSync(temporary, file);
  }
  const state = { stamp: stampOf(file), rows: new Set(kept.map(digest)), prunedAt: now };
  states.set(file, state);
  return state;
}

/** True when the file already has bytes and its final byte is not '\n', so an append starts on a fresh line instead of merging into a partial external write. */
function needsLeadingNewline(file: string): boolean {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    if (size === 0) return false;
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(1);
    return readSync(fd, buf, 0, 1, size - 1) === 1 && buf[0] !== 0x0a;
  } catch { return false; } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

export function appendClaudeQuotaSnapshot(file: string, snapshot: ClaudeQuotaSnapshot, options: { now?: number; retentionDays?: number } = {}): void {
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const cutoff = now - retentionDays * DAY_MS;
  if (Date.parse(snapshot.observedAt) < cutoff) return;
  const known = states.get(file);
  const state = known && known.stamp === stampOf(file) && now - known.prunedAt < PRUNE_EVERY_MS ? known : load(file, cutoff, now);
  const line = JSON.stringify(snapshot);
  const key = digest(line);
  if (state.rows.has(key)) return;
  mkdirSync(dirname(file), { recursive: true });
  const prefix = needsLeadingNewline(file) ? '\n' : '';
  appendFileSync(file, prefix + line + '\n', 'utf8');
  state.rows.add(key);
  state.stamp = stampOf(file);
}
