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

test('a capped send-back ends the approval hand-off, so no sweep mails the rejected head or drops the cap reason', async (t) => {
  for (const extra of [{ deferred: true }, { key: 'k', to: 'god-1' }]) {
    const { hive, card, harness } = await floor(t);
    harness(1); harness(2);
    const cycle = card().approvalHandoff.cycle;
    const source = { type: 'merge', repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head: 'a'.repeat(40) };
    assert.ok(hive.patchTask('c', { status: 'todo', approvalRequired: true, review: { requestedAt: '2026-12-12T01:00:00Z' }, approvalHandoff: { cycle, source, reason: 'needs a yes', ...extra } }));
    assert.equal(harness(3).ok, false);
    assert.equal(card().approvalHandoff.source, undefined);
    assert.ok(card().approvalHandoff.cycle > cycle, 'the next held-work mail is a new episode');
    hive.sweepBossHolds();
    assert.match(card().bossTriage.reason, /held after 2 send-backs/);
    assert.equal(hive.inbox('god-1').filter((m) => m.bossKind === 'approval-hold').length, 0);
  }
});

const LISTS = {
  top: [{ provider: 'claude', model: 'claude-fable-5-2' }], strong: [{ provider: 'claude', model: 'claude-opus-5-6' }],
  medium: [{ provider: 'claude', model: 'claude-sonnet-5-6' }], light: [{ provider: 'claude', model: 'claude-haiku-5-5' }]
};

test('ESCALATE_CLAIM: only a reason or the third Camp review send-back escalates the card, and a rework without escalate is refused', async (t) => {
  const { ESCALATE_CLAIM, SEND_BACK_CAP_CLAIM } = loadTs('src/main/hiveTypes.ts');
  assert.match(ESCALATE_CLAIM, /^Only \{"reason"\} or Camp review send-back 3\+ starts the next session .*; a rework without escalate is refused\.$/);
  assert.equal(SEND_BACK_CAP_CLAIM, 'a third send-back (held for you after 2 since your last rework)');
  const f = await floor(t);
  f.hive.setModelTiersSource(() => LISTS);
  f.harness(1); f.harness(2);
  assert.ok(!f.card().escalation, 'two review send-backs do not escalate');
  assert.equal(f.harness(3).ok, false, 'the next one is held');
  f.bossRework();
  assert.ok(!f.card().escalation, 'a Boss rework with escalate false does not');
  assert.equal(f.harness(4).ok, true);
  assert.ok(f.card().escalation, 'the third review send-back that lands escalates');

  const g = await floor(t);
  g.hive.setModelTiersSource(() => LISTS);
  const send = (extra) => g.hive.applyRework('god-1', { id: 'r', from: 'god-1', to: 'w1', act: 'request', subject: 's', body: 'b', rework: 'c', timestamp: new Date().toISOString(), ...extra });
  assert.equal(send({ escalate: { reason: 'wrong approach' } }).ok, true);
  assert.ok(g.card().escalation, 'a reason escalates on the first send-back');

  const h = await floor(t);
  fs.writeFileSync(path.join(h.hive.root(), 'agents', 'god-1', 'outbox', 'no-escalate.json'), JSON.stringify({ to: 'w1', act: 'request', subject: 's', body: 'b', rework: 'c' }), 'utf8');
  h.hive.routeOnce();
  assert.equal(h.card().status, 'doing', 'refused: the card did not move');
  assert.ok(!h.card().sendBacks);
});

test('ONE_TIER_UP_CLAIM: an escalated card starts one tier above the failed model, capped at top', () => {
  const { ONE_TIER_UP_CLAIM, escalationTarget } = loadTs('src/shared/modelTiers.ts');
  assert.equal(ONE_TIER_UP_CLAIM, 'one tier above the model that failed (capped at top)');
  const next = { light: 'medium', medium: 'strong', strong: 'top', top: 'top' };
  for (const [from, to] of Object.entries(next)) assert.equal(escalationTarget(LISTS, LISTS[from][0]).tier, to, from);
});
