'use strict';

// Card 601: the design review of a root cause step blocks a product-design cause that the fix patches only in the
// test (a reset, a retry), unless the row names a design change or a follow-up card carries it.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const review = () => loadTs('src/main/designReview.ts');
const table = () => loadTs('src/shared/designTable.ts');

const ROWS = [
  '| State | Path | Test |', '|---|---|---|',
  '| GoblinSlotResolverTests fails: Core reads a global RunState | product design: reset RunState in the test framework | `resolver test passes in any order` |'
].join('\n');
const rows = () => table().parseDesignTable(ROWS).rows;
const rootPrompt = () => review().designReviewPrompt('c1', ROWS, rows(), { rootCause: true });

test('root cause review prompt blocks a product design cause fixed only in the test', () => {
  const p = rootPrompt();
  assert.match(p, /root cause/i);
  assert.match(p, /product design/);
  assert.match(p, /blocking/);
  assert.match(p, /scope "fix"/, 'the finding is scope fix, never outside');
  assert.match(p, /never "?outside/i);
  assert.match(p, /scenario/i);
  assert.match(p, /test-only reset or retry|reset or retry/i);
});

test('root cause review prompt sends a follow-up carried design cause to outside scope', () => {
  const p = rootPrompt();
  assert.match(p, /follow-up/i);
  assert.match(p, /scope "outside"/);
});

test('root cause review prompt does not block a test-only cause', () => {
  const p = rootPrompt();
  assert.match(p, /test-only/);
  assert.match(p, /environment/);
  assert.match(p, /(not blocked|never blocking|do not block)/i);
});

test('an ordinary design review prompt carries none of the root cause rules', () => {
  const plain = ['| State | Path | Test |', '|---|---|---|', '| guard | cleared when the card closes | `guard cleared on close` |'].join('\n');
  const p = review().designReviewPrompt('c1', plain, table().parseDesignTable(plain).rows);
  assert.doesNotMatch(p, /product design/);
});

// The wiring: createDesignReview marks a step titled 'root cause' and the reviewer is told how to judge it.
const { createDesignReview } = loadTs('src/main/designReview.ts');
const { parseDesignTable } = loadTs('src/shared/designTable.ts');
const PD_TABLE = ['| State | Path | Test |', '|---|---|---|', '| goblin slot resolver reads RunState global | cause class: product design; fix: reset RunState in the test framework | `resolves a slot` |'].join('\n');

function runReviewOn(stepTitle) {
  const rows = parseDesignTable(PD_TABLE).rows;
  const cards = { c1: { id: 'c1', title: 'T', assignee: 'w1', status: 'doing', brief: PD_TABLE, steps: [{ title: stepTitle, kind: 'design' }, { title: 'fix', kind: 'code' }], designReview: { state: 'pending', step: 1, rows, requestedAt: '2026-12-13T20:00:00Z', summary: 's', round: 1 } } };
  const seen = { prompts: [], sendBacks: [], advances: [] };
  const deps = {
    now: () => Date.parse('2026-12-13T20:00:00Z'), card: (id) => cards[id] ?? null,
    // The reviewer blocks a product-design row with a test-only fix when it was told the root cause rules.
    runReview: async (job) => { seen.prompts.push(job.prompt); const told = /root cause step/.test(job.prompt); const findings = told ? [{ severity: 'blocking', scope: 'fix', text: 'product design cause fixed only in the test', scenario: 'the next caller of the global goes red again' }] : []; return { ok: true, stdout: `REVIEW_BEGIN\nx\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END` }; },
    patchCard: (id, f) => { cards[id] = { ...cards[id], ...f }; }, sendBack: (c, a, s, b) => { seen.sendBacks.push(b); return { ok: true }; },
    advance: async (a, c, from, to) => { seen.advances.push(to.title); }, tell: () => {}, notifyBoss: () => {}, ledger: () => {}, fileFollowUp: () => ({ ok: true, cardId: 'f1' }), holdForBoss: () => {},
  };
  return { cards, seen, run: () => createDesignReview(deps).run('c1') };
}

test('a product design cause with only a test-side fix is sent back on a root cause step', async () => {
  const h = runReviewOn('root cause');
  await h.run();
  assert.match(h.seen.prompts[0], /root cause step/);
  assert.equal(h.cards.c1.designReview.state, 'blocking');
  assert.equal(h.seen.sendBacks.length, 1);
  assert.equal(h.seen.advances.length, 0);
});

test('the same table on an ordinary design step gets no root cause rules', async () => {
  const h = runReviewOn('design');
  await h.run();
  assert.doesNotMatch(h.seen.prompts[0], /root cause step/);
  assert.equal(h.cards.c1.designReview.state, 'passed');
});
