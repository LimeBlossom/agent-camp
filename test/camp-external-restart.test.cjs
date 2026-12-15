'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TOKEN = 'a'.repeat(32);

test('a forced restart preserves the live agent as dormant via the hive lifecycle', async t => {
  const { recoverExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-restart-hive-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushCommits(); rmTree(home); });
  await hive.ensureAgent({ id: 'live', name: 'Live worker', cwd: home });
  await hive.ensureAgent({ id: 'retired', name: 'Retired worker', cwd: home });
  hive.setArchived('retired', true, { caller: 'card-close', reason: 'test fixture' });
  const request = path.join(home, 'camp-external-restart.json');
  fs.writeFileSync(request, JSON.stringify({ pid: process.pid - 1, token: TOKEN }));

  const recovered = recoverExternalRestart(request, process.pid, hive.registry().agents,
    ids => hive.setDormancy({ dormant: ids, archived: [] }, { caller: 'beat:dormancy-plan', reason: 'test fixture' }), TOKEN);

  assert.deepEqual(recovered, ['live']);
  assert.equal(hive.registry().agents.live.dormant, true);
  assert.equal(hive.registry().agents.live.archived, false);
  assert.equal(hive.registry().agents.retired.archived, true);
  assert.equal(fs.existsSync(request), false);
});

test('a request is consumed only by the launch holding its token', async t => {
  const { recoverExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-restart-token-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushCommits(); rmTree(home); });
  await hive.ensureAgent({ id: 'live', name: 'Live worker', cwd: home });
  const request = path.join(home, 'camp-external-restart.json');
  const parked = [];
  const attempt = (pid, token) => recoverExternalRestart(request, pid, hive.registry().agents, ids => parked.push(...ids), token);

  fs.writeFileSync(request, JSON.stringify({ pid: process.pid, token: TOKEN }));
  assert.deepEqual(attempt(process.pid, 'c'.repeat(32)), [], 'same pid, other token');
  assert.deepEqual(attempt(process.pid + 1, undefined), [], 'ordinary launch with no token');
  assert.deepEqual(parked, []);
  assert.equal(fs.existsSync(request), true);
  assert.equal(hive.registry().agents.live.dormant ?? false, false);
});

test('the old main receives a headless request published by atomic rename', async t => {
  const { watchExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-restart-watch-'));
  const request = path.join(home, 'camp-external-restart.json');
  let quit;
  const received = new Promise(resolve => { quit = resolve; });
  const watcher = watchExternalRestart(request, process.pid, quit);
  t.after(() => { watcher.close(); rmTree(home); });
  const temp = path.join(home, 'temp');
  fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, token: TOKEN }));
  fs.renameSync(temp, request);
  const watchdog = setTimeout(() => quit('missed request'), 1000);
  try { assert.deepEqual(await received, { pid: process.pid, token: TOKEN }); }
  finally { clearTimeout(watchdog); }
});

test('a headless request holds the lanes and waits for the batch gate before it quits', async () => {
  const { drainForExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const steps = [];
  let finishGate;
  const gate = new Promise(resolve => { finishGate = resolve; });
  const done = drainForExternalRestart({
    token: TOKEN, capMs: 1500,
    hold: () => steps.push('hold'),
    drain: () => { steps.push('drain'); return gate; },
    log: row => steps.push(row),
    quit: () => steps.push('quit')
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steps, ['hold', { kind: 'external-restart-drain', token: TOKEN, capMs: 1500 }, 'drain']);
  finishGate({ capped: false });
  await done;
  assert.deepEqual(steps.slice(3), [{ kind: 'external-restart-drained', token: TOKEN, capped: false }, 'quit']);
});

test('a headless request still quits when the drain throws', async () => {
  const { drainForExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const steps = [];
  await assert.rejects(drainForExternalRestart({
    token: TOKEN, capMs: 1500, hold: () => {}, log: () => {},
    drain: () => Promise.reject(new Error('gate state unreadable')),
    quit: () => steps.push('quit')
  }), /gate state unreadable/);
  assert.deepEqual(steps, ['quit']);
});

test('external command exercises isolated process groups, start proof and failure diagnostics', () => {
  const result = spawnSync('python3', ['-B', 'test-support/camp-external-restart.py'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30_000
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /Ran 10 tests/);
});
