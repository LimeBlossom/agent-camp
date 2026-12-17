/**
 * Host-side half of the hive host protocol (card task-20261213-hive-utility-process). Runs inside the hive host
 * process: records ipcMain handlers the backend registers (through electronBridge) and answers main's
 * {t:'invoke'} / {t:'event'} / {t:'ping'} messages. Main-bound traffic (renderer sends, RPCs) goes out on the same port.
 */

export interface HostPort {
  postMessage(m: unknown): void;
  onMessage(cb: (m: any) => void): void;
}

export interface HostSenderShim { id: number; isDesktop?: boolean }
export interface HostIpcEvent { sender: HostSenderShim; returnValue?: unknown; reply?: (ch: string, ...a: unknown[]) => void }
type Handler = (evt: HostIpcEvent, ...args: any[]) => unknown;

export interface HostRuntimeHooks {
  onInit?(m: Record<string, unknown>): void;
  onShutdown?(): Promise<void> | void;
  onStall?(row: unknown): void;
  onRpcReply?(m: { id: number; ok: boolean; value?: unknown; error?: string }): void;
  onAppEvent?(m: { name: string; args: unknown[] }): void;
  /** Main's copy of the primary window's published store slice (null before the first publish). */
  onDesktopState?(state: unknown): void;
}

export interface HostRuntime {
  ipcMain: {
    handle(ch: string, fn: Handler): void;
    handleOnce(ch: string, fn: Handler): void;
    on(ch: string, fn: Handler): HostRuntime['ipcMain'];
    once(ch: string, fn: Handler): HostRuntime['ipcMain'];
    removeHandler(ch: string): void;
    removeListener(ch: string, fn: Handler): HostRuntime['ipcMain'];
    removeAllListeners(ch?: string): HostRuntime['ipcMain'];
  };
  channels(): string[];
  ready(): void;
  roster(r: unknown): void;
  post(m: unknown): void;
}

/** A sender shim: plain {id,isDesktop} data (so it round trips like the real one) plus a non-enumerable send(). */
function senderShim(port: HostPort, raw: HostSenderShim | undefined): HostSenderShim {
  const s: HostSenderShim = raw && typeof raw === 'object' ? { ...raw } : { id: 0 };
  Object.defineProperty(s, 'send', { enumerable: false, value: (ch: string, ...args: unknown[]) => port.postMessage({ t: 'send', to: s.id, ch, args }) });
  Object.defineProperty(s, 'isDestroyed', { enumerable: false, value: () => false });
  return s;
}

export function createHostRuntime(port: HostPort, hooks: HostRuntimeHooks = {}): HostRuntime {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler[]>();

  const reply = (id: number, ok: boolean, payload: unknown): void => {
    if (ok) port.postMessage({ t: 'reply', id, ok: true, value: payload });
    else port.postMessage({ t: 'reply', id, ok: false, error: payload });
  };

  const onInvoke = (m: { id: number; ch: string; args?: unknown[]; sender?: HostSenderShim }): void => {
    const fn = handlers.get(m.ch);
    if (!fn) { reply(m.id, false, `No handler registered for '${m.ch}'`); return; }
    let out: unknown;
    try { out = fn({ sender: senderShim(port, m.sender) }, ...(m.args ?? [])); } catch (e) {
      reply(m.id, false, (e as Error)?.message ?? String(e));
      return;
    }
    Promise.resolve(out).then(
      (v) => { try { reply(m.id, true, v); } catch (e) { reply(m.id, false, `reply not cloneable: ${(e as Error)?.message ?? e}`); } },
      (e) => reply(m.id, false, (e as Error)?.message ?? String(e)),
    );
  };

  const onEvent = (m: { ch: string; args?: unknown[]; sender?: HostSenderShim }): void => {
    const list = listeners.get(m.ch);
    if (!list) return;
    const evt: HostIpcEvent = { sender: senderShim(port, m.sender) };
    evt.reply = (ch, ...a) => port.postMessage({ t: 'send', to: evt.sender.id, ch, args: a });
    for (const fn of [...list]) { try { fn(evt, ...(m.args ?? [])); } catch (e) { console.error('[hive-host] listener', m.ch, e); } }
  };

  port.onMessage((m) => {
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'ping': port.postMessage({ t: 'pong' }); return;
      case 'invoke': onInvoke(m); return;
      case 'event': onEvent(m); return;
      case 'init': hooks.onInit?.(m); return;
      case 'stall': hooks.onStall?.(m.row); return;
      case 'rpc-reply': hooks.onRpcReply?.(m); return;
      case 'app-event': hooks.onAppEvent?.(m); return;
      case 'desktop-state': hooks.onDesktopState?.(m.state); return;
      case 'shutdown':
        Promise.resolve().then(() => hooks.onShutdown?.()).catch((e) => console.error('[hive-host] shutdown', e))
          .finally(() => port.postMessage({ t: 'shutdown-done' }));
        return;
    }
  });

  const ipcMain: HostRuntime['ipcMain'] = {
    handle(ch, fn) {
      if (handlers.has(ch)) throw new Error(`Attempted to register a second handler for '${ch}'`);
      handlers.set(ch, fn);
    },
    handleOnce(ch, fn) {
      ipcMain.handle(ch, (evt, ...a) => { handlers.delete(ch); return fn(evt, ...a); });
    },
    on(ch, fn) {
      const list = listeners.get(ch) ?? [];
      list.push(fn);
      listeners.set(ch, list);
      return ipcMain;
    },
    once(ch, fn) {
      const w: Handler = (evt, ...a) => { ipcMain.removeListener(ch, w); return fn(evt, ...a); };
      return ipcMain.on(ch, w);
    },
    removeHandler(ch) { handlers.delete(ch); },
    removeListener(ch, fn) {
      const list = listeners.get(ch);
      if (list) { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); if (!list.length) listeners.delete(ch); }
      return ipcMain;
    },
    removeAllListeners(ch) { if (ch) listeners.delete(ch); else listeners.clear(); return ipcMain; },
  };

  return {
    ipcMain,
    channels: () => [...new Set([...handlers.keys(), ...listeners.keys()])].sort(),
    ready: () => port.postMessage({ t: 'ready' }),
    roster: (r) => port.postMessage({ t: 'roster', roster: r }),
    post: (m) => port.postMessage(m),
  };
}
