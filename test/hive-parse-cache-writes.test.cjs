'use strict';

/** parseCache entries must be dropped by writeJson/atomicWriteJson even when the rewrite keeps mtime, size and inode. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-parse-cache-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const file = path.join(home, 'cached.json');
  return { hive, file };
}

/** Rewrite with same-length content, then restore the old mtime so the stat key is unchanged. */
function pin(file, mtime, rewrite) {
  rewrite();
  fs.utimesSync(file, mtime, mtime);
}

for (const method of ['writeJson', 'atomicWriteJson']) {
  test(method + ' invalidates a cached read whose stat key would not change', (t) => {
    const { hive, file } = setup(t);
    fs.writeFileSync(file, JSON.stringify({ v: 1 }, null, 2));
    const mtime = new Date(Date.now() - 60_000);
    fs.utimesSync(file, mtime, mtime);
    assert.deepEqual(hive.readJsonCached(file, null), { v: 1 });
    pin(file, mtime, () => hive[method](file, { v: 2 }));
    assert.deepEqual(hive.readJsonCached(file, null), { v: 2 });
  });
}

test('a raw write with an unchanged stat key is served stale (why tasks.json writes must use the helpers)', (t) => {
  const { hive, file } = setup(t);
  fs.writeFileSync(file, '{"v":1}');
  const mtime = new Date(Date.now() - 60_000);
  fs.utimesSync(file, mtime, mtime);
  hive.readJsonCached(file, null);
  pin(file, mtime, () => fs.writeFileSync(file, '{"v":2}'));
  assert.deepEqual(hive.readJsonCached(file, null), { v: 1 });
});
