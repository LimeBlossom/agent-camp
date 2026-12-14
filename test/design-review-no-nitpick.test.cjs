'use strict';

// Design review findings meet the same no-nitpick bar as code review: a blocking finding must name the concrete
// state and the wrong outcome the design gives (scenario), or it sends nothing back. Card 1183 ran 27 rounds on
// findings such as "one test for six statuses" and "the row is truncated", which named no failure.
// The reviewer also judges the current table only: earlier revisions in the brief are replaced by a marker.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const review = () => loadTs('src/main/designReview.ts');
const table = () => loadTs('src/shared/designTable.ts');
const mergeReview = () => loadTs('src/main/mergeReview.ts');

const NOW = '2026-12-13T20:00:00Z';
const TABLE = ['| State | Path | Test |', '|---|---|---|', '| guard | cleared when the card closes | `guard cleared on close` |'].join('\n');
const OLD_TABLE = ['| State | Path | Test |', '|---|---|---|', '| guard | OLD-REVISION-ROW | `old revision test` |'].join('\n');
const out = (findings) => ({ ok: true, stdout: `REVIEW_BEGIN\nFindings.\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END` });

function harness(reviewOut) {
  const rows = table().parseDesignTable(TABLE).rows;
  const cards = { c1: { id: 'c1', title: 'T', assignee: 'w1', status: 'doing', brief: TABLE, steps: [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }],
    designReview: { state: 'pending', step: 1, rows, requestedAt: NOW, summary: 's', round: 1 } } };
  const calls = { sendBacks: [], advances: [], ledger: [], boss: [] };
  const deps = {
    now: () => Date.parse(NOW),
    card: (id) => cards[id] ?? null,
    runReview: async () => reviewOut,
    patchCard: (id, fields) => { cards[id] = { ...cards[id], ...fields }; },
    sendBack: (cardId, agentId, subject, body) => { calls.sendBacks.push({ body }); return { ok: true }; },
    advance: async (a, c, from, to) => { calls.advances.push(to.title); },
    tell: () => {},
    notifyBoss: (subject, body) => { calls.boss.push({ subject, body }); },
    ledger: (row) => { calls.ledger.push(row); },
    fileFollowUp: () => ({ ok: true, cardId: 'f1' }),
    holdForBoss: () => {},
  };
  return { cards, calls, run: () => review().createDesignReview(deps).run('c1') };
}

test('a blocking finding with no scenario is a nit: the design passes and nothing is sent back', async () => {
  const h = harness(out([{ severity: 'blocking', scope: 'fix', text: 'one test covers six statuses; needs one test per status' }]));
  await h.run();
  assert.equal(h.cards.c1.designReview.state, 'passed');
  assert.equal(h.calls.sendBacks.length, 0);
  assert.deepEqual(h.calls.advances, ['tests']);
  assert.equal(h.calls.ledger.find((r) => r.kind === 'design-review').nitsDropped, 1);
});

test('a blocking finding with a scenario sends back, and the worker reads the scenario', async () => {
  const scenario = 'a declined card keeps its guard key, so a later retry on that card is refused forever';
  const h = harness(out([
    { severity: 'blocking', scope: 'fix', text: 'guard has no clear path on decline', scenario },
    { severity: 'blocking', scope: 'fix', text: 'row text looks truncated' },
  ]));
  await h.run();
  assert.equal(h.cards.c1.designReview.state, 'blocking');
  assert.deepEqual(h.cards.c1.designReview.findings, ['guard has no clear path on decline']);
  assert.equal(h.calls.sendBacks.length, 1);
  assert.match(h.calls.sendBacks[0].body, /scenario: a declined card keeps its guard key/);
  assert.doesNotMatch(h.calls.sendBacks[0].body, /truncated/);
  assert.equal(h.calls.ledger.find((r) => r.kind === 'design-review').nitsDropped, 1);
});

test('an unparseable findings block still blocks: the scenario bar never turns a broken review into a pass', async () => {
  const h = harness({ ok: true, stdout: 'REVIEW_BEGIN\nFindings.\n\`\`\`json\n{"findings": [oops\n\`\`\`\nREVIEW_END' });
  await h.run();
  assert.equal(h.cards.c1.designReview.state, 'blocking');
  assert.equal(h.calls.advances.length, 0);
});

test('the schema-validated findings line carries the scenario through parseReview', () => {
  const line = 'REVIEW_FINDINGS ' + JSON.stringify({ findings: [{ severity: 'blocking', text: 't', scenario: '  s  ' }] });
  const p = mergeReview().parseReview(`${line}\nREVIEW_BEGIN\nx\nREVIEW_END`);
  assert.equal(p.items[0].scenario, 's');
});

test('the prompt shows the current table once and replaces every table revision in the brief with a marker', () => {
  const rows = table().parseDesignTable(TABLE).rows;
  const brief = ['Card goal.', '', OLD_TABLE, '', 'Revision 2:', TABLE, '', 'Notes after the table.'].join('\n');
  const prompt = review().designReviewPrompt('c1', brief, rows, { round: 2, priorFindings: ['x'], priorRows: rows });
  assert.doesNotMatch(prompt, /OLD-REVISION-ROW/);
  assert.match(prompt, /Card goal\./);
  assert.match(prompt, /Notes after the table\./);
  assert.equal((prompt.match(/a revision of the design table/g) ?? []).length, 2);
  assert.match(prompt, /"scenario"/);
});
