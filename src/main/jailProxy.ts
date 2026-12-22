/**
 * Host side of a jailed agent's network (main/agentJail.ts): an HTTP proxy on a unix
 * socket, the jail's only way out. CONNECT and absolute-URI requests to hosts on the
 * allowlist are passed through; loopback only on the listed ports; anything else gets
 * a 403 and onDeny. The allowlist is read per request, so a card grant applies at once.
 */
import * as net from 'node:net';
import { renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostAllowed } from './netAllow';
import { telemetryHost, type JailProxyDenyDetails } from './agentJail';

let proxyBindSeq = 0;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MAX_HEAD = 64 * 1024;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
/** Default timeout for the local self-liveness probe (no upstream dial). */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
/** Default timeout when probing an explicit upstream host via CONNECT (exceeds DEFAULT_CONNECT_TIMEOUT_MS so a healthy proxy replies 504 before the probe times out). */
export const DEFAULT_CONNECT_PROBE_TIMEOUT_MS = DEFAULT_CONNECT_TIMEOUT_MS + 3_000;
/** Local path answered in-process by startJailProxy so liveness probes never dial an upstream host. */
export const JAIL_PROXY_HEALTH_PATH = '/__jail_proxy_health__';

const ENGINE_PROBE_HOSTS: Record<string, string> = {
  antigravity: 'daily-cloudcode-pa.googleapis.com',
  claude: 'api.anthropic.com',
  codex: 'api.openai.com'
};

export interface JailProxyConnectFailInfo {
  host: string;
  port: number;
  reason: string;
  durationMs: number;
  line: string;
}

export interface JailProxyOptions {
  sock: string;
  /** Read per request; may be async (the off-main proxy asks Camp main, see jailProxyHost.ts). */
  allow: () => readonly string[] | Promise<readonly string[]>;
  loopbackPorts: readonly number[];
  onDeny: (host: string, details: JailProxyDenyDetails) => void;
  /** Upstream TCP connect timeout in ms; defaults to 15_000. */
  connectTimeoutMs?: number;
  /** Called once per failed or timed-out upstream connect with a single-line summary. */
  onConnectFail?: (info: JailProxyConnectFailInfo) => void;
  /** Where to dial an allowed host; tests point it at a local server. */
  connectTo?: (host: string, port: number) => { host: string; port: number };
  /** Socket factory for dialing upstream; tests override this to simulate hanging upstreams. */
  dial?: (port: number, host: string) => net.Socket;
}

export interface JailProxyProbeResult {
  ok: boolean;
  durationMs: number;
  reason?: string;
  /** True only when the unix socket itself failed (connect error, closed, or silent); any HTTP reply, even 502/504, means the proxy is alive. */
  unreachable?: boolean;
}

/** Primary API host for an engine, used to health-check its jail proxy with a single CONNECT. */
export function engineProbeHost(provider: string | undefined): string | undefined {
  return provider ? ENGINE_PROBE_HOSTS[provider] : undefined;
}

/** Probes a jail proxy unix socket. Without `host`, issues a local GET to JAIL_PROXY_HEALTH_PATH
 *  (proving accept + HTTP parse + reply without dialing any upstream). With `host`, issues one CONNECT
 *  to `host:port` through the proxy. */
export function probeJailProxy(
  sock: string,
  host?: string,
  opts?: { port?: number; timeoutMs?: number }
): Promise<JailProxyProbeResult> {
  const port = opts?.port ?? 443;
  const timeoutMs = opts?.timeoutMs ?? (host ? DEFAULT_CONNECT_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    const c = net.createConnection(sock);
    const finish = (ok: boolean, reason?: string, unreachable = false): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!c.destroyed) c.destroy();
      const durationMs = Math.max(0, Date.now() - startedAt);
      resolve(ok ? { ok: true, durationMs } : { ok: false, durationMs, reason: reason || 'unknown', unreachable });
    };
    const timer = setTimeout(() => finish(false, 'timeout', true), timeoutMs);
    timer.unref?.();
    c.once('connect', () => {
      if (host) {
        c.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
      } else {
        c.write(`GET ${JAIL_PROXY_HEALTH_PATH} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
      }
    });
    c.on('data', (d) => {
      buf += d.toString('latin1');
      const eol = buf.indexOf('\r\n');
      if (eol < 0) return;
      const statusLine = buf.slice(0, eol).trim();
      if (/^HTTP\/1\.[01] 200\b/.test(statusLine)) finish(true);
      else finish(false, statusLine || 'bad response');
    });
    c.on('error', (err) => finish(false, err?.message || String(err), true));
    c.once('close', () => finish(false, 'closed before response', true));
  });
}

function splitHostPort(s: string, dflt: number): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : dflt;
  return port > 0 && port < 65536 ? { host: m[1].toLowerCase(), port } : null;
}

function safeSockId(p: string): { dev: number; ino: number } | null {
  try {
    const st = statSync(p);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

interface ProxyRequest {
  dest: { host: string; port: number };
  method: string;
  target: string | undefined;
  rest: Buffer;
  firstOut: Buffer | null;
}

export function startJailProxy(o: JailProxyOptions): Promise<JailProxyHandle> {
  const permitted = async (host: string, port: number): Promise<boolean> => LOOPBACK.has(host)
    ? o.loopbackPorts.includes(port)
    : !telemetryHost(host) && hostAllowed(host, await o.allow());
  const connectTimeoutMs = o.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const sockets = new Set<net.Socket>();

  const server = net.createServer((c) => {
    sockets.add(c);
    c.once('close', () => sockets.delete(c));
    let head = Buffer.alloc(0);
    c.on('error', () => c.destroy());
    const onData = (d: Buffer): void => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) { if (head.length > MAX_HEAD) c.destroy(); return; }
      c.removeListener('data', onData);
      c.pause();
      const text = head.subarray(0, end).toString('latin1');
      const rest = head.subarray(end + 4);
      const [line, ...headers] = text.split('\r\n');
      const [method, target, version] = line.split(' ');
      if (method === 'GET' && target === JAIL_PROXY_HEALTH_PATH) {
        c.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        return;
      }
      let dest: { host: string; port: number } | null = null;
      let firstOut: Buffer | null = null;
      if (method === 'CONNECT') {
        dest = splitHostPort(target ?? '', 443);
      } else {
        let u: URL | null = null;
        try { u = new URL(target ?? ''); } catch { u = null; }
        if (u && u.protocol === 'http:') {
          dest = { host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : 80 };
          const kept = headers.filter((h) => !/^proxy-/i.test(h));
          firstOut = Buffer.concat([Buffer.from(`${method} ${u.pathname}${u.search} ${version}\r\n${kept.join('\r\n')}\r\n\r\n`, 'latin1'), rest]);
        }
      }
      if (!dest) { c.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n'); return; }
      const req: ProxyRequest = { dest, method, target, rest, firstOut };
      void permitted(dest.host, dest.port).catch(() => false).then((ok) => {
        if (!c.destroyed) relay(req, ok);
      });
    };
    const relay = ({ dest, method, target, rest, firstOut }: ProxyRequest, ok: boolean): void => {
      if (!ok) {
        const details: JailProxyDenyDetails = {
          method,
          ...(method === 'CONNECT' && target ? { connectTarget: target } : {}),
          port: dest.port
        };
        try { o.onDeny(dest.host, details); } catch { /* reporting is best-effort */ }
        c.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${dest.host} is not on this agent's network allowlist\n`);
        return;
      }
      const to = o.connectTo ? o.connectTo(dest.host, dest.port) : dest;
      const startedAt = Date.now();
      const up = o.dial ? o.dial(to.port, to.host) : net.createConnection(to.port, to.host);
      sockets.add(up);
      let settled = false;
      let connected = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const clearTimer = (): void => {
        if (timer) { clearTimeout(timer); timer = null; }
      };
      const reportFail = (reason: string, statusLine: string): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        const durationMs = Math.max(0, Date.now() - startedAt);
        const failLine = `jail-proxy connect failed ${dest.host}:${dest.port} (${reason}) after ${durationMs}ms`;
        try { o.onConnectFail?.({ host: dest.host, port: dest.port, reason, durationMs, line: failLine }); } catch { /* best-effort */ }
        if (!c.destroyed) c.end(statusLine);
        if (!up.destroyed) up.destroy();
      };
      if (connectTimeoutMs > 0) {
        timer = setTimeout(() => {
          reportFail('timeout', 'HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\n\r\n');
        }, connectTimeoutMs);
        timer.unref?.();
      }
      c.once('close', () => {
        clearTimer();
        if (!up.destroyed) up.destroy();
      });
      up.once('close', () => {
        sockets.delete(up);
        clearTimer();
        if (connected && !c.destroyed) c.destroy();
      });
      up.on('error', (err) => {
        if (!connected) {
          const code = (err as NodeJS.ErrnoException)?.code;
          reportFail(code || err?.message || 'error', 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
        } else if (!c.destroyed) {
          c.destroy();
        }
      });
      up.once('connect', () => {
        if (settled || c.destroyed) {
          clearTimer();
          if (!up.destroyed) up.destroy();
          return;
        }
        settled = true;
        connected = true;
        clearTimer();
        if (method === 'CONNECT') {
          c.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) up.write(rest);
        } else if (firstOut) up.write(firstOut);
        c.pipe(up); up.pipe(c);
        c.resume();
      });
    };
    c.on('data', onData);
  });

  // Bind to a short unique sibling path and atomically rename onto o.sock so libuv's
  // server.close() unlinks the temp bind name instead of a successor PTY's shared o.sock.
  const bindSock = join(dirname(o.sock), `.p${++proxyBindSeq}`);
  try { unlinkSync(bindSock); } catch { /* none left over */ }
  return new Promise((resolve, reject) => {
    const onStartError = (err: Error): void => reject(err);
    server.once('error', onStartError);
    server.listen(bindSock, () => {
      server.removeListener('error', onStartError);
      try {
        renameSync(bindSock, o.sock);
      } catch (err) {
        server.close();
        try { unlinkSync(bindSock); } catch { /* gone */ }
        reject(err);
        return;
      }
      server.on('error', (err) => {
        console.error('[jail-proxy] server error:', err?.message || err);
      });
      const sockId = safeSockId(o.sock);
      resolve({
        close: (opts?: { unlink?: boolean }) => {
          for (const s of sockets) s.destroy();
          sockets.clear();
          server.close();
          if (opts?.unlink === false) return;
          // Only unlink if the socket file on disk is still the inode this server created,
          // so a late close can never orphan a successor PTY's proxy on the same path.
          if (sockId) {
            const cur = safeSockId(o.sock);
            if (!cur || cur.dev !== sockId.dev || cur.ino !== sockId.ino) return;
          }
          try { unlinkSync(o.sock); } catch { /* gone */ }
        }
      });
    });
  });
}

export interface JailProxyConfig {
  ptyId: string;
  sock: string;
  provider: string;
  netDir: string;
  loopbackPorts: number[];
  localOnly: boolean;
}

export interface JailProxyHandle {
  close(opts?: { unlink?: boolean }): void;
  inFlight?: () => number;
}

export interface JailProxyEntry extends JailProxyConfig {
  proxy: JailProxyHandle | null;
}

/** Tracks each agent's jail proxy and its launch config so a failed restart keeps the entry
 *  (with proxy: null) for future health checks and retries, rather than leaving the worker
 *  permanently proxyless. */
export class JailProxyRegistry {
  private readonly entries = new Map<string, JailProxyEntry>();
  private readonly gens = new Map<string, number>();

  get(id: string): JailProxyEntry | undefined {
    return this.entries.get(id);
  }

  inFlight(id: string): number {
    return this.entries.get(id)?.proxy?.inFlight?.() ?? 0;
  }

  async start(
    id: string,
    cfg: JailProxyConfig,
    startFn: (cfg: JailProxyConfig) => Promise<JailProxyHandle>,
    opts?: { keepEntryOnFail?: boolean }
  ): Promise<string | null> {
    const gen = (this.gens.get(id) ?? 0) + 1;
    this.gens.set(id, gen);
    this.entries.get(id)?.proxy?.close();
    if (opts?.keepEntryOnFail) {
      this.entries.set(id, { ...cfg, proxy: null });
    } else {
      this.entries.delete(id);
    }
    try {
      const proxy = await startFn(cfg);
      if (this.gens.get(id) !== gen) {
        // Another start/restart/stop superseded this launch while it was in flight.
        // Do not unlink if a successor entry is using the same socket path.
        const current = this.entries.get(id);
        proxy.close({ unlink: !current || current.sock !== cfg.sock });
        return 'jail proxy owner exited';
      }
      this.entries.set(id, { ...cfg, proxy });
      return null;
    } catch (e) {
      return `could not start the jail network proxy: ${String(e)}`;
    }
  }

  async restart(
    id: string,
    startFn: (cfg: JailProxyConfig) => Promise<JailProxyHandle>,
    expectedPtyId?: string
  ): Promise<string | null> {
    const entry = this.entries.get(id);
    if (!entry) return 'no jail proxy registered';
    if (expectedPtyId !== undefined && entry.ptyId !== expectedPtyId) return 'jail proxy owner exited';
    const { ptyId, sock, provider, netDir, loopbackPorts, localOnly } = entry;
    return this.start(id, { ptyId, sock, provider, netDir, loopbackPorts, localOnly }, startFn, { keepEntryOnFail: true });
  }

  /** Restarts every registered proxy bound to one of these sockets (the host dropped them with a dead child). */
  async restartBySocks(socks: readonly string[], startFn: (id: string, cfg: JailProxyConfig) => Promise<JailProxyHandle>): Promise<string[]> {
    const ids = [...this.entries].filter(([, e]) => socks.includes(e.sock)).map(([id]) => id);
    await Promise.all(ids.map((id) => this.restart(id, (cfg) => startFn(id, cfg))));
    return ids;
  }

  /** Only the PTY that started the proxy stops it, so a late exit of a replaced PTY
   *  never cuts off its successor's network. */
  stop(id: string, ptyId: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.ptyId !== ptyId) return;
    this.gens.set(id, (this.gens.get(id) ?? 0) + 1);
    entry.proxy?.close();
    this.entries.delete(id);
  }
}
