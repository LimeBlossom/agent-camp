/**
 * Camp's writes into folders a worker can write too (its job results). A worker can leave a link where Camp is about
 * to make a folder or file, so these never follow one in the last part of the path: a link or file in the way is
 * removed, never what it points at. A folder where a file belongs is an error, never deleted.
 */

import { closeSync, constants as fsc, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';

/** A real folder at `dir`, kept when it is one already. Its parent must be one too: call this on that first. */
export function freshDir(dir: string): void {
  try { if (!lstatSync(dir).isDirectory()) rmSync(dir, { force: true }); } catch { /* absent */ }
  mkdirSync(dir, { recursive: true });
}

/** A new empty file, open for writing. */
export function openFresh(path: string): number {
  rmSync(path, { force: true });
  return openSync(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o644);
}

export function writeFresh(path: string, data: string | Buffer): void {
  const fd = openFresh(path);
  try { writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data); } finally { closeSync(fd); }
}

/** Open to add to what an earlier step wrote. */
export function openAppend(path: string): number {
  try { if (!lstatSync(path).isFile()) return openFresh(path); } catch { /* absent */ }
  return openSync(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_APPEND | fsc.O_NOFOLLOW, 0o644);
}

/** Throws on a link, and on a pipe or device, which could hold Camp's main thread or never end. */
export function readPlain(path: string): string {
  const fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(path + ' is not a regular file');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}
