'use strict';

// Lime 12-15: a pool card the Camp gate declines GATE_DECLINE_BOSS_AT times with failing tests is held for the Boss
// (bossTriage, one Boss mail) instead of going back to the pool again. Infra declines with no failing test never hold.
// The Boss's rework or todo patch lifts the hold and sets declineCapBase, so two more declines are allowed.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText: hiveLogText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const types = loadTs('src/main/hiveTypes.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');

const TIP_A = 'a'.repeat(40);
const TIP_B = 'b'.repeat(40);
const TIP_C = 'c'.repeat(40);

function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-decline-boss-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const ledger = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  const sent = [];
  hive.send = (m) => { sent.push(m); return { ok: true }; };
  const card = (id) => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks.find((c) => c.id === id);
  const all = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks;
  const setCard = (id, patch) => {
    const a = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    a.tasks = a.tasks.map((c) => (c.id === id ? { ...c, ...patch } : c));
    fs.writeFileSync(ledger, JSON.stringify(a));
  };
  const logText = async () => { await hive.appends?.flush?.(); return readLog(); };
  const readLog = () => { try { return hiveLogText(hive); } catch { return ''; } };
  return { hive, home, card, all, setCard, sent, logText };
}

const poolCard = (extra = {}) => ({ id: 'p', title: 'fix x', status: 'doing', priority: 'high', assignment: 'pool', project: 'PokeCamp', kind: 'code', assignee: 'grookey', branch: 'w/h', ...extra });
const red = (f, head) => f.hive.returnDeclinedToPool({ branch: 'w/h', reason: 'Camp suite found regressions', cardId: 'p', head, failing: ['test/x.test.cjs: breaks'], repo: f.home, cause: 'camp-suite' }, 'grookey');
const bossMails = (f) => f.sent.filter((m) => /gate declined w\/h/.test(m.subject ?? ''));

test('GATE_DECLINE_BOSS_AT is 2', () => {
  assert.equal(types.GATE_DECLINE_BOSS_AT, 2);
});

test('first red decline -> back to the pool, not held, no Boss mail', async (t) => {
  const f = floor(t, [poolCard()]);
  assert.equal(red(f, TIP_A), true);
  assert.equal(f.card('p').status, 'todo');
  assert.equal(f.card('p').bossTriage, undefined);
  assert.equal(bossMails(f).length, 0);
  assert.match(await f.logText(), /suite-decline-pooled/);
});

test('second red decline -> unassigned todo held in boss-triage, blocked from the pool, one Boss mail listing the failing test', async (t) => {
  const f = floor(t, [poolCard()]);
  red(f, TIP_A);
  f.setCard('p', { status: 'doing', assignee: 'grookey' });
  assert.equal(red(f, TIP_B), true);
  const c = f.card('p');
  assert.equal(c.status, 'todo');
  assert.equal(c.assignee, '');
  assert.match(c.bossTriage?.reason ?? '', /held after 2 gate declines of w\/h/);
  assert.equal(isCardBlocked(c, f.all()), true, 'the pool skips a blocked card');
  assert.equal(bossMails(f).length, 1);
  assert.match(bossMails(f)[0].body, /test\/x\.test\.cjs: breaks/);
  assert.match(await f.logText(), /suite-decline-boss-held/);
});

test('infra decline with no failing test never holds, even past the count', (t) => {
  const f = floor(t, [poolCard({ queueDecline: { branch: 'w/h', head: TIP_A, count: 3, at: new Date().toISOString() } })]);
  assert.equal(f.hive.returnDeclinedToPool({ branch: 'w/h', reason: 'gate could not run', cardId: 'p', head: TIP_B, failing: [], repo: f.home, cause: 'infra-unknown' }, 'grookey'), true);
  assert.equal(f.card('p').bossTriage, undefined);
  assert.equal(bossMails(f).length, 0);
});

test('declineCapBase from a Boss lift allows two more declines before the next hold', (t) => {
  const f = floor(t, [poolCard({ queueDecline: { branch: 'w/h', head: TIP_A, count: 2, at: new Date().toISOString() }, declineCapBase: 2 })]);
  assert.equal(red(f, TIP_B), true);
  assert.equal(f.card('p').bossTriage, undefined, 'count 3 is one decline since the lift');
  f.setCard('p', { status: 'doing', assignee: 'grookey' });
  red(f, TIP_C);
  assert.match(f.card('p').bossTriage?.reason ?? '', /held after 2 gate declines/);
});

test('a fresh record (stale or another branch) drops the old base', (t) => {
  const f = floor(t, [poolCard({ queueDecline: { branch: 'w/old', head: TIP_A, count: 5, at: new Date().toISOString() }, declineCapBase: 5 })]);
  red(f, TIP_A);
  assert.equal(f.card('p').queueDecline.count, 1);
  assert.equal(f.card('p').declineCapBase, undefined);
  f.setCard('p', { status: 'doing', assignee: 'grookey' });
  red(f, TIP_B);
  assert.match(f.card('p').bossTriage?.reason ?? '', /held after 2 gate declines/);
});
