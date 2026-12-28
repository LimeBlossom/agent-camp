'use strict';

// Review fixes for the awaited camp edit tools: a rejection still answers, a late receipt is not
// lost, stale receipts are swept, and send(rework)/archive/clear-pin/restart return the outcome.

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCallAwaited, settleToolCall } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const ARGS = { title: 'T', project: 'PokeCamp', ...HARM, assignee: 'charmander-mv1d931e', id: 'card-x' };

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-r2-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const outbox = path.join(root, 'agents', 'boss', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  return { root, outbox, ctx: { hiveRoot: root, agentId: 'boss' } };
}

/** Consume the queued edit now, answer after `delayMs` (or never). */
function lateHarness(r, delayMs, answer) {
  const iv = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((x) => x.endsWith('.json'))) {
      const p = JSON.parse(fs.readFileSync(path.join(r.outbox, f), 'utf8'));
      fs.unlinkSync(path.join(r.outbox, f));
      if (answer) setTimeout(() => fs.writeFileSync(path.join(r.outbox, '.receipts', `${p.receiptId}.json`), JSON.stringify({ receiptId: p.receiptId, ...answer(p) })), delayMs);
    }
  }, 5);
  return iv;
}

test('a rejected tool call still answers with an isError result', async () => {
  const res = await settleToolCall(Promise.reject(new Error('boom')));
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /boom/);
});

test('a receipt that lands just after the deadline, with the file already taken, is still returned', async (t) => {
  const r = rig(t);
  t.after(() => clearInterval(iv));
  const iv = lateHarness(r, 120, (p) => ({ outcome: 'applied', act: p.act, id: p.body.id, card: { id: p.body.id } }));
  const res = await handleCampMcpCallAwaited('create_card', ARGS, r.ctx, { timeoutMs: 60, graceMs: 600, pollMs: 10 });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(JSON.parse(res.content[0].text).cardId, 'card-x');
});

test('a taken edit that is never answered reports unconfirmed, never not applied', async (t) => {
  const r = rig(t);
  t.after(() => clearInterval(iv));
  const iv = lateHarness(r, 0, null);
  const res = await handleCampMcpCallAwaited('create_card', ARGS, r.ctx, { timeoutMs: 60, graceMs: 80, pollMs: 10 });
  assert.equal(res.isError, true);
  assert.match(JSON.parse(res.content[0].text).reason, /unconfirmed/);
  assert.doesNotMatch(JSON.parse(res.content[0].text).reason, /not applied/);
});

test('an applied patch returns the applied fields', async (t) => {
  const r = rig(t);
  t.after(() => clearInterval(iv));
  const iv = lateHarness(r, 0, (p) => ({ outcome: 'applied', act: p.act, id: p.body.id, applied: { status: 'blocked' } }));
  const res = await handleCampMcpCallAwaited('patch_card', { id: 'card-x', status: 'blocked' }, r.ctx, { timeoutMs: 1000, pollMs: 10 });
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.ok, true);
  assert.deepEqual(out.applied, { status: 'blocked' });
});

test('stale receipts are swept on the next call', async (t) => {
  const r = rig(t);
  const stale = path.join(r.outbox, '.receipts', 'edit-old.json');
  fs.writeFileSync(stale, '{}');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
  await handleCampMcpCallAwaited('create_card', ARGS, r.ctx, { timeoutMs: 30, graceMs: 10, pollMs: 10 });
  assert.equal(fs.existsSync(stale), false);
});

async function hive(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-r2-hive-'));
  t.after(() => rmTree(home));
  const h = new HiveManager(() => home);
  await h.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await h.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  h.setLiveAgentSource(() => []);
  h.writeTasks(tasks);
  const outbox = path.join(home, 'hive', 'agents', 'god-1', 'outbox');
  let n = 0;
  const send = async (msg) => {
    const id = `edit-r${n++}`;
    fs.writeFileSync(path.join(outbox, `${id}.json`), JSON.stringify({ ...msg, receiptId: id }));
    await h.routeOnce();
    await new Promise((r) => setTimeout(r, 30));
    const f = path.join(outbox, '.receipts', `${id}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  return { h, home, outbox, send };
}

test('the real harness answers an applied task-patch with the applied fields', async (t) => {
  const f = await hive(t, [{ id: 'c', title: 'C', assignee: 'w1', status: 'todo', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  const r = await f.send({ to: 'harness', act: 'task-patch', body: { id: 'c', priority: 'high' } });
  assert.equal(r.outcome, 'applied');
  assert.equal(r.applied.priority, 'high');
});

test('a receiptId that is not a plain token writes no receipt anywhere', async (t) => {
  const f = await hive(t, []);
  fs.writeFileSync(path.join(f.outbox, 'bad.json'), JSON.stringify({ to: 'harness', act: 'task-create', receiptId: '../../escape', body: { id: 'z', title: 'Z', assignee: 'w1', project: 'PokeCamp', ...HARM, priority: 'low', description: 'd' } }));
  await f.h.routeOnce();
  assert.equal(fs.existsSync(path.join(f.home, 'hive', 'agents', 'escape.json')), false);
  const rd = path.join(f.outbox, '.receipts');
  assert.deepEqual(fs.existsSync(rd) ? fs.readdirSync(rd) : [], []);
});

test('send with rework: refused when the card is not the recipient\'s, applied otherwise', async (t) => {
  const f = await hive(t, [{ id: 'c', title: 'C', assignee: 'w1', status: 'blocked', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  const bad = await f.send({ to: 'god-1', act: 'request', subject: 'again', body: 'b', rework: 'nope', escalate: false });
  assert.equal(bad.outcome, 'refused');
  assert.match(bad.reason, /no such card|not the recipient/);
  const good = await f.send({ to: 'w1', act: 'request', subject: 'again', body: 'b', rework: 'c', escalate: false });
  assert.equal(good.outcome, 'applied');
});

test('archive_agent and clear_pin are answered with their real outcome', async (t) => {
  const f = await hive(t, []);
  const a = await f.send({ to: 'harness', act: 'archive-agent', body: { agentId: 'nobody-here' } });
  assert.equal(a.outcome, 'refused');
  assert.ok(a.reason);
  const c = await f.send({ to: 'harness', act: 'clear-pin', body: { agentId: 'nobody-here' } });
  assert.equal(c.outcome, 'refused');
});
