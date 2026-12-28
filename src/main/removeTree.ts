/**
 * The recursive delete for src/main; test/no-direct-recursive-rm.test.cjs fails any other one.
 *
 * Electron patches `fs` (also under ELECTRON_RUN_AS_NODE) to show a real `*.asar` file as a folder, and fs.rm walks
 * with that patched `fs`: it never unlinks the archive, so the parent's rmdir fails with ENOTEMPTY. This walk uses
 * single-entry calls of the unpatched `original-fs` instead. original-fs's own rm is no way out: its walk loads the
 * patched `fs`. Its `promises` may be shared with the patched `fs` too, hence the promisified callbacks.
 */

import nodeFs from 'node:fs';
import { sep } from 'node:path';
import { promisify } from 'node:util';

/** `fs` as the disk really is: an `.asar` is a file. Plain node has no patch and no `original-fs`. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
export const plainFs: typeof nodeFs = process.versions.electron ? require('original-fs') as typeof nodeFs : nodeFs;

const { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } = plainFs;
const chmod = promisify(plainFs.chmod);
const lstat = promisify(plainFs.lstat);
const readdir = promisify(plainFs.readdir);
const rmdir = promisify(plainFs.rmdir);
const unlink = promisify(plainFs.unlink);

/** Entries of one folder handled at a time by the async walk. */
const ASYNC_BATCH = 32;
const WRITABLE = 0o666;
const SEP = Buffer.from(sep);
/** What rmdir reports for a folder that still has entries (EPERM on some platforms). */
const NOT_EMPTY = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM']);

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | null)?.code ?? '';
const isGone = (e: unknown): boolean => codeOf(e) === 'ENOENT';
/** Windows refuses to unlink a read-only file, which every git object is. */
const isReadOnlyFile = (e: unknown): boolean => process.platform === 'win32' && codeOf(e) === 'EPERM';
/** Paths stay bytes, so a name that is not valid UTF-8 is still found. */
const childOf = (dir: Buffer, name: Buffer): Buffer => Buffer.concat([dir, SEP, name]);

function unlinkOneSync(p: Buffer): void {
  try { unlinkSync(p); } catch (e) {
    if (isGone(e)) return;
    if (!isReadOnlyFile(e)) throw e;
    chmodSync(p, WRITABLE);
    unlinkSync(p);
  }
}

/** True once the folder is gone, false when it still has entries. */
function rmdirOneSync(p: Buffer): boolean {
  try { rmdirSync(p); return true; } catch (e) {
    if (isGone(e)) return true;
    if (NOT_EMPTY.has(codeOf(e))) return false;
    throw e;
  }
}

function dropSync(p: Buffer): void {
  let isDir: boolean;
  try { isDir = lstatSync(p).isDirectory(); } catch (e) { if (isGone(e)) return; throw e; }
  if (!isDir) { unlinkOneSync(p); return; }
  if (rmdirOneSync(p)) return;
  for (const name of readdirSync(p, 'buffer')) dropSync(childOf(p, name));
  try { rmdirSync(p); } catch (e) { if (!isGone(e)) throw e; }
}

/** Deletes `path` and everything in it. Symlinks are unlinked, never followed. A path that is already gone is fine;
 *  anything that cannot be deleted throws. */
export function removeTreeSync(path: string): void {
  dropSync(Buffer.from(path));
}

async function unlinkOne(p: Buffer): Promise<void> {
  try { await unlink(p); } catch (e) {
    if (isGone(e)) return;
    if (!isReadOnlyFile(e)) throw e;
    await chmod(p, WRITABLE);
    await unlink(p);
  }
}

/** Unlinks `p` unless it is a folder; true when it is one and still has to be dropped. */
async function unlinkUnlessDir(p: Buffer): Promise<boolean> {
  let isDir: boolean;
  try { isDir = (await lstat(p)).isDirectory(); } catch (e) { if (isGone(e)) return false; throw e; }
  if (!isDir) await unlinkOne(p);
  return isDir;
}

async function dropDir(p: Buffer): Promise<void> {
  try { await rmdir(p); return; } catch (e) {
    if (isGone(e)) return;
    if (!NOT_EMPTY.has(codeOf(e))) throw e;
  }
  const names = await readdir(p, 'buffer');
  const dirs: Buffer[] = [];
  for (let i = 0; i < names.length; i += ASYNC_BATCH) {
    // Settled, not all: no unlink may still be running once the caller hears of a failure.
    const batch = await Promise.allSettled(names.slice(i, i + ASYNC_BATCH).map(async (name) => {
      const child = childOf(p, name);
      if (await unlinkUnlessDir(child)) dirs.push(child);
    }));
    for (const r of batch) if (r.status === 'rejected') throw r.reason;
  }
  for (const dir of dirs) await dropDir(dir);
  try { await rmdir(p); } catch (e) { if (!isGone(e)) throw e; }
}

/** removeTreeSync without blocking the thread. */
export async function removeTree(path: string): Promise<void> {
  const root = Buffer.from(path);
  if (await unlinkUnlessDir(root)) await dropDir(root);
}
