'use strict';

// A test that starts a long-lived child (a hung test file, a lock holder) hands it this source, so the child
// exits when the test process that started it is gone. A test process killed outright (a suite timeout, SIGKILL)
// never reaches t.after, and a child without this watch lives on with ppid 1 for days.

/** JavaScript source that keeps its process alive and exits it once `ownerPid` is gone. */
function ownerWatchSource(ownerPid = process.pid) {
  return `setInterval(() => { try { process.kill(${Number(ownerPid)}, 0); } catch { process.exit(0); } }, 500);`;
}

/** Shell source that sleeps until `ownerPid` is gone. */
function ownerWaitShell(ownerPid = process.pid) {
  return `while kill -0 ${Number(ownerPid)} 2>/dev/null; do sleep 1; done`;
}

module.exports = { ownerWatchSource, ownerWaitShell };
