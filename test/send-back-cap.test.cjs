'use strict';

// Lime 12-12: after two send-backs from anyone but the Boss, the next one starts no new round. The card waits in
// boss-triage and the Boss is mailed to work out why it keeps failing. A Boss rework allows two more rounds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager, REVIEW_SEND_BACK_CAP } = loadTs('src/main/hive.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-send-back-cap-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-12T00:00:00Z' }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const harness = (i) => hive.applyRework('harness', { id: 'merge-review', from: 'harness', to: 'w1', act: 'request', subject: `Rework c: finding ${i}`, body: `fix ${i}`, rework: 'c', escalate: false, timestamp: new Date().toISOString() });
  const bossMail = () => hive.inbox('god-1').map((m) => m.subject).join('\n');
  let n = 0;
  const bossRework = () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', `m${n++}.json`), JSON.stringify({ to: 'w1', act: 'request', subject: 'Rework c: narrowed', body: 'only step 1', rework: 'c', escalate: false }), 'utf8');
    return hive.routeOnce();
  };
  return { hive, card, harness, bossMail, bossRework };
}

test('two send-backs start new rounds; the third is held for the Boss with one mail', async (t) => {
  assert.equal(REVIEW_SEND_BACK_CAP, 2);
  const { card, harness, bossMail } = await floor(t);
  assert.equal(harness(1).ok, true);
  assert.equal(harness(2).ok, true);
  assert.equal(card().sendBacks, 2);
  assert.equal(card().bossTriage, undefined);
  const third = harness(3);
  assert.equal(third.ok, false);
  assert.match(third.reason, /waits for the Boss/);
  assert.equal(card().sendBacks, 2, 'the held send-back is not counted as a round');
  assert.match(card().bossTriage.reason, /held after 2 send-backs/);
  assert.match(bossMail(), /c: held after 2 send-backs, decide what happens/);
  harness(3);
  assert.equal((bossMail().match(/held after 2 send-backs/g) || []).length, 1, 'the same held send-back mails once');
});

test('a Boss rework after the hold allows two more rounds before the next hold', async (t) => {
  const { card, harness, bossRework } = await floor(t);
  harness(1); harness(2); harness(3);
  bossRework();
  assert.equal(card().sendBacks, 3);
  assert.equal(card().sendBackCapBase, 3);
  assert.equal(harness(4).ok, true);
  assert.equal(harness(5).ok, true);
  assert.equal(harness(6).ok, false);
  assert.equal(card().sendBacks, 5);
});

test('design rounds do not count toward the cap', async (t) => {
  const { hive, card, harness } = await floor(t);
  for (let i = 0; i < 3; i++) {
    hive.applyRework('harness', { id: 'design-review', from: 'harness', to: 'w1', act: 'request', subject: 'design', body: 'gap', rework: 'c', escalate: false, designRound: true, timestamp: new Date().toISOString() });
  }
  assert.equal(harness(1).ok, true);
  assert.equal(harness(2).ok, true);
  assert.equal(card().bossTriage, undefined);
});
