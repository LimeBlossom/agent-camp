// Electron main in host mode (card task-20261213-hive-utility-process). Main keeps only what needs a window or
// must answer while the hive is busy: the instance lock and protocol, windows, the menu, desktop mode, the snip
// overlays, the updater, main-local IPC and the StallProbe. The hive backend runs in the camp-hive utilityProcess
// (hiveHost.ts); every hive IPC channel is forwarded to it with its name and payload unchanged, and its renderer
// updates and window-only Electron calls come back through hostMessageRouter.
import { relaunchElectron } from './campRelaunch';
import { app, BrowserWindow, clipboard, nativeImage, dialog, globalShortcut, Notification, powerMonitor, powerSaveBlocker, safeStorage, screen, shell, webContents, ipcMain } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyQueuedRenames } from './agentRename';
import { readConfig } from './config';
import { PersistStore } from './db';
import { RosterStore } from './roster';
import { registerDesktopMode, isDesktopSender, publishedState, enqueueToPrimary, onDesktopPublish } from './desktop';
import { initAutoUpdater } from './updater';
import { createSnipWindows } from './snip';
import { createStartCheck } from './startCheck';
import { installMainLocalIpc, setHostControl, setRosterSource } from './mainLocalIpc';
import { setStallSink } from './stallProbeInstall';
import { createWindow, floorWindows, installAppMenu, mainWindow, openFloor, setWindowHooks } from './mainWindow';
import { allowQuit, allWindows, setAllowQuit } from './mainPty';
import { isDev, setBootDev } from './mainBoot';
import { imageRpc } from './hostImageRpc';
import { decryptAllSecrets, setSecret, deleteSecret } from './integrations';
import { createHostSupervisor, type HostState } from './hostSupervisor';
import { hangEvidence, waitsOnDisk } from './hostHangEvidence';
import { otherInstance } from './instanceLock';
import { heldTerminalPids, reapTreesNow } from './procKill';
import { utilityHostHandle } from './hostTransport';
import { desktopEnqueueRpc, forwardDesktopPublishes, withDesktopState } from './hostDesktopSeam';
import { installHostForwarders, hostMessageRouter } from './hostForwarders';
import { HOST_STATUS_EVENT } from '../shared/hostChannels';

/** Electron event objects do not cross the port: the host gets a marker and gives its handler a preventDefault. */
const EVT = { __evt: true };

export function installMainShell(): void {
  setBootDev();
  const rendererUrl = isDev ? process.env.ELECTRON_RENDERER_URL : undefined;
  registerDesktopMode({ rendererUrl });

  // Protocol and single-instance lock (mainSlack.installSlack in-process).
  if (process.defaultApp) {
    if (process.argv.length >= 2) app.setAsDefaultProtocolClient('munderdifflin', process.execPath, [resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient('munderdifflin');
  }
  if (!app.requestSingleInstanceLock()) { setAllowQuit(true); app.quit(); return; }
  // Before any store is read: a queued agent rename moves the files the stores load.
  applyQueuedRenames(readConfig().harnessHome, app.getPath('userData'), join(__dirname, 'agentRenameCli.js'));

  const startCheck = createStartCheck();
  process.on('uncaughtException', (err) => { console.error('[main] uncaught exception:', err); startCheck.fail(err); });
  process.on('unhandledRejection', (reason) => { console.error('[main] unhandled rejection:', reason); startCheck.fail(reason); });
  app.on('render-process-gone', (_e, _wc, details) => startCheck.fail('the window process ended: ' + details.reason));
  app.on('web-contents-created', (_e, wc) => wc.on('did-fail-load', (_ev, code, text, _url, isMainFrame) => {
    if (isMainFrame) startCheck.fail(`the window failed to load: ${text} (${code})`);
  }));

  const persist = new PersistStore();
  let hostPtys = { n: 0, owners: {} as Record<string, number> };
  let lastStatus: { state: HostState; [k: string]: unknown } = { state: 'idle' };

  const liveWindows = (): BrowserWindow[] => [...allWindows].filter((w) => !w.isDestroyed());
  const windowList = () => liveWindows().map((w) => ({
    id: w.id, wcId: w.webContents.id, primary: w === mainWindow, focused: w.isFocused(), minimized: w.isMinimized(), floor: floorWindows.has(w),
  }));
  const harnessLog = (row: Record<string, unknown>): void => {
    const home = readConfig().harnessHome;
    if (!home) return;
    // Same file as HiveManager.appendLog: the hive root is <harnessHome>/hive.
    const root = join(home, 'hive');
    try { mkdirSync(root, { recursive: true }); appendFileSync(join(root, 'log.jsonl'), JSON.stringify({ ts: Date.now(), ...row }) + '\n'); } catch { /* best-effort */ }
  };
  const appEvent = (name: string, args: unknown[] = []): boolean => sup.post({ t: 'app-event', name, args });
  // Host up: its HiveManager owns log.jsonl writes; down: main appends itself so the failure is on record.
  const log = (row: Record<string, unknown>): void => { if (!appEvent('camp-log', [row])) harnessLog(row); };

  let windowsQueued = false;
  const pushWindows = (): void => {
    if (windowsQueued) return;
    windowsQueued = true;
    setImmediate(() => { windowsQueued = false; appEvent('windows', [windowList()]); });
  };

  setWindowHooks({
    ptyCount: () => hostPtys.n,
    ptyCountByOwner: (wc) => hostPtys.owners[String(wc.id)] ?? 0,
    attachPrimary: () => pushWindows(),
    floorClosed: () => pushWindows(),
    log,
    rendererLoaded: () => { startCheck.pageLoaded(); appEvent('camp-renderer-load'); },
    rendererNav: () => { appEvent('camp-renderer-nav'); },
    boundsGet: () => persist.getKv('window.bounds'),
    boundsSet: (b) => persist.setKv('window.bounds', b as never),
    windowsChanged: pushWindows,
  });

  const deliver = (to: number | undefined, ch: string, args: unknown[]): void => {
    let wc: Electron.WebContents | undefined;
    if (to) wc = webContents.fromId(to);
    else wc = (mainWindow && !mainWindow.isDestroyed() ? mainWindow : liveWindows()[0])?.webContents;
    if (wc && !wc.isDestroyed()) wc.send(ch, ...args);
  };

  let snip: ReturnType<typeof createSnipWindows> | null = null;
  const psb = new Map<number, number>();
  const winOf = (winId?: number): BrowserWindow | undefined => {
    if (!winId) return undefined;
    const wc = webContents.fromId(winId);
    return (wc && BrowserWindow.fromWebContents(wc)) || undefined;
  };
  const rpc = (api: string, fn: string, args: unknown[], winId?: number): unknown => {
    const key = api + '.' + fn;
    const w = winOf(winId);
    switch (key) {
      case 'desktop.enqueue': return desktopEnqueueRpc(enqueueToPrimary, args);
      case 'dialog.showOpenDialog': return w ? dialog.showOpenDialog(w, args[0] as never) : dialog.showOpenDialog(args[0] as never);
      case 'dialog.showSaveDialog': return w ? dialog.showSaveDialog(w, args[0] as never) : dialog.showSaveDialog(args[0] as never);
      case 'dialog.showMessageBox': return w ? dialog.showMessageBox(w, args[0] as never) : dialog.showMessageBox(args[0] as never);
      case 'dialog.showErrorBox': return dialog.showErrorBox(String(args[0]), String(args[1]));
      case 'shell.openExternal': return shell.openExternal(String(args[0]), args[1] as never);
      case 'shell.openPath': return shell.openPath(String(args[0]));
      case 'shell.showItemInFolder': return shell.showItemInFolder(String(args[0]));
      case 'shell.trashItem': return shell.trashItem(String(args[0]));
      case 'shell.beep': return shell.beep();
      case 'clipboard.writeText': return clipboard.writeText(String(args[0] ?? ''));
      case 'clipboard.readText': return clipboard.readText();
      case 'clipboard.readImage': case 'nativeImage.thumbDataUrl': return imageRpc({ clipboard, nativeImage }, key, args);
      case 'notification.show': return new Notification(args[0] as never).show();
      case 'globalShortcut.register': {
        const accel = String(args[0]);
        return globalShortcut.register(accel, () => { appEvent('shortcut', [accel]); });
      }
      case 'globalShortcut.unregister': return globalShortcut.unregister(String(args[0]));
      case 'globalShortcut.unregisterAll': return globalShortcut.unregisterAll();
      case 'powerSaveBlocker.start': psb.set(Number(args[1]), powerSaveBlocker.start(args[0] as never)); return undefined;
      case 'powerSaveBlocker.stop': {
        const id = psb.get(Number(args[0]));
        if (id !== undefined) { psb.delete(Number(args[0])); powerSaveBlocker.stop(id); }
        return undefined;
      }
      case 'app.quit': setAllowQuit(true); app.quit(); return undefined;
      case 'app.exit': setAllowQuit(true); app.exit(Number(args[0]) || 0); return undefined;
      case 'app.relaunch': return relaunchElectron(app, args[0] as never);
      case 'app.setAsDefaultProtocolClient': return app.setAsDefaultProtocolClient(...(args as [string]));
      case 'app.setLoginItemSettings': return app.setLoginItemSettings(args[0] as never);
      case 'win.restore': w?.restore(); return undefined;
      case 'win.show': w?.show(); return undefined;
      case 'win.focus': w?.focus(); return undefined;
      case 'camp.createWindow': createWindow((args[0] ?? {}) as never); pushWindows(); return undefined;
      case 'camp.openFloor': openFloor(); pushWindows(); return undefined;
      case 'camp.installAppMenu': return installAppMenu();
      case 'snip.pickRegion': snip ??= createSnipWindows({ rendererUrl, log: (l) => console.log('[snip]', l) }); return snip.pickRegion();
      case 'snip.askNote': snip ??= createSnipWindows({ rendererUrl, log: (l) => console.log('[snip]', l) }); return snip.askNote(Buffer.from(args[0] as Uint8Array), args[1] as never);
      case 'secrets.set': return setSecret(String(args[0]), String(args[1]));
      case 'secrets.delete': return deleteSecret(String(args[0]));
      default: throw new Error('hive host rpc not handled in main: ' + key);
    }
  };
  const route = hostMessageRouter({ deliver, rpc });

  let firstWindowHandle: number | undefined;
  let hostHandle: { pid?: number } | null = null;
  let startupLink: string | undefined = process.argv.find((a) => a.startsWith('munderdifflin://'));
  const initSnapshot = (): Record<string, unknown> => {
    const paths: Record<string, string> = {};
    for (const n of ['userData', 'home', 'temp', 'appData', 'logs'] as const) { try { paths[n] = app.getPath(n); } catch { /* not on this platform */ } }
    let secrets: Record<string, string> = {};
    try { secrets = decryptAllSecrets(); } catch { /* none readable */ }
    let loginItem: unknown;
    try { loginItem = app.getLoginItemSettings(); } catch { /* unsupported */ }
    return withDesktopState({
      paths, version: app.getVersion(), name: app.getName(), appPath: app.getAppPath(), isPackaged: app.isPackaged,
      displays: screen.getAllDisplays(), loginItem, safeStorageAvailable: safeStorage.isEncryptionAvailable(),
      windows: windowList(), firstWindowHandle, mainPid: process.pid, argv: process.argv.slice(1), secrets,
    }, publishedState());
  };

  const sup = createHostSupervisor({
    spawn: () => { const h = utilityHostHandle(join(__dirname, 'hiveHost.js'), { env: { ...process.env, CAMP_HIVE_HOST: '1' } }); hostHandle = h; return h; },
    init: initSnapshot,
    clock: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id as NodeJS.Timeout) },
    log: (kind, fields) => log({ kind, ...fields }),
    describeHang: (pid, silentMs) => hangEvidence(pid, silentMs),
    waitsOnDisk: (pid) => waitsOnDisk(pid),
    heldTerminals: (pid) => { const pids = heldTerminalPids(pid); return () => { reapTreesNow(pids); return { pids }; }; },
    onStatus: (s) => {
      lastStatus = s;
      if (s.state === 'ready') startCheck.hostReady();
      if (s.state === 'down' || s.state === 'failed') startCheck.fail('hive host ' + s.state + ': ' + String(s.error ?? s.reason ?? ''));
      if (s.state === 'down' || s.state === 'failed') hostPtys = { n: 0, owners: {} };
      if (s.state === 'ready' && startupLink) { appEvent('open-url', [EVT, startupLink]); startupLink = undefined; }
      for (const w of liveWindows()) { if (!w.webContents.isDestroyed()) w.webContents.send(HOST_STATUS_EVENT, s); }
    },
    readRosterSeed: () => { try { return new RosterStore(() => readConfig().harnessHome).read(); } catch { return null; } },
    onRoster: () => { /* rosterSync() serves the cache */ },
    appendStallRow: (row) => harnessLog({ ...(row as Record<string, unknown>) }),
    onOther: (m, h) => {
      const msg = m as Record<string, unknown>;
      if (msg.t === 'app-state') { hostPtys = { n: Number(msg.n) || 0, owners: (msg.owners ?? {}) as Record<string, number> }; return; }
      route(m, h);
    },
  });

  setRosterSource(() => sup.rosterSync());
  setHostControl({ restart: () => sup.hostRestart(), status: () => ({ ...lastStatus, state: sup.state(), pid: hostHandle?.pid ?? null, inflight: sup.inflight() }) });
  installMainLocalIpc();
  forwardDesktopPublishes(onDesktopPublish, (m) => { sup.post(m); });
  installHostForwarders({
    ipcMain,
    sup,
    senderOf: (evt) => {
      const wc = (evt as { sender: Electron.WebContents }).sender;
      return { id: wc.id, isDesktop: isDesktopSender(wc) };
    },
    deliver,
    rpc,
  });
  // Main's own StallProbe rows (proc 'main') go to the hive log through the host, or straight to the file when it is down.
  setStallSink((r) => sup.stall({ ...r }));

  // App events the host's backend listens for.
  app.on('second-instance', (_e, argv) => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
    appEvent('second-instance', [EVT, argv]);
  });
  app.on('open-url', (e, url) => { e.preventDefault(); appEvent('open-url', [EVT, url]); });
  app.on('child-process-gone', (_e, d) => {
    appEvent('child-process-gone', [EVT, { type: d.type, reason: d.reason, exitCode: d.exitCode, serviceName: d.serviceName }]);
  });
  for (const ev of ['resume', 'unlock-screen', 'suspend', 'lock-screen'] as const) {
    powerMonitor.on(ev as never, () => { appEvent('power:' + ev); });
  }

  app.whenReady().then(() => {
    const owner = otherInstance(app.getPath('userData'), process.pid);
    if (owner) { harnessLog({ kind: 'second-camp-refused', pid: process.pid, owner }); app.exit(0); return; }
    try { persist.open(); } catch (e) { console.error('[db] open failed:', e); }
    initAutoUpdater(() => {
      const w = mainWindow && !mainWindow.isDestroyed() ? mainWindow : liveWindows()[0];
      return w && !w.webContents.isDestroyed() ? w.webContents : null;
    });
    if (readConfig().multiWindow) installAppMenu();
    const first = createWindow();
    try { firstWindowHandle = first.getNativeWindowHandle().readUInt32LE(); } catch { /* not on this platform */ }
    sup.start();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    // A signal goes to the host's teardown (it stops the agents, then quits main). Host down: quit directly.
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      process.once(sig, () => { if (!appEvent('camp-signal')) { setAllowQuit(true); app.quit(); } });
    }
  });

  app.on('before-quit', (e) => {
    if (allowQuit || hostPtys.n === 0) return;
    e.preventDefault();
    if (mainWindow) { mainWindow.focus(); mainWindow.webContents.send('app:closeRequested', { ptyCount: hostPtys.n }); }
  });
  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    // The host runs the full teardown (agents, sidecars, servers) and then quits main.
    if (!appEvent('window-all-closed')) { setAllowQuit(true); app.quit(); }
  });
  let quitDone = false;
  app.on('will-quit', (e) => {
    globalShortcut.unregisterAll();
    if (quitDone) return;
    quitDone = true;
    e.preventDefault();
    const finish = (): void => { try { persist.close(); } catch { /* best-effort */ } app.exit(0); };
    Promise.race([sup.quit(), new Promise<void>((r) => setTimeout(r, 8000))]).then(finish, finish);
  });
}
