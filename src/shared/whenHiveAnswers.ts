/** A hive host that takes calls: its own process is up, or the hive runs inside Electron main. */
export function hiveAnswering(state: string): boolean {
  return state === 'ready' || state === 'in-process';
}

export interface HiveHostView {
  status(): Promise<{ state: string }>;
  /** Subscribe to state changes; returns the unsubscribe. */
  onStatus(cb: (s: { state: string }) => void): () => void;
  /** Spaces out retries when the host is up and the call still fails. */
  pause(): Promise<void>;
}

/** Resolves once the host takes calls. Subscribes before it asks, so a host that comes up in between is not missed. */
export function hiveUp(host: HiveHostView): Promise<void> {
  return new Promise((resolve) => {
    let off: (() => void) | null = null;
    let done = false;
    const check = (s: { state: string }): void => {
      if (done || !hiveAnswering(s.state)) return;
      done = true;
      off?.();
      resolve();
    };
    off = host.onStatus(check);
    if (done) off();
    host.status().then(check, () => check({ state: 'in-process' }));
  });
}

/**
 * Make a call the window cannot run without, again each time the hive host comes back, until it answers.
 * A window that loads while the host is down has its first calls rejected, and nothing else repeats them.
 */
export async function whenHiveAnswers<T>(call: () => Promise<T>, host: HiveHostView, cancelled: () => boolean): Promise<T | undefined> {
  while (!cancelled()) {
    try { return await call(); } catch (e) { console.warn('[hive] call failed, waiting for the host', e); }
    await host.pause();
    await hiveUp(host);
  }
  return undefined;
}
