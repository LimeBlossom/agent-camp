import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

/** A push-failure ASK ME waiting for its card's close patch to land first. */
export type DeferredAsk = [question: string, cardId: string | undefined];

/** The pending asks, mirrored to `file` on every change so a quit between the merge and the flush loses nothing (card 2274). */
export class DeferredAskQueue {
  private asks: DeferredAsk[] = [];

  constructor(private readonly file: () => string | null) {}

  push(question: string, cardId: string | undefined): void {
    this.asks.push([question, cardId]);
    this.persist();
  }

  /** Takes every pending ask, including ones a previous run left on disk. */
  drain(): DeferredAsk[] {
    this.load();
    const out = this.asks.splice(0);
    this.persist();
    return out;
  }

  get size(): number { return this.asks.length; }

  /** Merges asks left on disk by a run that quit before flushing. */
  load(): void {
    const f = this.file();
    if (!f || !existsSync(f)) return;
    try {
      const saved = JSON.parse(readFileSync(f, 'utf8')) as unknown;
      if (!Array.isArray(saved)) return;
      const left: DeferredAsk[] = [];
      for (const e of saved) {
        if (!Array.isArray(e) || typeof e[0] !== 'string') continue;
        const cardId = typeof e[1] === 'string' ? e[1] : undefined;
        if (!this.asks.some((a) => a[0] === e[0] && a[1] === cardId)) left.push([e[0], cardId]);
      }
      this.asks.unshift(...left);
    } catch { /* an unreadable file is rewritten on the next change */ }
  }

  private persist(): void {
    const f = this.file();
    if (!f) return;
    try {
      if (this.asks.length === 0) { if (existsSync(f)) unlinkSync(f); return; }
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.asks), 'utf8');
      renameSync(tmp, f);
    } catch { /* best-effort: the in-memory queue still flushes */ }
  }
}
