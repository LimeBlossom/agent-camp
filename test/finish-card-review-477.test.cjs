'use strict';

// Card 477: a reviewer's finish_card carries a typed review, passed through to the done so handleReviewerDone closes the review card.
// A finish_card on a review card without one is refused, naming the parameter.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { floor, REVIEWER: FLOOR_REVIEWER } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { finishCard, workerToolsFor } = loadTs('src/main/workerTools.ts');
const { reviewReportShape } = loadTs('src/shared/reviewReport.ts');

const RC = 'task-20261220000000-9100';
const SRC = 'task-20261220000000-9101';
const REVIEWER = 'rev-1';
const HEAD = 'a'.repeat(40);

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-review-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: RC, assignee: REVIEWER, status: 'doing', reviewOf: { card: SRC, round: 1 } },
    { id: SRC, assignee: 'w1', status: 'doing' },
  ] }));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: { [REVIEWER]: { role: 'Code Reviewer' } } }));
  const outbox = path.join(root, 'agents', REVIEWER, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', REVIEWER, 'inbox'), { recursive: true });
  const ctx = { hiveRoot: root, agentId: REVIEWER, cwd: root };
  const files = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.json'));
  return { ctx, outbox, files };
}

const review = { card: SRC, head: HEAD, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'checked' }, { step: 2, evidence: 'checked' }], tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'none', reason: 'none' } };
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

test('finish_card on a review card passes the typed review through on the done', async (t) => {
  const f = rig(t);
  const res = await finishCard({ cardId: RC, brief: 'accepted', summary: 'accept', review }, f.ctx, fast);
  assert.notEqual(res.isError, true, res.content[0].text);
  const done = f.files().map((n) => JSON.parse(fs.readFileSync(path.join(f.outbox, n), 'utf8'))).find((p) => p.act === 'done');
  assert.ok(done, 'a done was queued');
  assert.equal(done.cardId, RC);
  assert.deepEqual(done.review, review);
});

test('finish_card on a review card without a review is refused, naming the parameter, and sends nothing', async (t) => {
  const f = rig(t);
  const res = await finishCard({ cardId: RC, brief: 'accepted', summary: 'accept' }, f.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /review/);
  assert.match(res.content[0].text, /Nothing was committed or sent/);
  assert.deepEqual(f.files(), []);
});

test('the finish_card schema has a review parameter for the reviewer and the review card text names it', (t) => {
  const f = rig(t);
  const tool = workerToolsFor(f.ctx.hiveRoot, REVIEWER).find((x) => x.name === 'finish_card');
  assert.ok(tool.inputSchema.properties.review);
  assert.match(reviewReportShape(RC, SRC, []), /finish_card/);
});

test('a reviewer finish_card with a review closes the review card and records the verdict through handleReviewerDone', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const root = f.hive.root();
  const res = await finishCard({ cardId: rc.id, brief: 'accepted', summary: 'accept', review: f.accept() }, { hiveRoot: root, agentId: FLOOR_REVIEWER, cwd: root }, fast);
  assert.notEqual(res.isError, true, res.content[0].text);
  await Promise.resolve(f.hive.routeOnce());
  await f.settled(() => f.reviewCards().find((c) => c.id === rc.id).status === 'done', 'the review card closes');
  assert.match(String(f.reviewCards().find((c) => c.id === rc.id).result), /accept/);
  assert.equal(f.card().reviewReport.verdict, 'accept');
  assert.deepEqual(f.bossMail(), []);
});
