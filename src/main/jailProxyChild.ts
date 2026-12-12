/**
 * The jail proxies' own process, spawned by jailProxyHost.ts under ELECTRON_RUN_AS_NODE, so no
 * electron imports. It exits when Camp's IPC channel closes.
 */
import { startJailProxy, type JailProxyHandle } from './jailProxy';
import { startLocalInferenceProxy } from './localInferenceProxy';
import { ALLOW_QUERY_TIMEOUT_MS, type ToChild, type ToHost } from './jailProxyHost';

const send = (m: ToHost): void => {
  try { process.send?.(m); } catch { /* Camp is gone; disconnect ends this process */ }
};

const proxies = new Map<number, JailProxyHandle>();
/** The last allowlist main sent per proxy: used when main does not answer in time. */
const lastAllow = new Map<number, readonly string[]>();
const pendingAllow = new Map<number, (list: readonly string[]) => void>();
let allowSeq = 0;

function askAllow(id: number): Promise<readonly string[]> {
  return new Promise((resolve) => {
    const q = ++allowSeq;
    const timer = setTimeout(() => {
      if (pendingAllow.delete(q)) resolve(lastAllow.get(id) ?? []);
    }, ALLOW_QUERY_TIMEOUT_MS);
    pendingAllow.set(q, (list) => {
      clearTimeout(timer);
      lastAllow.set(id, list);
      resolve(list);
    });
    send({ t: 'allow?', id, q });
  });
}

async function start(m: Extract<ToChild, { t: 'start' }>): Promise<void> {
  try {
    proxies.get(m.id)?.close({ unlink: false });
    let proxy: JailProxyHandle;
    if (m.kind === 'local') {
      proxy = await startLocalInferenceProxy(m.sock, m.upstream ? new URL(m.upstream) : undefined, (n) => send({ t: 'inFlight', id: m.id, n }));
    } else {
      lastAllow.set(m.id, m.allow);
      proxy = await startJailProxy({
        sock: m.sock,
        loopbackPorts: m.loopbackPorts,
        ...(m.connectTimeoutMs !== undefined ? { connectTimeoutMs: m.connectTimeoutMs } : {}),
        allow: () => askAllow(m.id),
        onDeny: (host, details) => send({ t: 'deny', id: m.id, host, details }),
        onConnectFail: (info) => send({ t: 'connectFail', id: m.id, info })
      });
    }
    proxies.set(m.id, proxy);
    send({ t: 'started', id: m.id });
  } catch (e) {
    lastAllow.delete(m.id);
    send({ t: 'started', id: m.id, error: String(e) });
  }
}

process.on('message', (m: ToChild) => {
  if (m.t === 'start') void start(m);
  else if (m.t === 'allow') {
    const answer = pendingAllow.get(m.q);
    pendingAllow.delete(m.q);
    answer?.(m.list);
  } else if (m.t === 'close') {
    proxies.get(m.id)?.close({ unlink: m.unlink });
    proxies.delete(m.id);
    lastAllow.delete(m.id);
  }
});
process.on('disconnect', () => process.exit(0));
