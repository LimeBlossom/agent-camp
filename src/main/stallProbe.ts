/**
 * Main-thread stall probe. The Electron main thread is also the browser UI thread
 * that forwards keystrokes to the renderer, so any long synchronous run here makes
 * typing buffer and then land at once while the Pixi floor (renderer) keeps moving.
 *
 * Wraps IPC handlers and timer callbacks to time each one, and runs a heartbeat that
 * catches stalls from anything unwrapped (pty data, fs watchers, promise
 * continuations). Slow runs are reported with the label of what ran.
 */
import type { IpcMain } from 'electron';

export interface StallReport {
  kind: 'main-stall';
  /** What ran: `ipc:<channel>`, `timer:<label>`, or `heartbeat` for an unattributed gap. */
  what: string;
  ms: number;
  /** For a heartbeat gap: the slow wrapped runs that fell inside it. */
  during?: string[];
  /** A heartbeat gap no wrapped run overlapped: what the probe cannot see, so no cause is named. */
  why?: string;
  /** Rows for this `what` dropped in the 10s before this one (rate limit). */
  repeats?: number;
  /** Which process measured it: 'main' (Electron main, the UI thread) or 'hive' (the hive host). */
  proc?: string;
}

/** One row per `what` per this many ms (more only for a much worse one); the rows in between are counted onto the next. */
export const STALL_REPORT_WINDOW_MS = 10_000;
/** A stall this many times the one that opened the window gets its own row, so a startup blip cannot hide a freeze. */
const STALL_WORSE_FACTOR = 2;
const UNATTRIBUTED_WHY = 'no timed run overlapped this gap: a promise continuation, fs watcher or GC pause the probe does not wrap';

export const STALL_REPORT_MS = 100;
const HEARTBEAT_MS = 50;
const RECENT_KEEP = 20;
const RUN_KEEP_MS = 5_000;
const DURING_TOP = 4;

/** Stack of the code that called `wrapper`, with the wrapper's own frames cut off, so a bundled build still names the registration site. */
export function callerStack(wrapper: (...a: never[]) => unknown): string {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, wrapper);
  return `Error\n${holder.stack?.split('\n').slice(1).join('\n') ?? ''}`;
}

/** Frames kept for a short anonymous timer: enough to pass this file and name the registering site. */
const SHORT_TIMER_FRAMES = 3;

/** callerStack with the stack depth capped, so capturing one per short timer stays cheap. */
export function shallowCallerStack(wrapper: (...a: never[]) => unknown): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = SHORT_TIMER_FRAMES;
  try { return callerStack(wrapper); } finally { Error.stackTraceLimit = limit; }
}

/** Label a timer callback by its name, or the first frame outside this file. */
export function callbackLabel(fn: (...a: unknown[]) => unknown, stack: string | undefined): string {
  if (fn.name && fn.name !== 'anonymous') return fn.name;
  const frames = (stack ?? '').split('\n').slice(1).map((l) => l.trim());
  const site = frames.find((l) => !l.includes('stallProbe') && !l.includes('node:internal'));
  return site ? site.replace(/^at\s+/, '').slice(0, 160) : 'anonymous';
}

export class StallProbe {
  private recent: { at: number; what: string; ms: number }[] = [];
  /** Every timed run of the last RUN_KEEP_MS, however short: a gap is often many runs under the report threshold. */
  private runs: { at: number; what: string; ms: number }[] = [];
  private window = new Map<string, { at: number; ms: number; dropped: number }>();
  private gapListeners: Array<(ms: number) => void> = [];

  constructor(
    private readonly report: (r: StallReport) => void,
    private readonly now: () => number = () => performance.now(),
    private readonly proc: string = 'main'
  ) {}

  /** Time one synchronous run; returns what fn returned. */
  timed<T>(what: string, fn: () => T): T {
    const t0 = this.now();
    try { return fn(); } finally {
      const ms = this.now() - t0;
      this.runs.push({ at: t0, what, ms });
      while (this.runs.length && this.runs[0].at < t0 - RUN_KEEP_MS) this.runs.shift();
      if (ms >= STALL_REPORT_MS) {
        this.recent.push({ at: t0, what, ms: Math.round(ms) });
        if (this.recent.length > RECENT_KEEP) this.recent.shift();
        this.emit({ kind: 'main-stall', what, ms: Math.round(ms) }, t0);
      }
    }
  }

  /** Called with every heartbeat gap at or over STALL_REPORT_MS, explained or not. Returns an unsubscribe handle. */
  onGap(listener: (ms: number) => void): () => void {
    this.gapListeners.push(listener);
    return () => {
      const i = this.gapListeners.indexOf(listener);
      if (i >= 0) this.gapListeners.splice(i, 1);
    };
  }

  /** A heartbeat tick arrived `late` ms after it was due at `due`. */
  heartbeatGap(due: number, late: number): void {
    if (late < STALL_REPORT_MS) return;
    for (const listener of this.gapListeners) {
      try { listener(late); } catch { /* a listener never breaks the probe */ }
    }
    const during = this.duringGap(due, late);
    // Fully explained by wrapped runs already reported: no second line.
    const explained = this.recent.filter((r) => r.at >= due - HEARTBEAT_MS && r.at <= due + late).reduce((s, r) => s + r.ms, 0);
    if (explained >= late * 0.8) return;
    this.emit({ kind: 'main-stall', what: 'heartbeat', ms: Math.round(late), ...(during.length ? { during } : { why: UNATTRIBUTED_WHY }) }, due);
  }

  /** The wrapped runs inside a gap, summed per label, longest total first (top ${DURING_TOP}). */
  private duringGap(due: number, late: number): string[] {
    const sums = new Map<string, { n: number; ms: number }>();
    for (const r of this.runs) {
      if (r.at + r.ms < due - HEARTBEAT_MS || r.at > due + late) continue;
      const s = sums.get(r.what) ?? { n: 0, ms: 0 };
      s.n++; s.ms += r.ms;
      sums.set(r.what, s);
    }
    return [...sums.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, DURING_TOP)
      .map(([what, s]) => (s.n === 1 ? `${what} ${Math.round(s.ms)}ms` : `${what} ${s.n} runs ${Math.round(s.ms)}ms`));
  }

  /** One row per `what` per window, unless one is much worse; the dropped ones are counted onto the next row. */
  private emit(r: StallReport, at: number): void {
    const w = this.window.get(r.what);
    if (w && at - w.at < STALL_REPORT_WINDOW_MS && r.ms < w.ms * STALL_WORSE_FACTOR) { w.dropped++; return; }
    const repeats = w?.dropped ?? 0;
    this.window.set(r.what, { at, ms: r.ms, dropped: 0 });
    this.report(repeats ? { ...r, repeats, proc: this.proc } : { ...r, proc: this.proc });
  }

  install(ipcMain: IpcMain): void {
    const probe = this;
    const handle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel: string, listener: Parameters<IpcMain['handle']>[1]) =>
      handle(channel, (...a) => probe.timed(`ipc:${channel}`, () => listener(...a)));
    const on = ipcMain.on.bind(ipcMain);
    ipcMain.on = ((channel: string, listener: (...a: unknown[]) => void) =>
      on(channel, (...a: unknown[]) => probe.timed(`ipc:${channel}`, () => listener(...a)))) as IpcMain['on'];

    const wrapTimer = <K extends 'setInterval' | 'setTimeout'>(name: K): void => {
      const orig = globalThis[name] as unknown as (fn: (...a: unknown[]) => unknown, ms?: number, ...rest: unknown[]) => unknown;
      const wrapped = (fn: unknown, ms?: number, ...rest: unknown[]) => {
        if (typeof fn !== 'function') return orig(fn as never, ms, ...rest);
        const f = fn as (...a: unknown[]) => unknown;
        // Short named timeouts are scheduler plumbing: the name is the label. A short anonymous one gets a
        // shallow stack (SHORT_TIMER_FRAMES) so a stall still names its call site, not a bare `timeout`.
        const long = name === 'setInterval' || (ms ?? 0) >= 1000;
        const label = long ? callbackLabel(f, callerStack(wrapped)) : f.name || callbackLabel(f, shallowCallerStack(wrapped));
        return orig((...a: unknown[]) => probe.timed(`timer:${label}`, () => f(...a)), ms, ...rest);
      };
      (globalThis as Record<string, unknown>)[name] = wrapped;
    };
    wrapTimer('setInterval');
    wrapTimer('setTimeout');

    let due = this.now() + HEARTBEAT_MS;
    const beat = setInterval(() => {
      const t = this.now();
      this.heartbeatGap(due, t - due);
      due = t + HEARTBEAT_MS;
    }, HEARTBEAT_MS);
    (beat as { unref?: () => void }).unref?.();
  }
}
