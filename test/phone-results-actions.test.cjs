'use strict';

// The phone Results tab gets the desktop's three actions through one code path: the phone routes call
// the same hive functions the desktop IPC handlers do. Reopen is new on both.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

const AT = '2026-12-08T20:00:00.000Z';
const TEXT = 'Shipped the palette.';

async function floor(t, status = 'done') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-phone-results-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'audit', title: 'Felt audit', assignee: 'w1', status, project: 'WWR', priority: 'medium', dependsOn: [], notes: 'earlier', branch: 'w1/audit', results: [{ text: TEXT, label: 'check', at: AT }] }]);
  return { hive, card: () => hive.tasks().tasks.find((x) => x.id === 'audit') };
}

function phone(deps) {
  let handler;
  const full = { token: () => 'tok', state: () => ({ agents: [] }), tasks: () => ({ tasks: [] }), patchTask: () => true, sendToGod() {}, enqueue: () => true, roots: () => [], ...deps };
  const oc = http.createServer, oi = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(full));
  } finally { http.createServer = oc; os.networkInterfaces = oi; }
  return (p, body) => new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url: p, method: 'POST', headers: { authorization: 'Bearer tok' } });
    req.destroy = () => reject(new Error('destroyed'));
    let status;
    handler(req, { writeHead(c) { status = c; }, setHeader() {}, end(raw) { resolve({ status, json: JSON.parse(String(raw)) }); } });
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
}

test('Reopen sets a done card back to todo, notes who reopened it and why, and mails its assignee', async (t) => {
  const { hive, card } = await floor(t);
  const r = hive.reopenResultCard('audit', AT, 'the plate is still cream');
  assert.equal(r.ok, true, r.error);
  assert.equal(card().status, 'todo');
  assert.match(String(card().notes), /Lime reopened/);
  assert.match(String(card().notes), /the plate is still cream/);
  assert.equal(card().sendBacks, 1);
  const mail = hive.inbox('w1');
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /the plate is still cream/);
});

test('Reopen without a reason still reopens and says Lime reopened it', async (t) => {
  const { hive, card } = await floor(t);
  assert.equal(hive.reopenResultCard('audit', AT, '').ok, true);
  assert.equal(card().status, 'todo');
  assert.match(String(card().notes), /Lime reopened/);
});

test('Reopen refuses a card that is not done and leaves it alone', async (t) => {
  const { hive, card } = await floor(t, 'doing');
  const r = hive.reopenResultCard('audit', AT, 'x');
  assert.equal(r.ok, false);
  assert.equal(card().status, 'doing');
  assert.equal(hive.inbox('w1').length, 0);
});

test('a reopened card whose branch already merged drops the merged record so the next clone starts fresh from base', async (t) => {
  const { hive, card } = await floor(t);
  hive.writeTasks(hive.tasks().tasks.map((x) => ({ ...x, replayedHead: 'abc1234', review: { requestedAt: AT, merged: { head: 'abc1234', target: 'lime/local' } } })));
  assert.equal(hive.reopenResultCard('audit', AT, 'again').ok, true);
  assert.equal(card().status, 'todo');
  assert.equal(card().replayedHead, undefined);
  assert.equal(card().review?.merged, undefined);
});

test('phone POST /api/results/reopen calls the shared reopen handler', async (t) => {
  const calls = [];
  const post = phone({ resultReopen: (...a) => { calls.push(a); return { ok: true }; } });
  const r = await post('/api/results/reopen', { cardId: 'audit', at: AT, reason: 'why' });
  assert.equal(r.json.ok, true);
  assert.deepEqual(calls, [['audit', AT, 'why']]);
});

test('phone POST /api/results/reply calls the shared reply handler and refuses empty text', async (t) => {
  const calls = [];
  const post = phone({ resultReply: (...a) => { calls.push(a); return { ok: true, assignee: 'w1', boss: true }; } });
  assert.equal((await post('/api/results/reply', { cardId: 'audit', at: AT, text: '  ' })).json.ok, false);
  assert.equal(calls.length, 0);
  assert.equal((await post('/api/results/reply', { cardId: 'audit', at: AT, text: 'hi' })).json.ok, true);
  assert.deepEqual(calls, [['audit', AT, 'hi']]);
});

test('phone POST /api/results/follow-up calls the shared follow-up handler', async (t) => {
  const calls = [];
  const post = phone({ resultFollowUp: (...a) => { calls.push(a); return { ok: true, cardId: 'followup-audit' }; } });
  const r = await post('/api/results/follow-up', { cardId: 'audit', at: AT, text: 'do more' });
  assert.equal(r.json.cardId, 'followup-audit');
  assert.deepEqual(calls, [['audit', AT, 'do more']]);
});

test('the same hive functions serve phone and desktop: follow-up links the source and quotes the result', async (t) => {
  const { hive } = await floor(t);
  const post = phone({ resultFollowUp: (c, a, n) => hive.followUpFromResult(c, a, n) });
  const r = await post('/api/results/follow-up', { cardId: 'audit', at: AT, text: 'make it lime' });
  assert.equal(r.json.ok, true);
  const f = hive.tasks().tasks.find((x) => x.id === r.json.cardId);
  assert.equal(f.followUpOf, 'audit');
  assert.ok(String(f.description).includes(TEXT));
});

test('the phone page offers Reopen, Make follow-up card and Reply on each result', () => {
  for (const s of ['/api/results/reopen', '/api/results/reply', '/api/results/follow-up', 'Reopen', 'Make follow-up card', 'Reply']) {
    assert.ok(PHONE_PAGE.includes(s), `page has ${s}`);
  }
});
