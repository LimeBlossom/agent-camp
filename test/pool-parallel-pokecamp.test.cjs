'use strict';

// PokeCamp code cards are claimed in parallel with no cap (card camp-remove-pokecamp-code-cap); merges stay serial elsewhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim, POKECAMP_CODE_CAP_DEFAULT } = loadTs('src/main/poolAssignment.ts');
const NOW = '2026-12-05T10:00:00Z';
const pc = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW,
  project: 'PokeCamp', assignment: 'pool', kind: 'code', ...extra
});
const worker = (id, extra = {}) => ({
  id, dormant: true, restorable: true, role: 'Developer', kinds: ['code', 'research'], projects: ['PokeCamp', 'Other'], ...extra
});
const state = (extra = {}) => ({ workers: [worker('ada'), worker('bea')], ...extra });
const pick = (cards, s = state()) => {
  const m = planPoolClaim(cards, s);
  return m ? [m.cardId, m.assignee] : null;
};

test('with one PokeCamp code card doing on worker A, an idle worker B gets a second one', () => {
  const doing = pc('first', { status: 'doing', assignee: 'ada' });
  const next = pc('second');
  assert.deepEqual(pick([doing, next]), [next.id, 'bea']);
});

test('a claimed-but-todo PokeCamp code card does not stop the next claim', () => {
  const claimed = pc('first', { assignee: 'ada' });
  const next = pc('second');
  assert.deepEqual(pick([claimed, next]), [next.id, 'bea']);
});

test('no cap: with many PokeCamp code cards doing, an idle worker still takes the next one', () => {
  const doing = [0, 1, 2, 3, 4].map((i) => pc(`d${i}`, { status: 'doing', assignee: `w${i}` }));
  const s = state({ workers: [...doing.map((c) => worker(c.assignee)), worker('w9')] });
  assert.deepEqual(pick([...doing, pc('next')], s), ['next', 'w9']);
});

test('no cap setting stays behind: the default is gone and a leftover pokeCampCodeCap is ignored', () => {
  assert.equal(POKECAMP_CODE_CAP_DEFAULT, undefined);
  const doing = pc('first', { status: 'doing', assignee: 'ada' });
  assert.deepEqual(pick([doing, pc('second')], state({ pokeCampCodeCap: 1 })), ['second', 'bea']);
  const config = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'config.ts'), 'utf8');
  assert.doesNotMatch(config, /pokeCampCodeCap/);
});

test('focus on PokeCamp: an idle worker takes the PokeCamp code card before an older, higher-priority card of another project, with several PokeCamp code cards doing', () => {
  const doing = [0, 1, 2].map((i) => pc(`d${i}`, { status: 'doing', assignee: `w${i}` }));
  const other = pc('other', { project: 'Other', priority: 'high', createdAt: '2026-12-01T10:00:00Z' });
  const s = state({ workers: [...doing.map((c) => worker(c.assignee)), worker('w9')], focus: 'PokeCamp' });
  assert.deepEqual(pick([...doing, other, pc('next')], s), ['next', 'w9']);
  assert.deepEqual(pick([...doing, other, pc('next')], { ...s, focus: null }), ['other', 'w9'], 'without focus the usual order holds');
});

test('non-PokeCamp code cards are unaffected by PokeCamp work in flight', () => {
  const doing = pc('first', { status: 'doing', assignee: 'ada' });
  const other = pc('other', { project: 'Other' });
  assert.deepEqual(pick([doing, other]), ['other', 'bea']);
});

test('two claims never share a worktree: each claimed card gets its own worker and the planner returns one claim per call', () => {
  const cards = [pc('a'), pc('b')];
  const first = pick(cards);
  assert.ok(first);
  const after = cards.map((c) => (c.id === first[0] ? { ...c, status: 'doing', assignee: first[1] } : c));
  const second = pick(after);
  assert.ok(second);
  assert.notEqual(second[1], first[1]);
});
