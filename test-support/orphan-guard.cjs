'use strict';
// Finds the processes a test file left running. Every test file's process is tagged (CAMP_TEST_RUN=<run>/<file>#<id>) by the
// tmp-cleanup preload, and a child inherits its parent's environment, so a process that detached, reparented to init or
// changed its process group still carries the tag. /proc/<pid>/environ is how it is read back.
// A process started with a scrubbed environment carries no tag, so the run's session id (the pid of the detached child
// the runner spawned, inherited by every descendant that did not call setsid) finds those too.

const fs = require('node:fs');
const { untilSync } = require('./wait.cjs');

const TAG_VAR = 'CAMP_TEST_RUN';
const PREFIX = TAG_VAR + '=';
// How long the reaper waits for what it signalled to die. A process in uninterruptible sleep, or one it may not signal,
// would otherwise hang the runner; it is returned and reported like any other survivor.
const KILL_CONFIRM_MS = 5000;

function tagOf(pid) {
  let raw;
  try { raw = fs.readFileSync('/proc/' + pid + '/environ', 'latin1'); } catch { return null; }
  for (const entry of raw.split('\0')) if (entry.startsWith(PREFIX)) return entry.slice(PREFIX.length);
  return null;
}

/** The fields of /proc/<pid>/stat from the state on, or null once the process is gone or a zombie. */
function liveStat(pid) {
  let stat;
  try { stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch { return null; }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return fields[0] === 'Z' || fields[0] === 'X' ? null : fields;
}

// Field 22, the start time, tells a process from a later one that was given its pid.
const startOf = (fields) => fields[19];

/** Live (non-zombie) processes whose tag satisfies `match` or whose session id is `sid`, other than `exclude` pids.
 *  `tag` is null for one found only by its session (its environment was scrubbed). */
function leftBehind(match, sid, exclude = [process.pid]) {
  let pids;
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch { return []; }
  const found = [];
  for (const pid of pids) {
    if (exclude.includes(pid)) continue;
    const rest = liveStat(pid);
    if (!rest) continue;
    const tag = tagOf(pid);
    const byTag = tag !== null && match(tag);
    if (!byTag && !(sid != null && Number(rest[3]) === sid)) continue;
    let cmd = '';
    try { cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ').trim(); } catch { /* gone */ }
    found.push({ pid, tag: byTag ? tag : null, cmd: cmd || '(no command line)', pgid: Number(rest[2]), start: startOf(rest) });
  }
  return found;
}

const tagged = (match, exclude) => leftBehind(match, null, exclude);

function killAll(list) {
  for (const p of list) {
    // A group leader takes its whole group; never our own.
    if (p.pgid === p.pid && p.pid !== process.pid) { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } }
    try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

const describe = (list) => list.map((p) => 'pid ' + p.pid + ': ' + p.cmd).join('\n  ');

/** Waits (up to `graceMs`) for children that were just told to stop, then kills what is left and returns it, once all
 *  of it is dead or KILL_CONFIRM_MS has passed. `sid` also counts every live process in that session; the caller's own pid is never counted. */
function reapSurvivors(match, graceMs, sid = null) {
  const until = Date.now() + graceMs;
  let left = leftBehind(match, sid);
  while (left.length && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    left = leftBehind(match, sid);
  }
  return left.length ? killUntilDead(left, match, sid) : left;
}

/** SIGKILL returns before the process is dead, so every signalled pid is followed to its death by its own stat: a dying
 *  process loses its environ, and drops out of the scan, while it is still running. */
function killUntilDead(left, match, sid) {
  const signalled = new Map(left.map((p) => [p.pid, p]));
  const giveUp = Date.now() + KILL_CONFIRM_MS;
  const alive = (p) => { const fields = liveStat(p.pid); return fields !== null && startOf(fields) === p.start; };
  untilSync(() => {
    for (const p of leftBehind(match, sid)) {
      // The first sighting is kept: a later one of a dying process has no command line.
      if (signalled.get(p.pid)?.start !== p.start) signalled.set(p.pid, p);
    }
    const running = [...signalled.values()].filter(alive);
    killAll(running);
    return !running.length || Date.now() >= giveUp;
  });
  return [...signalled.values()];
}

module.exports = { TAG_VAR, tagged, leftBehind, killAll, describe, reapSurvivors };
