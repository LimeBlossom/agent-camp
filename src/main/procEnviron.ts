import { closeSync, openSync, readFileSync, readSync } from 'node:fs';

/**
 * The only way Camp reads a process's environment from /proc, and a command line that decides what gets killed. In the
 * middle of an execve the kernel shows both as empty, so a single read can take a live process for one with no identity:
 * an old session survived its sweep that way. A read says when it cannot be trusted, and settle() reads again.
 */

/** The file's bytes; 'gone' when there is no such process; 'unsettled' when it has to be read again. A file this user may
 *  not read is empty. */
export type ProcBytes = Buffer | 'gone' | 'unsettled';

/** The pass limit of one scan and the pause between two passes. A count, not a clock: a slow machine gets as many tries. */
const SCAN_PASSES = 150;
const SCAN_PAUSE_MS = 20;

/** proc(5) field numbers in /proc/<pid>/stat; the fields after the command name start at the third. */
const FIRST_FIELD_AFTER_NAME = 3;
const VSIZE = 23 - FIRST_FIELD_AFTER_NAME;
const END_CODE = 27 - FIRST_FIELD_AFTER_NAME;
const BOUNDS = { environ: [50 - FIRST_FIELD_AFTER_NAME, 51 - FIRST_FIELD_AFTER_NAME], cmdline: [48 - FIRST_FIELD_AFTER_NAME, 49 - FIRST_FIELD_AFTER_NAME] };

let buffer = Buffer.allocUnsafe(64 * 1024);

/** One read call returns the whole file: between two calls an exec can take the rest away. */
function readWhole(path: string): Buffer {
  for (;;) {
    const fd = openSync(path, 'r');
    try {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n < buffer.length) return Buffer.from(buffer.subarray(0, n));
    } finally { closeSync(fd); }
    buffer = Buffer.allocUnsafe(buffer.length * 2);
  }
}

function failed(e: unknown): ProcBytes {
  const { code } = e as NodeJS.ErrnoException;
  if (code === 'ENOENT' || code === 'ESRCH') return 'gone';
  return code === 'EACCES' || code === 'EPERM' ? Buffer.alloc(0) : 'unsettled';
}

export function readProcBytes(pid: number, name: 'environ' | 'cmdline' = 'environ'): ProcBytes {
  let bytes: Buffer;
  let stat: string;
  try {
    bytes = readWhole(`/proc/${pid}/${name}`);
    if (bytes.length) return bytes;
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (e) { return failed(e); }
  // Empty is the truth only for a process with no memory image, or one whose exec is complete and gave it nothing. exec
  // sets the end of the block to its start before the real end, and sets end_code after both.
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const [from, to] = BOUNDS[name];
  return f[VSIZE] === '0' || (Number(f[END_CODE]) > 1 && f[from] === f[to] && f[from] !== '0') ? bytes : 'unsettled';
}

/**
 * Tries every item, then again only those not done, under one pass limit for the whole scan. Returns the ones never done.
 * Blocks: a sweep before a spawn and an abort before a quit have no later turn to come back in.
 */
export function settle<T>(items: readonly T[], done: (item: T) => boolean): T[] {
  let left = items.filter((i) => !done(i));
  for (let pass = 1; left.length && pass < SCAN_PASSES; pass++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SCAN_PAUSE_MS);
    left = left.filter((i) => !done(i));
  }
  return left;
}
