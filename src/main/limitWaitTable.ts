import type { LimitWait, LimitWaits } from '../shared/limitHold';

/**
 * Main's limit holds. Every set, delete and clear republishes the renderer's view, so a
 * hold released anywhere in main can never stay applied in the renderer's delivery gate.
 */
export class LimitWaitTable<V extends LimitWait> extends Map<string, V> {
  private last = '{}';

  constructor(private readonly publish: (waits: LimitWaits) => void) {
    super();
  }

  snapshot(): LimitWaits {
    const out: LimitWaits = {};
    for (const [id, w] of this) out[id] = {
      provider: w.provider,
      ...(w.resetAtMs !== undefined ? { resetAtMs: w.resetAtMs } : {}),
      ...(w.reason ? { reason: w.reason } : {})
    };
    return out;
  }

  override set(id: string, wait: V): this {
    super.set(id, wait);
    this.changed();
    return this;
  }

  override delete(id: string): boolean {
    const had = super.delete(id);
    if (had) this.changed();
    return had;
  }

  override clear(): void {
    super.clear();
    this.changed();
  }

  private changed(): void {
    // Map's constructor may call set() before `publish` is assigned.
    if (!this.publish) return;
    const view = this.snapshot();
    const key = JSON.stringify(view);
    if (key === this.last) return;
    this.last = key;
    this.publish(view);
  }
}

export interface LiveLimitStepInput {
  decisionKind: 'ok' | 'wait' | 'switch';
  current: string | undefined;
  existingWait: { engine?: string } | undefined;
  closingTimeActive: boolean;
  refused: boolean;
  hasWork: boolean;
  quiet: boolean;
}

export type LiveLimitStepResult =
  | { action: 'continue'; clearWait: boolean }
  | { action: 'hold'; hard: boolean; clearWait: false }
  | { action: 'switch'; clearWait: boolean };

/**
 * Pure decision step for a live agent in limitBeat():
 * - Never creates a usage-limit hold when `current === 'local'`.
 * - Allows `local` -> premium `switch` when quiet and hasWork/refused (unless closingTimeActive).
 * - On `ok`, clears only stale engine-tagged waits (preserving `HARD_MODEL_WAIT` with `engine === undefined`,
 *   unknown `current`, and active closingTime).
 */
export function resolveLiveLimitStep(input: LiveLimitStepInput): LiveLimitStepResult {
  const { decisionKind, current, existingWait, closingTimeActive, refused, hasWork, quiet } = input;
  if (decisionKind === 'ok') {
    const clearWait = Boolean(
      existingWait &&
      !closingTimeActive &&
      existingWait.engine !== undefined &&
      (existingWait.engine === 'local' || (current !== undefined && existingWait.engine !== current))
    );
    return { action: 'continue', clearWait };
  }
  if (decisionKind === 'wait') {
    if (current === 'local') return { action: 'continue', clearWait: existingWait !== undefined };
    return { action: 'hold', hard: true, clearWait: false };
  }
  // decisionKind === 'switch'
  if ((!refused && !hasWork) || !quiet || closingTimeActive) {
    if (current === 'local') return { action: 'continue', clearWait: existingWait !== undefined };
    return { action: 'hold', hard: false, clearWait: false };
  }
  return { action: 'switch', clearWait: existingWait !== undefined };
}
