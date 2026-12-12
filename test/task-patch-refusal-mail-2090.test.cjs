'use strict';

// 2090: a task-patch sent through a camp tool (patch_card / create_card) waits on its receipt and
// returns the refusal to the caller, so the harness must not mail the same refusal to the sender
// again. A raw outbox task-patch (no receipt, no tool waiting) still mails the refusal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'refusal-mail-2090-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([
    { id: 'mine', title: 'Mine', assignee: 'worker-1', status: 'doing', dependsOn: [], priority: 'high', createdAt: '2026-12-06T07:00:00.000Z', notes: '' },
  ]);
  const outbox = path.join(home, 'hive', 'agents', 'worker-1', 'outbox');
  const inboxFiles = () => hive.inbox('worker-1');
  /** Writes one outbox file from worker-1 and routes it; returns the receipt when one was asked for. */
  const send = async (name, msg) => {
    fs.writeFileSync(path.join(outbox, name + '.json'), JSON.stringify(msg));
    await hive.routeOnce();
    const receipt = path.join(outbox, '.receipts', (msg.receiptId ?? '') + '.json');
    return msg.receiptId && fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, 'utf8')) : undefined;
  };
  return { home, hive, outbox, inboxFiles, send };
}

// A worker may not close a card: this patch is refused.
const REFUSED_PATCH = { to: 'harness', act: 'task-patch', body: { id: 'mine', status: 'done' } };

test('a refused task-patch sent through a camp tool (receiptId) sends the sender no inbox mail', async (t) => {
  const r = await rig(t);
  const receipt = await r.send('tool-patch', { ...REFUSED_PATCH, receiptId: 'tool-patch-1' });
  assert.equal(receipt.outcome, 'refused', 'the tool gets the refusal through its receipt');
  assert.ok(receipt.reason, 'with a reason');
  assert.deepEqual(r.inboxFiles(), [], 'and the sender is not mailed the same refusal again');
});

test('a refused raw outbox task-patch (no receiptId) still mails the refusal to the sender', async (t) => {
  const r = await rig(t);
  await r.send('raw-patch', REFUSED_PATCH);
  const mail = r.inboxFiles();
  assert.equal(mail.length, 1, 'one refusal mail');
  assert.match(mail[0].subject, /task-patch refused for mine: /);
});

test('a refused task-create sent with a receiptId sends the sender no inbox mail', async (t) => {
  const r = await rig(t);
  const create = { to: 'harness', act: 'task-create', body: { id: 'new-card', title: 'New', assignee: 'worker-1', project: 'PokeCamp', priority: 'low', description: 'd' } };
  const receipt = await r.send('tool-create', { ...create, receiptId: 'tool-create-1' });
  assert.equal(receipt.outcome, 'refused', 'a worker cannot create a card; the tool gets the refusal');
  assert.match(receipt.reason, /only the Boss creates cards/);
  assert.deepEqual(r.inboxFiles(), [], 'and the sender is not mailed the same refusal again');
});

test('a refused task-patch with a malformed receiptId is not awaited, so the sender is still mailed', async (t) => {
  const r = await rig(t);
  const receipt = await r.send('bad-receipt', { ...REFUSED_PATCH, receiptId: 'bad id!' });
  assert.equal(receipt, undefined, 'no receipt is written for a malformed receiptId');
  const mail = r.inboxFiles();
  assert.equal(mail.length, 1, 'one refusal mail');
  assert.match(mail[0].subject, /task-patch refused for mine: /);
});

test('a refused task-patch whose receipt cannot be written still mails the refusal to the sender', async (t) => {
  const r = await rig(t);
  // A file where the receipts folder belongs makes the receipt write fail.
  fs.writeFileSync(path.join(r.outbox, '.receipts'), 'not a folder');
  const receipt = await r.send('blocked-receipt', { ...REFUSED_PATCH, receiptId: 'blocked-1' });
  assert.equal(receipt, undefined, 'the receipt could not be written');
  const mail = r.inboxFiles();
  assert.equal(mail.length, 1, 'the refusal reason still reaches the sender');
  assert.match(mail[0].subject, /task-patch refused for mine: /);
});
