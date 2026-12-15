/**
 * Electron API seam for backend (hive) modules, card task-20261213-hive-utility-process.
 * Backend modules import ipcMain, app, shell, dialog, clipboard, Notification, ... from here instead of 'electron'.
 * In Electron main (and in node tests, which stub 'electron') this is the real electron module, so nothing changes.
 * In the hive host (a utilityProcess started with CAMP_HIVE_HOST=1) these are shims from hostElectron.ts: ipcMain records
 * handlers that main forwards to, windows are proxies whose webContents.send goes back through main, and the
 * window-only APIs (dialog, shell, clipboard writes, Notification, powerSaveBlocker, globalShortcut) are RPCs to main.
 */
import * as electron from 'electron';
import { hostElectron, hostInitSnapshot } from './hostElectron';

/** True inside the hive host process. */
export const inHiveHost = process.env.CAMP_HIVE_HOST === '1';
// Scrub the marker once read: every child the host spawns (agent harnesses, shells, a relaunched Camp via
// relaunchCamp/launchAppImageAfterExit) inherits process.env, and a Camp main started with it would load as a host
// with no context and throw at boot.
delete process.env.CAMP_HIVE_HOST;
/** Electron main's pid (the Camp process camp-restart and relaunch target), also inside the hive host. */
export const campPid: number = inHiveHost ? hostInitSnapshot().mainPid ?? process.pid : process.pid;
/** Electron main's arguments after the executable, also inside the hive host. */
export const campArgv: string[] = inHiveHost ? hostInitSnapshot().argv ?? [] : process.argv.slice(1);

type E = typeof electron;
const src = (inHiveHost ? hostElectron() : electron) as E;

export const ipcMain: E['ipcMain'] = src.ipcMain;
export const app: E['app'] = src.app;
export const shell: E['shell'] = src.shell;
export const dialog: E['dialog'] = src.dialog;
export const clipboard: E['clipboard'] = src.clipboard;
export const Notification: E['Notification'] = src.Notification;
export const nativeImage: E['nativeImage'] = src.nativeImage;
export const globalShortcut: E['globalShortcut'] = src.globalShortcut;
export const powerSaveBlocker: E['powerSaveBlocker'] = src.powerSaveBlocker;
export const powerMonitor: E['powerMonitor'] = src.powerMonitor;
export const safeStorage: E['safeStorage'] = src.safeStorage;
export const screen: E['screen'] = src.screen;
export const BrowserWindow: E['BrowserWindow'] = src.BrowserWindow;
// Instance types, so `win: BrowserWindow` keeps compiling in modules that import the value from here.
export type BrowserWindow = electron.BrowserWindow;
export type Notification = electron.Notification;
