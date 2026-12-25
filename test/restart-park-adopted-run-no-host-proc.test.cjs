'use strict';
// The restart-park adopted-run tests must not depend on the host's processes. They once spawned a real stand-in
// for Unity; a /proc scan that missed it recorded the run as interrupted and failed the merge gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const TARGET = path.join(__dirname, 'restart-park-adopted-run-564-broker.test.cjs');
const PRELOAD = path.join(__dirname, '..', 'test-support', 'hide-host-proc.cjs');

/** Runs the target in a child node with the host's /proc hidden. */
function runHidden(t) {
  const record = path.join(makeTempDir(t, 'md-no-host-proc-'), 'record.jsonl');
  fs.writeFileSync(record, '');
  const env = { ...process.env, HIDE_HOST_PROC_RECORD: record };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const run = spawnSync(process.execPath, ['--require', PRELOAD, TARGET], { env, encoding: 'utf8' });
  const rows = fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const of = (...kinds) => rows.filter((r) => kinds.includes(r.kind)).map((r) => r.kind + ' ' + r.detail);
  return { run, of };
}

test('the adopted-run tests pass with host /proc hidden', (t) => {
  const { run, of } = runHidden(t);
  assert.equal(run.status, 0, 'result reasons written: ' + JSON.stringify(of('reason')) + '\n' + run.stdout + run.stderr);
});

test('the adopted-run tests never reach host /proc or real kill', (t) => {
  assert.deepEqual(runHidden(t).of('proc', 'kill'), []);
});
