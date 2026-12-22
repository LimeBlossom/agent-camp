'use strict';

// Card 522: finish_card had no typed review field, so a reviewer closed a review card with a hand-written outbox JSON.
// On a review card finish_card takes `review`, validates it with the harness's own reviewReportError, and queues the
// same done the outbox path does. Worker cards are unchanged.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { workerToolsFor, handleWorkerToolCall, WORKER_MCP_TOOLS } = loadTs('src/main/workerTools.ts');

const HEAD = 'a'.repeat(40);
const SRC = 'task-1-src';
const RC = 'task-2-rv';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-522-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: { 'rev-1': { role: 'Code Reviewer' }, w1: {} } }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: SRC, status: 'doing', assignee: 'w1', kind: 'code', steps: [{ title: 'work', kind: 'code' }] },
    { id: RC, status: 'doing', assignee: 'rev-1', reviewOf: { card: SRC, head: HEAD } },
    { id: 'task-3-own', status: 'doing', assignee: 'rev-1', kind: 'code' }
  ] }));
  const outboxDir = path.join(root, 'agents', 'rev-1', 'outbox');
  const call = (args) => handleWorkerToolCall('finish_card', args, { hiveRoot: root, agentId: 'rev-1', cwd: root, outboxDir }, { timeoutMs: 500, pollMs: 10, graceMs: 50 });
  const outbox = () => (fs.existsSync(outboxDir) ? fs.readdirSync(outboxDir).map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8'))) : []);
  return { root, call, outbox };
}

const review = () => ({ card: SRC, head: HEAD, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'checked' }], tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'fixture' }, leftovers: [] });

test('only the reviewer sees the review property on finish_card', (t) => {
  const f = fixture(t);
  const finish = (list) => list.find((x) => x.name === 'finish_card');
  assert.ok(finish(workerToolsFor(f.root, 'rev-1')).inputSchema.properties.review);
  assert.ok(!finish(workerToolsFor(f.root, 'w1')).inputSchema.properties.review);
  assert.ok(!finish(WORKER_MCP_TOOLS).inputSchema.properties.review);
});

test('a valid review on a review card queues the done with the typed review and no git gates', async (t) => {
  const f = fixture(t);
  const res = await f.call({ cardId: RC, brief: 'accepted', summary: 'accept', review: review() });
  assert.notEqual(res.isError, true, res.content[0].text);
  const out = f.outbox();
  assert.equal(out.length, 1);
  assert.equal(out[0].to, 'boss');
  assert.equal(out[0].act, 'done');
  assert.equal(out[0].cardId, RC);
  assert.deepEqual(out[0].review, review());
});

test('a missing review on a review card is refused naming the field', async (t) => {
  const f = fixture(t);
  const res = await f.call({ cardId: RC, brief: 'b', summary: 's' });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /review/);
  assert.deepEqual(f.outbox(), []);
});

test('an invalid review shape is refused with the harness reason', async (t) => {
  const f = fixture(t);
  const bad = { ...review(), verdict: 'maybe' };
  const res = await f.call({ cardId: RC, brief: 'b', summary: 's', review: bad });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /review\.verdict must be/);
  const other = await f.call({ cardId: RC, brief: 'b', summary: 's', review: { ...review(), card: 'task-9-other' } });
  assert.equal(other.isError, true);
  assert.match(other.content[0].text, /task-9-other/);
  assert.deepEqual(f.outbox(), []);
});

test('an unreadable source card fails closed and sends nothing', async (t) => {
  const f = fixture(t);
  const tasks = JSON.parse(fs.readFileSync(path.join(f.root, 'tasks.json'), 'utf8'));
  tasks.tasks = tasks.tasks.filter((x) => x.id !== SRC);
  fs.writeFileSync(path.join(f.root, 'tasks.json'), JSON.stringify(tasks));
  const res = await f.call({ cardId: RC, brief: 'b', summary: 's', review: review() });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, new RegExp(SRC));
  assert.deepEqual(f.outbox(), []);
});
