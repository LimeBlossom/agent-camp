'use strict';

/**
 * Card 1914: the review of the 1899 done routing. Three faults, each with a red test first:
 *  1. a PokeCamp done's resolvedBranch used the resolver without the wake cards, so it was never written;
 *  2. the wake's cards were read at routing time, after the wake had ended, so a done written during the wake lost them;
 *  3. the numeric-suffix fallback matched done or blocked cards.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const { resolveDoneCard } = loadTs('src/main/doneCard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');

const TESTS_LINE = '# tests 3\n# pass 3\n# fail 0';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const WAKE = 'bulbasaur';
const CARD = 'camp-wake-card';
const OWN = 'bulbasaur/wake-pool-branch';
const card = (id, extra = {}) => ({ id, title: id, assignee: 'w1', status: 'todo', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', project: 'WWR', ...extra });

// ---- 3. the suffix fallback is for open cards only -------------------------------------------------------

test('suffix fallback: a done card whose suffix the subject names is not matched', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: '1864 done' }, [card('task-20261205084956-1864', { status: 'done' }), card('task-x-9', { status: 'doing' })], []);
  assert.notEqual(r.via, 'named', 'a done card is not a suffix match');
  assert.notEqual(r.card?.id, 'task-20261205084956-1864');
});

test('suffix fallback: a blocked card whose suffix the subject names is not matched', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: '1864 done' }, [card('task-20261205084956-1864', { status: 'blocked' })], []);
  assert.notEqual(r.via, 'named');
  assert.equal(r.card?.id === 'task-20261205084956-1864' && r.via === 'named', false);
});

test('suffix fallback: an open card with the suffix is still matched', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: '1864 done' }, [card('task-20261205084956-1864', { status: 'todo', claimId: 'c' })], []);
  assert.equal(r.card?.id, 'task-20261205084956-1864');
  assert.equal(r.via, 'named');
});

// ---- 2. the wake's cards are the ones it ran on, at the time the done was written -------------------------

test('scheduler: the cards of a wake are readable for any moment it ran, after it has ended', async () => {
  let clock = Date.parse('2026-12-05T01:00:00Z');
  let during;
  let started;
  const scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'],
    tasks: () => [card(CARD, { status: 'todo', assignee: 'w1' })],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => { started = clock; clock += 60_000; during = scheduler.wakeCardsAt('w1', started + 1000); return { ok: true }; },
    pane: () => {},
    log: () => {},
    now: () => clock
  });
  await scheduler.tick();
  assert.deepEqual(during, [CARD], 'while the wake runs');
  assert.deepEqual(scheduler.wakeCardsAt('w1', started + 1000), [CARD], 'after the wake ended, for a moment inside it');
  assert.deepEqual(scheduler.wakeCardsAt('w1', started - 1000), [], 'before the wake: no cards');
  assert.deepEqual(scheduler.wakeCardsAt('w1', started + 120_000), [], 'after the wake: no cards');
});

test('a done written during an SDK wake and routed after the wake ended is still auto-blocked on its card', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1914-late-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ ...card(CARD, { status: 'todo', brief: 'pool release', project: 'WWR', steps: [{ title: 'work', kind: 'code' }] }), title: CARD, dependsOn: [] }]);
  // The wake ran from a minute before the done was written to a minute after; the harness routes it later, after it ended.
  const written = Date.parse('2026-12-05T14:00:00Z');
  const window = [written - 60_000, written + 60_000];
  hive.setWakeCardsOf((id, atMs) => (id === 'w1' && atMs >= window[0] && atMs <= window[1] ? [CARD] : []));
  const file = path.join(home, 'hive', 'agents', 'w1', 'outbox', 'late-done.json');
  fs.writeFileSync(file, JSON.stringify({ act: 'done', to: 'boss', subject: 'finished', body: 'sha abc' }));
  fs.utimesSync(file, new Date(written), new Date(written));
  await hive.routeSettled();
  const got = hive.tasks().tasks.find((x) => x.id === CARD);
  assert.ok(got.review, 'the wake fact, taken when the done was written, reaches the card');
  assert.match(got.notes, /merge review, then harness merge/);
});

// ---- 1. a PokeCamp done records the resolved branch of the card its wake ran on -------------------------

test('a PokeCamp SDK-wake done with no name in its subject records resolvedBranch on the wake card', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1914-camp-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git('add', 'base.txt');
  git('commit', '-qm', 'base');
  const wt = path.join(root, 'wt');
  git('worktree', 'add', '-q', '-b', OWN, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'own.txt'), 'own\n');
  execFileSync('git', ['-C', wt, 'add', 'own.txt']);
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'own']);

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WAKE, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: CARD, assignee: WAKE, status: 'todo', project: 'PokeCamp', branch: OWN, tokens: TOKENS, steps: [{ title: 'work', kind: 'code' }],
    dependsOn: [], createdAt: '2026-12-05T13:00:00.000Z', brief: `Tests first.\n${TESTS_LINE}`
  }, {
    // A second blocked card of the same worker: once the done auto-blocks its wake card, the lone-blocked fallback cannot pick it.
    id: 'camp-other-blocked', title: 'other', assignee: WAKE, status: 'blocked', project: 'PokeCamp', dependsOn: [],
    createdAt: '2026-12-05T12:00:00.000Z', brief: 'other', notes: 'awaiting boss merge'
  }]);
  hive.setWakeCardsOf((id) => (id === WAKE ? [CARD] : []));
  fs.writeFileSync(path.join(home, 'hive', 'agents', WAKE, 'outbox', 'wake-done.json'), JSON.stringify({
    act: 'done', to: 'boss', subject: 'finished the pool work', body: `Branch ${OWN} is ready.\n${TESTS_LINE}`
  }));
  await hive.routeSettled();
  await hive.campSuiteQueue;
  assert.equal(hive.tasks().tasks.find((x) => x.id === CARD).resolvedBranch, OWN, 'the wake card records the branch it resolved');
});

test('a wake card that is done is not matched by the wake fact', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished' }, [card(CARD, { status: 'done' })], [CARD]);
  assert.equal(r.card, null);
});

// ---- 9d0813002#1. An open wake card beats a blocked one --------------------------------------------------

const WAKE_A = 'task-20261205150000-1001';
const WAKE_B = 'task-20261205150000-1002';

test('9d0813002#1: a done with no name resolves to the open wake card, not a blocked one the wake also ran', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished' },
    [card(WAKE_A, { status: 'blocked' }), card(WAKE_B, { status: 'todo' })], [WAKE_A, WAKE_B]);
  assert.equal(r.card?.id, WAKE_B, 'the blocked card is parked on purpose; the open one is the done\'s card');
  assert.equal(r.via, 'wake');
});

test('9d0813002#1: with no open wake card, the blocked wake card (the done\'s own auto-block) is still the card (card 1914)', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished' },
    [card(WAKE_A, { status: 'blocked' }), card(WAKE_B, { status: 'done' })], [WAKE_A, WAKE_B]);
  assert.equal(r.card?.id, WAKE_A);
  assert.equal(r.via, 'wake');
});

// ---- 9d0813002#4. Wake spans: in-flight, throwing wake, and the 8-span cap ----------------------------------

const SPAN_CAP = 8;

test('9d0813002#4: a wake still in flight (no endMs) is readable at any moment after it started', async () => {
  let clock = Date.parse('2026-12-05T02:00:00Z');
  let during;
  let release;
  const scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'],
    tasks: () => [card(CARD, { status: 'todo', assignee: 'w1' })],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: () => new Promise((resolve) => { release = () => resolve({ ok: true }); clock += 5_000; during = scheduler.wakeCardsAt('w1', clock + 60_000); }),
    pane: () => {},
    log: () => {},
    now: () => clock
  });
  const ticked = scheduler.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(during, [CARD], 'an in-flight wake has no end yet, so any later moment is inside it');
  release();
  await ticked;
});

test('9d0813002#4: a wake that throws still ends its span in finally, so the cards are readable inside it only', async () => {
  let clock = Date.parse('2026-12-05T03:00:00Z');
  let started;
  const scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'],
    tasks: () => [card(CARD, { status: 'todo', assignee: 'w1' })],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => { started = clock; clock += 30_000; throw new Error('boom'); },
    pane: () => {},
    log: () => {},
    now: () => clock
  });
  await scheduler.tick();
  assert.deepEqual(scheduler.wakeCardsAt('w1', started + 1000), [CARD], 'inside the thrown wake');
  assert.deepEqual(scheduler.wakeCardsAt('w1', started + 120_000), [], 'after it ended: the finally closed the span');
});

test('9d0813002#4: only the last 8 wake spans are kept; an older wake\'s moment reads no cards', async () => {
  let clock = Date.parse('2026-12-05T04:00:00Z');
  const starts = [];
  // one card per wake, so each span names its own wake's card
  const cardOfWake = (n) => `task-20261205040000-${2000 + n}`;
  const scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'],
    tasks: () => [card(cardOfWake(starts.length), { status: 'todo', assignee: 'w1' })],
    // each wake gets new mail, so the scheduler wakes again (an unchanged card alone does not)
    inbox: () => [{ id: `mail-${starts.length}`, act: 'inform', from: 'god', to: 'w1', subject: 'next', body: 'b', createdAt: '2026-12-05T04:00:00Z' }],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => { starts.push(clock); clock += 10_000; return { ok: true }; },
    pane: () => {},
    log: () => {},
    now: () => clock
  });
  for (let i = 0; i < SPAN_CAP + 1; i++) {
    await scheduler.tick();
    clock += 60_000;
  }
  assert.equal(starts.length, SPAN_CAP + 1);
  assert.deepEqual(scheduler.wakeCardsAt('w1', starts[0] + 1000), [], 'the first wake\'s span was dropped by the cap');
  assert.deepEqual(scheduler.wakeCardsAt('w1', starts[SPAN_CAP] + 1000), [cardOfWake(SPAN_CAP)], 'the newest wake is still kept');
});
