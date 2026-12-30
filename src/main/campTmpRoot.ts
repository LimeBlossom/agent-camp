// Must stay the first import of every Camp process entry (test/camp-tmp-root.test.cjs checks), so os.tmpdir() and
// every child Camp spawns see the chosen root. Do not rely on a launcher's TMPDIR: not every launch path sets it,
// and on Linux /tmp is often a plain directory on the root disk, which merge suites saturate.
import { accessSync, constants, mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { chooseCampTmpRoot } from './campTmpChoice';
// Here because this module is already first in every entry: no git may start before it.
import './gitNoFsmonitor';

export { chooseCampTmpRoot };

export function applyCampTmpRoot(): void {
  let current = tmpdir();
  try { current = realpathSync(current); } catch { /* keep the unresolved path */ }
  const root = chooseCampTmpRoot({ env: process.env, platform: process.platform, home: homedir(), currentTmp: current });
  if (!root || root === current) return;
  try {
    mkdirSync(root, { recursive: true });
    // mkdir succeeds on an existing read-only folder (a sandbox's ~/.cache), and Chromium dies on such a TMPDIR.
    accessSync(root, constants.W_OK | constants.X_OK);
    process.env.TMPDIR = root;
  } catch (e) {
    console.error(`[camp] could not use ${root} as the temp root, staying on ${current}:`, e);
  }
}

applyCampTmpRoot();
