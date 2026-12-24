'use strict';

// The long-lived children the orphan probe (test/test-process-orphans.test.cjs) kills its way through, built from the
// same sources approved-merge-d and suite-lock-real use. Run as a script, this is a "parked fixture": it stands where
// a test process would, starts one kind of child, prints "ready" once they are all up, and then only waits to be killed.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ownerWatchSource, ownerWaitShell } = require('./owner-watch.cjs');

/** The largest delay Node's timers take. A parked fixture's timers must never fire: it ends by being killed. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A test file that hangs, with a grandchild that does too. `token` goes into the grandchild's argv. */
function hungTestSource(pidFile, { token = '', grandchild = true } = {}) {
  const start = grandchild
    ? `const c = spawn(process.execPath, ['-e', ${JSON.stringify(ownerWatchSource())}, ${JSON.stringify(token)}], { stdio: 'ignore' });`
    : 'const c = { pid: 0 };';
  return `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const test = require('node:test');
test('hangs', async () => {
  ${start}
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  await new Promise(() => {});
});
${ownerWatchSource()}
`;
}

/** A script that takes the suite lock, prints "held" and holds it until its owner is gone. */
function holderSource({ waitMs } = {}) {
  const wait = waitMs === undefined ? '' : `, waitMs: ${Number(waitMs)}`;
  return `
const loadTs = require(${JSON.stringify(path.join(__dirname, 'load-ts.cjs'))});
const { acquireSuiteLock } = loadTs('src/main/suiteLock.ts');
acquireSuiteLock({ env: process.env${wait} }).then((lock) => { console.log(lock.held ? 'held' : 'not held'); ${ownerWatchSource()} });
`;
}

/** flock(1) arguments for a plain holder of `file` that prints "held" and lasts as long as its owner. */
function flockHolderArgs(file) {
  return ['-x', file, 'sh', '-c', `echo held; ${ownerWaitShell()}`];
}

const ready = () => process.stdout.write('ready\n');
const onHeld = (child) => child.stdout.once('data', ready);

const KINDS = {
  approved(dir, { omit }) {
    const loadTs = require('./load-ts.cjs');
    const { runApprovedTests } = loadTs('src/main/approvedMerge.ts');
    const file = path.join(dir, 'test', 'hang.test.cjs');
    const pidFile = path.join(dir, 'grandchild.pid');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, hungTestSource(pidFile, { token: dir, grandchild: omit !== 'grandchild' }));
    // A directory event, not a poll: this process must arm no timer of its own.
    const watcher = fs.watch(dir, () => { if (fs.existsSync(pidFile)) { watcher.close(); ready(); } });
    runApprovedTests(dir, [file], { node: process.execPath, timeoutMs: MAX_TIMER_MS });
  },
  holder(dir) {
    const script = path.join(dir, 'hold.cjs');
    fs.writeFileSync(script, holderSource({ waitMs: MAX_TIMER_MS }));
    onHeld(spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] }));
  },
  flock(dir) {
    const file = path.join(dir, 'suite.lock');
    fs.writeFileSync(file, '');
    onHeld(spawn('flock', flockHolderArgs(file), { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  },
  // Exits at once and leaves a child behind outside its tree, for the probe's own cleanup to find.
  stray(dir, { ownerPid }) {
    spawn(process.execPath, ['-e', ownerWatchSource(ownerPid), dir], { detached: true, stdio: 'ignore' }).unref();
    process.exitCode = 1;
  }
};

if (require.main === module) {
  const [kind, dir, ownerPid, omit] = process.argv.slice(2);
  KINDS[kind](dir, { ownerPid: Number(ownerPid), omit });
  // The probe's own death ends the fixture: nothing else would if the probe were killed outright.
  if (kind !== 'stray') new Function(ownerWatchSource(Number(ownerPid)))();
}

module.exports = { MAX_TIMER_MS, FIXTURE: __filename, hungTestSource, holderSource, flockHolderArgs };
