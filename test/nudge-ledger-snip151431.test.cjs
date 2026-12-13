const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

// Card snip-20261207-151431: the renderer's queued inbox nudge and the main-process
// worker-wake watchdog each kept their own "already announced" set, so one new id woke
// a worker twice with the same list, and a fresh session got both again for the ids
// its start message had just listed. One ledger per session now decides what a nudge names.
const { NudgeLedger } = loadTs('src/main/nudgeLedger.ts');
const { startNamedMessageIds, startPromptText, START_WORK_LIST_LIMIT } = loadTs('src/shared/dormantWake.ts');

test('two triggers with the same pending ids send one nudge', () => {
  const ledger = new NudgeLedger();
  ledger.startSession('grookey', []);
  const pending = ['m-e2bdda', 'm-471d82', 'm-298453'];
  const renderer = ledger.claim('grookey', pending, false);
  const watchdog = ledger.claim('grookey', pending, false);
  assert.deepEqual(renderer, pending, 'the first trigger names every pending id');
  assert.deepEqual(watchdog, [], 'the second trigger finds nothing new and sends no nudge');
});

test('a later nudge names only the ids no earlier nudge named', () => {
  const ledger = new NudgeLedger();
  ledger.startSession('grookey', []);
  ledger.claim('grookey', ['a', 'b'], false);
  assert.deepEqual(ledger.claim('grookey', ['a', 'b', 'c'], false), ['c']);
});

test('a session start does not get a nudge for ids its start message listed', () => {
  const ledger = new NudgeLedger();
  ledger.startSession('grookey', ['a', 'b']);
  assert.deepEqual(ledger.claim('grookey', ['a', 'b'], false), []);
  assert.deepEqual(ledger.claim('grookey', ['a', 'b', 'c'], false), ['c']);
});

test('a new session forgets what the old one was told', () => {
  const ledger = new NudgeLedger();
  ledger.startSession('grookey', []);
  ledger.claim('grookey', ['a'], false);
  ledger.startSession('grookey', []);
  assert.deepEqual(ledger.claim('grookey', ['a'], false), ['a'], 'a start that did not list the mail leaves it to the nudge');
});

test('agents have separate ledgers', () => {
  const ledger = new NudgeLedger();
  ledger.claim('grookey', ['a'], false);
  assert.deepEqual(ledger.claim('tepig', ['a'], false), ['a']);
});

test('closing time announces pending mail once with its own text, then once more as ordinary work', () => {
  const ledger = new NudgeLedger();
  ledger.claim('grookey', ['a'], false);
  assert.deepEqual(ledger.claim('grookey', ['a'], true), ['a'], 'the wrap-up text is a different message');
  assert.deepEqual(ledger.claim('grookey', ['a'], true), []);
  assert.deepEqual(ledger.claim('grookey', ['a'], false), [], 'ordinary text was already sent this session');
});

test('filed ids leave the ledger, and still-pending ones stay announced', () => {
  const ledger = new NudgeLedger();
  ledger.claim('grookey', ['a', 'b'], false);
  ledger.claim('grookey', ['b'], false);
  assert.deepEqual(ledger.claim('grookey', ['b', 'c'], false), ['c']);
  assert.equal(ledger.size('grookey'), 2, 'only ids still pending are remembered');
});

test('the ids a start message names are the messages it lists', () => {
  const messages = Array.from({ length: START_WORK_LIST_LIMIT + 3 }, (_, i) => ({ id: 'm' + i, subject: 's' + i }));
  const named = startNamedMessageIds(messages);
  assert.equal(named.length, START_WORK_LIST_LIMIT);
  const text = startPromptText({
    isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'tj', inboxDir: 'i',
    tasks: [{ id: 'card', status: 'todo', title: 'card' }], messages
  });
  for (const id of named) assert.ok(text.includes('`' + id + '.json`'), id + ' is listed in the start message');
  assert.ok(!text.includes('`m' + START_WORK_LIST_LIMIT + '.json`'), 'an unlisted id is not counted as named');
});

// Wiring: every inbox-nudge path asks the one ledger, and the spawn seeds it.
test('the watchdog, the renderer delivery and the spawn all go through the ledger', () => {
  const index = indexSource();
  const beat = index.slice(index.indexOf('function runWorkerWakeBeat'), index.indexOf('function keepRunningIds'));
  assert.match(beat, /hive\.claimNudgeIds\(/, 'the watchdog names only claimed ids');
  assert.match(index, /ipcMain\.handle\('hive:claim-nudge-ids'/);
  const preload = fs.readFileSync('src/preload/index.ts', 'utf8');
  assert.match(preload, /hiveClaimNudgeIds:/);
  const useHive = fs.readFileSync('src/renderer/src/hooks/useHive.ts', 'utf8');
  assert.match(useHive, /window\.cth\.hiveClaimNudgeIds\(/, 'the queued nudge claims its ids at delivery');
  const hive = hiveSource();
  assert.match(hive, /nudges\.startSession\(/, 'a spawn starts a fresh ledger seeded with the start message ids');
});
