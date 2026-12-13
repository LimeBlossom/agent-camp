'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { createTasksFeed } = loadTs('src/shared/tasksFeed.ts');
const { callbackLabel, callerStack } = loadTs('src/main/stallProbe.ts');

async function freshHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-idle-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'claude', cwd: home });
  return { home, hive };
}

function countReads(t, suffix) {
  const orig = fs.readFileSync;
  let n = 0;
  fs.readFileSync = function (p, ...rest) { if (String(p).endsWith(suffix)) n++; return orig.call(this, p, ...rest); };
  t.after(() => { fs.readFileSync = orig; });
  return () => n;
}

test('tasks() re-reads tasks.json only when its mtime or size changed', async (t) => {
  const { home, hive } = await freshHive(t);
  const file = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1', status: 'todo' }] }));
  const reads = countReads(t, 'tasks.json');
  for (let i = 0; i < 5; i++) assert.equal(hive.tasks().tasks[0].id, 'c1');
  assert.equal(reads(), 1);
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c2', status: 'todo' }, { id: 'c3' }] }));
  assert.equal(hive.tasks().tasks.length, 2);
  assert.equal(reads(), 2);
});

test('a malformed tasks.json is not served from a stale cache', async (t) => {
  const { home, hive } = await freshHive(t);
  const file = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1' }] }));
  assert.equal(hive.tasks().tasks.length, 1);
  fs.writeFileSync(file, '{ not json at all');
  assert.deepEqual(hive.tasks(), { tasks: [] });
});

test('inbox() parses an unchanged message once and hands out independent copies', async (t) => {
  const { home, hive } = await freshHive(t);
  const dir = path.join(home, 'hive', 'agents', 'a1', 'inbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'm1.json'), JSON.stringify({ id: 'm1', from: 'god', to: 'a1', subject: 's', body: 'b' }));
  const reads = countReads(t, 'm1.json');
  const first = hive.inbox('a1');
  first[0].subject = 'mutated';
  for (let i = 0; i < 4; i++) assert.equal(hive.inbox('a1')[0].subject, 's');
  assert.equal(reads(), 1, 'expiry scan and listing share one parse');
});

test('a timer label names the registration site, not the probe wrapper', () => {
  function wrapper(fn) { return callbackLabel(fn, callerStack(wrapper)); }
  const label = wrapper(() => {});
  assert.match(label, /idle-main-reads\.test\.cjs/);
});

test('tasksSince answers unchanged for the current version and the ledger after a write', async (t) => {
  const { home, hive } = await freshHive(t);
  const file = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1' }] }));
  const first = hive.tasksSince(null);
  assert.equal(first.unchanged, undefined);
  assert.equal(first.ledger.tasks[0].id, 'c1');
  assert.deepEqual(hive.tasksSince(first.version), { version: first.version, unchanged: true });
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1' }, { id: 'c2' }] }));
  const next = hive.tasksSince(first.version);
  assert.equal(next.ledger.tasks.length, 2);
  assert.notEqual(next.version, first.version);
});

test('the cached ledger is frozen so a caller that mutates it fails loudly', async (t) => {
  const { home, hive } = await freshHive(t);
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [{ id: 'c1', status: 'todo' }] }));
  const card = hive.tasks().tasks[0];
  assert.throws(() => { card.status = 'done'; }, TypeError);
  assert.throws(() => { hive.tasks().tasks.push({ id: 'x' }); }, TypeError);
});

test('a poller sends its last version and reuses its ledger on an unchanged reply', async () => {
  const sent = [];
  const ledger = { tasks: [{ id: 'c1' }] };
  const feed = createTasksFeed(async (known) => {
    sent.push(known);
    return known === 'v1' ? { version: 'v1', unchanged: true } : { version: 'v1', ledger };
  });
  const a = await feed();
  const b = await feed();
  const c = await feed();
  assert.deepEqual(sent, [null, 'v1', 'v1']);
  assert.equal(a, ledger);
  assert.equal(b, ledger);
  assert.equal(c, ledger);
});

test('the preload hiveTasks and the main handler both use the versioned channel', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.match(read('src/preload/index.ts'), /hiveTasks: createTasksFeed\(.*'hive:tasksSince'/);
  assert.match(indexSource(), /ipcMain\.handle\('hive:tasksSince'.*hive\.tasksSince/);
});

test('atomic rewrite with identical mtime and size still invalidates tasks() and tasksSince()', async (t) => {
  const { home, hive } = await freshHive(t);
  const file = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c1', status: 'todo' }] }));
  const t0 = new Date(Math.floor(Date.now() / 1000) * 1000);
  fs.utimesSync(file, t0, t0);
  const first = hive.tasksSince(null);
  assert.equal(first.ledger.tasks[0].id, 'c1');

  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ tasks: [{ id: 'c2', status: 'todo' }] }));
  fs.utimesSync(tmp, t0, t0);
  fs.renameSync(tmp, file);

  assert.equal(hive.tasks().tasks[0].id, 'c2', 'tasks() must not serve stale cache after atomic rename in same mtime tick');
  const next = hive.tasksSince(first.version);
  assert.equal(next.unchanged, undefined, 'tasksSince() must not report unchanged after atomic rename in same mtime tick');
  assert.equal(next.ledger.tasks[0].id, 'c2');
});
