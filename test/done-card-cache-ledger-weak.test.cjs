'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v8 = require('node:v8');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');
const { resolveDoneCardCached } = loadTs('src/main/doneCard.ts');

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

test('a done message kept after its pass does not keep that pass\'s ledger alive', async () => {
  const msg = { from: 'worker', act: 'done', subject: 'c-1 done', body: '' };
  const wake = [];
  let collected = false;
  const registry = new FinalizationRegistry(() => { collected = true; });
  (() => {
    const ledger = [{ id: 'c-1', status: 'doing', assignee: 'worker' }];
    registry.register(ledger, 'ledger');
    const first = resolveDoneCardCached('worker', msg, ledger, wake);
    assert.equal(resolveDoneCardCached('worker', msg, ledger, wake), first, 'the same ledger array is answered from the cache');
  })();
  for (let i = 0; i < 20 && !collected; i++) { gc(); await new Promise((r) => setTimeout(r, 10)); }
  assert.equal(collected, true);
  assert.equal(msg.act, 'done');
});
