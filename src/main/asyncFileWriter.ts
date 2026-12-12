/**
 * Off-main-thread writes for hive files the app touches on every beat. The Electron
 * main thread forwards keystrokes to the renderer, and the hive can sit on a spinning
 * disk: a sync append or rewrite there waits in write throttling for hundreds of ms
 * whenever another process is writing, and typing freezes for that long.
 */
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, rename, stat, writeFile } from 'node:fs/promises';

/** Ordered async appends per file. Lines queued while a write is in flight go out
 *  together in the next one, so order is kept and a burst costs one write. */
export class AppendQueue {
  private pending = new Map<string, string[]>();
  /** The text of the write in flight per file, and the file's size when it started. */
  private writing = new Map<string, { text: string; startSize: number }>();
  private inFlight = new Map<string, Promise<void>>();

  constructor(private readonly appendText: (path: string, text: string) => Promise<void> = (p, t) => appendFile(p, t, 'utf8')) {}

  append(path: string, text: string): void {
    const q = this.pending.get(path);
    if (q) q.push(text); else this.pending.set(path, [text]);
    if (!this.inFlight.has(path)) this.drain(path);
  }

  /** Text queued for `path` that is not on disk yet, oldest first. */
  unwritten(path: string): string {
    return (this.writing.get(path)?.text ?? '') + (this.pending.get(path) ?? []).join('');
  }

  /** onDisk (a read of the file's end) followed by the queued text it does not hold yet. The write in flight can land,
   *  whole or in part, before that read, so the part already in onDisk is left out and no line is read twice.
   *  sizeAfterRead is the file's size taken after the read: no growth since the write started means nothing landed. */
  withUnwritten(path: string, onDisk: string, sizeAfterRead: number): string {
    const queued = (this.pending.get(path) ?? []).join('');
    const w = this.writing.get(path);
    if (!w) return onDisk + queued;
    const landed = sizeAfterRead > w.startSize ? landedPrefix(onDisk, w.text) : 0;
    return onDisk + w.text.slice(landed) + queued;
  }

  private drain(path: string): void {
    const run = (async () => {
      for (;;) {
        const q = this.pending.get(path);
        if (!q?.length) break;
        this.pending.delete(path);
        const text = q.join('');
        let startSize = 0;
        try { startSize = statSync(path).size; } catch { /* no file yet */ }
        this.writing.set(path, { text, startSize });
        try { await this.appendText(path, text); } catch { /* best-effort, like the sync append it replaces */ }
        this.writing.delete(path);
      }
    })().finally(() => { this.inFlight.delete(path); this.writing.delete(path); });
    this.inFlight.set(path, run);
  }

  /** Resolves once everything queued so far is on disk. */
  async flush(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight.values()]);
  }

  /** Last resort at process exit: writes what is still queued, synchronously. */
  flushSync(): void {
    for (const [path, q] of this.pending) {
      try { appendFileSync(path, q.join(''), 'utf8'); } catch { /* exiting anyway */ }
    }
    this.pending.clear();
  }
}

/** Length of the longest end of onDisk that begins text: how much of an in-flight write a read already holds. */
function landedPrefix(onDisk: string, text: string): number {
  if (!text) return 0;
  for (let i = onDisk.indexOf(text[0], Math.max(0, onDisk.length - text.length)); i >= 0; i = onDisk.indexOf(text[0], i + 1)) {
    if (text.startsWith(onDisk.slice(i))) return onDisk.length - i;
  }
  return 0;
}

/** Async whole-file writes where only the newest content matters (a snapshot). A
 *  write requested while one is in flight replaces any older pending one. Writes go
 *  to a temp file and rename over the target, so readers never see half a file. */
export class LatestWriter {
  private pending = new Map<string, string>();
  private writing = new Map<string, string>();
  private inFlight = new Map<string, Promise<void>>();
  /** The content last written to each path: an identical snapshot is not written again (card 1917). */
  private written = new Map<string, { content: string; mtimeMs: number }>();

  constructor(private readonly writeTo: (file: string, content: string) => Promise<void> = (file, content) =>
    writeFile(`${file}.tmp`, content, 'utf8').then(() => rename(`${file}.tmp`, file))) {}

  /** The newest content asked for that may not be on disk yet; undefined when disk is current. */
  latest(path: string): string | undefined {
    return this.pending.get(path) ?? this.writing.get(path);
  }

  write(path: string, content: string): void {
    this.pending.set(path, content);
    if (!this.inFlight.has(path)) this.drain(path);
  }

  private drain(path: string): void {
    const run = (async () => {
      for (;;) {
        const content = this.pending.get(path);
        if (content === undefined) break;
        this.pending.delete(path);
        this.writing.set(path, content);
        // Identical content is skipped only while the file is still the one this writer wrote: a deleted or touched file is restored.
        if (await this.stillOnDisk(path, content)) { this.writing.delete(path); continue; }
        try { await this.writeTo(path, content); this.written.set(path, { content, mtimeMs: await stat(path).then((s) => s.mtimeMs, () => -1) }); } catch { this.written.delete(path); /* next snapshot retries */ }
        this.writing.delete(path);
      }
    })().finally(() => { this.inFlight.delete(path); this.writing.delete(path); });
    this.inFlight.set(path, run);
  }

  private async stillOnDisk(path: string, content: string): Promise<boolean> {
    const last = this.written.get(path);
    if (!last || last.content !== content) return false;
    const mtimeMs = await stat(path).then((s) => s.mtimeMs, () => undefined);
    return mtimeMs !== undefined && mtimeMs === last.mtimeMs;
  }

  async flush(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight.values()]);
  }

  flushSync(): void {
    for (const [path, content] of this.pending) {
      try { writeFileSync(path, content, 'utf8'); } catch { /* exiting anyway */ }
    }
    this.pending.clear();
  }
}
