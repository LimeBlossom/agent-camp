'use strict';
/**
 * Fakes, at the fs boundary, a process whose /proc files are read in the middle of an execve: environ and cmdline read
 * empty, and stat has no end_code and settled bounds yet. It sits under whatever a reader calls, so a faked test runs
 * against a reader that has never heard of it, and none has to land in the real window.
 */
const fs = require('node:fs');

/** proc(5) field numbers. */
const FIELD = { vsize: 23, end_code: 27, arg_start: 48, arg_end: 49, env_start: 50, env_end: 51 };
const FIRST_FIELD_AFTER_NAME = 3;

function rewrite(stat, fields) {
  const cut = stat.lastIndexOf(')') + 2;
  const rest = stat.slice(cut).split(' ');
  const at = (name) => FIELD[name] - FIRST_FIELD_AFTER_NAME;
  const faked = fields ?? { end_code: '0', arg_end: rest[at('arg_start')], env_end: rest[at('env_start')] };
  for (const [name, value] of Object.entries(faked)) rest[at(name)] = value;
  return stat.slice(0, cut) + rest.join(' ');
}

/**
 * pids: an array, or a function for pids not known yet. reads: how many reads of each file come back empty (all when
 * left out). error: the code the read throws instead. stat: the stat fields to report instead of the mid-exec ones.
 * pause: 'none' counts the reader's blocking pauses without sitting through them.
 */
function midExec({ pids, reads = Infinity, stat, error, pause }) {
  const { readFileSync, openSync } = fs;
  const { wait } = Atomics;
  const counts = new Map();
  const inExec = new Set();
  let pauses = 0;
  const parse = (file) => {
    const m = /^\/proc\/(\d+)\/(environ|cmdline|stat)$/.exec(String(file));
    return m && (typeof pids === 'function' ? pids() : pids).includes(Number(m[1])) ? { pid: Number(m[1]), name: m[2] } : null;
  };
  /** The path to read instead of `file`, one of environ and cmdline. */
  const serve = (file) => {
    const hit = parse(file);
    if (!hit || hit.name === 'stat') return file;
    const key = `${hit.pid}/${hit.name}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > reads) { inExec.delete(hit.pid); return file; }
    inExec.add(hit.pid);
    if (error) throw Object.assign(new Error(`${error}: faked, ${file}`), { code: error });
    return '/dev/null';
  };
  fs.readFileSync = (file, ...rest) => {
    const hit = parse(file);
    if (hit?.name !== 'stat' || !inExec.has(hit.pid)) return readFileSync(serve(file), ...rest);
    const faked = rewrite(String(readFileSync(file, 'utf8')), stat);
    return rest.length ? faked : Buffer.from(faked);
  };
  fs.openSync = (file, ...rest) => openSync(serve(file), ...rest);
  Atomics.wait = (...args) => {
    pauses++;
    return pause === 'none' ? 'timed-out' : wait(...args);
  };
  return {
    reads: (pid, name = 'environ') => counts.get(`${pid}/${name}`) ?? 0,
    pauses: () => pauses,
    restore: () => { Object.assign(fs, { readFileSync, openSync }); Atomics.wait = wait; }
  };
}

module.exports = { midExec };
