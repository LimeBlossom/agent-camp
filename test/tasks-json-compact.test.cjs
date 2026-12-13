'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

test('tasks.json is written compact and parses back', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-compact-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const card = (id) => ({ id, title: 'Card ' + id, assignee: 'w1', status: 'todo', dependsOn: [], createdAt: '2026-11-06T00:00:00Z' });
  for (const cards of [[card('a')], [card('a'), card('b')]]) {
    hive.writeTasks(cards);
    const text = fs.readFileSync(path.join(home, 'hive', 'tasks.json'), 'utf8');
    assert.ok(!text.includes('\n'), 'no newlines');
    assert.ok(!text.includes('  '), 'no indentation');
    assert.equal(text, JSON.stringify(JSON.parse(text)));
    const ids = JSON.parse(text).tasks.map((c) => c.id);
    assert.deepEqual(ids, cards.map((c) => c.id));
  }
});
