'use strict';

// The promo credit ledger: Lime's Billing reading minus Camp's own logged spend. The estimate is a
// displayed number only; the one thing that stops a credits job is a real billing rejection.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { CreditsLedger } = loadTs('src/main/creditsLedger.ts');
const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');

const READ_AT = Date.parse('2026-12-01T00:00:00Z');

function ledger(over = {}) {
  let stored = null;
  const boss = [];
  const clock = { now: Date.parse('2026-12-02T00:00:00Z') };
  const l = new CreditsLedger({
    load: () => stored, save: (s) => { stored = s; }, usageRows: () => [], now: () => clock.now,
    notifyBoss: (subject, body) => boss.push({ subject, body }), ...over
  });
  return { l, boss, clock, get stored() { return stored; } };
}

test('seeds $100, expiry 2026-12-12, read 2026-12-01; jobs logged after the read are subtracted', () => {
  const { l } = ledger({ usageRows: () => [{ ts: READ_AT + 1000, costUsd: 0.5 }, { ts: READ_AT + 2000, costUsd: 0.25 }] });
  const s = l.state();
  assert.equal(s.balanceUsd, 100);
  assert.equal(s.expiresOn, '2026-12-12');
  assert.equal(s.readAt, READ_AT);
  assert.equal(l.remaining(), 99.25);
});

test('jobs logged before the seeded read lower the seeded balance instead', () => {
  const { l } = ledger({ usageRows: () => [{ ts: READ_AT - 1000, costUsd: 2 }, { ts: READ_AT + 1000, costUsd: 1 }] });
  assert.equal(l.state().balanceUsd, 98);
  assert.equal(l.remaining(), 97);
});

test('a new reading re-anchors: spend counts from now, exhausted clears', () => {
  const t = ledger();
  t.l.record(5);
  t.l.exhaust('billing_error');
  assert.equal(t.l.setAnchor(40, '2026-12-20').ok, true);
  assert.equal(t.l.remaining(), 40);
  assert.equal(t.l.state().exhausted, undefined);
  t.l.record(1.5);
  assert.equal(t.l.remaining(), 38.5);
  assert.equal(t.l.state().expiresOn, '2026-12-20');
  assert.equal(t.l.setAnchor(-1).ok, false);
  assert.equal(t.l.setAnchor(10, 'soon').ok, false);
});

test('the line is labelled an estimate at list price with the anchor date and days to expiry', () => {
  const { l } = ledger();
  const line = l.line();
  assert.match(line, /estimate \(list price\)/);
  assert.match(line, /2026-12-01 reading of \$100\.00/);
  assert.match(line, /\d+ day\(s\) to expiry \(2026-12-12\)/);
});

test('the estimate gates nothing: no refusal with money left, with none left, or after expiry', () => {
  const t = ledger();
  t.l.setAnchor(0.4);
  assert.equal(t.l.refusal(), null);
  t.l.setAnchor(0);
  assert.equal(t.l.refusal(), null);
  t.clock.now = Date.parse('2026-12-13T00:00:00Z');
  assert.equal(t.l.refusal(), null);
});

test('exhaust refuses new jobs and tells the boss once', () => {
  const t = ledger();
  t.l.exhaust('billing_error: credit balance is too low');
  t.l.exhaust('again');
  assert.equal(t.boss.length, 1);
  assert.match(t.l.refusal(), /exhausted/);
  assert.match(t.l.line(), /exhausted/);
});

test('a billing stop holds until Lime sets a new reading or the expiry day has passed', () => {
  const byExpiry = ledger();
  byExpiry.l.exhaust('billing_error: credit balance is too low');
  byExpiry.clock.now = Date.parse('2026-12-12T12:00:00Z');
  assert.match(byExpiry.l.refusal(), /exhausted/);
  byExpiry.clock.now = Date.parse('2026-12-13T00:00:00Z');
  assert.equal(byExpiry.l.refusal(), null);
  const byReading = ledger();
  byReading.l.exhaust('billing_error: credit balance is too low');
  byReading.l.setAnchor(5);
  assert.equal(byReading.l.refusal(), null);
});

function broker(t, ledgerObj, usageLine) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-credits-ledger-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = path.join(home, 'hive');
  const cwd = path.join(home, 'work');
  fs.mkdirSync(path.join(hive, 'agents', 'a1', 'credits-requests'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const notes = [];
  const logs = [];
  const b = new CreditsJobBroker({
    hiveRoot: () => hive, agent: () => ({ cwd, extraDirs: [] }), allowed: () => true, getKey: () => 'sk-ant-test-1',
    notify: (id, subject, body) => notes.push({ subject, body }), log: (e) => logs.push(e), resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH }), ledger: () => ledgerObj
  });
  const submit = (id, extra) => {
    fs.writeFileSync(path.join(cwd, `${id}.mjs`), `console.log(${JSON.stringify(usageLine)});`);
    fs.writeFileSync(path.join(hive, 'agents', 'a1', 'credits-requests', `${id}.json`), JSON.stringify({ script: path.join(cwd, `${id}.mjs`), ...extra }));
  };
  return { b, submit, notes, logs, results: (id) => JSON.parse(fs.readFileSync(path.join(home, 'results', 'a1', id, 'result.json'), 'utf8')) };
}

test('runner runs a job at its full ask when the estimate left is below it', async (t) => {
  const { l } = ledger();
  l.setAnchor(0.2);
  const r = broker(t, l, 'CREDITS_USAGE {"cost_usd":0.05}');
  r.submit('big', { maxBudgetUsd: 1 });
  await r.b.tick();
  assert.equal(r.results('big').ok, true);
  assert.equal(r.logs.some((e) => e.kind === 'credits-usage'), true);
});

test('runner runs a job at its full ask with a $0 estimate', async (t) => {
  const { l } = ledger();
  l.setAnchor(0);
  const r = broker(t, l, 'CREDITS_USAGE {"cost_usd":0.05}');
  r.submit('zero', { maxBudgetUsd: 1 });
  await r.b.tick();
  assert.equal(r.results('zero').ok, true);
});

test('the broker asks the ledger whether it is stopped, never for a budget', async (t) => {
  const asked = [];
  const fake = { refusal: (...args) => { asked.push(args); return null; }, record: () => {}, exhaust: () => {} };
  const r = broker(t, fake, 'CREDITS_USAGE {"cost_usd":0.05}');
  r.submit('ask', { maxBudgetUsd: 1 });
  await r.b.tick();
  assert.deepEqual(asked, [[]]);
});

test('runner runs an affordable job and records its cost in the ledger', async (t) => {
  const { l } = ledger();
  l.setAnchor(10);
  const r = broker(t, l, 'CREDITS_USAGE {"cost_usd":0.75}');
  r.submit('ok', { maxBudgetUsd: 1 });
  await r.b.tick();
  assert.equal(r.results('ok').ok, true);
  assert.equal(l.remaining(), 9.25);
});

test('a billing error stops the next job without spawning it', async (t) => {
  const tl = ledger();
  tl.l.setAnchor(10);
  const dry = broker(t, tl.l, 'CREDITS_USAGE {"error":"billing_error: credit balance is too low"}');
  dry.submit('first', {});
  await dry.b.tick();
  const next = broker(t, tl.l, 'CREDITS_USAGE {"cost_usd":0.05}');
  next.submit('second', {});
  await next.b.tick();
  assert.equal(next.results('second').ok, false);
  assert.equal(next.logs.some((e) => e.kind === 'credits-usage'), false);
});

test('a billing_error usage line marks the ledger exhausted and tells the boss', async (t) => {
  const tl = ledger();
  tl.l.setAnchor(10);
  const r = broker(t, tl.l, 'CREDITS_USAGE {"error":"billing_error: credit balance is too low"}');
  r.submit('dry', {});
  await r.b.tick();
  assert.equal(tl.stored.exhausted, true);
  assert.equal(tl.boss.length, 1);
});

