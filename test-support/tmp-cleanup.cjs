'use strict';
// Preload for every test process (node --require): any directory a test makes with fs.mkdtemp under the temp
// root is removed when the process exits, so a test that forgets its own teardown cannot leave it behind.
// The suite runners point TMPDIR at a per-run folder and fail the run if anything is still in it afterwards.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = new Set();
const LEDGER = process.env.CAMP_SUITE_TMP_LEDGER;
const roots = () => [os.tmpdir(), '/tmp'].map((r) => path.resolve(r));
const track = (dir) => {
  const abs = path.resolve(dir);
  if (roots().some((r) => abs === r || abs.startsWith(r + path.sep))) {
    made.add(abs);
    // A SIGKILLed process cannot run the exit handler below, so the run's owner removes what is recorded here.
    if (LEDGER) { try { fs.appendFileSync(LEDGER, abs + '\n'); } catch { /* the leak check still reports it */ } }
  }
  return dir;
};

const { mkdtempSync, mkdtemp } = fs;
fs.mkdtempSync = function (...args) { return track(mkdtempSync.apply(this, args)); };
fs.mkdtemp = function (...args) {
  const cb = args[args.length - 1];
  if (typeof cb !== 'function') return mkdtemp.apply(this, args);
  return mkdtemp.apply(this, [...args.slice(0, -1), (err, dir) => { if (!err) track(dir); cb(err, dir); }]);
};
const promisesMkdtemp = fs.promises.mkdtemp;
fs.promises.mkdtemp = async function (...args) { return track(await promisesMkdtemp.apply(this, args)); };

process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch { /* the run's leak check reports what is left */ }
  }
});
