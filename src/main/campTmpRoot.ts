// Must stay the first import of every Camp process entry (test/camp-tmp-root.test.cjs checks), so os.tmpdir() and
// every child Camp spawns see the chosen root. Do not rely on a launcher's TMPDIR: not every launch path sets it,
// and on Linux /tmp is often a plain directory on the root disk, which merge suites saturate.
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TmpRootInput {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  /** realpath of os.tmpdir() before any change. */
  currentTmp: string;
}

/** The TMPDIR Camp should run with, or null to leave it. CAMP_TMPDIR wins; a TMPDIR already moved off /tmp is kept. */
export function chooseCampTmpRoot(i: TmpRootInput): string | null {
  if (i.env.CAMP_TMPDIR) return i.env.CAMP_TMPDIR;
  if (i.platform !== 'linux') return null;
  if (i.currentTmp !== '/tmp' && i.currentTmp !== '/var/tmp') return null;
  return join(i.home, '.cache', 'camp-tmp');
}

export function applyCampTmpRoot(): void {
  let current = tmpdir();
  try { current = realpathSync(current); } catch { /* keep the unresolved path */ }
  const root = chooseCampTmpRoot({ env: process.env, platform: process.platform, home: homedir(), currentTmp: current });
  if (!root || root === current) return;
  try {
    mkdirSync(root, { recursive: true });
    process.env.TMPDIR = root;
  } catch (e) {
    console.error(`[camp] could not use ${root} as the temp root, staying on ${current}:`, e);
  }
}

applyCampTmpRoot();
