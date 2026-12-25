import { statSync } from 'node:fs';
import { join } from 'node:path';

export const APP_NAME = 'Camp';
/** The package name every earlier build ran under: its userData folder and keyring entry. */
const LEGACY_NAME = 'munder-difflin';

interface IdentityApp {
  setName(name: string): void;
  getPath(name: 'appData'): string;
  setPath(name: 'userData', path: string): void;
  commandLine: { hasSwitch(name: string): boolean };
  once(event: 'will-finish-launching', listener: () => void): unknown;
}

/** The userData folder of a launch with no --user-data-dir: the old one when it exists, else Camp's. */
export function defaultUserData(appData: string): string {
  const legacy = join(appData, LEGACY_NAME);
  return statSync(legacy, { throwIfNoEntry: false })?.isDirectory() ? legacy : join(appData, APP_NAME);
}

/** An install made under the old name keeps its folder, which is never moved or copied.
 *  safeStorage looks its Linux keyring key up by the app name at startup, so the old name
 *  stays on until will-finish-launching. */
export function applyAppIdentity(app: IdentityApp): void {
  const appData = app.getPath('appData');
  const userData = defaultUserData(appData);
  if (userData !== join(appData, LEGACY_NAME)) return;
  app.setName(LEGACY_NAME);
  if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', userData);
  app.once('will-finish-launching', () => app.setName(APP_NAME));
}
