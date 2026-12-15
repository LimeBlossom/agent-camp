'use strict';

// floor must label cards by derived column, not call every card with a wait "blocked".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { floorSummary } = loadTs('src/main/campTools.ts');

function floor(tasks, t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-floor-col-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  return floorSummary({ hiveRoot: root }).summary;
}
const line = (s, id) => s.split('\n').find((l) => l.includes('[' + id + ']'));

test('a doing card with no waits is doing; a dependsOn card names its wait', (t) => {
  const s = floor([
    { id: 'dep', title: 'D', status: 'todo', assignee: 'a1' },
    { id: 'works', title: 'W', status: 'doing', assignee: 'a1' },
    { id: 'waits', title: 'X', status: 'todo', assignee: 'a1', dependsOn: ['dep'] }
  ], t);
  assert.match(line(s, 'works'), /\] doing /);
  assert.match(line(s, 'waits'), /blocked on `dep`/);
});

test('a big board is summarised by column and lists only doing and blocked cards', (t) => {
  const tasks = [{ id: 'dep', title: 'D', status: 'todo' }, { id: 'live', title: 'L', status: 'doing' }, { id: 'stuck', title: 'S', status: 'todo', dependsOn: ['dep'] }];
  for (let i = 0; i < 100; i++) tasks.push({ id: 'todo-' + i, title: 'T', status: 'todo' });
  const s = floor(tasks, t);
  assert.match(s, /By column: .*1 doing/);
  assert.ok(line(s, 'live') && line(s, 'stuck'));
  assert.equal(line(s, 'todo-5'), undefined);
  assert.ok(s.length < 2000);
});
