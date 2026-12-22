'use strict';

// Card 640: a "|" inside a design-table cell split it, so the Path and Test cells were dropped and the design review
// judged a mangled table (card 639 went 5 rounds on it). The table is parsed as written, or refused with the row named.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const table = () => loadTs('src/shared/designTable.ts');
const patch = () => loadTs('src/main/taskPatch.ts');
const NOW = '2026-12-21T12:00:00Z';
const SHA = 'b'.repeat(40);
const HEAD = '| State | Path | Test |\n|---|---|---|\n';
const GOOD = '| r0 | clears on exit | `gate passes for doing card Y` |';
const R4 = '| exitSignal is a SET per agent keyed by (cardId|null, kind) | an accepted exit/ask ADDS an entry | `query A then query B then Stop keeps both` |';
const STEPS = [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }];
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, steps: STEPS, ...over });
const worker = (body, cards) => patch().planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: cards, body: { id: 'c1', ...body }, headOnBranch: () => SHA });

test('the 639 r4 row is refused naming row 2 and its cell count, not mangled into three cells', () => {
  const p = table().parseDesignTable(`${HEAD}${GOOD}\n${R4}`);
  assert.equal(p.rows, undefined);
  assert.equal(p.error, "row 2 has 4 cells; a '|' inside a cell splits it: write 'or' or escape it as \\|");
});

test('a normal 3-cell row still parses, and a refused row 1 is named as row 1', () => {
  assert.deepEqual(table().parseDesignTable(`${HEAD}${GOOD}`).rows, [{ state: 'r0', path: 'clears on exit', test: 'gate passes for doing card Y' }]);
  assert.match(table().parseDesignTable(`${HEAD}${R4}`).error, /^row 1 has 4 cells/);
});

test('an escaped pipe and a pipe inside backticks stay in their cell', () => {
  const esc = table().parseDesignTable(`${HEAD}| keyed by (cardId\\|null, kind) | path | \`some real test title\` |`);
  assert.equal(esc.rows[0].state, 'keyed by (cardId|null, kind)');
  const tick = table().parseDesignTable(`${HEAD}| \`(cardId|null, kind)\` | path | \`some real test title\` |`);
  assert.equal(tick.rows.length, 1);
  assert.equal(tick.rows[0].path, 'path');
});

test('a refused design stepDone leaves the card unchanged: no review, no round', () => {
  const prior = { state: 'blocking', step: 1, round: 2, rows: [], requestedAt: NOW, findings: ['x'] };
  const c = card({ brief: `${HEAD}${R4}`, designReview: prior });
  const p = worker({ stepDone: { step: 1, summary: 'design' } }, [c]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /row 1 has 4 cells/);
  assert.equal(p.patch, undefined);
  assert.equal(c.designReview.round, 2);
});

test('a mangled table in the summary is not hidden by a clean table in the brief', () => {
  const p = worker({ stepDone: { step: 1, summary: `${HEAD}${R4}` } }, [card({ brief: `${HEAD}${GOOD}` })]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /row 1 has 4 cells/);
});

test('a header-only summary falls back to a good brief table', () => {
  const p = worker({ stepDone: { step: 1, summary: 'State | Path | Test' } }, [card({ brief: `${HEAD}${GOOD}` })]);
  assert.equal(p.ok, true);
});

test('an unbalanced backtick protects no pipe: the row splits and is refused by the cell count', () => {
  const p = table().parseDesignTable(`${HEAD}a | b\`c | d | e`);
  assert.equal(p.rows, undefined);
  assert.match(p.error, /row 1 has 4 cells/);
});
