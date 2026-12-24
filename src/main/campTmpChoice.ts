import { join } from 'node:path';

// Apart from campTmpRoot.ts, which moves TMPDIR on import: the suite runner needs the choice without that.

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
