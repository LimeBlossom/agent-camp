import type { LandScope } from './mergeLandPush';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

/** A push-failure ASK ME waiting for its card's close patch to land first. */
export type DeferredAsk = [question: string, cardId: string | undefined, land?: LandScope];

/** The pending asks, mirrored to `file` on every change so a quit between the merge and the flush loses nothing (card 2274). */
export class DeferredAskQueue {
  private asks: DeferredAsk[] = [];

  constructor(private readonly file: () => string | null) {}

  push(question: string, cardId: string | undefined, land?: LandScope): void {
    this.load();
    if (this.asks.some(([q, c]) => q === question && c === cardId)) return;
    this.asks.push(land ? [question, cardId, land] : [question, cardId]);
    this.persist();
  }

  /** Delivers each ask on its own: one that throws stays on disk for the next flush and the rest are still filed. Returns the errors. */
  flush(deliver: (...ask: DeferredAsk) => void): unknown[] {
    this.load();
    const errors: unknown[] = [];
    for (const ask of [...this.asks]) {
      try {
        deliver(...ask);
      } catch (err) {
        errors.push(err);
        continue;
      }
      this.asks.splice(this.asks.indexOf(ask), 1);
      this.persist();
    }
    return errors;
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
        const land = e[2] && typeof e[2].repo === 'string' && typeof e[2].target === 'string' ? { repo: e[2].repo, target: e[2].target } : undefined;
        if (!this.asks.some((a) => a[0] === e[0] && a[1] === cardId)) left.push(land ? [e[0], cardId, land] : [e[0], cardId]);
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
