'use strict';

// Card 980: a refused rework (rework-ignored) is a refusal like the others, so it lands in friction.jsonl as one
// harness row: agentId = the sender, card = the reworked card id, reason = the refusal reason (normalized).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { normalizeFrictionReason, FRICTION_FILE } = loadTs('src/main/friction.ts');

const GOD = 'god-1';
const WORKER = 'worker-1';
const CARD = 'mine';
const REASON = "card is not the recipient's";

async function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-980-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: GOD, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([
    { id: CARD, title: 'Mine', assignee: WORKER, status: 'doing', dependsOn: [], priority: 'high', createdAt: '2026-12-10T05:00:00.000Z', notes: '' },
  ]);
  const ledger = () => {
    const f = path.join(hive.root(), FRICTION_FILE);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { hive, ledger };
}

test('a refused rework appends one harness friction row with the sender, the card and the reason', async (t) => {
  const r = await rig(t);
  r.hive.appendLog({ kind: 'rework-ignored', from: WORKER, to: GOD, id: CARD, reason: REASON });
  const rows = r.ledger();
  assert.equal(rows.length, 1, 'one row for the one refusal');
  const row = rows[0];
  assert.equal(typeof row.ts, 'number');
  assert.equal(row.agentId, WORKER);
  assert.equal(row.card, CARD);
  assert.equal(row.kind, 'rework-ignored');
  assert.equal(row.source, 'harness');
  assert.equal(row.reason, normalizeFrictionReason(REASON), 'the reason is stored normalized');
});
