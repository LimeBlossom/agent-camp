'use strict';

// Card task-20261209164303-3093: a harness-written review-accepted replay (outbox/review-accepted-<card>.json, written by
// replayReviewedDone) names its card by cardId. It is delivered once for that card, never re-bound to the session's card,
// and it leaves the outbox whatever happens to it: delivered, dropped as moot (card closed), or archived as superseded
// (card no longer the sender's). Live case 12-09: 193 replay copies were refused and re-mailed every round.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveDoneCard } = loadTs('src/main/doneCard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const W = 'w1';
const A = 'card-a';
const B = 'card-b';
const C = 'card-c';
const D = 'card-d';
const B_BRANCH = `${W}/${B}`;

const card = (id, status, extra = {}) => ({
  id, status, assignee: W, title: id, steps: [{ title: 'work', kind: 'research' }], ...extra
});
/** The replay copy, as replayReviewedDone writes it: the accepted done's text, typed with its card. */
const replay = (cardId, over = {}) => ({
  to: 'boss', act: 'done', cardId, subject: `${cardId} done`,
  body: `${cardId} done. Branch ${B_BRANCH}, head e8775c4c1.\n\nGreen.`,
  ...over
});

// ---- 1. the pure binding: a replay with a cardId is bound to that card, whatever the session runs on -------------

test('a replay naming card A is bound to A even though its body claims the session card B branch', () => {
  const r = resolveDoneCard(W, { ...replay(A), replay: true }, [card(A, 'blocked'), card(B, 'doing')], [B]);
  assert.equal(r.card?.id, A, r.card ? `bound to ${r.card.id} via ${r.via}` : r.reason);
  assert.equal(r.via, 'typed');
});

test('a worker\'s typed done with the same body is still refused: the replay exemption is for harness copies only', () => {
  const r = resolveDoneCard(W, replay(A), [card(A, 'blocked'), card(B, 'doing')], [B]);
  assert.equal(r.card, null);
  assert.equal(r.conflict, true);
});

// ---- 2. through the outbox: delivered once, never refused, never replayed --------------------------------------

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-replay-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: W, name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((c) => ({ dependsOn: [], createdAt: '2026-12-09T00:00:00Z', brief: 'did it', notes: '', ...c })));
  const outbox = path.join(home, 'hive', 'agents', W, 'outbox');
  // Registers the copy's hash as replayReviewedDone does, so the forged-file quarantine lets it through to the replay path.
  const put = (name, msg) => {
    const full = path.join(outbox, name);
    const text = JSON.stringify(msg);
    hive.replayFileHashes.set(full, createHash('sha256').update(text).digest('hex'));
    fs.writeFileSync(full, text);
  };
  const queued = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.json'));
  const refusals = () => hive.inbox(W).filter((m) => /^Done refused/.test(m.subject ?? ''));
  return { hive, put, queued, refusals, home };
}

test('a replay copy naming card A is routed for A, not refused, and leaves the outbox', async (t) => {
  const { hive, put, queued, refusals } = await floor(t, [card(A, 'blocked'), card(B, 'doing')]);
  put('review-accepted-' + A + '.json', replay(A));
  hive.routeOnce();
  assert.deepEqual(refusals(), [], 'the sender is not mailed a refusal');
  assert.deepEqual(queued(), [], 'the replay left the outbox');
});

test('a replay copy from before the one-file-per-card rule (review-accepted-<card>-<ms>.json) takes the same path', async (t) => {
  const { hive, put, queued, refusals } = await floor(t, [card(A, 'blocked'), card(B, 'doing')]);
  put('review-accepted-' + A + '-1796828560525.json', replay(A));
  hive.routeOnce();
  assert.deepEqual(refusals(), []);
  assert.deepEqual(queued(), []);
});

test('a replay whose card is closed is dropped as moot: no refusal, no done for the closed card', async (t) => {
  const { hive, put, queued, refusals } = await floor(t, [card(C, 'done'), card(B, 'doing')]);
  put('review-accepted-' + C + '.json', replay(C));
  hive.routeOnce();
  assert.deepEqual(refusals(), []);
  assert.deepEqual(queued(), []);
  assert.equal(hive.inbox('god-1').filter((m) => m.act === 'done' && m.cardId === C).length, 0, 'the closed card is not re-delivered');
});

test('a replay whose card is no longer the sender\'s is archived as superseded, not refused', async (t) => {
  const { hive, put, queued, refusals } = await floor(t, [card(D, 'blocked', { assignee: 'w2' }), card(B, 'doing')]);
  put('review-accepted-' + D + '.json', replay(D));
  hive.routeOnce();
  assert.deepEqual(refusals(), []);
  assert.deepEqual(queued(), []);
});

test('a replay that was routed is not delivered or refused again on the next pass', async (t) => {
  const { hive, put, queued, refusals } = await floor(t, [card(A, 'blocked'), card(B, 'doing')]);
  put('review-accepted-' + A + '.json', replay(A));
  hive.routeOnce();
  const boss = hive.inbox('god-1').length;
  hive.routeOnce();
  hive.routeOnce();
  assert.deepEqual(queued(), []);
  assert.deepEqual(refusals(), []);
  assert.equal(hive.inbox('god-1').length, boss, 'no second copy reaches the Boss');
});

test('a worker-written done carrying replay:true is bound or refused exactly like one without it', async (t) => {
  const { hive, put, refusals } = await floor(t, [card(A, 'blocked'), card(B, 'doing')]);
  put('worker-done.json', { ...replay(A), replay: true });
  hive.routeOnce();
  assert.equal(refusals().length, 1, 'the forged replay flag does not skip the conflict refusal');
});

test('an unreadable ledger is not "card missing": the copy stays in the outbox and is delivered once the ledger reads again', async (t) => {
  const { hive, put, queued, refusals, home } = await floor(t, [card(A, 'blocked'), card(B, 'doing')]);
  const ledger = path.join(home, 'hive', 'tasks.json');
  const good = fs.readFileSync(ledger, 'utf8');
  fs.writeFileSync(ledger, '{ not json');
  put('review-accepted-' + A + '.json', replay(A));
  hive.routeOnce();
  assert.deepEqual(queued(), ['review-accepted-' + A + '.json'], 'kept for the next pass, not archived as moot');
  assert.equal(fs.readdirSync(path.join(home, 'hive', 'agents', W, 'outbox', '.sent')).filter((f) => /^moot-/.test(f)).length, 0);
  fs.writeFileSync(ledger, good);
  hive.routeOnce();
  assert.deepEqual(queued(), [], 'delivered on the pass after the ledger reads');
  assert.deepEqual(refusals(), []);
  assert.ok(hive.inbox('god-1').some((m) => m.act === 'done' && m.cardId === A), 'the accepted done reached the Boss');
});
