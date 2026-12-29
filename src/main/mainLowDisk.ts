// The low-disk guard's wiring: the hive, the scan child, the notification and the Boss (card camp-low-disk-guard).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from './config';
import { LowDiskGuard } from './lowDiskGuard';
import { breakerToast } from './mainBeats';
import { hive } from './mainBoot';
import { isKnownAgent } from './mainPty';
import { getMessageRoute } from './messageRoutes';
import { runStandupScanOffMain } from './standupScan';
import { hiveScratchRoot, strayWatchDirs } from './workspacePaths';

let guard: LowDiskGuard | null = null;

/** Starts the guard once per launch; it then keeps its own timer. */
export function startLowDiskGuard(): void {
  if (guard) return;
  const log = (row: Record<string, unknown>): void => { try { hive.appendLog(row); } catch { /* best-effort */ } };
  guard = new LowDiskGuard({
    hiveRoot: () => hive.root(),
    // The same settings and reading the checkouts decide from.
    settings: () => hive.lowDiskDeps.settings(),
    readFree: () => hive.lowDiskDeps.readFree(),
    runCaches: async () => {
      const hiveRoot = hive.root();
      if (!hiveRoot) return null;
      const { registeredRepos = [], scratchCleanup, lowDisk } = readConfig();
      const input = { hiveRoot, registeredRepos, scratchRoot: hiveScratchRoot(), home: homedir(), strayDirs: strayWatchDirs(), scratchCleanup, lowDisk, cachesOnly: true };
      return runStandupScanOffMain(input, log, { script: join(__dirname, 'standupScanChild.js'), ifBusy: 'skip' });
    },
    notify: breakerToast,
    // hive.send, not informGod: a write that fails must throw, so the guard tries again at its next check.
    informBoss: (subject, body) => { hive.send({ to: getMessageRoute('workerLifecycle', readConfig(), isKnownAgent), act: 'inform', subject, body }, 'harness'); },
    liftWaits: () => hive.liftLowDiskWaits(),
    log
  });
  guard.start();
}
