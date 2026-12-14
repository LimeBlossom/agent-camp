'use strict';

// Card lo3dkx: the design review's send-back runs through a real HiveManager (sendDesignBack -> applyRework),
// not the fake dep test/design-step-2228.test.cjs uses. A blocking review must put the fix list on the card and
// leave it for a fresh worker session; a send-back the hive refuses must leave the card blocking with a reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { createDesignReview } = loadTs('src/main/designReview.ts');
const { parseDesignTable } = loadTs('src/shared/designTable.ts');

const NOW = '2026-12-09T12:00:00Z';
const TABLE = ['| State | Path | Test |', '|---|---|---|', '| bossTriage | set on a declined merge | `triage set on decline` |'].join('\n');
const BLOCKING = { ok: true, stdout: 'REVIEW_BEGIN\n```json\n{"findings": [{"severity": "blocking", "text": "bossTriage has no path for an escalated card", "scenario": "an escalated card keeps bossTriage set, so it never leaves the Boss lane"}]}\n```\nREVIEW_END' };

async function floor(t, cardOver = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-design-review-real-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', priority: 'medium', dependsOn: [], createdAt: NOW,
    steps: [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }],
    brief: TABLE,
    designReview: { state: 'pending', step: 1, rows: parseDesignTable(TABLE).rows, requestedAt: NOW },
    // Two earlier merge-review send-backs: a design send-back keeps this escalation counter as it is.
    sendBacks: 2,
    ...cardOver
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c1');
  const boss = [];
  const review = createDesignReview({
    now: () => Date.parse(NOW),
    card: () => card() ?? null,
    runReview: async () => BLOCKING,
    patchCard: (id, fields) => { hive.patchTask(id, fields, { actor: 'harness' }); },
    sendBack: (cardId, agentId, subject, body) => hive.sendDesignBack(cardId, agentId, subject, body),
    advance: async () => { throw new Error('a blocking review must not advance'); },
    tell: () => {},
    notifyBoss: (subject, body) => { boss.push({ subject, body }); },
    fileFollowUp: (cardId, findings) => hive.followUpFromDesignReview(cardId, findings),
    ledger: () => {}
  });
  return { hive, card, review, boss };
}

test('sendDesignBack on a real hive puts the fix list on the card, reopens it and counts the send-back', async (t) => {
  const { hive, card } = await floor(t);
  const out = hive.sendDesignBack('c1', 'w1', 'Design review of c1: blocking', 'bossTriage has no path for an escalated card');
  assert.deepEqual(out, { ok: true });
  const c = card();
  assert.equal(c.status, 'todo', 'a send-back ends the doing session so a fresh one starts');
  assert.equal(c.assignee, 'w1', 'the card stays on the worker');
  assert.equal(c.sendBacks, 2, 'a design send-back leaves the merge escalation counter alone');
  assert.match(c.notes, /rework from harness: Design review of c1: blocking: bossTriage has no path for an escalated card/);
  assert.equal(c.sendBackHistory.length, 1);
});

test('a blocking review through the real hive records blocking and sends the step back, with no Boss mail', async (t) => {
  const { hive, card, review, boss } = await floor(t);
  await review.run('c1');
  const c = card();
  assert.equal(c.designReview.state, 'blocking');
  assert.deepEqual(c.designReview.findings, ['bossTriage has no path for an escalated card']);
  assert.equal(c.sendBacks, 2, 'a design send-back leaves the merge escalation counter alone');
  assert.equal(c.status, 'todo');
  assert.match(c.notes, /no path for an escalated card/);
  assert.equal(boss.length, 0);
  assert.equal(hive.inbox('god-1').length, 0);
});

test('sendDesignBack refuses a done card, an unknown card and a worker who is not the assignee, each with a reason', async (t) => {
  const { hive } = await floor(t);
  assert.deepEqual(hive.sendDesignBack('nope', 'w1', 's', 'b'), { ok: false, reason: 'no such card' });
  assert.deepEqual(hive.sendDesignBack('c1', 'someone-else', 's', 'b'), { ok: false, reason: "card is not the recipient's" });
  hive.writeTasks(hive.tasks().tasks.map((x) => ({ ...x, status: 'done' })));
  assert.deepEqual(hive.sendDesignBack('c1', 'w1', 's', 'b'), { ok: false, reason: 'card is done' });
});

test('a send-back the real hive refuses leaves the card blocking with a reason and tells the Boss', async (t) => {
  // The card is reassigned between the review starting and the send-back: the review's own guard
  // sees the new assignee, so refuse at the hive by handing the card to nobody the review expects.
  const { hive, card, review, boss } = await floor(t);
  const real = hive.sendDesignBack.bind(hive);
  hive.sendDesignBack = (cardId, worker, s, b) => real(cardId, 'someone-else', s, b);
  await review.run('c1');
  const c = card();
  assert.equal(c.designReview.state, 'blocking');
  assert.match(c.designReview.reason, /send-back refused/);
  assert.equal(c.sendBacks, 2);
  assert.equal(boss.length, 1);
});
