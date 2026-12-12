'use strict';

/**
 * backlog-20261205020756-thbx: every ASK ME entry shows its card's difficulty (easy / normal / hard)
 * next to the title, and nothing when the card has none. Display only: how difficulty is set is unchanged.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { page, tick } = require('../test-support/phone-page-dom.cjs');

const { shownDifficulty } = loadTs('src/shared/difficulty.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

const read = (file) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');

const ASKED = '2026-12-05T01:00:00Z';
const ask = (id, extra = {}) => ({
  id, title: `Card ${id}`, status: 'blocked', assignee: 'bulbasaur-muek49ok',
  humanQA: [{ q: `Question for ${id}?`, askedAt: ASKED }], ...extra
});

function asksFor(tasks) {
  const s = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks }),
    patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null
  }, 'build');
  return Object.fromEntries(s.asks.map((a) => [a.id, a]));
}

test('shownDifficulty returns the three known values and nothing else', () => {
  assert.equal(shownDifficulty({ difficulty: 'easy' }), 'easy');
  assert.equal(shownDifficulty({ difficulty: 'normal' }), 'normal');
  assert.equal(shownDifficulty({ difficulty: 'hard' }), 'hard');
  assert.equal(shownDifficulty({}), undefined, 'a card with no difficulty shows nothing');
  assert.equal(shownDifficulty({ difficulty: 'Hard' }), undefined, 'a hand-edited value shows nothing');
  assert.equal(shownDifficulty({ difficulty: 7 }), undefined);
  assert.equal(shownDifficulty(undefined), undefined);
});

test('the phone ASK ME entry carries the card difficulty when it has one', () => {
  const asks = asksFor([
    ask('easy-card', { difficulty: 'easy' }),
    ask('normal-card', { difficulty: 'normal' }),
    ask('hard-card', { difficulty: 'hard' }),
    ask('none-card'),
    ask('bogus-card', { difficulty: 'impossible' })
  ]);
  assert.equal(asks['easy-card'].difficulty, 'easy');
  assert.equal(asks['normal-card'].difficulty, 'normal');
  assert.equal(asks['hard-card'].difficulty, 'hard');
  assert.equal('difficulty' in asks['none-card'], false, 'no field when the card has none');
  assert.equal('difficulty' in asks['bogus-card'], false, 'no field for a value that is not a difficulty');
});

test('the phone page draws the difficulty beside the ASK ME title, and only when present', async () => {
  const s = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }),
    tasks: () => ({ tasks: [ask('hard-card', { difficulty: 'hard' }), ask('none-card')] }),
    patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null
  }, 'build');
  const p = page([{ live: true, board: [], agents: [], asks: s.asks }]);
  await tick(); await tick();
  p.tab('ask'); await tick(); await tick();

  const headOf = (id) => p.all('askhead').find((h) => h.textContent.includes(`Card ${id}`));
  const withDifficulty = headOf('hard-card');
  assert.ok(withDifficulty, 'the hard card renders its ASK ME entry');
  assert.equal(withDifficulty.children.at(-1).textContent, 'hard', 'the difficulty is drawn after the title');
  assert.equal(withDifficulty.children.at(-1).className, 'muted');
  const withNone = headOf('none-card');
  assert.ok(withNone, 'the card with no difficulty renders its ASK ME entry');
  assert.equal(withNone.children.length, 1, 'only the title when the card has no difficulty');
});

test('the desktop ASK ME board shows difficulty on its card header; the backlog does not', () => {
  const tab = read('src/renderer/src/components/AskMeTab.tsx');
  const backlog = read('src/renderer/src/components/BacklogTab.tsx');
  assert.match(tab, /<CardHeader task=\{t\} assignee=\{nameFor\(t\.assignee\)\} difficulty=\{shownDifficulty\(t\)\}>/);
  assert.doesNotMatch(backlog, /difficulty=/, 'BacklogTab keeps its header as it was');
  const header = tab.slice(tab.indexOf('export function CardHeader'), tab.indexOf('/** The cascade'));
  assert.match(header, /difficulty\?: Difficulty/);
  assert.match(header, /\{difficulty && <span/, 'the header draws the difficulty only when set');
});
