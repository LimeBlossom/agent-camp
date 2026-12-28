'use strict';

// A reviewer's mail that names its open review card (cardId) but is not a typed done is refused back to the
// reviewer with the report shape and the findings to judge. The Boss gets nothing; other mail goes as before.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');


let mh; // the current test's memory hive, set by fixture() (node:test runs a file's tests one at a time)
async function fixture(t) {
  mh = memoryHive();
  const { hive, home } = mh;
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rev', name: 'Reviewer', provider: 'claude', role: 'Code Reviewer', cwd: home });
  const base = { dependsOn: [], createdAt: '2026-12-13T10:00:00Z', steps: [{ title: 'work', kind: 'code' }] };
  hive.writeTasks([
    { ...base, id: 'c1', title: 'Card 1', status: 'doing', assignee: 'w1' },
    { ...base, id: 'rv1', title: 'Review c1', status: 'doing', assignee: 'rev', reviewOf: { card: 'c1', round: 1, findings: [{ id: 'abc1234#1', text: 'first finding' }, { id: 'abc1234#2', text: 'second finding' }] } },
  ]);
  const send = (name, msg) => mh.store.writeText(path.join(home, 'hive', 'agents', 'rev', 'outbox', name), JSON.stringify(msg));
  const mail = (agent) => {
    const dir = path.join(home, 'hive', 'agents', agent, 'inbox');
    return mh.store.exists(dir) ? mh.store.readdir(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(mh.store.readText(path.join(dir, f)))) : [];
  };
  return { hive, home, send, mail };
}

test('a reviewer inform naming its open review card is refused to the reviewer, not mailed to the Boss', async (t) => {
  const { hive, send, mail } = await fixture(t);
  send('a.json', { to: 'boss', act: 'inform', cardId: 'rv1', subject: 'typed done', body: 'accept' });
  hive.routeOnce();
  assert.equal(mail('god-1').some((m) => m.subject === 'typed done'), false, 'Boss got the inform');
  const refusals = mail('rev').filter((m) => /not acted on/.test(m.subject || ''));
  assert.equal(refusals.length, 1);
  assert.match(refusals[0].body, /act "done"/);
  assert.match(refusals[0].body, /review/);
  assert.match(refusals[0].body, /abc1234#1/);
  assert.match(refusals[0].body, /abc1234#2/);
  const rows = hive.logTail(100);
  assert.ok(rows.some((r) => r.kind === 'review-inform-refused' && r.reviewCard === 'rv1'));
});

test('a reviewer inform naming the reviewed card is refused the same way', async (t) => {
  const { hive, send, mail } = await fixture(t);
  send('a.json', { to: 'boss', act: 'inform', cardId: 'c1', subject: 'verdict', body: 'accept' });
  hive.routeOnce();
  assert.equal(mail('god-1').some((m) => m.subject === 'verdict'), false);
  assert.equal(mail('rev').filter((m) => /not acted on/.test(m.subject || '')).length, 1);
});

test('a reviewer inform with no cardId, or another card, is delivered to the Boss', async (t) => {
  const { hive, send, mail } = await fixture(t);
  send('a.json', { to: 'boss', act: 'inform', subject: 'plain note', body: 'x' });
  send('b.json', { to: 'boss', act: 'inform', cardId: 'other', subject: 'other card', body: 'x' });
  hive.routeOnce();
  const subjects = mail('god-1').map((m) => m.subject);
  assert.ok(subjects.includes('plain note'), subjects.join('|'));
  assert.ok(subjects.includes('other card'), subjects.join('|'));
  assert.equal(mail('rev').some((m) => /not acted on/.test(m.subject || '')), false);
});

test('a worker inform naming the review card is not refused', async (t) => {
  const { hive, home, mail } = await fixture(t);
  mh.store.writeText(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'a.json'), JSON.stringify({ to: 'boss', act: 'inform', cardId: 'rv1', subject: 'worker note', body: 'x' }));
  hive.routeOnce();
  assert.ok(mail('god-1').some((m) => m.subject === 'worker note'));
});

test('the refusal lists an unjudged finding and the earlier real ones the review card carries', async (t) => {
  const { hive, home, send, mail } = await fixture(t);
  const findings = [1, 2, 3].map((n) => ({ id: `abc1234#${n}`, text: `finding ${n}` }));
  const judged = Object.fromEntries(findings.slice(0, 2).map((f) => [f.id, { verdict: 'real', missed: true }]));
  hive.writeTasks((hive.tasks().tasks).map((c) => (c.id === 'c1' ? { ...c, mergeReview: { findings }, reviewVerdicts: judged }
    : { ...c, reviewOf: { card: 'c1', round: 2, findings } })));
  mh.store.writeText(path.join(home, 'hive', 'merge-review-verdicts.json'), JSON.stringify(judged));
  send('a.json', { to: 'boss', act: 'inform', cardId: 'rv1', subject: 'typed done', body: 'accept' });
  hive.routeOnce();
  const [refusal] = mail('rev').filter((m) => /not acted on/.test(m.subject || ''));
  for (const f of findings) assert.equal(refusal.body.split(f.id).length - 1, 1, `${f.id} is listed once`);
});
