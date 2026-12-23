/**
 * Reads of Camp's append-only JSONL files that cost only what was appended since the last read.
 *
 * log.jsonl runs past 180 MB and shares its process with every terminal, so one whole-file read there freezes typing
 * for a second or more. Lines are picked by searching the raw bytes; only a line that holds a needle is decoded.
 * No other code in src/main may read log.jsonl whole (test/jsonl-follow.test.cjs fails on it).
 */
import { closeSync, fstatSync, openSync, readSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 10;
const CLOSE_BRACE = 125;

/** The lines of buf[0, end) that hold a needle, in file order. No needles means every line. */
function pickLines(buf: Buffer, end: number, needles: readonly Buffer[], onLine: (line: string) => void): void {
  const region = buf.subarray(0, end);
  const emit = (from: number): number => {
    const nl = region.indexOf(NEWLINE, from);
    const stop = nl === -1 ? end : nl;
    const start = from === 0 ? 0 : region.lastIndexOf(NEWLINE, from - 1) + 1;
    if (stop > start) onLine(region.toString('utf8', start, stop));
    return stop + 1;
  };
  if (!needles.length) { for (let at = 0; at < end;) at = emit(at); return; }
  const next = needles.map((n) => region.indexOf(n));
  for (;;) {
    let first = -1;
    for (const at of next) if (at !== -1 && (first === -1 || at < first)) first = at;
    if (first === -1) return;
    const after = emit(first);
    for (let i = 0; i < next.length; i++) if (next[i] !== -1 && next[i] < after) next[i] = after < end ? region.indexOf(needles[i], after) : -1;
  }
}

/** How much of buf[0, len) is whole lines. At the end of the file a last line with no newline counts once it is complete JSON. */
function wholeLines(buf: Buffer, len: number, atEof: boolean): number {
  const end = len ? buf.lastIndexOf(NEWLINE, len - 1) + 1 : 0;
  if (!atEof || end === len || buf[len - 1] !== CLOSE_BRACE) return end;
  try { JSON.parse(buf.toString('utf8', end, len)); return len; } catch { return end; }
}

/** Hands each matching line of one append-only file to onLine exactly once, however often it is asked to catch up. */
export class JsonlFollower {
  private offset = 0;
  private ino: number | bigint = 0;
  private readonly needles: Buffer[];

  /** onReset: the file was replaced or cut short, so every line is about to be handed over again. */
  constructor(readonly path: string, needles: readonly string[], private readonly onLine: (line: string) => void, private readonly onReset: () => void) {
    this.needles = needles.map((n) => Buffer.from(n));
  }

  private startPass(st: Stats): void {
    if (st.ino === this.ino && st.size >= this.offset) return;
    if (this.offset) this.onReset();
    this.offset = 0;
    this.ino = st.ino;
  }

  /** Takes the whole lines read at the current offset. False when the chunk held none. */
  private take(buf: Buffer, len: number, size: number): boolean {
    const end = wholeLines(buf, len, this.offset + len >= size);
    if (!end) return false;
    this.offset += end;
    pickLines(buf, end, this.needles, this.onLine);
    return true;
  }

  /** Reads what was appended, blocking. For callers that cannot wait; cheap once catchUp has run. */
  catchUpSync(): void {
    let fd: number;
    try { fd = openSync(this.path, 'r'); } catch { return; }
    try {
      const st = fstatSync(fd);
      this.startPass(st);
      let want = CHUNK_BYTES;
      while (this.offset < st.size) {
        const buf = Buffer.allocUnsafe(Math.min(want, st.size - this.offset));
        const len = readSync(fd, buf, 0, buf.length, this.offset);
        if (!len) return;
        if (this.take(buf, len, st.size)) want = CHUNK_BYTES;
        else if (this.offset + len >= st.size) return;
        else want *= 2;
      }
    } catch { /* unreadable now: the next call resumes from the same offset */ } finally { closeSync(fd); }
  }

  /** Reads what was appended, a chunk at a time, letting other work run between chunks. */
  async catchUp(): Promise<void> {
    const fh = await open(this.path, 'r').catch(() => null);
    if (!fh) return;
    try {
      const st = await fh.stat();
      this.startPass(st);
      let want = CHUNK_BYTES;
      while (this.offset < st.size && this.ino === st.ino) {
        const at = this.offset;
        const buf = Buffer.allocUnsafe(Math.min(want, st.size - at));
        const { bytesRead } = await fh.read(buf, 0, buf.length, at);
        if (!bytesRead) return;
        // Another caller moved on while this read was out: its lines are already handed over.
        if (this.offset !== at || this.ino !== st.ino) continue;
        if (this.take(buf, bytesRead, st.size)) want = CHUNK_BYTES;
        else if (at + bytesRead >= st.size) return;
        else want *= 2;
      }
    } catch { /* unreadable now: the next call resumes from the same offset */ } finally { await fh.close().catch(() => {}); }
  }
}

/** Every line of a JSONL file that holds a needle, read once in chunks. For rare lookups of kinds LogRows does not keep. */
export function matchingLines(path: string, needles: readonly string[]): string[] {
  const out: string[] = [];
  new JsonlFollower(path, needles, (l) => { out.push(l); }, () => { out.length = 0; }).catchUpSync();
  return out;
}

/** The log.jsonl kinds Camp reads back while it runs. Add a kind here rather than reading the file. */
export const LOG_ROW_KINDS = ['session', 'guard-deny', 'merge-review', 'credits-usage', 'target-upstream-sync'] as const;
export type LogRowKind = typeof LOG_ROW_KINDS[number];
export type LogRow = Record<string, unknown>;

/** The kept kinds of one hive's log.jsonl, parsed once each and shared by every reader. */
export class LogRows {
  private readonly byKind = new Map<string, LogRow[]>();
  private readonly follower: JsonlFollower;

  constructor(path: string) {
    this.clear();
    this.follower = new JsonlFollower(path, LOG_ROW_KINDS.map((k) => `"kind":"${k}"`), (line) => this.add(line), () => this.clear());
  }

  private clear(): void { for (const k of LOG_ROW_KINDS) this.byKind.set(k, []); }

  private add(line: string): void {
    let row: LogRow;
    try { row = JSON.parse(line) as LogRow; } catch { return; /* a torn line */ }
    if (typeof row?.kind === 'string') this.byKind.get(row.kind)?.push(row);
  }

  /** Oldest first. The array is shared: read it, never change it. */
  rows(kind: LogRowKind): readonly LogRow[] {
    this.follower.catchUpSync();
    return this.byKind.get(kind)!;
  }

  async rowsAsync(kind: LogRowKind): Promise<readonly LogRow[]> {
    await this.follower.catchUp();
    return this.byKind.get(kind)!;
  }
}

const byRoot = new Map<string, LogRows>();
export function logRows(hiveRoot: string): LogRows {
  let r = byRoot.get(hiveRoot);
  if (!r) { r = new LogRows(join(hiveRoot, 'log.jsonl')); byRoot.set(hiveRoot, r); }
  return r;
}
