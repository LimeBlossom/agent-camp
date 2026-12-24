/**
 * Main-side supervisor for the hive host (card task-20261213-hive-utility-process). The hive backend runs in a
 * separate process (Electron utilityProcess in production, child_process.fork in node tests), so a hive timer that
 * blocks for seconds never freezes window and input handling in Electron main.
 *
 * Transport-agnostic: spawn() returns a HostHandle and every timer goes through the injected clock, so the whole
 * lifecycle (start, busy, hang, crash, backoff, failed, manual restart, quit) runs under a fake clock in tests.
 *
 * States: idle -> starting -> ready <-> busy; a crash goes to down (then starting after a backoff) or to failed after
 * maxCrashes inside crashWindowMs. A first start or hand restart that dies before ready (spawn throw, exit, init-error,
 * init timeout) goes to failed, and hostRestart (allowed in failed only) brings it back by hand. An automatic restart that
 * dies before ready is one more crash, so the maxCrashes cap, not a single slow boot, decides when Camp stays down.
 */

export interface HostHandle {
  postMessage(m: unknown): void;
  onMessage(cb: (m: HostMessage) => void): void;
  onExit(cb: (code: number | null) => void): void;
  kill(): void;
  pid?: number;
}

export type HostMessage =
  | { t: 'ready' }
  | { t: 'reply'; id: number; ok: boolean; value?: unknown; error?: string }
  | { t: 'pong' }
  | { t: 'roster'; roster: unknown }
  | { t: 'init-error'; error: string }
  | { t: 'shutdown-done' }
  | { t: string; [k: string]: unknown };

export interface HostClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export type HostState = 'idle' | 'starting' | 'ready' | 'busy' | 'down' | 'failed' | 'quitting';

export interface HostSender { id: number; isDesktop?: boolean }

export interface HostSupervisorOptions {
  spawn(init: Record<string, unknown>): HostHandle;
  init(): Record<string, unknown>;
  clock: HostClock;
  log(kind: string, fields: Record<string, unknown>): void;
  onStatus(s: { state: HostState; [k: string]: unknown }): void;
  readRosterSeed(): unknown;
  onRoster(roster: unknown): void;
  appendStallRow(row: unknown): void;
  /** Host-to-main messages the supervisor does not own (renderer sends, RPCs): handed on with the live handle. */
  onOther?(m: HostMessage, handle: HostHandle): void;
  /** What the silent host is stuck on, read just before the hang kill and put on the hang row. */
  describeHang?(pid: number | undefined, silentMs: number): Record<string, unknown>;
  /** True while the kernel has the host waiting on disk. Sampled each ping while it is silent: a host starved of disk is slow, not hung. */
  waitsOnDisk?(pid: number | undefined): boolean;
  /** Read before the hang kill, while the terminals are still the host's children; ends them when called after it. */
  heldTerminals?(pid: number | undefined): () => Record<string, unknown>;
  pingMs?: number;
  busyMs?: number;
  hangMs?: number;
  /** The limit in place of hangMs for a host that spent at least half its silence waiting on disk. */
  diskHangMs?: number;
  initMs?: number;
  queueMs?: number;
  quitMs?: number;
  /** After a kill, how long to wait for the old process to exit before a new one may start. */
  killWaitMs?: number;
  backoffMs?: number[];
  upResetMs?: number;
  crashWindowMs?: number;
  maxCrashes?: number;
}

export interface HostSupervisor {
  start(): void;
  invoke(ch: string, args: unknown[], sender?: HostSender): Promise<unknown>;
  /** Fire-and-forget (ipcMain.on channels): sent when the host is up, dropped after queueMs otherwise. */
  send(ch: string, args: unknown[], sender?: HostSender): void;
  /** Post a raw message to the live host (RPC replies); false when no host is up. */
  post(m: unknown): boolean;
  hostRestart(): Promise<{ ok: boolean; state?: HostState; error?: string }>;
  quit(): Promise<void>;
  state(): HostState;
  spawning(): boolean;
  rosterSync(): unknown;
  stall(row: unknown): void;
  inflight(): { id: number; ch: string; ms: number }[];
}

interface Inflight { ch: string; t0: number; resolve(v: unknown): void; reject(e: Error): void }
interface Queued { kind: 'invoke' | 'send'; ch: string; args: unknown[]; sender?: HostSender; resolve(v: unknown): void; reject(e: Error): void; timer: unknown }

/** A host silent this long is killed, with every terminal it holds. Synchronous work in the host must time out well inside it. */
export const HOST_HANG_MS = 120_000;
/** Killing a disk-starved host restarts every agent on the same starved disk, so it gets longer before that. */
export const HOST_DISK_HANG_MS = 600_000;

export function createHostSupervisor(o: HostSupervisorOptions): HostSupervisor {
  // Timers are unref'd where the clock allows it: a supervisor never keeps a node process alive on its own.
  const clock: HostClock = {
    now: () => o.clock.now(),
    setTimeout: (fn, ms) => { const id = o.clock.setTimeout(fn, ms); (id as { unref?: () => void } | null)?.unref?.(); return id; },
    clearTimeout: (id) => o.clock.clearTimeout(id),
  };
  const pingMs = o.pingMs ?? 2000;
  const busyMs = o.busyMs ?? 5000;
  const hangMs = o.hangMs ?? HOST_HANG_MS;
  const diskHangMs = Math.max(hangMs, o.diskHangMs ?? HOST_DISK_HANG_MS);
  const initMs = o.initMs ?? 30000;
  const queueMs = o.queueMs ?? 10000;
  const quitMs = o.quitMs ?? 5000;
  const killWaitMs = o.killWaitMs ?? 1000;
  const backoff = o.backoffMs ?? [1000, 2000, 5000, 10000, 30000];
  const upResetMs = o.upResetMs ?? 300000;
  const crashWindowMs = o.crashWindowMs ?? 600000;
  const maxCrashes = o.maxCrashes ?? 5;

  let st: HostState = 'idle';
  let host: HostHandle | null = null;
  let spawningNow = false;
  let everStarted = false;
  let startedAt = 0;
  let autoStart = false;
  let lastPong = 0;
  /** State samples taken since the last pong, and how many found the host waiting on disk. */
  let silence = { samples: 0, disk: 0 };
  let nextId = 0;
  let backoffIdx = 0;
  let crashes: number[] = [];
  let roster: { v: unknown } | null = null;
  const inflightMap = new Map<number, Inflight>();
  const queue: Queued[] = [];
  const timers: { ping?: unknown; init?: unknown; backoff?: unknown; up?: unknown; quit?: unknown; killWait?: unknown } = {};
  let quitting: Promise<void> | null = null;
  let quitDone: (() => void) | null = null;

  const clear = (k: keyof typeof timers): void => {
    if (timers[k] !== undefined) { clock.clearTimeout(timers[k]); timers[k] = undefined; }
  };
  const setState = (s: HostState, extra: Record<string, unknown> = {}): void => {
    st = s;
    try { o.onStatus({ state: s, ...extra }); } catch { /* status is advisory */ }
  };
  const safeLog = (kind: string, fields: Record<string, unknown>): void => { try { o.log(kind, fields); } catch { /* logging never breaks the lifecycle */ } };

  const rejectInflight = (msg: string): void => {
    for (const [id, f] of inflightMap) { inflightMap.delete(id); f.reject(new Error(msg)); }
  };
  const rejectQueue = (msg: string): void => {
    for (const q of queue.splice(0)) { clock.clearTimeout(q.timer); q.reject(new Error(msg)); }
  };

  const sendNow = (q: Omit<Queued, 'timer'>): void => {
    if (!host) { q.reject(new Error('hive down')); return; }
    if (q.kind === 'send') {
      try { host.postMessage({ t: 'event', ch: q.ch, args: q.args, sender: q.sender }); } catch { /* host gone: the exit path reports it */ }
      q.resolve(undefined);
      return;
    }
    const id = ++nextId;
    inflightMap.set(id, { ch: q.ch, t0: clock.now(), resolve: q.resolve, reject: q.reject });
    try { host.postMessage({ t: 'invoke', id, ch: q.ch, args: q.args, sender: q.sender }); }
    catch (e) { inflightMap.delete(id); q.reject(new Error('hive down')); void e; }
  };
  const drain = (): void => {
    for (const q of queue.splice(0)) { clock.clearTimeout(q.timer); sendNow(q); }
  };
  const enqueue = (q: Omit<Queued, 'timer'>): void => {
    const entry = q as Queued;
    entry.timer = clock.setTimeout(() => {
      const i = queue.indexOf(entry);
      if (i < 0) return;
      queue.splice(i, 1);
      entry.reject(new Error('hive down'));
    }, queueMs);
    queue.push(entry);
  };

  const toFailed = (reason: string): void => {
    for (const k of ['ping', 'init', 'backoff', 'up', 'killWait'] as const) clear(k);
    host = null;
    safeLog('hive-host-failed', { reason });
    setState('failed', { reason });
    rejectInflight('hive down');
    rejectQueue('hive down');
  };

  /** The live host is gone (exit, hang kill): reject in-flight calls, then restart after a backoff or fail. */
  const afterCrash = (code: number | null, why: string): void => {
    const now = clock.now();
    crashes = crashes.filter((t) => now - t < crashWindowMs);
    crashes.push(now);
    if (crashes.length >= maxCrashes) { toFailed(`${crashes.length} crashes in ${Math.round(crashWindowMs / 60000)} min (last: ${why})`); return; }
    const delay = backoff[Math.min(backoffIdx, backoff.length - 1)];
    backoffIdx++;
    safeLog('hive-host-exit', { code, why, restartInMs: delay, crashes: crashes.length });
    timers.backoff = clock.setTimeout(() => { timers.backoff = undefined; if (st === 'down') spawnHost(true, true); }, delay);
  };

  /** A host that never reached ready: an automatic restart goes back on the crash path, any other start fails. */
  const failedBeforeReady = (reason: string): void => {
    if (!autoStart) { toFailed(reason); return; }
    rejectInflight('hive down');
    setState('down', { error: reason });
    afterCrash(null, reason);
  };

  const onExit = (h: HostHandle, code: number | null): void => {
    if (h !== host) return; // an old host's late exit
    host = null;
    for (const k of ['ping', 'init', 'up', 'killWait'] as const) clear(k);
    if (st === 'quitting') { rejectInflight('hive quitting'); quitDone?.(); return; }
    if (st === 'starting') { rejectInflight('hive down'); failedBeforeReady(`exited before ready (code ${code})`); return; }
    if (st === 'failed' || st === 'down') return;
    rejectInflight('hive restarting');
    setState('down', { code });
    afterCrash(code, 'exit');
  };

  const killHost = (h: HostHandle): void => { try { h.kill(); } catch { /* already gone */ } };

  const onHang = (silentMs: number): void => {
    const h = host;
    if (!h) return;
    clear('ping'); clear('up');
    let stuckOn: Record<string, unknown> = {};
    try { stuckOn = o.describeHang?.(h.pid, silentMs) ?? {}; } catch { /* evidence only: the kill goes on */ }
    const inflight = [...inflightMap.values()].map((f) => f.ch);
    // Down before the log: a row posted to the hung host dies with it.
    setState('down', { why: 'hang' });
    safeLog('hive-host-hang', { silentMs, inflight, diskSamples: silence.disk, samples: silence.samples, ...stuckOn });
    rejectInflight('hive restarting');
    let endTerminals: (() => Record<string, unknown>) | undefined;
    try { endTerminals = o.heldTerminals?.(h.pid); } catch { /* the kill goes on */ }
    killHost(h);
    // An agent that outlives its host cannot be reached by the next one, which starts a second copy beside it.
    try { if (endTerminals) safeLog('hive-host-terminals-ended', endTerminals()); } catch { /* the restart goes on */ }
    // Wait for the old process to go (or killWaitMs) so two hosts never hold the hook port or the db at once.
    let done = false;
    const proceed = (): void => {
      if (done) return;
      done = true;
      clear('killWait');
      if (host === h) host = null;
      if (st === 'down') afterCrash(null, 'hang');
    };
    h.onExit(() => proceed());
    timers.killWait = clock.setTimeout(() => { timers.killWait = undefined; proceed(); }, killWaitMs);
  };

  const pingTick = (): void => {
    timers.ping = undefined;
    if (!host || (st !== 'ready' && st !== 'busy')) return;
    const silent = clock.now() - lastPong;
    if (silent >= busyMs) {
      silence.samples++;
      try { if (o.waitsOnDisk?.(host.pid)) silence.disk++; } catch { /* unread counts as not waiting */ }
    }
    const starved = silence.disk > 0 && silence.disk * 2 >= silence.samples;
    if (silent >= (starved ? diskHangMs : hangMs)) { onHang(silent); return; }
    if (silent >= busyMs && st === 'ready') {
      safeLog('hive-host-busy', { ms: silent, inflight: [...inflightMap.values()].map((f) => f.ch) });
      setState('busy', { ms: silent });
    }
    try { host.postMessage({ t: 'ping' }); } catch { /* exit path */ }
    timers.ping = clock.setTimeout(pingTick, pingMs);
  };

  const onMessage = (h: HostHandle, m: HostMessage): void => {
    if (h !== host) return;
    switch (m.t) {
      case 'ready': {
        if (st !== 'starting') return;
        clear('init');
        lastPong = clock.now();
        silence = { samples: 0, disk: 0 };
        safeLog('hive-host-start', { pid: h.pid ?? null, ms: clock.now() - startedAt });
        setState('ready');
        timers.ping = clock.setTimeout(pingTick, pingMs);
        clear('up');
        timers.up = clock.setTimeout(() => { timers.up = undefined; backoffIdx = 0; }, upResetMs);
        drain();
        return;
      }
      case 'pong': {
        lastPong = clock.now();
        silence = { samples: 0, disk: 0 };
        if (st === 'busy') { setState('ready'); drain(); }
        return;
      }
      case 'reply': {
        const r = m as { id: number; ok: boolean; value?: unknown; error?: string };
        const f = inflightMap.get(r.id);
        if (!f) return;
        inflightMap.delete(r.id);
        if (r.ok) f.resolve(r.value); else f.reject(new Error(String(r.error ?? 'hive error')));
        return;
      }
      case 'roster': {
        const v = (m as { roster: unknown }).roster;
        roster = { v };
        try { o.onRoster(v); } catch { /* renderer push is best effort */ }
        return;
      }
      case 'init-error': {
        if (st !== 'starting') return;
        killHost(h);
        rejectInflight('hive down');
        toFailed(`init-error: ${String((m as { error?: unknown }).error ?? '')}`);
        return;
      }
      case 'shutdown-done': {
        if (st === 'quitting') quitDone?.();
        return;
      }
      default:
        o.onOther?.(m, h);
    }
  };

  /** Spawn a host and send it init. Returns an error string when the spawn throws (state is then failed). */
  const spawnHost = (restart: boolean, auto = false): string | null => {
    spawningNow = true;
    autoStart = auto;
    try {
      const init = { t: 'init', restart, ...o.init() };
      let h: HostHandle;
      try { h = o.spawn(init); } catch (e) {
        const error = (e as Error)?.message ?? String(e);
        // An automatic restart that cannot spawn counts as one more crash (queued calls keep their deadline);
        // a first start or a hand restart that cannot spawn goes straight to failed.
        if (auto) { safeLog('hive-host-spawn-error', { error }); setState('down', { error }); afterCrash(null, `spawn: ${error}`); }
        else toFailed(`spawn: ${error}`);
        return error;
      }
      host = h;
      everStarted = true;
      startedAt = clock.now();
      h.onMessage((m) => onMessage(h, m));
      h.onExit((code) => onExit(h, code));
      setState('starting', { restart });
      try { h.postMessage(init); } catch (e) {
        host = null;
        killHost(h);
        const error = (e as Error)?.message ?? String(e);
        toFailed(`init post: ${error}`);
        return error;
      }
      timers.init = clock.setTimeout(() => {
        timers.init = undefined;
        if (host !== h || st !== 'starting') return;
        killHost(h);
        host = null;
        failedBeforeReady(`no ready in ${initMs} ms`);
      }, initMs);
      return null;
    } finally {
      spawningNow = false;
    }
  };

  return {
    start() {
      if (st !== 'idle') return;
      spawnHost(false);
    },
    invoke(ch, args, sender) {
      return new Promise((resolve, reject) => {
        if (st === 'quitting') { reject(new Error('hive quitting')); return; }
        if (st === 'failed') { reject(new Error('hive down')); return; }
        const q = { kind: 'invoke' as const, ch, args, sender, resolve, reject };
        if (st === 'ready' && host) sendNow(q); else enqueue(q);
      });
    },
    send(ch, args, sender) {
      if (st === 'quitting' || st === 'failed') return;
      const q = { kind: 'send' as const, ch, args, sender, resolve: () => {}, reject: () => {} };
      if (st === 'ready' && host) sendNow(q); else enqueue(q);
    },
    post(m) {
      if (!host || st === 'failed' || st === 'down') return false;
      try { host.postMessage(m); return true; } catch { return false; }
    },
    async hostRestart() {
      if (st !== 'failed') return { ok: false, state: st };
      if (spawningNow) return { ok: false, state: st };
      crashes = [];
      backoffIdx = 0;
      const error = spawnHost(everStarted);
      return error === null ? { ok: true } : { ok: false, error };
    },
    quit() {
      if (quitting) return quitting;
      for (const k of ['ping', 'init', 'backoff', 'up', 'killWait'] as const) clear(k);
      const h = host;
      setState('quitting');
      rejectQueue('hive quitting');
      if (!h) { rejectInflight('hive quitting'); quitting = Promise.resolve(); return quitting; }
      const t0 = clock.now();
      quitting = new Promise<void>((resolve) => {
        let settled = false;
        quitDone = () => {
          if (settled) return;
          settled = true;
          clear('quit');
          safeLog('hive-host-shutdown', { ms: clock.now() - t0, timedOut: false });
          resolve();
        };
        timers.quit = clock.setTimeout(() => {
          timers.quit = undefined;
          if (settled) return;
          settled = true;
          killHost(h);
          safeLog('hive-host-shutdown', { ms: clock.now() - t0, timedOut: true });
          resolve();
        }, quitMs);
        try { h.postMessage({ t: 'shutdown' }); } catch { quitDone(); }
      });
      return quitting;
    },
    state: () => st,
    spawning: () => spawningNow,
    rosterSync() {
      if (!roster) {
        let seed: unknown = [];
        try { seed = o.readRosterSeed(); } catch { /* no roster file yet */ }
        return seed;
      }
      return roster.v;
    },
    stall(row) {
      if (host && (st === 'ready' || st === 'busy')) {
        try { host.postMessage({ t: 'stall', row }); return; } catch { /* fall through to main */ }
      }
      try { o.appendStallRow(row); } catch { /* best effort */ }
    },
    inflight() {
      const now = clock.now();
      return [...inflightMap.entries()].map(([id, f]) => ({ id, ch: f.ch, ms: now - f.t0 }));
    },
  };
}
