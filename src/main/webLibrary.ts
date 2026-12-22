/**
 * One Library per repo for WebGL builds, kept warm between builds in different worktrees.
 *
 * A WebGL build reimports every platform-dependent asset (11k+ on WWR, 4 to 6 minutes) because an agent worktree's
 * Library is set up for the editor's target. The store keeps one WebGL Library at <store>/Library; a web run renames
 * it in as <project>/Library (the project's own is parked beside it) and renames it back afterwards. Renames on one
 * filesystem are instant, so nothing is copied.
 *
 * Two files record a swap, each written before anything moves and removed only after everything is back, so a crash
 * at any point leaves enough on disk for settleWebLibrary to finish the job:
 *   <project>/Library.camp-web  names the store whose Library the project holds;
 *   <store>/holder              names the project holding it.
 */
import * as nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export type WebLibraryDisk = Pick<typeof nodeFs, 'existsSync' | 'mkdirSync' | 'renameSync' | 'readFileSync' | 'writeFileSync' | 'unlinkSync'>;

/** Where a project's own Library waits while the store's Library is in its place. */
export const WEB_LIBRARY_PARKED = 'Library.camp-parked';
export const WEB_LIBRARY_MARKER = 'Library.camp-web';
const HOLDER = 'holder';

/** A request that builds or targets WebGL. */
export function isWebBuild(executeMethod: string | undefined, args: readonly string[] | undefined): boolean {
  if (executeMethod && /webgl/i.test(executeMethod)) return true;
  const a = args ?? [];
  return a.some((v, i) => /^-buildTarget$/i.test(v) && /^webgl$/i.test(a[i + 1] ?? ''));
}

/** The store for one repo, keyed by its main checkout so every worktree of it shares one. */
export function webLibraryStore(scratchRoot: string, repoKey: string): string {
  return join(scratchRoot, 'md-web-library', createHash('sha1').update(repoKey).digest('hex').slice(0, 12));
}

function readLine(path: string, fs: WebLibraryDisk): string | null {
  try { return fs.readFileSync(path, 'utf8').trim() || null; } catch { return null; }
}

/** The project the store's Library is in, or null when it is at home. */
export function webLibraryHolder(store: string, fs: WebLibraryDisk = nodeFs): string | null {
  return readLine(join(store, HOLDER), fs);
}

/** The store whose Library this project holds, or null when it holds none. */
export function heldWebLibrary(project: string, fs: WebLibraryDisk = nodeFs): string | null {
  return readLine(join(project, WEB_LIBRARY_MARKER), fs);
}

/** Puts the store's Library back in the store and the project's own Library back in place, if the project holds it.
 *  Idempotent; null on success. The caller makes sure no run is going in the project. */
export function settleWebLibrary(store: string, project: string, fs: WebLibraryDisk = nodeFs): string | null {
  const lib = join(store, 'Library');
  const projectLib = join(project, 'Library');
  const parked = join(project, WEB_LIBRARY_PARKED);
  const marker = join(project, WEB_LIBRARY_MARKER);
  try {
    if (heldWebLibrary(project, fs) === store) {
      if (!fs.existsSync(lib) && fs.existsSync(projectLib)) fs.renameSync(projectLib, lib);
      if (fs.existsSync(parked) && !fs.existsSync(projectLib)) fs.renameSync(parked, projectLib);
      if (fs.existsSync(parked)) return `${parked} could not go back: ${projectLib} is in the way`;
      fs.unlinkSync(marker);
    }
    if (webLibraryHolder(store, fs) === project) fs.unlinkSync(join(store, HOLDER));
    return null;
  } catch (e) {
    return `could not return the WebGL Library from ${project} (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** Moves the store's Library into the project, parking the project's own. With no store Library yet the project
 *  builds in its own, and settling afterwards takes that one as the store's. Null on success; on failure the
 *  project is as it was and the run goes on without the store. */
export function swapInWebLibrary(store: string, project: string, fs: WebLibraryDisk = nodeFs): string | null {
  const lib = join(store, 'Library');
  const projectLib = join(project, 'Library');
  const parked = join(project, WEB_LIBRARY_PARKED);
  try {
    const holder = webLibraryHolder(store, fs);
    if (holder) return `the WebGL Library is still in ${holder}`;
    if (fs.existsSync(parked)) return `${parked} is left from an earlier run`;
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(join(project, WEB_LIBRARY_MARKER), store + '\n', 'utf8');
    fs.writeFileSync(join(store, HOLDER), project + '\n', 'utf8');
    if (!fs.existsSync(lib)) return null;
    if (fs.existsSync(projectLib)) fs.renameSync(projectLib, parked);
    fs.renameSync(lib, projectLib);
    return null;
  } catch (e) {
    const reason = `could not move the WebGL Library into ${project} (${e instanceof Error ? e.message : String(e)})`;
    const undo = settleWebLibrary(store, project, fs);
    return undo === null ? reason : `${reason}; undoing it failed too: ${undo}`;
  }
}
