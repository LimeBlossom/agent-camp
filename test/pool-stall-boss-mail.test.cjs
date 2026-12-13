'use strict';

// A pool stall mails the Boss the todo cards the pool cannot start, grouped by cause, so it can act on them
// without reading Camp's source. The same causes mail again only after POOL_STALL_REMAIL_MS.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { poolStallCauses, PoolStallMail, PoolStallWatch, settlePoolPass, POOL_STALLED_MS, POOL_STALL_REMAIL_MS } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-12T16:00:00Z';
const card = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', assignment: 'pool', kind: 'code', ...extra });
const worker = (id, extra = {}) => ({ id, dormant: true, restorable: true, live: false, idle: false, role: 'Developer', kinds: ['code', 'research'], projects: ['PokeCamp', 'WWR'], needs: ['unity', 'network'], ...extra });

const cards = [
  card('r1', { reviewPassed: { branch: 'b1' } }),
  card('r2', { reviewPassed: { branch: 'b2' } }),
  card('c1', { needs: ['chrome'] }),
  card('v1', { project: 'Vault' }),
  card('typo', { project: 'WhenWeRise', needs: ['unity'] }),
  card('blocked', { reviewPassed: { branch: 'b3' }, dependsOn: ['open-dep'] }),
  card('open-dep', { assignment: undefined, assignee: 'someone' })
];
const state = { workers: [worker('bulbasaur'), worker('quaxly', { kinds: ['research'], needs: ['network'] })] };

test('stall causes group the cards the pool cannot start, largest group first, skipping blocked cards', () => {
  assert.deepEqual(poolStallCauses(cards, state), [
    '2 PokeCamp cards with a passed review, which the pool never claims; assign them by hand (r1, r2)',
    '1 cards needing chrome, which no pool worker has (c1)',
    '1 cards in project Vault, which no pool worker takes (v1)',
    '1 cards in project WhenWeRise, which no pool worker takes (typo)'
  ]);
});

test('a card some pool worker fits is not a stall cause', () => {
  assert.deepEqual(poolStallCauses([card('ok')], state), []);
});

test('the stall mails the Boss once, and again when the causes change or after the remail interval', () => {
  const mails = [];
  const watch = new PoolStallWatch();
  const stallMail = new PoolStallMail();
  const t0 = Date.parse(NOW);
  const pass = (cs, now) => settlePoolPass({
    cards: cs, state: { workers: [worker('bulbasaur', { dormant: true })] }, proposal: null, queuedCount: cs.length, now, watch, stallMail,
    claim: () => false, promoteIdle: () => {}, log: () => {}, warn: () => {}, noteTasksChanged: () => {},
    mailBoss: (subject, body) => mails.push({ subject, body })
  });
  const stuck = [card('r1', { reviewPassed: { branch: 'b1' } })];
  pass(stuck, t0);
  pass(stuck, t0 + POOL_STALLED_MS);
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /^Pool stalled: 1 idle workers/);
  assert.match(mails[0].body, /- 1 PokeCamp cards with a passed review, which the pool never claims; assign them by hand \(r1\)/);

  watch.reset();
  pass(stuck, t0 + POOL_STALLED_MS + 1);
  pass(stuck, t0 + 2 * POOL_STALLED_MS + 1);
  assert.equal(mails.length, 1, 'same causes inside the remail interval stay quiet');

  const more = [...stuck, card('r2', { reviewPassed: { branch: 'b2' } })];
  watch.reset();
  pass(more, t0 + 3 * POOL_STALLED_MS);
  pass(more, t0 + 4 * POOL_STALLED_MS);
  assert.equal(mails.length, 1, 'a count change alone is the same cause');

  const chrome = [...more, card('c1', { needs: ['chrome'] })];
  watch.reset();
  pass(chrome, t0 + 5 * POOL_STALLED_MS);
  pass(chrome, t0 + 6 * POOL_STALLED_MS);
  assert.equal(mails.length, 2, 'a new cause mails');

  watch.reset();
  pass(chrome, t0 + POOL_STALL_REMAIL_MS + 6 * POOL_STALLED_MS);
  pass(chrome, t0 + POOL_STALL_REMAIL_MS + 7 * POOL_STALLED_MS);
  assert.equal(mails.length, 3, 'the same causes mail again after the remail interval');
});
