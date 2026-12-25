'use strict';

// Card 607: a research card with no project or branch finishes from a non-git scratch dir; a code card there is still refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { finishCard } = loadTs('src/main/workerTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { reviewGateReason } = loadTs('src/main/harnessFfMerge.ts');
const CARD = 'task-20261221000000-607';
const AGENT = 'bulbasaur-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

function rig(t, card) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-norepo-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', ...card }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-scratch-'));
  t.after(() => rmTree(scratch));
  const seen = [];
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  return { root, outbox, seen, ctx: { hiveRoot: root, agentId: AGENT, cwd: scratch } };
}

/** finish_card's patch as the harness applies it, on the card as it stood before the call. */
function applied(r, card) {
  const plan = planTaskMessage({ act: 'task-patch', sender: AGENT, isBoss: false, now: '2026-12-21T00:00:00.000Z', tasks: [{ id: CARD, assignee: AGENT, status: 'doing', notes: 'old note', ...card }], body: r.seen[0].body });
  assert.equal(plan.ok, true, plan.reason);
  return plan;
}

for (const report of ['Fixed both review requested changes; 40 pass.', 'no taste review pending']) {
  test(`an old result reading "${report}" moves to the notes without holding the merge`, async (t) => {
    const r = rig(t, { kind: 'research', result: report });
    const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's one line' }, r.ctx, fast);
    assert.ok(!res.isError, res.content[0].text);
    const { patch } = applied(r, { kind: 'research', result: report });
    assert.ok(patch.notes.startsWith('old note') && patch.notes.includes(report), patch.notes);
    assert.equal(patch.pendingGate, undefined);
    assert.equal(reviewGateReason({ kind: 'research', ...patch }, 's one line'), null);
  });
}

test('a gate the worker writes in its own note still holds the merge', () => {
  const plan = planTaskMessage({ act: 'task-patch', sender: AGENT, isBoss: false, now: '2026-12-21T00:00:00.000Z', tasks: [{ id: CARD, assignee: AGENT, status: 'doing' }], body: { id: CARD, notesAppend: 'review pending' } });
  assert.equal(plan.ok, true, plan.reason);
  assert.match(reviewGateReason({ kind: 'research', ...plan.patch }, 's'), /pending review gate/);
});

test('a no-repo research card finishes from a non-git scratch dir', async (t) => {
  const r = rig(t, { kind: 'research' });
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.result, 's');
  assert.ok(fs.readdirSync(r.outbox).some((n) => n.includes('done-')));
});

test('a code card with a project in a non-git dir is still refused', async (t) => {
  const r = rig(t, { kind: 'code', project: 'PokeCamp', branch: 'x/y' });
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.equal(r.seen.length, 0);
});

test('a longer result already on the card moves to the notes, not away', async (t) => {
  const report = '## Report\nline two: measured 4 limits\nline three';
  const r = rig(t, { kind: 'research', result: report });
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's one line' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.result, 's one line');
  assert.ok(applied(r, { kind: 'research', result: report }).patch.notes.includes(report));
});

test('a result the summary already holds adds no note', async (t) => {
  const r = rig(t, { kind: 'research', result: 'same line' });
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'same line' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(applied(r, { kind: 'research', result: 'same line' }).patch.notes, undefined);
});
