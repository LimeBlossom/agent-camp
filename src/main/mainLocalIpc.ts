// Main-local IPC (card task-20261213-hive-utility-process): the sync channels and the hive host controls.
// These stay in Electron main in both modes: sendSync must never wait behind the hive host, and the
// restart button must work while the host is down. Channel list: MAIN_LOCAL_CHANNELS in shared/hostChannels.
import { ipcMain, clipboard } from 'electron';
import { readConfig } from './config';

export interface HostControl {
  restart(): Promise<{ ok: boolean; error?: string; state?: string }> | { ok: boolean; error?: string; state?: string };
  status(): { state: string; [k: string]: unknown };
}

let rosterSource: () => unknown = () => null;
let hostControl: HostControl | null = null;

/** In-process mode: roster.read(); host mode: the supervisor's pushed roster cache. */
export function setRosterSource(fn: () => unknown): void { rosterSource = fn; }
export function setHostControl(c: HostControl | null): void { hostControl = c; }

export function installMainLocalIpc(): void {
  ipcMain.on('roster:readSync', (evt) => { evt.returnValue = rosterSource(); });
  ipcMain.on('config:homeSync', (evt) => { evt.returnValue = readConfig().harnessHome ?? null; });
  // Sync clipboard read used by the terminal paste guard (moved from mainSpawn).
  ipcMain.on('app:readClipboardSync', (evt) => {
    try { evt.returnValue = clipboard.readText(); } catch { evt.returnValue = ''; }
  });
  ipcMain.handle('hive:hostRestart', () => hostControl ? hostControl.restart() : { ok: false, state: 'in-process' });
  ipcMain.handle('hive:hostStatus', () => hostControl ? hostControl.status() : { state: 'in-process' });
}
