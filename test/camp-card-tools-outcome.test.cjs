'use strict';

// Lime 2026-12-05: create_card/patch_card must return the harness's real outcome, never an
// ok:true for an edit that was refused or never applied. The tool queues the edit with a
// receiptId and waits for outbox/.receipts/<receiptId>.json.

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCallAwaited } = loadTs('src/main/campTools.ts');
const { poolWorkError } = loadTs('src/shared/poolCard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-outcome-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const outbox = path.join(root, 'agents', 'boss', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  const queued = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.json'));
  /** A stand-in harness: consumes the queued edit and answers with `answer(payload)`. */
  const harness = (answer) => setInterval(() => {
    for (const f of queued()) {
      const payload = JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8'));
      fs.unlinkSync(path.join(outbox, f));
      fs.writeFileSync(path.join(outbox, '.receipts', `${payload.receiptId}.json`), JSON.stringify({ receiptId: payload.receiptId, ...answer(payload) }));
    }
  }, 10);
  return { root, outbox, queued, harness };
}
const ARGS = { title: 'T', project: 'PokeCamp', ...HARM, assignee: 'charmander-mv1d931e', id: 'card-x' };

test('an applied create returns the real card id and the applied card', async (t) => {
  const r = rig(t);
  const h = r.harness((p) => ({ outcome: 'applied', act: p.act, id: p.body.id, card: { id: p.body.id, title: p.body.title } }));
  t.after(() => clearInterval(h));
  const res = await handleCampMcpCallAwaited('create_card', ARGS, { hiveRoot: r.root, agentId: 'boss' }, { timeoutMs: 2000 });
  assert.ok(!res.isError, res.content[0].text);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.ok, true);
  assert.equal(out.cardId, 'card-x');
  assert.equal(out.applied.title, 'T');
});

test('a refused create returns ok:false with the reason and the full refused payload', async (t) => {
  const r = rig(t);
  const h = r.harness((p) => ({ outcome: 'refused', act: p.act, id: p.body.id, reason: 'Pool cards require generic code', payload: p.body }));
  t.after(() => clearInterval(h));
  const res = await handleCampMcpCallAwaited('create_card', ARGS, { hiveRoot: r.root, agentId: 'boss' }, { timeoutMs: 2000 });
  assert.equal(res.isError, true);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.ok, false);
  assert.match(out.reason, /Pool cards require generic code/);
  assert.equal(out.payload.title, 'T');
  assert.equal(out.payload.id, 'card-x');
});

test('a refused patch returns ok:false with the reason', async (t) => {
  const r = rig(t);
  const h = r.harness((p) => ({ outcome: 'refused', act: p.act, id: p.body.id, reason: 'write the brief first', payload: p.body }));
  t.after(() => clearInterval(h));
  const res = await handleCampMcpCallAwaited('patch_card', { id: 'card-x', status: 'done' }, { hiveRoot: r.root, agentId: 'boss' }, { timeoutMs: 2000 });
  assert.equal(res.isError, true);
  assert.match(JSON.parse(res.content[0].text).reason, /brief first/);
});

test('a timeout returns ok:false "not applied" and leaves no outbox file behind', async (t) => {
  const r = rig(t);
  const res = await handleCampMcpCallAwaited('create_card', ARGS, { hiveRoot: r.root, agentId: 'boss' }, { timeoutMs: 150 });
  assert.equal(res.isError, true);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.ok, false);
  assert.match(out.reason, /not applied/);
  assert.deepEqual(r.queued(), []);
});

test('the harness answers a task-create edit with a receipt: refused carries reason and payload', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'card-tools-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([]);
  const outbox = path.join(home, 'hive', 'agents', 'god-1', 'outbox');
  const send = async (id, body) => {
    fs.writeFileSync(path.join(outbox, `${id}.json`), JSON.stringify({ to: 'harness', act: 'task-create', receiptId: id, body }));
    await hive.routeOnce();
    return JSON.parse(fs.readFileSync(path.join(outbox, '.receipts', `${id}.json`), 'utf8'));
  };
  const bad = await send('r-bad', { id: 'c-bad', title: 'x', project: 'PokeCamp', ...HARM, priority: 'low', description: 'd', assignment: 'pool', netAllow: 'example.com' });
  assert.equal(bad.outcome, 'refused');
  assert.match(bad.reason, /netAllow must be a list/);
  assert.equal(bad.payload.id, 'c-bad');
  const good = await send('r-good', { id: 'c-good', title: 'x', project: 'PokeCamp', ...HARM, priority: 'low', description: 'd', assignee: 'god-1' });
  assert.equal(good.outcome, 'applied');
  assert.equal(good.id, 'c-good');
});

test('a pool card with no kind counts as code and is accepted', () => {
  assert.equal(poolWorkError({ id: 'c', project: 'PokeCamp', ...HARM, assignment: 'pool' }), undefined);
});
