'use strict';

// Card 1326: a passed design's leftover findings go on the card's own brief (tests-step requirement, assignee mailed)
// while its tests step has not run; only a card past its tests step gets a follow-up card, and that one is in the pool.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const table = () => loadTs('src/shared/designTable.ts');
const review = () => loadTs('src/main/designReview.ts');

const NOW = '2026-12-13T12:00:00Z';
const STEPS = [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }];
const TABLE = ['## Design', '| State | Path | Test |', '|---|---|---|', '| a | set on done | `set on done` |'].join('\n');
const out = (findings) => ({ ok: true, stdout: `REVIEW_BEGIN\nF.\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\nREVIEW_END` });
const outside = (text) => ({ severity: 'blocking', text, scope: 'outside', scenario: 'a worker hits the gap' });

function harness(cardOver = {}, round = 1) {
  const rows = table().parseDesignTable(TABLE).rows;
  const dr = { state: 'pending', step: 1, rows, requestedAt: NOW, round };
  const cards = { c1: { id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, steps: STEPS, brief: TABLE, designReview: dr, ...cardOver } };
  const calls = { tells: [], followUps: [], sendBacks: [], boss: [] };
  const r = review().createDesignReview({
    now: () => Date.parse(NOW), card: (id) => cards[id] ?? null,
    runReview: async () => calls.next,
    patchCard: (id, fields) => { cards[id] = { ...cards[id], ...fields }; },
    sendBack: (...a) => { calls.sendBacks.push(a); return { ok: true }; },
    advance: async () => {},
    tell: (agentId, cardId, text, subject) => { calls.tells.push({ agentId, cardId, text, subject }); },
    notifyBoss: (subject, body) => { calls.boss.push({ subject, body }); },
    ledger: () => {},
    fileFollowUp: (cardId, findings) => { calls.followUps.push({ cardId, findings }); return { ok: true, cardId: 'followup-' + cardId }; },
  });
  return { r, cards, calls };
}

test('a passed design with leftovers and the tests step not started appends them to the brief, mails the assignee, files no follow-up card', async () => {
  const { r, cards, calls } = harness();
  calls.next = out([outside('the gate re-keys its own holds'), outside('ledger unreadable arm')]);
  await r.run('c1');
  assert.equal(cards.c1.designReview.state, 'passed');
  assert.ok(cards.c1.brief.startsWith(TABLE), 'the original brief is kept');
  assert.match(cards.c1.brief, /Design review round 1 leftovers[^\n]*tests-step requirement/);
  assert.match(cards.c1.brief, /1\. the gate re-keys its own holds\n2\. ledger unreadable arm/);
  assert.equal(calls.followUps.length, 0, 'no follow-up card');
  assert.equal(calls.tells.length, 1);
  assert.equal(calls.tells[0].agentId, 'w1');
  assert.match(calls.tells[0].subject, /leftovers/);
  assert.equal(cards.c1.designReview.followUp, review().BRIEF_LEFTOVERS);
});

test('leftovers on a card past its tests step file one follow-up card and leave the brief alone', async () => {
  for (const over of [{ status: 'review' }, { testsReady: { branch: 'b', head: 'a'.repeat(40) } }, { stepsDone: [{ step: 2, summary: 't', at: NOW }] }]) {
    const { r, cards, calls } = harness(over);
    calls.next = out([outside('a gap')]);
    await r.run('c1');
    assert.equal(calls.followUps.length, 1, JSON.stringify(over));
    assert.equal(cards.c1.brief, TABLE, 'brief untouched');
    assert.equal(calls.tells.length, 0);
    assert.equal(cards.c1.designReview.followUp, 'followup-c1');
  }
});

test('the follow-up card the harness files is in the pool, not on the Boss', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/main/hiveRework.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export function followUpFromDesignReview'));
  const line = fn.split('\n').find((l) => l.includes('followUpOf: cardId'));
  assert.match(line, /assignment: 'pool'/);
  assert.doesNotMatch(line, /assignee: godId/);
});

test('two rounds of leftovers append one entry each; a repeated round adds no duplicate', async () => {
  const { r, cards, calls } = harness({}, 1);
  calls.next = out([outside('first gap')]);
  await r.run('c1');
  // the worker resends the design: round 2, same card
  cards.c1 = { ...cards.c1, designReview: { ...cards.c1.designReview, state: 'pending', requestedAt: NOW, round: 2 }, stepsDone: [] };
  calls.next = out([outside('second gap')]);
  await r.run('c1');
  const count = (re) => (cards.c1.brief.match(re) || []).length;
  assert.equal(count(/Design review round 1 leftovers/g), 1);
  assert.equal(count(/Design review round 2 leftovers/g), 1);
  assert.match(cards.c1.brief, /first gap/);
  assert.match(cards.c1.brief, /second gap/);
  // the same round again (a retry after a failed run) must not repeat its entry or mail
  cards.c1 = { ...cards.c1, designReview: { ...cards.c1.designReview, state: 'pending', round: 2 }, stepsDone: [] };
  const tells = calls.tells.length;
  await r.run('c1');
  assert.equal(count(/Design review round 2 leftovers/g), 1);
  assert.equal(calls.tells.length, tells, 'no second mail');
  assert.equal(calls.followUps.length, 0);
});

test('a card with no tests step files the follow-up card, not a brief entry', async () => {
  const { r, cards, calls } = harness({ steps: [{ title: 'design', kind: 'design' }, { title: 'work', kind: 'code' }] });
  calls.next = out([outside('a gap')]);
  await r.run('c1');
  assert.equal(calls.followUps.length, 1);
  assert.equal(cards.c1.brief, TABLE);
});

test('the brief entry does not claim the table passed', async () => {
  const { r, cards, calls } = harness();
  calls.next = out([outside('a gap')]);
  await r.run('c1');
  assert.doesNotMatch(cards.c1.brief, /passed the table/);
});
