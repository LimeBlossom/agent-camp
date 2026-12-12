'use strict';

// Reads a bwrap argv as a mount table: the last mount covering a path decides what the jail sees there.

const MOUNT_OPS = new Set(['--bind', '--ro-bind', '--dev-bind', '--tmpfs', '--proc', '--remount-ro']);
const ARITY = { '--bind': 2, '--ro-bind': 2, '--dev-bind': 2, '--bind-try': 2, '--ro-bind-try': 2, '--setenv': 2, '--symlink': 2,
  '--tmpfs': 1, '--dir': 1, '--proc': 1, '--dev': 1, '--chdir': 1, '--unsetenv': 1, '--remount-ro': 1 };

function mounts(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    const n = ARITY[a] ?? 0;
    if (MOUNT_OPS.has(a)) out.push({ op: a, dest: argv[i + n] });
    i += n;
  }
  return out;
}

/** 'write', 'read' or 'hidden' for a path inside the jail described by argv. */
function effective(argv, p) {
  let last = null;
  for (const m of mounts(argv)) {
    const prefix = m.dest.endsWith('/') ? m.dest : m.dest + '/';
    if (p === m.dest || p.startsWith(prefix)) last = m.op;
  }
  if (last === '--bind' || last === '--dev-bind') return 'write';
  if (last === '--ro-bind' || last === '--remount-ro') return 'read';
  if (last === '--tmpfs') return 'hidden';
  return last;
}

module.exports = { mounts, effective };
