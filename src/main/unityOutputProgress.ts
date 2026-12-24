/** A run that renders stills or video can leave its log quiet for a long time: its new files are its sign of life. */
import type { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const MAX_ENTRIES = 5000;

interface OutputDisk { readdirSync: typeof readdirSync; lstatSync: typeof lstatSync }

/** Newest mtime of anything the run wrote under its results folder, 0 when there is nothing. Breadth first, so a
 *  full folder cannot hide a sibling's own mtime. The folder itself and the harness's files in it do not count. */
export function newestOutputMtimeMs(disk: OutputDisk, resultsDir: string, harnessFiles: ReadonlySet<string>, cap = MAX_ENTRIES): number {
  let newest = 0;
  let seen = 0;
  const dirs = [resultsDir];
  for (let i = 0; i < dirs.length; i++) {
    let names: string[] = [];
    try { names = disk.readdirSync(dirs[i]) as string[]; } catch { continue; }
    for (const n of names) {
      if (i === 0 && harnessFiles.has(n)) continue;
      if (++seen > cap) return newest;
      const f = join(dirs[i], n);
      try {
        const st = disk.lstatSync(f);
        newest = Math.max(newest, st.mtimeMs);
        if (st.isDirectory()) dirs.push(f);
      } catch { /* vanished */ }
    }
  }
  return newest;
}
