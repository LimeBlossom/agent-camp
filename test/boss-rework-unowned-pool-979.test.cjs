'use strict';

// Card 979: a Boss-lane patch_card rework of an unowned pool card (a gate-decline hold released it) is accepted and
// goes back to the pool; an empty recipient is refused with a reason that names it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t, over = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-unowned-979-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: '', assignment: 'pool', status: 'todo', releasedBy: 'w1', preferredAssignee: 'w1', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', ...over }]);
  const rework = (sender = 'god-1') => hive.applyTaskMessage(sender, 'task-patch', { id: 'c', rework: { fixes: 'Fix the jaw roots.', escalate: false } });
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  return { hive, rework, card };
}

test('a patch_card rework of a gate-decline-released pool card is accepted and returns to the pool', async (t) => {
  const f = await floor(t);
  const r = f.rework();
  assert.equal(r.ok, true, r.reason);
  const c = f.card();
  assert.equal(c.status, 'todo');
  assert.equal(c.assignee, '');
  assert.match(c.brief ?? '', /Fix the jaw roots/);
  assert.equal(c.sendBacks, 1);
  assert.equal(c.sendBackHistory.length, 1);
});

test('a rework of an unowned card with no author or hint names the missing recipient', async (t) => {
  const f = await floor(t, { releasedBy: undefined, preferredAssignee: undefined });
  const r = f.rework();
  assert.equal(r.ok, false);
  assert.match(r.reason, /no recipient/);
});

test('a worker cannot rework an unowned pool card, and a wrong-worker send keeps the old reason', async (t) => {
  const f = await floor(t);
  assert.equal(f.rework('w2').ok, false);
  const g = await floor(t, { assignee: 'w1', releasedBy: undefined });
  const out = g.hive.applyRework('god-1', g.hive.normalize({ to: 'w2', act: 'inform', subject: 'Rework c', body: 'x', rework: 'c', escalate: false }, 'god-1'));
  assert.equal(out.ok, false);
  assert.match(out.reason, /card is not the recipient's/);
});
