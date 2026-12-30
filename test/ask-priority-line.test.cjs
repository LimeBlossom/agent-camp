'use strict';

// ASK ME shows each ask's priority as one line in words: the score, then each reason with the points it
// adds, biggest first. Both screens draw the string askPriority builds.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { askPriority } = loadTs('src/shared/askPriority.ts');

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const open = { q: 'Which?', askedAt: '2026-12-20T00:00:00.000Z' };
const card = (extra = {}) => ({ id: 'a', title: 'A card', status: 'blocked', priority: 'high', ...extra });
const waiting = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, title: `Waiter ${i}`, status: 'todo', dependsOn: ['a'], ...extra }));
const prio = (c, others = []) => askPriority(c, open, [c, ...others], NOW);
const line = (c, others) => prio(c, others).line;
const park = (until) => ({ workerWait: { kind: 'date', until } });
const points = (text) => [...text.matchAll(/ \+(\d+)/g)].map((m) => Number(m[1]));

test('the points add up to the score and run biggest first, with the blocked cap reached too', () => {
  for (const priority of ['next', 'high', 'medium', 'low']) {
    for (const deadline of [undefined, '2026-12-01', '2026-12-22', '2026-12-26', '2027-01-02', '2027-01-07', '2027-06-01']) {
      for (const n of [0, 1, 2, 4, 5, 6, 30]) {
        const r = prio(card({ priority, deadline }), waiting(n));
        const got = points(r.line);
        const at = `${priority} ${deadline} ${n}: ${r.line}`;
        assert.equal(got.reduce((x, y) => x + y, 0), r.score, at);
        assert.deepEqual(got, [...got].sort((x, y) => y - x), at);
        assert.ok(r.line.startsWith(`Priority ${r.score}: `), at);
        assert.ok(!r.line.includes('\n'), at);
      }
    }
  }
});

test('a card nothing waits on holds up no other card', () => {
  assert.equal(line(card()), 'Priority 36: high importance +30, this card is waiting on you +6');
});

test('the count of held cards leaves out the ask\'s own card', () => {
  assert.equal(line(card(), waiting(1)), 'Priority 42: high importance +30, this card is waiting on you +6, holds up 1 other card +6');
  assert.match(line(card(), waiting(2)), /holds up 2 other cards \+12, this card/);
});

test('a capped count says so and keeps the true number', () => {
  assert.equal(line(card(), waiting(5)), 'Priority 66: high importance +30, holds up 5 other cards +30, this card is waiting on you +6');
  assert.match(line(card(), waiting(9)), /holds up 9 other cards \+30 \(the most this adds\)/);
});

test('a deadline and a park date are worded differently, ahead and past', () => {
  assert.match(line(card({ deadline: '2027-01-07T18:00:00.000Z' })), /, answer needed by Jan 7 \+6,/);
  assert.match(line(card(park('2027-01-07T18:00:00.000Z'))), /, parked until Jan 7 \+6,/);
  assert.match(line(card({ deadline: '2026-12-19T18:00:00.000Z' })), /answer was needed by Dec 19 \+40/);
  assert.match(line(card(park('2026-12-19T18:00:00.000Z'))), /was parked until Dec 19 \+40/);
});

test('a date from a waiting card names that card', () => {
  const at = '2027-01-07T18:00:00.000Z';
  assert.match(line(card(), waiting(1, { nickname: 'Trailer upload', deadline: at })), /waiting card “Trailer upload” is due Jan 7 \+6/);
  assert.match(line(card(), waiting(1, park(at))), /waiting card “Waiter 0” is parked until Jan 7 \+6/);
  assert.match(line(card(), waiting(1, { deadline: '2026-12-19T18:00:00.000Z' })), /waiting card “Waiter 0” was due Dec 19 \+40/);
  // The card's own date is the one named when both fall on the same instant.
  assert.match(line(card({ deadline: at }), waiting(1, { deadline: at })), /answer needed by Jan 7/);
});

test('dates show in Chicago: an evening deadline keeps its day, and a bare date is shown as written', () => {
  assert.match(line(card({ deadline: '2027-01-08T02:00:00.000Z' })), /answer needed by Jan 7 /);
  assert.match(line(card({ deadline: '2027-01-07' })), /answer needed by Jan 7 /);
});

test('a bare date reads as past only once that day is over in Chicago', () => {
  const due = (now) => askPriority(card({ deadline: '2027-01-07' }), open, [], Date.parse(now)).line;
  assert.match(due('2027-01-08T05:00:00.000Z'), /answer needed by Jan 7 /);
  assert.match(due('2027-01-08T07:00:00.000Z'), /answer was needed by Jan 7 /);
  assert.match(due('2027-01-07T01:00:00.000Z'), /answer needed by Jan 7 /);
});

test('a date too far off to add points, and a merge ask, add no words', () => {
  const merge = card({ deadline: '2027-06-01', approveAction: open });
  assert.equal(line(merge), line(card()));
});
