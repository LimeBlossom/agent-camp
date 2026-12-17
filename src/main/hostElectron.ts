/**
 * Electron API shims for the hive host process (card task-20261213-hive-utility-process). Loaded by electronBridge.ts
 * only when CAMP_HIVE_HOST=1. The hive host entry (hiveHost.ts) installs the context first: the host runtime (port to
 * main) and the init snapshot main sent (paths, version, displays, ...). Everything a utilityProcess cannot do itself
 * is an RPC to main: {t:'rpc', id, api, fn, args, winId?} answered by {t:'rpc-reply', id, ok, value|error}; id 0 is
 * fire-and-forget. Windows are proxies keyed by webContents id; their webContents.send posts {t:'send', to, ch, args}.
 */
import type { HostRuntime } from './hostRuntime';

/** primary: main's mainWindow (the last focused window); floor: a floor window (its PTYs stop when it closes). */
export interface HostWindowInfo { id: number; wcId: number; primary: boolean; focused: boolean; minimized: boolean; floor?: boolean }
export interface HostInit {
  paths: Record<string, string>;
  version: string;
  name: string;
  appPath: string;
  isPackaged: boolean;
  displays?: unknown[];
  loginItem?: unknown;
  safeStorageAvailable?: boolean;
  windows?: HostWindowInfo[];
  /** Main's last published primary-window slice, so a (re)started host serves the phone before the next publish. */
  desktopState?: unknown;
  restart?: boolean;
  /** Main's arguments after the executable. A utilityProcess gets no arguments of its own, so read restart flags and relaunch args from campArgv. */
  argv: string[];
  /** Electron main's pid: camp-restart and relaunch target main, not this process. */
  mainPid?: number;
  /** Native handle of the first window (logCampStartup). */
  firstWindowHandle?: number;
  /** Decrypted integration secrets by ref: safeStorage is main-only (integrations.ts). */
  secrets?: Record<string, string>;
}
export interface HostContext { rt: HostRuntime; init: HostInit }

const KEY = '__campHiveHost';
export function setHostContext(ctx: HostContext): void { (globalThis as Record<string, unknown>)[KEY] = ctx; }
let secretMap: Map<string, string> | null = null;
/** The host's integration secrets (plaintext, memory only), seeded from main's init snapshot. */
export function hostSecrets(): Map<string, string> {
  if (!secretMap) secretMap = new Map(Object.entries(ctx().init.secrets ?? {}));
  return secretMap;
}
/** The init snapshot main sent (host process only). */
export function hostInitSnapshot(): HostInit { return ctx().init; }
function ctx(): HostContext {
  const c = (globalThis as Record<string, unknown>)[KEY] as HostContext | undefined;
  if (!c) throw new Error('hive host context not installed before electronBridge loaded');
  return c;
}

let rpcSeq = 0;
const rpcWait = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
/** Main's answer to an RPC (wired by hiveHost.ts from runtime hook onRpcReply). */
export function rpcReply(m: { id: number; ok: boolean; value?: unknown; error?: string }): void {
  const w = rpcWait.get(m.id);
  if (!w) return;
  rpcWait.delete(m.id);
  if (m.ok) w.resolve(m.value); else w.reject(new Error(String(m.error ?? 'rpc failed')));
}
export function rpc(api: string, fn: string, args: unknown[] = [], winId?: number): Promise<unknown> {
  const id = ++rpcSeq;
  return new Promise((resolve, reject) => {
    rpcWait.set(id, { resolve, reject });
    ctx().rt.post({ t: 'rpc', id, api, fn, args, winId });
  });
}
export function fire(api: string, fn: string, args: unknown[] = [], winId?: number): void {
  try { ctx().rt.post({ t: 'rpc', id: 0, api, fn, args, winId }); } catch (e) { console.error('[hive-host] rpc', api, fn, e); }
}

// ── events from main (app lifecycle, power, shortcuts, windows) ────────────────
type Fn = (...a: any[]) => void;
function emitter() {
  const map = new Map<string, Fn[]>();
  const api = {
    on(ev: string, fn: Fn) { map.set(ev, [...(map.get(ev) ?? []), fn]); return api; },
    once(ev: string, fn: Fn) { const w: Fn = (...a) => { api.off(ev, w); fn(...a); }; return api.on(ev, w); },
    off(ev: string, fn: Fn) { map.set(ev, (map.get(ev) ?? []).filter((f) => f !== fn)); return api; },
    removeListener(ev: string, fn: Fn) { return api.off(ev, fn); },
    removeAllListeners(ev?: string) { if (ev) map.delete(ev); else map.clear(); return api; },
    emit(ev: string, ...a: unknown[]) { for (const f of map.get(ev) ?? []) { try { f(...a); } catch (e) { console.error('[hive-host] event', ev, e); } } return true; },
    listenerCount(ev: string) { return (map.get(ev) ?? []).length; },
  };
  return api;
}
const appEvents = emitter();
const powerEvents = emitter();
const shortcuts = new Map<string, Fn>();
const windowListeners: Array<(wins: HostWindowProxy[]) => void> = [];

export interface HostWindowProxy {
  id: number;
  webContents: { id: number; send(ch: string, ...a: unknown[]): void; isDestroyed(): boolean };
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  [k: string]: unknown;
}
const windows = new Map<number, HostWindowProxy & { info: HostWindowInfo; gone: boolean }>();

function proxyFor(info: HostWindowInfo) {
  const existing = windows.get(info.wcId);
  if (existing) { existing.info = info; return existing; }
  const w = {
    info, gone: false,
    get id() { return w.info.id; },
    webContents: {
      id: info.wcId,
      send: (ch: string, ...args: unknown[]) => { if (!w.gone) ctx().rt.post({ t: 'send', to: info.wcId, ch, args }); },
      isDestroyed: () => w.gone,
    },
    isDestroyed: () => w.gone,
    isMinimized: () => w.info.minimized,
    isFocused: () => w.info.focused,
    restore: () => fire('win', 'restore', [], info.wcId),
    show: () => fire('win', 'show', [], info.wcId),
    focus: () => fire('win', 'focus', [], info.wcId),
  };
  windows.set(info.wcId, w as never);
  return w as unknown as HostWindowProxy & { info: HostWindowInfo; gone: boolean };
}

/** Main's window list changed (open, close, focus). */
export function syncWindows(list: HostWindowInfo[]): void {
  const keep = new Set(list.map((i) => i.wcId));
  for (const [id, w] of windows) if (!keep.has(id)) { w.gone = true; windows.delete(id); }
  for (const info of list) proxyFor(info);
  const live = hostWindows();
  for (const f of windowListeners) { try { f(live); } catch (e) { console.error('[hive-host] windows', e); } }
}
export function hostWindows(): HostWindowProxy[] { return [...windows.values()].filter((w) => !w.gone); }
export function primaryHostWindow(): HostWindowProxy | null {
  const all = hostWindows();
  return all.find((w) => (w as unknown as { info: HostWindowInfo }).info.primary) ?? all[0] ?? null;
}
export function onHostWindows(fn: (wins: HostWindowProxy[]) => void): void { windowListeners.push(fn); }

/** An event main forwarded ({t:'app-event', name, args}). */
export function appEvent(name: string, args: unknown[]): void {
  // Main sends an Electron event object as {__evt:true}: give the host's handler a preventDefault to call.
  const a0 = args[0] as { __evt?: unknown } | undefined;
  if (a0 && typeof a0 === 'object' && a0.__evt === true) args = [{ preventDefault: () => {}, defaultPrevented: false }, ...args.slice(1)];
  if (name === 'windows') { syncWindows((args[0] ?? []) as HostWindowInfo[]); return; }
  if (name.startsWith('power:')) { powerEvents.emit(name.slice(6), ...args); return; }
  if (name === 'shortcut') { shortcuts.get(String(args[0]))?.(); return; }
  if (name === 'rpc-cb') return;
  appEvents.emit(name, ...args);
}

const winIdOf = (w: unknown): number | undefined => (w && typeof w === 'object' && 'webContents' in w ? (w as HostWindowProxy).webContents.id : undefined);
const dialogCall = (fn: string) => (a?: unknown, b?: unknown) => {
  const hasWin = b !== undefined || (a && typeof a === 'object' && 'webContents' in (a as object));
  return rpc('dialog', fn, [hasWin ? b : a], hasWin ? winIdOf(a) : undefined);
};

const blank = () => {
  const img = { isEmpty: () => true, resize: () => img, toDataURL: () => '', toPNG: () => Buffer.alloc(0), toJPEG: () => Buffer.alloc(0), getSize: () => ({ width: 0, height: 0 }) };
  return img;
};
/** A clipboard image read in main: only its PNG bytes cross the port (resize/size need main's nativeImage, see thumbDataUrl). */
function pngImage(png: Uint8Array | null | undefined) {
  if (!png || png.length === 0) return blank();
  const buf = Buffer.from(png);
  return { isEmpty: () => false, toPNG: () => buf, toDataURL: () => 'data:image/png;base64,' + buf.toString('base64') };
}

/** While the host shuts down, app.exit/app.quit end the shutdown instead of reaching main (hiveHost.ts). */
let exitHook: (() => boolean) | null = null;
export function setHostExitHook(fn: (() => boolean) | null): void { exitHook = fn; }

let psbSeq = 0;
const psbLive = new Set<number>();

export function hostElectron(): Record<string, unknown> {
  const c = ctx();
  const init = c.init;
  class HostNotification {
    constructor(private readonly opts: { title?: string; body?: string } = {}) {}
    static isSupported(): boolean { return true; }
    show(): void { fire('notification', 'show', [{ title: this.opts.title ?? '', body: this.opts.body ?? '' }]); }
    on(): this { return this; }
    close(): void { /* main owns the native notification */ }
  }
  const app = {
    getPath: (n: string) => { const p = init.paths[n]; if (p === undefined) throw new Error(`app.getPath('${n}') is not in the hive host snapshot`); return p; },
    getVersion: () => init.version,
    getName: () => init.name,
    getAppPath: () => init.appPath,
    get isPackaged() { return init.isPackaged; },
    isReady: () => true,
    whenReady: () => Promise.resolve(),
    quit: () => { if (!exitHook?.()) fire('app', 'quit'); },
    exit: (code = 0) => { if (!exitHook?.()) fire('app', 'exit', [code]); },
    relaunch: (opts?: unknown) => fire('app', 'relaunch', [opts]),
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: (...a: unknown[]) => { fire('app', 'setAsDefaultProtocolClient', a); return true; },
    getLoginItemSettings: () => init.loginItem ?? { openAtLogin: false },
    setLoginItemSettings: (s: unknown) => fire('app', 'setLoginItemSettings', [s]),
    on: appEvents.on, once: appEvents.once, off: appEvents.off, removeListener: appEvents.removeListener, emit: appEvents.emit,
    commandLine: { appendSwitch: () => {}, hasSwitch: () => false, getSwitchValue: () => '' },
  };
  return {
    ipcMain: c.rt.ipcMain,
    app,
    shell: {
      openExternal: (url: string, o?: unknown) => rpc('shell', 'openExternal', [url, o]),
      openPath: (p: string) => rpc('shell', 'openPath', [p]),
      showItemInFolder: (p: string) => fire('shell', 'showItemInFolder', [p]),
      trashItem: (p: string) => rpc('shell', 'trashItem', [p]),
      beep: () => fire('shell', 'beep'),
    },
    dialog: {
      showOpenDialog: dialogCall('showOpenDialog'),
      showSaveDialog: dialogCall('showSaveDialog'),
      showMessageBox: dialogCall('showMessageBox'),
      showErrorBox: (title: string, content: string) => fire('dialog', 'showErrorBox', [title, content]),
    },
    clipboard: {
      writeText: (t: string) => fire('clipboard', 'writeText', [t]),
      // Async in the host: callers return it from an IPC handler, which awaits it.
      readText: () => rpc('clipboard', 'readText'),
      // Async in the host (main owns the clipboard): resolves to an image whose isEmpty/toPNG/toDataURL work.
      readImage: async () => pngImage((await rpc('clipboard', 'readImage')) as Uint8Array | null),
    },
    Notification: HostNotification,
    nativeImage: {
      /** Host only: a resized data URL of an image file, made in main. Callers branch on inHiveHost. */
      thumbDataUrl: (path: string, width: number) => rpc('nativeImage', 'thumbDataUrl', [path, width]) as Promise<string>,
      createFromPath: () => blank(), createEmpty: () => blank(), createFromBuffer: () => blank(), createFromDataURL: () => blank() },
    globalShortcut: {
      register: (accel: string, cb: Fn) => { shortcuts.set(accel, cb); fire('globalShortcut', 'register', [accel]); return true; },
      unregister: (accel: string) => { shortcuts.delete(accel); fire('globalShortcut', 'unregister', [accel]); },
      unregisterAll: () => { shortcuts.clear(); fire('globalShortcut', 'unregisterAll'); },
      isRegistered: (accel: string) => shortcuts.has(accel),
    },
    powerSaveBlocker: {
      start: (type: string) => { const id = ++psbSeq; psbLive.add(id); fire('powerSaveBlocker', 'start', [type, id]); return id; },
      stop: (id: number) => { psbLive.delete(id); fire('powerSaveBlocker', 'stop', [id]); },
      isStarted: (id: number) => psbLive.has(id),
    },
    powerMonitor: powerEvents,
    safeStorage: {
      isEncryptionAvailable: () => init.safeStorageAvailable === true,
      // Sync in Electron and main-only: integrations.setSecret reports the error and getSecret returns undefined
      // (the broker answers 503 no_secret) rather than writing a bad cipher. Known gap of host mode.
      encryptString: () => { throw new Error('safeStorage is not available in the hive host'); },
      decryptString: () => { throw new Error('safeStorage is not available in the hive host'); },
    },
    screen: { getAllDisplays: () => init.displays ?? [], getPrimaryDisplay: () => (init.displays ?? [])[0] },
    BrowserWindow: {
      getAllWindows: () => hostWindows(),
      fromWebContents: (wc: { id?: number } | null | undefined) => (wc && typeof wc.id === 'number' ? hostWindows().find((w) => w.webContents.id === wc.id) ?? null : null),
      getFocusedWindow: () => hostWindows().find((w) => w.isFocused()) ?? null,
    },
  };
}
