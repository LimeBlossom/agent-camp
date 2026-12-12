'use strict';

/** Card 2274: the deferred push-failure ASK ME has no timer, is flushed after the close patch, and survives a quit. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { DeferredAskQueue } = loadTs('src/main/deferredAsks.ts');
const hive = fs.readFileSync('src/main/hive.ts', 'utf8');

function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-deferred-ask-'));
  t.after(() => rmTree(d));
  return d;
}

test('a pending ask survives a quit and drains once in the next run', (t) => {
  const file = path.join(dir(t), 'deferred-asks.json');
  new DeferredAskQueue(() => file).push('Push failed on master', 'card-1');
  const next = new DeferredAskQueue(() => file);
  assert.deepEqual(next.drain(), [['Push failed on master', 'card-1']]);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(next.drain(), []);
});

test('drain keeps order and does not duplicate an ask already in memory', (t) => {
  const file = path.join(dir(t), 'deferred-asks.json');
  const q = new DeferredAskQueue(() => file);
  q.push('a', 'c1');
  q.push('b', undefined);
  assert.deepEqual(q.drain(), [['a', 'c1'], ['b', undefined]]);
});

test('no root means memory only, never a throw', () => {
  const q = new DeferredAskQueue(() => null);
  q.push('a', 'c1');
  assert.deepEqual(q.drain(), [['a', 'c1']]);
});

test('no timer flushes the ask; the close route flushes after its last card write', () => {
  assert.doesNotMatch(hive, /CLOSE_ASK_FLUSH_MS/);
  assert.doesNotMatch(hive, /setTimeout\(\(\) => this\.flushDeferredAsks/);
  assert.match(hive, /!\(closing && this\.closeRouteOpen\)\) this\.flushDeferredAsks\(\)/);
  assert.match(hive, /queueCloseSuite\(suite, 0\);\s*\}\s*\/\/ Every card write of this close is done[\s\S]{0,120}this\.flushDeferredAsks\(\)/);
  assert.match(hive, /startRouter[\s\S]{0,400}this\.flushDeferredAsks\(\)/);
});
