import { DRAIN_POLL_MS } from './restartResume';

/** How long a window close waits for the merge test in flight before it cuts it. Only a close has a cap: Lime is waiting. */
export const CLOSE_GATE_CAP_MS = 25 * 60_000;

/** The lane hold a close drain takes and releases (HiveManager). */
export interface CloseDrainHive {
  readonly gateDrainHolds: ReadonlySet<string>;
  holdGateDrain(owner: 'close'): void;
  releaseGateDrain(owner: 'close'): void;
}

export interface CloseDrainDeps {
  hive: CloseDrainHive;
  /** Waits for the in-flight batch gate (see drainBatchGate); resolves ready, or cancelled once isCancelled is true. */
  drain: (requestedAtMs: number, isCancelled: () => boolean) => Promise<{ ready: boolean; cancelled?: boolean }>;
  quit: (via: 'close' | 'close-now') => void;
  setQuitting: (quitting: boolean) => void;
}

/** Card 857: a confirmed close holds the merge lane, waits for the in-flight batch gate, then quits with the hold still
 *  set, so no new gate starts that the quit would kill. A second confirm, or one while a restart drain holds the lane,
 *  quits at once. Dismissing the modal, a failed drain or a failed quit releases the lane. */
export function createCloseDrain(deps: CloseDrainDeps): { confirm(): Promise<{ ok: boolean; error?: string }>; kill(): void; dismiss(): void } {
  let pending: { cancelled: boolean } | null = null;
  const release = (): void => deps.hive.releaseGateDrain('close');
  return {
    async confirm() {
      if (pending || deps.hive.gateDrainHolds.has('restart') || deps.hive.gateDrainHolds.has('external')) {
        deps.setQuitting(true);
        deps.quit('close-now');
        return { ok: true };
      }
      const run = { cancelled: false };
      pending = run;
      deps.hive.holdGateDrain('close');
      let quitting = false;
      try {
        const verdict = await deps.drain(Date.now(), () => run.cancelled);
        if (run.cancelled || !verdict.ready) {
          release();
          return { ok: false, error: 'Close cancelled.' };
        }
        quitting = true;
        deps.setQuitting(true);
        deps.quit('close');
        return { ok: true };
      } catch (error) {
        if (quitting) deps.setQuitting(false);
        release();
        return { ok: false, error: String(error) };
      } finally {
        if (pending === run) pending = null;
      }
    },
    /** The kill button: quits at once, never waiting on the batch gate. */
    kill() {
      if (pending) pending.cancelled = true;
      pending = null;
      deps.setQuitting(true);
      deps.quit('close-now');
    },
    dismiss() {
      if (!pending) return;
      pending.cancelled = true;
      pending = null;
      release();
    }
  };
}

/** The app:confirmClose handler (the kill button): cancels any camp shutdown and a wrap-up in progress, then quits at once.
 *  It never starts a wrap-up (no mail) and never waits on the batch gate or the orchestrator. */
export function createConfirmCloseHandler(deps: { cancelCampShutdown: () => void; closingTime: { cancel: () => void }; closeDrain: { kill: () => void } }): () => void {
  return () => {
    deps.cancelCampShutdown();
    deps.closingTime.cancel();
    deps.closeDrain.kill();
  };
}

/** Lime's wrap-up (the close modal): a restart still waiting is cancelled first, so its lane hold is gone and it can never
 *  relaunch the Camp Lime is closing. */
export function createWrapUpHandler<T>(deps: { cancelRestart: () => unknown; start: () => T }): () => T {
  return () => {
    deps.cancelRestart();
    return deps.start();
  };
}

/** The close drain: polls until no gate is in flight, the close is dismissed, or CLOSE_GATE_CAP_MS passes (then onCap). */
export async function drainBatchGate(requestedAtMs: number, isCancelled: () => boolean, gate: () => unknown, opts: { now?: () => number; sleep?: (ms: number) => Promise<void>; onCap?: () => void } = {}): Promise<{ ready: boolean; capped: boolean; cancelled?: boolean }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    if (isCancelled()) return { ready: false, capped: false, cancelled: true };
    if (!gate()) return { ready: true, capped: false };
    if (now() - requestedAtMs >= CLOSE_GATE_CAP_MS) {
      opts.onCap?.();
      return { ready: true, capped: true };
    }
    await sleep(DRAIN_POLL_MS);
  }
}
