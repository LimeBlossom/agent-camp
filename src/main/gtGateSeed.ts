// Card 575: the WWR gate tree holds only the tracked .meta of a gitignored vendor folder, so the Unity broker mounted
// the main checkout's folder writable and the gate waited for every other run sharing it. The gate copies the files
// into its own tree instead. The source is only read, and a tracked file of the head is never overwritten.
import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { cleanGitEnv } from './suiteNode';
import { withIgnoredOrphanFolders, type GitignoredAssets } from './unityAssetMounts';

const exec = promisify(execFile);
const LS_FILES_MAX_BUFFER = 256 * 1024 * 1024;
/** Files one cp call takes, well under the argument limit. */
const COPY_BATCH = 500;

interface Walk { tracked: Set<string>; signal?: AbortSignal }

const safeFolder = (rel: string): boolean => !!rel && !isAbsolute(rel) && !rel.split('/').includes('..');

async function sameFile(src: string, dst: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(src), lstat(dst).catch(() => null)]);
  return !!b && !b.isDirectory() && a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 1;
}

async function copyInto(files: string[], dir: string, signal?: AbortSignal): Promise<void> {
  for (let i = 0; i < files.length; i += COPY_BATCH) {
    await exec('cp', ['-a', '--reflink=auto', '--remove-destination', ...files.slice(i, i + COPY_BATCH), dir], { signal });
  }
}

/** Makes the untracked files under dst match src. rel is dst's path inside the gate tree. */
async function syncFolder(src: string, dst: string, rel: string, walk: Walk): Promise<void> {
  walk.signal?.throwIfAborted();
  await mkdir(dst, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  const changed: string[] = [];
  for (const e of entries) {
    const at = `${rel}/${e.name}`;
    if (e.isDirectory()) await syncFolder(join(src, e.name), join(dst, e.name), at, walk);
    else if (!walk.tracked.has(at) && !(await sameFile(join(src, e.name), join(dst, e.name)))) changed.push(join(src, e.name));
  }
  await copyInto(changed, dst, walk.signal);
  const names = new Set(entries.map((e) => e.name));
  await dropStale(dst, rel, names, walk);
}

/** Removes the untracked files an earlier run copied that the source no longer has. */
async function dropStale(dst: string, rel: string, keep: Set<string>, walk: Walk): Promise<void> {
  for (const e of await readdir(dst, { withFileTypes: true })) {
    if (keep.has(e.name) || (e.name.endsWith('.meta') && keep.has(e.name.slice(0, -'.meta'.length)))) continue;
    const path = join(dst, e.name);
    const at = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      await dropStale(path, at, new Set(), walk);
      await rmdir(path).catch(() => { /* still holds a tracked file */ });
    } else if (!walk.tracked.has(at)) await rm(path, { force: true });
  }
}

/** Copies the gitignored asset folders of `assets` from their main checkout into the gate tree. stateFile keeps the
 *  folders earlier runs added for orphan metas: once copied they are no longer orphans, but still need refreshing. */
export async function seedGateVendorFiles(tree: string, assets: GitignoredAssets, stateFile: string, signal?: AbortSignal): Promise<void> {
  const found = withIgnoredOrphanFolders(tree, assets) ?? assets;
  const earlier: unknown = await readFile(stateFile, 'utf8').then((text) => JSON.parse(text)).catch(() => []);
  const folders = [...new Set([...found.folders, ...(Array.isArray(earlier) ? earlier.filter((f): f is string => typeof f === 'string') : [])])]
    .map((f) => f.replace(/\\/g, '/').replace(/\/+$/, '')).filter(safeFolder);
  await writeFile(stateFile, JSON.stringify(folders));
  for (const rel of folders) {
    const src = join(assets.source, rel);
    const dst = join(tree, rel);
    const kind = await stat(src).catch(() => null);
    if (!kind) continue;
    const { stdout } = await exec('git', ['-C', tree, 'ls-files', '-z', '--', rel], { env: cleanGitEnv(), signal, maxBuffer: LS_FILES_MAX_BUFFER });
    const walk: Walk = { tracked: new Set(stdout.split('\0').filter(Boolean)), signal };
    if (kind.isDirectory()) await syncFolder(src, dst, rel, walk);
    else if (!walk.tracked.has(rel) && !(await sameFile(src, dst))) {
      await mkdir(join(dst, '..'), { recursive: true });
      await copyInto([src], dst, signal);
    }
  }
}
