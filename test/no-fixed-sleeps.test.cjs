'use strict';

// A test that sleeps a fixed time and then asserts passes on an idle machine and goes red under gate load; every open
// "Deflake" card traces to one. Poll with until() from test-support/wait.cjs instead. The allowlist only ratchets down.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { countFixedSleeps, scan, WAIT_HELPER } = require('../test-support/fixed-sleep.cjs');

const ALLOWLIST = path.join(__dirname, '..', 'test-support', 'fixed-sleep-allowlist.json');
const SELF = 'test/no-fixed-sleeps.test.cjs';
const allowed = JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8'));

test('no test or fixture file adds a fixed sleep beyond its allowlisted count', () => {
  const found = scan();
  delete found[SELF];
  const grown = Object.entries(found).filter(([f, n]) => n > (allowed[f] ?? 0)).map(([f, n]) => `${f}: ${n} fixed sleeps, allowed ${allowed[f] ?? 0}`);
  assert.deepEqual(grown, [], `wait on the state you assert with until() from ${WAIT_HELPER}, never on a timer`);
});

test('the allowlist shrinks as sleeps are removed, so it cannot go stale', () => {
  const found = scan();
  const stale = Object.entries(allowed).filter(([f, n]) => (found[f] ?? 0) < n).map(([f]) => `${f}: now ${found[f] ?? 0}`);
  assert.deepEqual(stale, [], 'lower these entries in test-support/fixed-sleep-allowlist.json (drop a file at 0)');
});

test('the detector counts the fixed waits the deflake cards removed', () => {
  for (const line of [
    'await sleep(300);',
    'await new Promise((r) => setTimeout(r, 1500));',
    'await new Promise(resolve => { setTimeout(resolve, 500); });',
    'await Promise.race([started, sleep(400)]);',
    "const { setTimeout } = require('node:timers/promises'); await setTimeout(200);",
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    'Atomics.wait(view, 0, 0, 250);',
    'await delay(WATCH_SETTLE_MS);',
    '(python3 -m http.server 8765 >/dev/null 2>&1 &); sleep 1; chrome',
    'server & sleep 0.5 && curl "$url"'
  ]) assert.ok(countFixedSleeps(line) > 0, line);
});

test('the detector counts a literal-delay abort timer', () => {
  for (const line of ['setTimeout(() => ac.abort(), 500);', 'setTimeout(() => { this.ac.abort(); }, 1_000);']) assert.equal(countFixedSleeps(line), 1, line);
});

test('the detector leaves condition waits, child-process source and comments alone', () => {
  for (const line of [
    'await until(() => fs.existsSync(done));',
    'await waitFor(() => hive.idle());',
    "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);",
    'const run = sleeper(t);',
    "const timer = setTimeout(() => reject(new Error('timed out')), 5000);",
    '// await sleep(300);',
    'make && sleep 1',
    'echo ready >&2; sleep 1',
    'function sleep(ms) {'
  ]) assert.equal(countFixedSleeps(line), 0, line);
});

test('until() resolves on the condition, sync or async', async () => {
  const { until } = require('../test-support/wait.cjs');
  let n = 0;
  await until(() => ++n >= 3);
  assert.equal(n, 3);
  await until(async () => true);
});
