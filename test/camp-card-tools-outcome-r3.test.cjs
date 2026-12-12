'use strict';

// Round 3 of the awaited camp edit tools: rework validated before delivery, explicit ok flag,
// every exit writes a receipt, restart_camp/run_credits_card answer, and the test gaps.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCallAwaited, handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

async function hive(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-r3-'));
  t.after(() => rmTree(home));
  const h = new HiveManager(() => home);
  await h.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await h.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  h.setLiveAgentSource(() => []);
  h.writeTasks(tasks);
  const outbox = path.join(home, 'hive', 'agents', 'god-1', 'outbox');
  const inbox = (who) => { const d = path.join(home, 'hive', 'agents', who, 'inbox'); return fs.existsSync(d) ? fs.readdirSync(d).filter((x) => x.endsWith('.json')) : []; };
  let n = 0;
  const send = async (msg) => {
    const id = `edit-q${n++}`;
    fs.writeFileSync(path.join(outbox, `${id}.json`), JSON.stringify({ ...msg, receiptId: id }));
    await h.routeOnce();
    await new Promise((r) => setTimeout(r, 40));
    const f = path.join(outbox, '.receipts', `${id}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  return { h, home, outbox, send, inbox };
}

const CARD = { id: 'c', title: 'C', assignee: 'w1', status: 'blocked', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' };

test('a refused rework delivers nothing, so a resend cannot double-deliver', async (t) => {
  const f = await hive(t, [CARD]);
  const r = await f.send({ to: 'god-1', act: 'request', subject: 'again', body: 'b', rework: 'nope', escalate: false });
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /no such card/);
  const delivered = f.inbox('god-1').map((x) => fs.readFileSync(path.join(f.home, 'hive', 'agents', 'god-1', 'inbox', x), 'utf8'));
  assert.equal(delivered.filter((b) => b.includes('"subject":"again"') || b.includes('"subject": "again"')).length, 0);
});

test('an applied rework reports applied and the card id', async (t) => {
  const f = await hive(t, [CARD]);
  const r = await f.send({ to: 'w1', act: 'request', subject: 'again', body: 'b', rework: 'c', escalate: false });
  assert.equal(r.outcome, 'applied');
  assert.equal(r.id, 'c');
  assert.ok(r.applied && r.applied.sendBacks === 1);
});

test('a send that throws before delivery still writes a refused receipt', async (t) => {
  const f = await hive(t, [CARD]);
  const r = await f.send({ to: 'w1', act: 'request', subject: 'again', body: 'b', rework: 'c', escalate: { reason: '' } });
  assert.ok(r, 'a receipt exists');
  assert.equal(r.outcome, 'refused');
});

test('archive_agent and clear_pin success paths are applied, not refused, from the explicit ok flag', async (t) => {
  const f = await hive(t, []);
  f.h.setClearPinHook(() => ({ ok: true, cleared: true }));
  const c = await f.send({ to: 'harness', act: 'clear-pin', body: { agentId: 'w1' } });
  assert.equal(c.outcome, 'applied');
  const a = await f.send({ to: 'harness', act: 'archive-agent', body: { agentId: 'w1' } });
  assert.equal(a.outcome, 'applied');
});

test('restart_agent receipts: ok, refused, throw, no hook', async (t) => {
  const f = await hive(t, []);
  const body = { agentId: 'w1', reason: 'stalled for an hour' };
  const noHook = await f.send({ to: 'harness', act: 'restart-agent', body });
  assert.equal(noHook.outcome, 'refused');
  f.h.setRestartAgentHook(async () => ({ ok: true }));
  assert.equal((await f.send({ to: 'harness', act: 'restart-agent', body })).outcome, 'applied');
  f.h.setRestartAgentHook(async () => ({ ok: false, error: 'busy' }));
  const refused = await f.send({ to: 'harness', act: 'restart-agent', body });
  assert.equal(refused.outcome, 'refused');
  assert.match(refused.reason, /busy/);
  f.h.setRestartAgentHook(async () => { throw new Error('kaboom'); });
  const thrown = await f.send({ to: 'harness', act: 'restart-agent', body });
  assert.equal(thrown.outcome, 'refused');
  assert.match(thrown.reason, /kaboom/);
});

test('restart_camp and run_credits_card answer with the real outcome', async (t) => {
  const f = await hive(t, []);
  f.h.setRestartCampHook(() => ({ ok: false, error: 'not now' }));
  const rc = await f.send({ to: 'harness', act: 'restart-camp', body: {} });
  assert.equal(rc.outcome, 'refused');
  assert.match(rc.reason, /not now/);
  const cc = await f.send({ to: 'harness', act: 'run-credits-card', body: { cardId: 'x' } });
  assert.equal(cc.outcome, 'refused');
});

test('a fresh receipt survives sweepStaleReceipts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-r3-sweep-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const outbox = path.join(root, 'agents', 'boss', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  const fresh = path.join(outbox, '.receipts', 'edit-fresh.json');
  fs.writeFileSync(fresh, '{}');
  await handleCampMcpCallAwaited('create_card', { title: 'T', project: 'PokeCamp', assignee: 'a', id: 'k' }, { hiveRoot: root, agentId: 'boss' }, { timeoutMs: 20, graceMs: 10, pollMs: 5 });
  assert.equal(fs.existsSync(fresh), true);
});

test('patch_card rework goes through handleCampMcpCallAwaited and returns the harness outcome', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-r3-send-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'c', title: 'C', assignee: 'w1', status: 'blocked', project: 'PokeCamp' }] }));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: 'boss', agents: { boss: { isGod: true }, w1: {} } }));
  const outbox = path.join(root, 'agents', 'boss', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  const iv = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((x) => x.endsWith('.json'))) {
      const p = JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8'));
      fs.unlinkSync(path.join(outbox, f));
      fs.writeFileSync(path.join(outbox, '.receipts', `${p.receiptId}.json`), JSON.stringify({ receiptId: p.receiptId, outcome: 'applied', act: 'task-patch', id: p.body.id }));
    }
  }, 5);
  t.after(() => clearInterval(iv));
  const res = await handleCampMcpCallAwaited('patch_card', { id: 'c', rework: { fixes: 'b', escalate: false } }, { hiveRoot: root, agentId: 'boss' }, { timeoutMs: 1000, pollMs: 10 });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(JSON.parse(res.content[0].text).ok, true);
});

test('a patch whose ledger moves under the edit reports "ledger changed under the edit"', async (t) => {
  const f = await hive(t, [{ ...CARD, status: 'todo' }]);
  const orig = f.h.patchTask.bind(f.h);
  f.h.patchTask = () => false;
  const r = await f.send({ to: 'harness', act: 'task-patch', body: { id: 'c', priority: 'high' } });
  f.h.patchTask = orig;
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /ledger changed under the edit/);
});

test('restart waits stay under a 60 s MCP client timeout', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'campTools.ts'), 'utf8');
  const wait = Number(/RESTART_WAIT_MS = ([\d_]+)/.exec(src)[1].replace(/_/g, ''));
  const grace = Number(/GRACE_MS = ([\d_]+)/.exec(src)[1].replace(/_/g, ''));
  assert.ok(wait + grace < 60_000);
  assert.ok(grace > 1_000);
});

test('swap_screenshots already returns its real result, not a queued marker', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-r3-swap-'));
  try {
    fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
    const res = handleCampMcpCall('swap_screenshots', { card_id: 'nope', images: ['/x.png'] }, { hiveRoot: root, agentId: 'boss' });
    assert.doesNotMatch(res.content[0].text, /queued/);
    assert.match(res.content[0].text, /no card nope/);
  } finally { rmTree(root); }
});
