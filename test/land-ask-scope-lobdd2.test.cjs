'use strict';

/** Push-failure ASK ME keeps its repo and target scope through the child-evaluated and deferred routes, so a later push clears its dedupe. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { DeferredAskQueue } = loadTs('src/main/deferredAsks.ts');

test('a queued ask keeps its scope across a quit', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ask-scope-'));
  t.after(() => rmTree(d));
  const file = path.join(d, 'deferred-asks.json');
  const scope = { repo: '/r', target: 'main' };
  const first = new DeferredAskQueue(() => file);
  first.push('q', 'c1', scope);
  first.push('q2', undefined);
  const drained = [];
  new DeferredAskQueue(() => file).flush((...a) => { drained.push(a); });
  assert.deepEqual(drained, [['q', 'c1', scope], ['q2', undefined]]);
});
