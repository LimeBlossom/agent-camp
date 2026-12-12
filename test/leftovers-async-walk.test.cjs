'use strict';

// The leftover scan walks the scratch root from the hourly standup on Camp's main process; a sync walk froze Camp for 201 s.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { findProjects } = loadTs('src/main/leftovers.ts');

test('findProjects returns a promise and lets timers run while it walks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(root, `d${i}`, 'a', 'b'), { recursive: true });
  fs.mkdirSync(path.join(root, 'd3', 'a', 'repo', '.git'), { recursive: true });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 0);
  const pending = findProjects([{ path: root, depth: 4 }]);
  assert.ok(pending instanceof Promise);
  const found = await pending;
  clearInterval(timer);
  assert.deepEqual(found.repos, [path.join(root, 'd3', 'a', 'repo')]);
  assert.ok(ticks > 0, 'the walk never yielded to the event loop');
});
