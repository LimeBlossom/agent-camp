'use strict';

// Card task-20261214110146-867: ensureHive and routeOnce on a memory HiveStore with a fake home, no real dirs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const HOME = '/nonexistent-fake-home-867';
const ROOT = HOME + '/hive';

function hive(store) {
  const h = new HiveManager(() => HOME);
  h.setStore(store);
  h.setFfMergeDeps({ repos: {}, git: fakeGitRunner() });
  return h;
}

test('ensureHive builds the skeleton in the memory store and touches no disk', () => {
  const store = memoryHiveStore();
  const h = hive(store);
  h.ensureHive();
  for (const f of ['registry.json', 'tasks.json', 'board.md', 'log.jsonl', 'PROTOCOL.md', '.gitignore']) {
    assert.ok(store.files.has(`${ROOT}/${f}`), f);
  }
  assert.equal(fs.existsSync(HOME), false);
});

test('ensureAgent makes the agent dirs and files in the store', async () => {
  const store = memoryHiveStore();
  const h = hive(store);
  h.ensureHive();
  const meta = { id: 'a1', name: 'A1', cwd: ROOT, provider: 'claude', isGod: false };
  try { await h.ensureAgent(meta); } catch (e) { assert.fail(String(e && e.stack)); }
  assert.ok(store.files.has(`${ROOT}/agents/a1/identity.md`));
  assert.ok(store.files.has(`${ROOT}/agents/a1/memory.md`));
  assert.equal(fs.existsSync(HOME), false);
});

test('routeOnce drains a done from a fake outbox without touching disk', () => {
  const store = memoryHiveStore();
  const h = hive(store);
  h.ensureHive();
  const out = `${ROOT}/agents/w1/outbox`;
  store.mkdirp(`${out}/.sent`);
  store.mkdirp(`${ROOT}/agents/w1/inbox/.done`);
  store.mkdirp(`${ROOT}/agents/boss/inbox/.done`);
  store.writeText(`${out}/m1.json`, JSON.stringify({ id: 'm1', to: 'boss', act: 'inform', subject: 's', body: 'b' }));
  h.routeOnce();
  assert.equal(store.files.has(`${out}/m1.json`), false, 'the outbox file left');
  assert.equal(fs.existsSync(HOME), false);
});
