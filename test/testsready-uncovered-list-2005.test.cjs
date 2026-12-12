'use strict';

// Card 2005: testsReady.uncovered is a typed list of {step, why}; [] means nothing is uncovered. Free text such as
// "none (no failing test ...)" or "1. ... 2. none otherwise." is refused at testsReady, so the close gate never has
// to read prose to find a step. Repro: card 1968's "none (...)" was read as an uncovered step at the Boss's done.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-06T10:00:00Z';
const SHA = 'a'.repeat(40);
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no new turns or mails' };
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });
const ready = (uncovered, over = {}) => ({ branch: 'w1/red', worktree: '/wt/red', head: SHA, then: 'implement', uncovered, ...over });
const worker = (testsReady, cards = [card()]) => planTaskMessage({
  act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: cards,
  body: { id: 'c1', testsReady }, headOnBranch: () => SHA,
});
const close = (body, cards = [card({ status: 'blocked' })]) => planTaskMessage({
  act: 'task-patch', sender: 'god', isBoss: true, now: NOW, tasks: cards,
  body: { id: 'c1', status: 'done', tokens: TOKENS, ...body },
});
const withReady = (uncovered, over = {}) => card({ status: 'blocked', testsReady: { ...ready(uncovered), declaredAt: NOW }, ...over });

test('testsReady with uncovered [] (every step has a test) is accepted and stored as an empty list', () => {
  const p = worker(ready([]));
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.testsReady.uncovered, []);
});

test('testsReady with uncovered as a list of {step, why} is accepted and stored with the reasons trimmed', () => {
  const p = worker(ready([{ step: 2, why: '  the 1848 results step needs the live feed  ' }]));
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.testsReady.uncovered, [{ step: 2, why: 'the 1848 results step needs the live feed' }]);
});

test('free-text uncovered is refused at testsReady, whether it says none or lists steps', () => {
  for (const text of ['none', 'none (no failing test: the reds did not reproduce)', '1. 1848 results step ... 2. none otherwise.', 'Step 2: the rest']) {
    const p = worker(ready(text));
    assert.equal(p.ok, false, text);
    assert.match(p.reason, /uncovered/, text);
    assert.match(p.reason, /list/, 'the reason names the list form');
  }
});

test('a list entry must be {step: positive integer, why: text}, each step once, with no other keys', () => {
  const bad = [
    [{ step: '2', why: 'x' }],
    [{ step: 0, why: 'x' }],
    [{ step: 1.5, why: 'x' }],
    [{ step: 1, why: '' }],
    [{ step: 1 }],
    [{ step: 1, why: 'a' }, { step: 1, why: 'b' }],
    [{ step: 1, why: 'a', note: 'b' }],
    [null],
    { step: 1, why: 'x' },
  ];
  for (const v of bad) assert.equal(worker(ready(v)).ok, false, JSON.stringify(v));
});

test('the close gate reads the typed list: uncovered [] lets a done close without coverage (card 1968 repro)', () => {
  assert.equal(close({ result: 'shipped' }, [withReady([])]).ok, true);
});

test('the close gate names each uncovered step with its reason, and a coverage map covering every step closes it', () => {
  const c = [withReady([{ step: 2, why: 'the 1848 results step' }])];
  const refused = close({ result: 'shipped' }, c);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /step 2/);
  assert.match(refused.reason, /the 1848 results step/);
  assert.equal(close({ coverage: [{ step: 1, evidence: 'abc test t1' }, { step: 2, evidence: 'def test t2' }] }, c).ok, true);
});

test('a legacy string uncovered already on a card keeps the old rule: exactly "none" closes, other text still needs coverage', () => {
  assert.equal(close({ result: 'shipped' }, [card({ status: 'blocked', testsReady: { ...ready('none'), declaredAt: NOW } })]).ok, true);
  assert.equal(close({ result: 'shipped' }, [card({ status: 'blocked', testsReady: { ...ready('Step 2: the rest'), declaredAt: NOW } })]).ok, false);
});
