'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { oneRunPerTurn } = loadTs('src/main/poolPassScheduler.ts');
const turn = () => new Promise((resolve) => setImmediate(resolve));

test('a run that always schedules the next one still lets the event loop turn', async () => {
  const CAP = 1000;
  let runs = 0;
  let turned = false;
  const request = oneRunPerTurn(() => { if (++runs < CAP && !turned) request(); }, assert.fail);
  request();
  await turn();
  turned = true;
  assert.ok(runs < CAP, 'the runs starved the event loop');
});

test('calls before the run share it, and a failed run does not block the next', async () => {
  const failures = [];
  let runs = 0;
  const request = oneRunPerTurn(() => { runs++; throw new Error('run ' + runs); }, (e) => failures.push(e.message));
  request();
  request();
  await turn();
  assert.equal(runs, 1);
  request();
  await turn();
  assert.deepEqual(failures, ['run 1', 'run 2']);
});
