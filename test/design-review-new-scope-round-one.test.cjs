'use strict';

// Only round 1 may send a new gap back (designNewScopeLastRound). Seeded from card task-20261220221446-491,
// whose round 2 (design-review row ts 1797805946764) sent back a fetch-failed row gap that round 1 never listed.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const review = () => loadTs('src/main/designReview.ts');
const NOW = '2026-12-20T22:32:26Z';
const rows = [
  { state: 'mergeSync diverged', path: 'sync sees a diverged target', test: 'one Boss mail per episode' },
  { state: 'mergeSync fetch-failed', path: 'remote unreachable, proceed on the local target', test: 'fetch failure proceeds' },
];
const PRIOR = 'diverged row: the Boss-mail dedupe is never cleared when the sync later sees in-sync';
const NEW_GAP = 'fetch-failed row proceeds on the local target even when the last logged state is diverged';
const OPEN_GAP = 'the dedupe is still keyed by card, not by episode';
const finding = (text, scope) => ({ severity: 'blocking', text, scenario: `${text}: the merge is lost`, scope });

async function run(round, findings, depsOver = {}) {
  const dr = { state: 'pending', step: 1, rows, requestedAt: NOW, round, ...(round > 1 ? { priorFindings: [PRIOR], priorRows: rows } : {}) };
  const cards = { c1: { id: 'c1', title: 'T', assignee: 'w1', status: 'doing', steps: [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }], designReview: dr } };
  const calls = { prompts: [], sendBacks: [] };
  await review().createDesignReview({
    now: () => Date.parse(NOW),
    card: (id) => cards[id] ?? null,
    runReview: async (job) => { calls.prompts.push(job.prompt); return { ok: true, stdout: `REVIEW_BEGIN\nF.\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END` }; },
    patchCard: (id, fields) => { cards[id] = { ...cards[id], ...fields }; },
    sendBack: (cardId, agentId, subject, body) => { calls.sendBacks.push(body); return { ok: true }; },
    advance: async () => {},
    tell: () => {},
    notifyBoss: () => {},
    ledger: () => {},
    fileFollowUp: () => ({ ok: true, cardId: 'f1' }),
    holdForBoss: () => {},
    ...depsOver,
  }).run('c1');
  return { card: cards.c1, ...calls };
}

test('a gap round 1 did not list no longer sends the design back in round 2; it goes to the tests step', async () => {
  const r = await run(2, [finding(NEW_GAP, 'new')]);
  assert.equal(r.sendBacks.length, 0);
  assert.equal(r.card.designReview.state, 'passed');
  assert.ok(r.card.brief.includes(NEW_GAP), 'the gap is kept as a tests-step requirement');
});

test('round 1 still sends new gaps back, and a listed gap still open sends back in round 2', async () => {
  assert.equal((await run(1, [finding(NEW_GAP, 'new')])).sendBacks.length, 1);
  const r = await run(2, [finding(OPEN_GAP, 'fix'), finding(NEW_GAP, 'new')]);
  assert.equal(r.sendBacks.length, 1);
  assert.match(r.sendBacks[0], /still keyed by card/);
  assert.doesNotMatch(r.sendBacks[0], /fetch-failed/);
});

test('the reviewer is told that only round 1 may raise a new gap', async () => {
  const p = (await run(1, [])).prompts[0];
  assert.match(p, /Only round 1 can send a new gap back, so list every gap now/);
  assert.match(p, /"new" for a gap the previous findings did not list/);
});

test('the setting moves the last round for new gaps, read at each review', async () => {
  const r = await run(2, [finding(NEW_GAP, 'new')], { newScopeLastRound: () => 2 });
  assert.equal(r.sendBacks.length, 1);
  assert.match(r.prompts[0], /New gaps send back through round 2/);
});

test('a bad setting falls back to the default', async () => {
  assert.equal(review().DESIGN_NEW_SCOPE_LAST_ROUND, 1);
  for (const bad of [0, -1, 1.5, '3', null, Number.NaN, undefined]) {
    const r = await run(2, [finding(NEW_GAP, 'new')], { newScopeLastRound: () => bad });
    assert.equal(r.sendBacks.length, 0, String(bad));
  }
});
