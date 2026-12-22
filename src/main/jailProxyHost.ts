/**
 * Runs the jail proxies (jailProxy.ts, localInferenceProxy.ts) in one child process, off Camp's
 * main thread, so a main-thread stall cannot stop a jailed agent's API stream (card
 * snip-20261209-145032). The child asks main for the allowlist per request and falls back to
 * the last list main sent when main does not answer in ALLOW_QUERY_TIMEOUT_MS; deny, connect-fail
 * and in-flight reports come back by message.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { JailProxyDenyDetails } from './agentJail';
import type { JailProxyConnectFailInfo, JailProxyHandle, JailProxyOptions } from './jailProxy';

/** How long the child waits for main's allowlist before using the last one main sent. */
export const ALLOW_QUERY_TIMEOUT_MS = 1_000;
/** A child that dies sooner than this after its spawn is not respawned on its own (crash loop);
 *  the next proxy start (the stall ladder's restart) spawns a fresh one. */
export const CHILD_MIN_UPTIME_MS = 5_000;
/** Consecutive young child deaths whose proxies main restarts (onLost); the next one is logged and left dead. A child that outlives CHILD_MIN_UPTIME_MS resets the count. */
export const MAX_YOUNG_RESTARTS = 3;

export type ToChild =
  | { t: 'start'; id: number; kind: 'jail'; sock: string; loopbackPorts: readonly number[]; connectTimeoutMs?: number; allow: readonly string[] }
  | { t: 'start'; id: number; kind: 'local'; sock: string; upstream?: string }
  | { t: 'allow'; q: number; list: readonly string[] }
  | { t: 'close'; id: number; unlink: boolean };

export type ToHost =
  | { t: 'started'; id: number; error?: string }
  | { t: 'allow?'; id: number; q: number }
  | { t: 'deny'; id: number; host: string; details: JailProxyDenyDetails }
  | { t: 'connectFail'; id: number; info: JailProxyConnectFailInfo }
  | { t: 'inFlight'; id: number; n: number };

type StartSpec = Extract<ToChild, { t: 'start' }>;

interface Live {
  spec: StartSpec;
  hooks?: Pick<JailProxyOptions, 'allow' | 'onDeny' | 'onConnectFail'>;
  inFlight: number;
}

export interface JailProxyHostOptions {
  /** The jailProxyChild build entry. */
  script: string;
  execPath?: string;
  /** One row per unexpected child exit. */
  /** Called with the sockets of proxies a child death dropped: no respawn (it died inside CHILD_MIN_UPTIME_MS) or a respawn whose relaunch failed, so their owner can start them again on a fresh child. */
  onLost?: (socks: string[]) => void;
  /** Clock for the child-uptime rule; tests freeze it so load cannot age a child past CHILD_MIN_UPTIME_MS. */
  now?: () => number;
  log?: (row:
    | { kind: 'jail-proxy-child-exit'; code: number | null; signal: string | null; proxies: number; respawn: boolean }
    | { kind: 'jail-proxy-restart-capped'; proxies: number; youngDeaths: number }) => void;
}

export class JailProxyHost {
  private child: ChildProcess | null = null;
  private spawnedAt = 0;
  private youngDeaths = 0;
  private seq = 0;
  private readonly live = new Map<number, Live>();
  private readonly starting = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();

  constructor(private readonly opts: JailProxyHostOptions) {}

  /** startJailProxy, off main. connectTo and dial are in-process test hooks and are not carried. */
  async startJail(o: JailProxyOptions): Promise<JailProxyHandle> {
    const id = ++this.seq;
    const spec: StartSpec = {
      t: 'start', id, kind: 'jail', sock: o.sock, loopbackPorts: [...o.loopbackPorts],
      ...(o.connectTimeoutMs !== undefined ? { connectTimeoutMs: o.connectTimeoutMs } : {}),
      allow: await o.allow()
    };
    return this.open(id, { spec, hooks: o, inFlight: 0 });
  }

  /** startLocalInferenceProxy, off main. */
  startLocal(sock: string, upstream?: URL): Promise<{ close(): void; inFlight(): number }> {
    const id = ++this.seq;
    const spec: StartSpec = { t: 'start', id, kind: 'local', sock, ...(upstream ? { upstream: upstream.href } : {}) };
    return this.open(id, { spec, inFlight: 0 }) as Promise<{ close(): void; inFlight(): number }>;
  }

  /** Kills the child; every proxy it ran stops. */
  dispose(): void {
    this.live.clear();
    const child = this.child;
    this.child = null;
    child?.removeAllListeners('exit');
    child?.kill();
  }

  private async open(id: number, entry: Live): Promise<JailProxyHandle & { inFlight(): number }> {
    await this.launch(id, entry.spec);
    this.live.set(id, entry);
    return {
      inFlight: () => this.live.get(id)?.inFlight ?? 0,
      close: (o?: { unlink?: boolean }) => {
        if (!this.live.delete(id)) return;
        this.send({ t: 'close', id, unlink: o?.unlink !== false });
      }
    };
  }

  private launch(id: number, spec: StartSpec): Promise<void> {
    return new Promise((resolve, reject) => {
      this.starting.set(id, { resolve, reject });
      if (!this.send(spec)) {
        this.starting.delete(id);
        reject(new Error('jail proxy child is not running'));
      }
    });
  }

  private send(m: ToChild): boolean {
    // Only a start brings up a child; a close or an allowlist answer has nothing to reach without one.
    const child = m.t === 'start' ? this.ensureChild() : this.child;
    if (!child) return false;
    try {
      child.send(m);
      return true;
    } catch {
      return false;
    }
  }

  private ensureChild(): ChildProcess {
    if (this.child) return this.child;
    const child = spawn(this.opts.execPath ?? process.execPath, [this.opts.script], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    this.child = child;
    this.spawnedAt = (this.opts.now ?? Date.now)();
    child.on('message', (m: ToHost) => this.onMessage(m));
    child.on('error', (e) => console.error('[jail-proxy-host] child error:', e?.message || e));
    child.once('exit', (code, signal) => this.onExit(child, code, signal));
    return child;
  }

  private onExit(child: ChildProcess, code: number | null, signal: string | null): void {
    if (this.child !== child) return;
    this.child = null;
    for (const [, s] of this.starting) s.reject(new Error(`jail proxy child exited (${signal ?? code})`));
    this.starting.clear();
    const survived = (this.opts.now ?? Date.now)() - this.spawnedAt >= CHILD_MIN_UPTIME_MS;
    this.youngDeaths = survived ? 0 : this.youngDeaths + 1;
    const respawn = this.live.size > 0 && survived;
    console.error(`[jail-proxy-host] child exited (${signal ?? code}) with ${this.live.size} proxies; respawn: ${respawn}`);
    try { this.opts.log?.({ kind: 'jail-proxy-child-exit', code, signal, proxies: this.live.size, respawn }); } catch { /* best-effort */ }
    if (!respawn) {
      const lost = [...this.live.values()].map((e) => e.spec.sock);
      this.live.clear();
      if (lost.length && this.youngDeaths > MAX_YOUNG_RESTARTS) {
        try { this.opts.log?.({ kind: 'jail-proxy-restart-capped', proxies: lost.length, youngDeaths: this.youngDeaths }); } catch { /* best-effort */ }
      } else if (lost.length) {
        try { this.opts.onLost?.(lost); } catch { /* best-effort */ }
      }
      return;
    }
    for (const [id, entry] of this.live) {
      this.launch(id, entry.spec).catch((e) => {
        if (!this.live.delete(id)) return; // onExit already reported it
        console.error('[jail-proxy-host] respawned proxy failed:', e?.message || e);
        try { this.opts.onLost?.([entry.spec.sock]); } catch { /* best-effort */ }
      });
    }
  }

  private onMessage(m: ToHost): void {
    if (m.t === 'started') {
      const s = this.starting.get(m.id);
      this.starting.delete(m.id);
      if (m.error) s?.reject(new Error(m.error));
      else s?.resolve();
      return;
    }
    const entry = this.live.get(m.id);
    if (m.t === 'allow?') {
      void this.answerAllow(entry, m.q);
    } else if (m.t === 'deny') {
      try { entry?.hooks?.onDeny(m.host, m.details); } catch { /* reporting is best-effort */ }
    } else if (m.t === 'connectFail') {
      try { entry?.hooks?.onConnectFail?.(m.info); } catch { /* best-effort */ }
    } else if (m.t === 'inFlight' && entry) {
      entry.inFlight = m.n;
    }
  }

  private async answerAllow(entry: Live | undefined, q: number): Promise<void> {
    let list: readonly string[] = [];
    try { list = entry?.hooks ? [...await entry.hooks.allow()] : []; } catch { list = []; }
    if (entry?.spec.kind === 'jail') entry.spec = { ...entry.spec, allow: list };
    this.send({ t: 'allow', q, list });
  }
}
