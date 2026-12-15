// Main window creation and mic (split out of index.ts by card 4500)
import { BrowserWindow, shell, dialog, app, Menu } from 'electron';
import { keepRendererConsoleLine } from '../shared/rendererLog';
import { brandTitle } from './themePacks';
import { loadRendererView } from './campRenderer';
import { attachRendererRecovery } from './rendererRecovery';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from './config';
import { hive, isDev, ptyManager } from './mainBoot';
import { allowQuit, allWindows, persist, syncKeepAwake } from './mainPty';
import { agyContextDedupe } from './mainBeats';
import { clampBounds, debounce, DEFAULT_WIN, floorCascade, MIN_WIN, rendererReadyForHires, setRendererReadyForHires, type WindowBounds } from './mainSlack';
import { inHiveHost } from './electronBridge';
import { fire, onHostWindows, primaryHostWindow } from './hostElectron';

/**
 * What a window needs from the hive (card task-20261213-hive-utility-process). In-process mode these read the hive
 * objects directly; in host mode main's shell (mainShell.ts) replaces them with the host's pushed state and app events.
 */
export interface WindowHooks {
  ptyCount(): number;
  ptyCountByOwner(wc: Electron.WebContents): number;
  attachPrimary(wc: Electron.WebContents): void;
  floorClosed(wc: Electron.WebContents): void;
  log(event: Record<string, unknown>): void;
  rendererLoaded(): void;
  rendererNav(): void;
  boundsGet(): unknown;
  boundsSet(b: unknown): void;
  allowQuit(): boolean;
  windowsChanged(): void;
}
export let windowHooks: WindowHooks = {
  ptyCount: () => ptyManager.list().length,
  ptyCountByOwner: (wc) => ptyManager.countByOwner(wc),
  attachPrimary: (wc) => ptyManager.attachWebContents(wc),
  floorClosed: (wc) => ptyManager.killByOwner(wc),
  log: (event) => hive.appendLog(event as never),
  rendererLoaded: () => agyContextDedupe.clear(),
  rendererNav: () => setRendererReadyForHires(false),
  boundsGet: () => persist.getKv('window.bounds'),
  boundsSet: (b) => persist.setKv('window.bounds', b as never),
  allowQuit: () => allowQuit,
  windowsChanged: () => { /* in-process: nothing mirrors the window list */ },
};
export function setWindowHooks(h: Partial<WindowHooks>): void { windowHooks = { ...windowHooks, ...h }; }
/** Floor windows, so main can tell the host which window ids are floors. */
export const floorWindows = new WeakSet<BrowserWindow>();

/** The PRIMARY window — the one running the hive/god orchestration and the sink
 *  for process-global timer events (missions, breaker, Slack ingestion). It is
 *  the most-recently-focused live window, so global events follow the user.
 *  Additional "floor" windows are tracked in `allWindows` below. */
export let mainWindow: BrowserWindow | null = null;
/** Monotonic floor counter → a stable, unique session partition per floor so
 *  each floor's renderer state (localStorage: agents, queues, selection) is
 *  isolated from every other window's. */
export let floorSeq = 0;
// Hive host: mainWindow is the proxy of main's primary window, kept current by main's window list.
if (inHiveHost) onHostWindows(() => { mainWindow = primaryHostWindow() as unknown as BrowserWindow | null; });

/**
 * Create a window. The PRIMARY window (no opts) restores saved geometry, uses
 * the default session, runs the hive, and keeps the existing app-quit warning.
 * A FLOOR window (`{ floor: true }`) gets its own persistent session partition
 * — isolating its renderer state (agents/queues/selection) from every other
 * window — cascades its position, and on close stops only its OWN terminals
 * while the app keeps running.
 */
export function createWindow(opts: { floor?: boolean } = {}): BrowserWindow {
  // Hive host: windows live in main; the new window arrives through main's window list.
  if (inHiveHost) { fire('camp', 'createWindow', [opts]); return null as unknown as BrowserWindow; }
  const isFloor = opts.floor === true;

  // Primary restores saved geometry; floors cascade off the focused window.
  let saved: WindowBounds | null = null;
  if (!isFloor) { try { saved = clampBounds(windowHooks.boundsGet() as never); } catch { saved = null; } }
  const cascade = isFloor ? floorCascade() : null;
  const geom = cascade ?? saved;

  const win = new BrowserWindow({
    width: geom?.width ?? DEFAULT_WIN.width,
    height: geom?.height ?? DEFAULT_WIN.height,
    ...(geom && geom.x !== undefined && geom.y !== undefined ? { x: geom.x, y: geom.y } : {}),
    minWidth: MIN_WIN.width,
    minHeight: MIN_WIN.height,
    title: isFloor ? `${brandTitle()} \u2014 Floor` : brandTitle(),
    backgroundColor: '#FFF8E7',
    titleBarStyle: 'hiddenInset',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // Keep Chromium's OS renderer sandbox active; privileged work stays behind
      // the narrow contextBridge/IPC surface owned by the main process.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The live hive-host test runs headless where only offscreen windows can open.
      ...(process.env.CAMP_E2E_OFFSCREEN === '1' ? { offscreen: true } : {}),
      // The renderer runs the hive's heartbeat loops (inbox nudge, message
      // flush, telemetry polls). Chromium throttles timers in occluded windows
      // — incl. behind the LOCK SCREEN — which silently stalls the hive while
      // the user is away. Don't.
      backgroundThrottling: false,
      // Each floor gets its OWN persistent session partition → isolated
      // localStorage so floors never share or stomp each other's office state.
      // The primary keeps the DEFAULT session so existing persisted state loads.
      ...(isFloor ? { partition: `persist:floor-${++floorSeq}` } : {})
    }
  });

  // Capture the webContents once: after 'closed' the window is gone, but this
  // reference stays valid as the per-PTY ownership key.
  const wc = win.webContents;

  allWindows.add(win);
  if (isFloor) floorWindows.add(win);
  // Global timer events follow the user — the most-recently-focused window is
  // primary. The primary is also seeded synchronously so boot events route now.
  win.on('focus', () => { mainWindow = win; windowHooks.windowsChanged(); });
  win.on('blur', () => windowHooks.windowsChanged());
  win.on('minimize', () => windowHooks.windowsChanged());
  win.on('restore', () => windowHooks.windowsChanged());
  if (!isFloor) mainWindow = win;

  // Permission gate for the renderer (our own trusted, local content). The only
  // permission we constrain is microphone capture: it's allowed ONLY while a mic
  // feature is actually live — Free Flow dictation (`freeflowEnabled`). With the
  // flag off, there's zero mic access even at the Electron layer. Every other
  // permission keeps the app's prior permissive behavior (e.g. clipboard for
  // xterm/editor copy must keep working).
  const micFeatureLive = (): boolean => {
    const cfg = readConfig();
    return cfg.freeflowEnabled === true;
  };
  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (permission === 'media') {
      const mediaTypes = details && 'mediaTypes' in details ? details.mediaTypes : undefined;
      const wantsAudio = !mediaTypes || mediaTypes.includes('audio');
      callback(micFeatureLive() && wantsAudio);
      return;
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((_wc, permission) => {
    if (permission === 'media') return micFeatureLive();
    return true;
  });

  // Only the primary persists geometry (kv `window.bounds`); floors cascade
  // fresh each launch. Skip while maximized/minimized so a restore doesn't save
  // the fullscreen rect.
  if (!isFloor) {
    const saveBounds = debounce(() => {
      if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
      try { windowHooks.boundsSet(win.getBounds()); } catch { /* DB best-effort */ }
    }, 400);
    win.on('resized', saveBounds);
    win.on('moved', saveBounds);
    win.on('close', () => {
      if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
      try { windowHooks.boundsSet(win.getBounds()); } catch { /* DB best-effort */ }
    });
  }


  win.once('ready-to-show', () => win.show());

  // Never opens a window; hands the URL to the OS browser instead.
  //
  // Scheme-checked, because this is now reachable from AUTHOR-CONTROLLED markup:
  // a release drop's iframe has `allow-popups`, so a target="_blank" link in a
  // release body arrives here. http(s) only — an unguarded openExternal will
  // happily launch file://, or a registered custom scheme, on the user's machine.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Close interception when live PTYs exist. The red-X destroys the window;
  // intercept it the same way before-quit does so PTY users aren't surprised.
  win.on('close', (e) => {
    if (windowHooks.allowQuit()) return;
    if (isFloor) {
      // A floor's close is NOT an app quit — confirm only its OWN terminals,
      // via a self-contained native dialog (no renderer modal). Confirming lets
      // the window close; its PTYs are stopped in the 'closed' handler.
      const owned = windowHooks.ptyCountByOwner(wc);
      if (owned > 0) {
        const choice = dialog.showMessageBoxSync(win, {
          type: 'warning',
          buttons: ['Close floor', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          message: `Close this floor? ${owned} running terminal${owned === 1 ? '' : 's'} on it will be stopped.`,
          detail: 'Other floors keep running.'
        });
        if (choice === 1) e.preventDefault();
      }
      return;
    }
    // Primary window: existing app-wide quit warning (renderer modal).
    const count = windowHooks.ptyCount();
    if (count === 0) return;
    e.preventDefault();
    win.focus();
    wc.send('app:closeRequested', { ptyCount: count });
  });

  // The primary is the default PTY sink; floors route purely by per-PTY owner.
  if (!isFloor) windowHooks.attachPrimary(wc);

  // A main-frame reload unmounts the renderer's hire subscription — queue again
  // until the fresh renderer drains. Guard on isMainFrame: a stray sub-frame
  // navigation must NOT flip readiness off (the renderer only drains on mount,
  // so a later deep link would otherwise queue and sit until a full reload).
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame) windowHooks.rendererNav();
  });
  win.webContents.on('did-finish-load', () => {
    if (!isFloor) windowHooks.rendererLoaded();
  });

  // A packaged build has no visible console: keep the prefixed lines (theme
  // fallbacks, floor errors, uncaught renderer errors) in <userData>/renderer.log.
  win.webContents.on('console-message', (_e, _level, message) => {
    if (!keepRendererConsoleLine(message)) return;
    try {
      appendFileSync(join(app.getPath('userData'), 'renderer.log'), `${new Date().toISOString()} ${message}\n`);
    } catch { /* logging must never break the window */ }
  });

  loadRendererView(win, { rendererUrl: isDev ? process.env.ELECTRON_RENDERER_URL : undefined });

  attachRendererRecovery(win, {
    reload: () => loadRendererView(win, { rendererUrl: isDev ? process.env.ELECTRON_RENDERER_URL : undefined }),
    log: (event) => { try { windowHooks.log(event as never); } catch { /* best-effort */ } },
    isQuitting: () => windowHooks.allowQuit(),
    windowRole: isFloor ? 'floor' : 'primary'
  });

  // Ctrl/Cmd+R re-resolves the renderer (campRendererDir may have changed) and
  // reloads; PTYs live in main and are only killed on window close.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && (input.control || input.meta) && !input.alt && !input.shift && input.key.toLowerCase() === 'r') {
      event.preventDefault();
      loadRendererView(win, { rendererUrl: isDev ? process.env.ELECTRON_RENDERER_URL : undefined });
    }
  });

  win.on('closed', () => {
    allWindows.delete(win);
    // A closed floor must not leave its terminals running headless. (Natural
    // onExit teardown — archive + worktree cleanup — still runs per PTY.)
    if (isFloor) { try { windowHooks.floorClosed(wc); } catch { /* best-effort */ } }
    if (mainWindow === win) {
      mainWindow = null;
      for (const w of allWindows) { if (!w.isDestroyed()) { mainWindow = w; break; } }
    }
    windowHooks.windowsChanged();
    if (!inHiveHost && ptyManager) syncKeepAwake();
  });

  return win;
}

/** Open a new floor window — gated by the multiWindow flag. Returns the window,
 *  or null when the feature is off (the entry points are hidden in that case,
 *  but the IPC stays defensive). */
export function openFloor(): BrowserWindow | null {
  if (!readConfig().multiWindow) return null;
  if (inHiveHost) { fire('camp', 'openFloor'); return {} as BrowserWindow; }
  return createWindow({ floor: true });
}

/** Build + install the application menu. Only called when multiWindow is on, so
 *  flag-off keeps Electron's default menu (zero behavior change). Uses standard
 *  role-based items so copy/paste/quit/etc. work per-platform, and adds the
 *  "New Floor" item (Cmd/Ctrl+Shift+N). */
export function installAppMenu(): void {
  if (inHiveHost) { fire('camp', 'installAppMenu'); return; }
  const isMac = process.platform === 'darwin';
  const newFloorItem = {
    label: 'New Floor',
    accelerator: 'CmdOrCtrl+Shift+N',
    click: () => { openFloor(); }
  };
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: isMac
        ? [newFloorItem, { type: 'separator' as const }, { role: 'close' as const }]
        : [newFloorItem, { type: 'separator' as const }, { role: 'quit' as const }]
    },
    // The Edit menu is spelled out rather than `{ role: 'editMenu' }` for one
    // reason: `registerAccelerator: false` on the clipboard items.
    //
    // A registered accelerator is claimed by the MENU, which then replays the
    // action through `webContents.paste()` — an async hop that runs a beat after
    // the keystroke. Dictation tools (Muesli, Wispr Flow, …) insert text by
    // stashing the clipboard, writing the transcript, sending the paste key, and
    // restoring the old clipboard immediately; the menu's late paste therefore
    // read the RESTORED clipboard and typed the user's previous copy instead of
    // what they had just said. It hit the terminal and the composer alike,
    // because both were downstream of the same replay.
    //
    // With registerAccelerator false the item still shows its shortcut, but the
    // key is left for the focused element to handle inline — xterm's own paste
    // handler and the textarea's native paste event both read the clipboard
    // synchronously, inside the keystroke, before any restore can land.
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' as const, registerAccelerator: false },
        { role: 'redo' as const, registerAccelerator: false },
        { type: 'separator' as const },
        { role: 'cut' as const, registerAccelerator: false },
        { role: 'copy' as const, registerAccelerator: false },
        { role: 'paste' as const, registerAccelerator: false },
        { role: 'selectAll' as const, registerAccelerator: false }
      ]
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
