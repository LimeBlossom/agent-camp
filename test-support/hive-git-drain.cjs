'use strict';
// A real HiveManager commits on a timer with an async git, which can still be writing into .git while a test's teardown
// removes the folder (ENOTEMPTY). rmSync cannot await it, so this ends the hive git under the folder first: its work is
// being deleted anyway. Kill, not wait: a child blocked on an unread pipe would never exit while this thread is blocked.
// Only the hive's git is touched (its own commit identity). Loaded by load-ts, so every test hive is covered.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { untilSync } = require('./wait.cjs');

const live = new Map(); // ChildProcess -> the repo folder it runs in

const spawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function trackedSpawn(options) {
  const result = spawn.apply(this, arguments);
  if (this.pid && options.cwd && options.args?.includes('user.name=Hive')) {
    live.set(this, path.resolve(String(options.cwd)));
    this.once('exit', () => live.delete(this));
  }
  return result;
};

// Gone or a zombie. Without /proc (not Linux) the signal is all there is.
const ended = (pid) => {
  try { return /^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};
const signal = (pid, name) => { try { process.kill(pid, name); } catch { /* already gone */ } };

// Stopped before its children are listed, so it cannot start another in between.
function killTree(pid) {
  signal(pid, 'SIGSTOP');
  let children = [];
  try { children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean).map(Number); } catch { /* no /proc */ }
  for (const child of children) killTree(child);
  signal(pid, 'SIGKILL');
  untilSync(() => ended(pid));
}

const rmSync = fs.rmSync;
fs.rmSync = function drainedRmSync(target) {
  const removed = path.resolve(String(target));
  for (const [child, cwd] of live) {
    if (cwd !== removed && !cwd.startsWith(removed + path.sep)) continue;
    killTree(child.pid);
    live.delete(child);
  }
  return rmSync.apply(this, arguments);
};
