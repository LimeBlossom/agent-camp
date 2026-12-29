'use strict';

// The pool mails the Boss the todo cards it cannot start, grouped by cause, so it can act on them without reading
// Camp's source. When the mail goes out is tested in pool-new-project-served.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { poolStallCauses } = loadTs('src/main/poolAssignment.ts');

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
