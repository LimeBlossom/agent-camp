'use strict';

// Card 853: a finish_card done whose body carries node TAP totals routes, and a file the outbox router leaves
// in place logs one outbox-skip row naming the file and the reason (again only when the reason changes).

const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const card = (id) => ({ id, status: 'doing', assignee: 'w1', title: 'T', steps: [{ title: 'work', kind: 'research' }], dependsOn: [], createdAt: '2026-12-14T00:00:00Z', brief: 'did it', notes: '' });

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-outbox-skip-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([card('card-1')]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  return { hive, outbox };
}

const skips = (hive, file) => hive.logTail(500).filter((e) => e.kind === 'outbox-skip' && e.file === file);

// Guard, not the reproducer: on a plain doing card this routed before the fix too. The 2476 dones were review-passed
// cards whose done went to the Camp suite queue (suite-queued at place 115-120) and sat there unannounced; the tests
// below cover that.
test('a finish_card done whose body carries # tests / # pass / # fail lines routes to the Boss', async (t) => {
  const { hive, outbox } = await floor(t);
  const f = '1797266191154-000003-done-card-1.json';
  fs.writeFileSync(path.join(outbox, f), JSON.stringify({
    to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1: fixed it',
    body: 'fixed it\n# tests 12\n# pass 12\n# fail 0\nTests: node --test test/x.test.cjs\nBrief is on the card.'
  }));
  hive.routeOnce();
  const got = handledDones(hive).find((m) => m.act === 'done');
  assert.ok(got, 'the done reached the Boss');
  assert.equal(got.cardId, 'card-1');
  assert.match(got.body, /# pass 12/);
  assert.equal(fs.existsSync(path.join(outbox, f)), false, 'the done left the outbox');
  assert.equal(skips(hive, f).length, 0);
});

test('a malformed file still settling logs one outbox-skip row with the reason', async (t) => {
  const { hive, outbox } = await floor(t);
  const f = 'half.json';
  fs.writeFileSync(path.join(outbox, f), '{"to":"boss","act":"done","body":', 'utf8');
  hive.routeOnce();
  hive.routeOnce();
  assert.equal(fs.existsSync(path.join(outbox, f)), true, 'kept while it settles');
  assert.deepEqual(skips(hive, f).map((e) => [e.from, e.reason]), [['w1', 'still-writing']]);
});

test('a done waiting in the Camp suite queue logs once per stay, and afresh after it leaves', async (t) => {
  const { hive, outbox } = await floor(t);
  const f = '1797266500000-000009-done-card-1.json';
  const full = path.join(outbox, f);
  fs.writeFileSync(full, JSON.stringify({ to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1: x', body: 'x' }));
  hive.campSuiteOutbox.set(full, null);
  hive.routeOnce();
  hive.routeOnce();
  assert.equal(fs.existsSync(full), true);
  assert.deepEqual(skips(hive, f).map((e) => e.reason), ['camp-suite-queued']);
  fs.rmSync(full);
  hive.routeOnce();
  fs.writeFileSync(full, JSON.stringify({ to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1: x', body: 'x' }));
  hive.routeOnce();
  assert.equal(skips(hive, f).length, 2, 'a new file at the same path logs again');
});

test('a done queued for the Camp suite notes its card once per head, so the worker knows it is not lost', async (t) => {
  const { hive, outbox } = await floor(t);
  hive.setFfMergeDeps({ repos: { Camp: outbox }, git: () => { throw new Error('no git'); } });
  const full = path.join(outbox, '1797266191154-000003-done-card-1.json');
  const plan = { repo: outbox, target: 'lime/local', branch: 'w1/card-1', worktree: outbox, base: '1', candidate: '923bc358c252bbda' };
  hive.campSuiteLane = new Promise(() => {}); // a deep queue: the job never reaches the front in this test
  hive.queueCampSuite(plan, () => true, () => {}, undefined, { agentId: 'w1', cardId: 'card-1', full });
  hive.queueCampSuite(plan, () => true, () => {}, undefined, { agentId: 'w1', cardId: 'card-1', full });
  const notes = String(hive.cardRecord('card-1').notes);
  assert.equal(notes.match(/Done at 923bc358c is queued for the Camp suite on lime\/local/g)?.length, 1, notes);
  assert.match(notes, /do not resend it or park on a restart/);
});

test('an older done for the same card is archived as superseded with a row; the newest routes', async (t) => {
  const { hive, outbox } = await floor(t);
  const older = '1797266191154-000003-done-card-1.json';
  const newer = '1797266500000-000009-done-card-1.json';
  for (const [f, body] of [[older, 'first'], [newer, 'second']]) {
    fs.writeFileSync(path.join(outbox, f), JSON.stringify({ to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1: x', body }));
  }
  hive.routeOnce();
  assert.equal(fs.existsSync(path.join(outbox, older)), false);
  assert.equal(fs.existsSync(path.join(outbox, '.sent', `superseded-${older}`)), true);
  const rows = hive.logTail(500).filter((e) => e.kind === 'done-superseded');
  assert.deepEqual(rows.map((e) => [e.from, e.file, e.newer]), [['w1', older, newer]]);
  const dones = handledDones(hive).filter((m) => m.act === 'done');
  assert.deepEqual(dones.map((m) => m.body.split('\n')[0]), ['second']);
});
