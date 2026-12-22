// The hive backend's install sequence (card task-20261213-hive-utility-process). In-process mode index.ts runs it in
// Electron main; in host mode hiveHost.ts runs it in the hive utilityProcess, behind the electronBridge shims.
import { installBoot, installBoot2, roster, ptyManager, hive, setRosterChangedHook } from './mainBoot';
import { installPty, allWindows, syncKeepAwake } from './mainPty';
import { installBeats, agyContextDedupe } from './mainBeats';
import { installSlack, setRendererReadyForHires } from './mainSlack';
import { installSpawn } from './mainSpawn';
import { installIpc, installIpc2 } from './mainIpc';
import { installStall } from './mainStall';
import { installPool } from './mainPool';
import { installEngine } from './mainEngine';
import { installLimits } from './mainLimits';
import { installSpawnRequests } from './mainSpawnRequests';
import { installBrokers } from './mainBrokers';
import { installServices } from './mainServices';
import { installNudges } from './mainNudges';
import { app } from './electronBridge';
import { hostInitSnapshot, hostWindows, onHostWindows, syncWindows, type HostWindowProxy } from './hostElectron';
import type { HostRuntime } from './hostRuntime';

/** afterBoot runs right after installBoot (in-process: main's local IPC, as before the split). */
export function installHive(afterBoot?: () => void): void {
  installBoot();
  afterBoot?.();
  installPty();
  installBeats();
  installSlack();
  installSpawn();
  installIpc();
  installStall();
  installPool();
  installIpc2();
  installEngine();
  installLimits();
  installSpawnRequests();
  installBrokers();
  installServices();
  installNudges();
  installBoot2();
}

/**
 * Host mode: mirror main's windows (allWindows, the PTY sink, floor PTYs), take the app events main forwards, push
 * the roster and PTY counts back to main, then run the install sequence. Returns the handler for main's stall rows.
 */
export function installHiveHost(rt: HostRuntime): { onStall(row: unknown): void } {
  let known = new Map<number, HostWindowProxy>();
  let sinkId: number | null = null;
  const isFloor = (w: HostWindowProxy): boolean => (w as unknown as { info?: { floor?: boolean } }).info?.floor === true;
  onHostWindows((wins) => {
    allWindows.clear();
    for (const w of wins) allWindows.add(w as never);
    if (!ptyManager) { known = new Map(wins.map((w) => [w.webContents.id, w])); return; }
    const live = new Set(wins.map((w) => w.webContents.id));
    // A closed floor must not leave its terminals running headless (mainWindow.ts 'closed' in-process).
    for (const [id, w] of known) if (!live.has(id) && isFloor(w)) { try { ptyManager.killByOwner(w.webContents as never, { caller: 'floor-window-closed', reason: 'a floor window closed' }); } catch { /* best-effort */ } }
    known = new Map(wins.map((w) => [w.webContents.id, w]));
    const sink = wins.find((w) => !isFloor(w)) ?? null;
    if (sink && sink.webContents.id !== sinkId) { sinkId = sink.webContents.id; ptyManager.attachWebContents(sink.webContents as never); }
    try { syncKeepAwake(); } catch { /* best-effort */ }
  });
  syncWindows(hostInitSnapshot().windows ?? []);

  // Camp's own app events from main (mainShell.ts): not Electron event names, so the typed overloads do not apply.
  const on = (app as unknown as { on(ev: string, fn: (...a: any[]) => void): void }).on;
  on('camp-log', (row: Record<string, unknown>) => { try { hive.appendLog(row as never); } catch { /* best-effort */ } });
  on('camp-renderer-load', () => agyContextDedupe.clear());
  on('camp-renderer-nav', () => setRendererReadyForHires(false));

  installHive();
  // The windows that existed before ptyManager: attach the sink and keep-awake now.
  syncWindows(hostInitSnapshot().windows ?? []);

  const pushRoster = (): void => { try { rt.roster(roster.read()); } catch (e) { console.error('[hive-host] roster push', e); } };
  setRosterChangedHook(pushRoster);
  const write = roster.write.bind(roster);
  roster.write = ((snap: unknown, opts?: { fromMain?: boolean }) => { const r = write(snap, opts); pushRoster(); return r; }) as typeof roster.write;
  pushRoster();

  // main's before-quit and floor-close checks read these counts (mainShell.ts).
  let last = '';
  const ptyBeat = setInterval(() => {
    try {
      const owners: Record<number, number> = {};
      for (const w of hostWindows()) owners[w.webContents.id] = ptyManager.countByOwner(w.webContents as never);
      const s = JSON.stringify({ n: ptyManager.list().length, owners });
      if (s !== last) { last = s; rt.post({ t: 'app-state', ...JSON.parse(s) }); }
    } catch { /* next beat */ }
  }, 1000);
  ptyBeat.unref?.();

  return { onStall: (row) => { try { hive.appendLog({ ...(row as Record<string, unknown>) }); } catch { /* best-effort */ } } };
}
