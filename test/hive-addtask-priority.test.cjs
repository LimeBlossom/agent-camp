const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainIpc.ts'), 'utf8');
const start = src.indexOf("ipcMain.handle('hive:addTask'");
const body = src.slice(start, src.indexOf("ipcMain.handle('hive:patchTask'"));

function run(task) {
  const calls = [];
  const hive = { enabled: () => true, addTask: (t) => { calls.push(t); return true; } };
  const js = body
    .replace("ipcMain.handle('hive:addTask', (_evt, task: unknown) =>", 'const h = (_evt, task) =>')
    .replace(/\}\);\s*$/, '};')
    .replace(/: unknown/g, '').replace(/ as \{[^}]*\}/g, '').replace(/ as HiveTask/g, '');
  const TASK_PRIORITIES = ['next', 'high', 'medium', 'low'];
  const isTaskPriority = (p) => typeof p === 'string' && TASK_PRIORITIES.includes(p);
  const res = new Function('hive', 'TASK_PRIORITIES', 'isTaskPriority', js + '; return h(null, arguments[3]);')(hive, TASK_PRIORITIES, isTaskPriority, task);
  return { res, calls };
}

test('addTask IPC refuses an unrecognized priority word', () => {
  const { res, calls } = run({ id: 'x', priority: 'urgent' });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /priority must be one of/);
  assert.strictEqual(calls.length, 0);
});

test('addTask IPC accepts a known or omitted priority', () => {
  assert.strictEqual(run({ id: 'x', priority: 'high' }).res.ok, true);
  assert.strictEqual(run({ id: 'x' }).res.ok, true);
});
