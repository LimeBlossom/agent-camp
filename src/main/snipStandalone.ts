/**
 * `Camp --snip`: one snip with no Camp running, started by tools/camp-snip. It shows the same overlay and
 * note windows, queues the result (snipQueue.ts) and exits. It takes no instance lock and starts no hive,
 * so it can run beside a Camp that is starting or hung.
 */
import { app, Notification } from 'electron';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from './config';
import { installMainLocalIpc } from './mainLocalIpc';
import { removeTreeSync } from './removeTree';
import { createSnipWindows, snipContextDeps, snipSessionDeps } from './snip';
import { queueSnip } from './snipQueue';
import { createSnipSession, type SnipOutcome } from './snipSession';
import { brandTitle } from './themePacks';

export const SNIP_ARG = '--snip';
/** The screen as it was at the key press, in the raw form captureRoot reads. */
const FRAME_ARG = '--snip-frame=';
const NOTIFY_WAIT_MS = 1000;

function notify(out: SnipOutcome): Promise<void> {
  if (out.status !== 'filed' && out.status !== 'failed') return Promise.resolve();
  const body = out.status === 'filed' ? 'Snip saved. Camp files it when it opens.' : `Snip not saved: ${out.error}`;
  return new Promise((resolve) => {
    const n = new Notification({ title: brandTitle(), body });
    n.once('show', () => resolve());
    n.once('failed', () => resolve());
    setTimeout(resolve, NOTIFY_WAIT_MS);
    n.show();
  });
}

export function runSnipStandalone(argv: readonly string[] = process.argv): void {
  const log = (line: string): void => console.log(`[snip] ${line}`);
  // Chromium's own files: a Camp starting meanwhile opens the ones in userData.
  const session = mkdtempSync(join(tmpdir(), 'camp-snip-'));
  app.setPath('sessionData', session);
  // The page reads the roster with sendSync while it loads, which hangs it when nothing answers.
  installMainLocalIpc();
  // Electron would quit between the overlay closing and the note opening.
  app.on('window-all-closed', () => { /* the session decides */ });
  void app.whenReady().then(async () => {
    const home = readConfig().harnessHome;
    const root = home ? join(home, 'hive') : null;
    const frame = argv.find((a) => a.startsWith(FRAME_ARG))?.slice(FRAME_ARG.length);
    const windows = createSnipWindows({ rendererUrl: undefined, log, frame });
    const snip = createSnipSession(snipSessionDeps(
      windows,
      () => snipContextDeps(process.pid, app.getPath('home'), app.getPath('userData'), root),
      (input) => queueSnip(root, input),
      log
    ));
    await notify(await snip.start());
  }).catch((e) => console.error('[snip] failed:', e)).finally(() => {
    try { removeTreeSync(session); } catch { /* Chromium may still hold a file */ }
    app.exit(0);
  });
}
