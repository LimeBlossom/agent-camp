'use strict';

/** Card 2274: the deferred push-failure ASK ME survives a quit and leaves disk only once it is filed.
 *  The routes themselves are driven in test/approved-merge.test.cjs ("files one push-failure ASK ME"). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { DeferredAskQueue } = loadTs('src/main/deferredAsks.ts');

function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-deferred-ask-'));
  t.after(() => rmTree(d));
  return d;
}

function collect(q) {
  const out = [];
  q.flush((question, cardId) => out.push([question, cardId]));
  return out;
}

test('a pending ask survives a quit and is filed once in the next run', (t) => {
  const file = path.join(dir(t), 'deferred-asks.json');
  new DeferredAskQueue(() => file).push('Push failed on master', 'card-1');
  const next = new DeferredAskQueue(() => file);
  assert.deepEqual(collect(next), [['Push failed on master', 'card-1']]);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(collect(next), []);
});

test('flush keeps order, and a repeated push of the same ask is queued once', (t) => {
  const file = path.join(dir(t), 'deferred-asks.json');
  const q = new DeferredAskQueue(() => file);
  q.push('a', 'c1');
  q.push('a', 'c1');
  q.push('b', undefined);
  assert.deepEqual(collect(q), [['a', 'c1'], ['b', undefined]]);
});

test('an ask whose delivery throws stays on disk for the next flush', (t) => {
  const file = path.join(dir(t), 'deferred-asks.json');
  const q = new DeferredAskQueue(() => file);
  q.push('a', 'c1');
  const errors = q.flush(() => { throw new Error('ledger write failed'); });
  assert.deepEqual(errors.map((e) => e.message), ['ledger write failed']);
  assert.deepEqual(collect(new DeferredAskQueue(() => file)), [['a', 'c1']]);
});

test('a throwing ask for one card does not hold back the ask for another', (t) => {
  const file = path.join(dir(t), 'deferred-asks.json');
  const q = new DeferredAskQueue(() => file);
  q.push('a', 'cardA');
  q.push('b', 'cardB');
  const filed = [];
  const deliver = (question, cardId) => { if (cardId === 'cardA') throw new Error('patch failed'); filed.push([question, cardId]); };
  assert.equal(q.flush(deliver).length, 1);
  assert.deepEqual(filed, [['b', 'cardB']]);
  assert.equal(q.flush(deliver).length, 1);
  assert.deepEqual(filed, [['b', 'cardB']], 'B is filed once');
  assert.deepEqual(collect(new DeferredAskQueue(() => file)), [['a', 'cardA']], 'A stays on disk for retry');
});

test('no root means memory only, never a throw', () => {
  const q = new DeferredAskQueue(() => null);
  q.push('a', 'c1');
  assert.deepEqual(collect(q), [['a', 'c1']]);
});
