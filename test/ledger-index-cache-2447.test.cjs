'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ledger-index-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userDataDir } } };
test.after(() => rmTree(userDataDir));

const { getUnmetDependencies, ledgerIndexStats } = loadTs('src/shared/taskDeps.ts');
const { computeWaitingOn, isCardBlocked } = loadTs('src/shared/waitingOn.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { writeConfig, readConfig } = loadTs('src/main/config.ts');

// The pre-cache answer: a fresh id map per call.
function uncachedUnmet(task, all) {
  if (!task || !Array.isArray(task.dependsOn)) return [];
  const m = new Map();
  for (const t of all) if (t && typeof t.id === 'string') m.set(t.id, t);
  return task.dependsOn.filter((d) => !m.get(d) || m.get(d).status !== 'done');
}

function fixture() {
  const cards = [
    { id: 'a', status: 'done' },
    { id: 'b', status: 'todo' },
    { id: 'c', status: 'doing', dependsOn: ['a'] },
    { id: 'd', status: 'todo', dependsOn: ['a', 'b'] },
    { id: 'e', status: 'todo', dependsOn: ['ghost', 'a'] },
    { id: 'f', status: 'todo', humanQA: [{ q: 'ok?', askedAt: 'x' }] },
    { id: 'g', status: 'todo', backloggedAt: '2026-12-08T00:00:00Z' },
    { id: 'h', status: 'done', dependsOn: ['b'] },
  ];
  for (let i = 0; i < 300; i++) cards.push({ id: 'old' + i, status: 'done' });
  return cards;
}

test('cached unmet dependencies match the uncached answer for every card', () => {
  const cards = fixture();
  for (const c of cards) assert.deepEqual(getUnmetDependencies(c, cards), uncachedUnmet(c, cards), c.id);
  assert.deepEqual(getUnmetDependencies(cards[3], cards), ['b']);
  assert.deepEqual(getUnmetDependencies(cards[4], cards), ['ghost']);
  assert.deepEqual(computeWaitingOn(cards[5], cards).map((w) => w.kind), ['lime']);
  assert.deepEqual(computeWaitingOn(cards[6], cards).map((w) => w.kind), ['backlog']);
  assert.equal(isCardBlocked(cards[2], cards), false);
  assert.equal(isCardBlocked(cards[3], cards), true);
  assert.equal(isCardBlocked(cards[7], cards), false);
});

test('a ledger write (new array, or an in-place change) invalidates', () => {
  const cards = fixture();
  assert.deepEqual(getUnmetDependencies(cards[3], cards), ['b']);
  cards[1].status = 'done'; // live status read
  assert.deepEqual(getUnmetDependencies(cards[3], cards), []);
  const grown = [...cards, { id: 'late', status: 'todo' }, { id: 'z', status: 'todo', dependsOn: ['late'] }];
  assert.deepEqual(getUnmetDependencies(grown[grown.length - 1], grown), ['late']);
  cards.push({ id: 'new', status: 'done' }); // in-place growth
  assert.deepEqual(getUnmetDependencies({ id: 'q', dependsOn: ['new'] }, cards), []);
  const replaced = cards.map((c) => c.id === 'a' ? { ...c, status: 'todo' } : c); // a write replaces the array
  assert.deepEqual(getUnmetDependencies(replaced[2], replaced), ['a']);
});

test('one pool pass builds the id index once, not per card', () => {
  const cards = fixture().map((c) => ({ ...c, project: 'p', assignee: undefined }));
  const before = ledgerIndexStats.builds;
  planPoolClaim(cards, { idleWorkers: ['w1'], busyWorkers: [], workers: ['w1'] });
  for (const c of cards) isCardBlocked(c, cards);
  assert.equal(ledgerIndexStats.builds - before, 1, 'builds: ' + (ledgerIndexStats.builds - before));
});

test('auto-unblock eligibility over a whole ledger builds the id index once', () => {
  const { isAutoUnblockEligible } = loadTs('src/main/autoUnblockDependents.ts');
  const cards = [{ id: 'd', status: 'done' }, ...Array.from({ length: 5 }, (_, i) => ({ id: 'b' + i, status: 'blocked', dependsOn: ['d'] }))];
  const before = ledgerIndexStats.builds;
  for (const c of cards) isAutoUnblockEligible(c, cards);
  assert.equal(ledgerIndexStats.builds - before, 1);
});

test('readConfig reads config.json once per file version', () => {
  writeConfig({ timeZone: 'America/Chicago' });
  const CONFIG = path.join(userDataDir, 'config.json');
  const real = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...rest) { if (String(p) === CONFIG) reads++; return real.call(this, p, ...rest); };
  try {
    readConfig();
    readConfig(); // the first read of a fresh file may rewrite it once (snapshot-defaults cleanup)
    const before = reads;
    for (let i = 0; i < 20; i++) readConfig();
    assert.equal(reads, before, 'cached reads do not touch disk');
    readConfig().timeZone = 'mutated';
    assert.equal(readConfig().timeZone, 'America/Chicago', 'each read is its own copy');
    writeConfig({ timeZone: 'Europe/London' });
    assert.equal(readConfig().timeZone, 'Europe/London', 'a config write invalidates');
  } finally { fs.readFileSync = real; }
});
