'use strict';

// Card 1183's design ran 27 review rounds in 67 minutes: "fix"-scope findings had no bound. From
// DESIGN_REVIEW_ROUND_CAP a still-blocking review parks the card for the Boss instead of sending it back, the
// worker cannot queue another round, and the Boss's rework allows one more.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { createDesignReview, DESIGN_REVIEW_ROUND_CAP } = loadTs('src/main/designReview.ts');
const { parseDesignTable } = loadTs('src/shared/designTable.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-13T12:00:00Z';
const TABLE = ['| State | Path | Test |', '|---|---|---|', '| bossTriage | set on a declined merge | `triage set on decline` |'].join('\n');
const BLOCKING = { ok: true, stdout: 'REVIEW_BEGIN\n```json\n{"findings": [{"severity": "blocking", "scope": "fix", "text": "bossTriage has no path for an escalated card", "scenario": "an escalated card keeps bossTriage set, so it never leaves the Boss lane"}]}\n```\nREVIEW_END' };

async function floor(t, round) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-design-round-cap-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', priority: 'medium', dependsOn: [], createdAt: NOW,
    steps: [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }],
    brief: TABLE,
    designReview: { state: 'pending', step: 1, rows: parseDesignTable(TABLE).rows, requestedAt: NOW, round }
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c1');
  const calls = { sendBacks: 0, ledger: [] };
  const review = createDesignReview({
    now: () => Date.parse(NOW),
    card: () => card() ?? null,
    runReview: async () => BLOCKING,
    patchCard: (id, fields) => { hive.patchTask(id, fields, { actor: 'harness' }); },
    sendBack: (cardId, agentId, subject, body) => { calls.sendBacks++; return hive.sendDesignBack(cardId, agentId, subject, body); },
    advance: async () => { throw new Error('a blocking review must not advance'); },
    tell: () => {},
    notifyBoss: () => {},
    fileFollowUp: (cardId, findings) => hive.followUpFromDesignReview(cardId, findings),
    holdForBoss: (cardId, r, findings) => hive.holdDesignForBoss(cardId, r, findings),
    ledger: (row) => { calls.ledger.push(row); }
  });
  return { hive, card, review, calls };
}

const workerStepDone = (cards) => planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: cards, body: { id: 'c1', stepDone: { step: 1, summary: 'revised table' } } });

test('below the cap a blocking design review still sends the design back', async (t) => {
  const { card, review, calls } = await floor(t, DESIGN_REVIEW_ROUND_CAP - 1);
  await review.run('c1');
  assert.equal(calls.sendBacks, 1);
  assert.notEqual(card().designReview.held, true);
  assert.equal(card().bossTriage, undefined);
});

test('at the cap a blocking design review holds the card for the Boss, and the worker cannot queue another round', async (t) => {
  const { hive, card, review, calls } = await floor(t, DESIGN_REVIEW_ROUND_CAP);
  await review.run('c1');
  assert.equal(calls.sendBacks, 0, 'no send-back at the cap');
  const c = card();
  assert.equal(c.designReview.state, 'blocking');
  assert.equal(c.designReview.held, true);
  assert.match(String(c.bossTriage?.reason), /design review still blocking after 5 rounds/);
  assert.equal(calls.ledger.at(-1).held, true);
  const plan = workerStepDone(hive.tasks().tasks);
  assert.equal(plan.ok, false);
  assert.match(String(plan.reason), /held for the Boss/);
});

test("the Boss's rework clears the hold, so the next stepDone queues one more round", async (t) => {
  const { hive, card, review } = await floor(t, DESIGN_REVIEW_ROUND_CAP);
  await review.run('c1');
  const out = hive.applyRework('god-1', { id: 'm1', from: 'god-1', to: 'w1', act: 'request', subject: 'narrow the table', body: 'drop the escalated row', rework: 'c1', timestamp: NOW });
  assert.equal(out.ok, true, String(out.reason));
  assert.notEqual(card().designReview.held, true);
  const plan = workerStepDone(hive.tasks().tasks.map((x) => (x.id === 'c1' ? { ...x, status: 'doing' } : x)));
  assert.equal(plan.ok, true, String(plan.reason));
});
