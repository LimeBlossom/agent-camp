// The newest write under a run's Library, for the hung-run checks: a long import writes there while unity.log is quiet.
import { join } from 'node:path';
import { disk } from './unityBrokerOs';

const WALKS_KEPT = 64;

/** The last real Library walk per folder: its newest mtime and when it ran. Nothing here is ever made up. */
const libraryWalk = new Map<string, { at: number; newest: number }>();
/** The last real walk of `dir`, if any. */
export function lastLibraryWalk(dir: string): { at: number; newest: number } | undefined { return libraryWalk.get(dir); }
/** Walk `dir` now (up to 5000 lstats on a slow disk) and keep the result. The newest mtime never drops. */
export function walkLibrary(dir: string, nowMs: number): number {
  const newest = Math.max(libraryWalk.get(dir)?.newest ?? 0, newestMtimeMs(dir));
  libraryWalk.delete(dir);
  libraryWalk.set(dir, { at: nowMs, newest });
  if (libraryWalk.size > WALKS_KEPT) libraryWalk.delete(libraryWalk.keys().next().value as string);
  return newest;
}

/** Newest mtime under `dir`, looking at most `depth` folders down and `cap` entries in total; 0 when it is missing. */
export function newestMtimeMs(dir: string, depth = 3, cap = 5000): number {
  let newest = 0;
  let seen = 0;
  const walk = (d: string, left: number): void => {
    let names: string[] = [];
    try { newest = Math.max(newest, disk.statSync(d).mtimeMs); names = disk.readdirSync(d); } catch { return; }
    for (const n of names) {
      if (++seen > cap) return;
      const f = join(d, n);
      try {
        const st = disk.lstatSync(f);
        newest = Math.max(newest, st.mtimeMs);
        if (st.isDirectory() && left > 0) walk(f, left - 1);
      } catch { /* vanished */ }
    }
  };
  walk(dir, depth);
  return newest;
}

/** Where a run's Library writes land on the host: its shared layer's upper folder (owner.json `library`) when it has one, else the project's Library. */
export function runLibraryDir(resultsDir: string, project: string): string {
  try {
    const { library } = JSON.parse(disk.readFileSync(join(resultsDir, 'owner.json'), 'utf8')) as { library?: unknown };
    if (typeof library === 'string' && library) return library;
  } catch { /* no owner.json: an ordinary run */ }
  return join(project, 'Library');
}
