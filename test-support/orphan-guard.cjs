'use strict';
// Finds the processes a test file left running. Every test file's process is tagged (CAMP_TEST_RUN=<run>/<file>#<id>) by the
// tmp-cleanup preload, and a child inherits its parent's environment, so a process that detached, reparented to init or
// changed its process group still carries the tag. /proc/<pid>/environ is how it is read back.
// A process started with a scrubbed environment carries no tag, so the run's session id (the pid of the detached child
// the runner spawned, inherited by every descendant that did not call setsid) finds those too.

const fs = require('node:fs');

const TAG_VAR = 'CAMP_TEST_RUN';
const PREFIX = TAG_VAR + '=';

function tagOf(pid) {
  let raw;
  try { raw = fs.readFileSync('/proc/' + pid + '/environ', 'latin1'); } catch { return null; }
  for (const entry of raw.split('\0')) if (entry.startsWith(PREFIX)) return entry.slice(PREFIX.length);
  return null;
}

/** Live (non-zombie) processes whose tag satisfies `match` or whose session id is `sid`, other than `exclude` pids.
 *  `tag` is null for one found only by its session (its environment was scrubbed). */
function leftBehind(match, sid, exclude = [process.pid]) {
  let pids;
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch { return []; }
  const found = [];
  for (const pid of pids) {
    if (exclude.includes(pid)) continue;
    let stat;
    try { stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch { continue; }
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (rest[0] === 'Z' || rest[0] === 'X') continue;
    const tag = tagOf(pid);
    const byTag = tag !== null && match(tag);
    if (!byTag && !(sid != null && Number(rest[3]) === sid)) continue;
    let cmd = '';
    try { cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ').trim(); } catch { /* gone */ }
    found.push({ pid, tag: byTag ? tag : null, cmd: cmd || '(no command line)', pgid: Number(rest[2]) });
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

/** Waits (up to `graceMs`) for children that were just told to stop, then kills what is left and returns it.
 *  `sid` also counts every live process in that session; the caller's own pid is never counted. */
function reapSurvivors(match, graceMs, sid = null) {
  const until = Date.now() + graceMs;
  let left = leftBehind(match, sid);
  while (left.length && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    left = leftBehind(match, sid);
  }
  if (left.length) killAll(left);
  return left;
}

module.exports = { TAG_VAR, tagged, leftBehind, killAll, describe, reapSurvivors };
