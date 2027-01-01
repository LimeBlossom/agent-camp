// Electron main entry. Host mode (the default, card task-20261213-hive-utility-process): main runs only the shell
// (windows, menu, desktop mode, snip, updater, main-local IPC) and the hive backend runs in the camp-hive
// utilityProcess (hiveHost.ts), so a blocking hive timer never stalls the UI. In-process mode (config hiveInProcess
// or CAMP_HIVE_IN_PROCESS=1) runs the load-time steps of the main* modules here, as before the split (card 4500).
import './campTmpRoot';
import './appIdentityBoot';
import { readConfig } from './config';
import { installMainShell } from './mainShell';
import { installMainLocalIpc, setRosterSource } from './mainLocalIpc';
import { runSnipStandalone, SNIP_ARG } from './snipStandalone';

function hiveInProcess(): boolean {
  if (process.env.CAMP_HIVE_IN_PROCESS === '1') return true;
  try { return readConfig().hiveInProcess === true; } catch { return false; }
}

if (process.argv.includes(SNIP_ARG)) {
  runSnipStandalone();
} else if (hiveInProcess()) {
  // Loaded lazily so host mode never evaluates the hive modules in main.
  void Promise.all([import('./hiveInstall'), import('./mainBoot')]).then(([{ installHive }, { roster }]) => installHive(() => {
    setRosterSource(() => roster.read());
    installMainLocalIpc();
  }));
} else {
  installMainShell();
}
