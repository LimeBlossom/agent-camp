'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { classifyAgyScreen, parseAgyQuota, bindingRemaining, agyPoolWindows } = loadTs('src/main/agyQuotaParse.ts');
const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', `agy-${n}.screen.txt`), 'utf8');

test('each captured agy 1.2.14 screen is recognised', () => {
  assert.equal(classifyAgyScreen(fixture('ready')), 'ready');
  assert.equal(classifyAgyScreen(fixture('trust')), 'trust');
  assert.equal(classifyAgyScreen(fixture('menu-quota')), 'menu-quota');
  assert.equal(classifyAgyScreen(fixture('menu-exit')), 'menu-exit');
  assert.equal(classifyAgyScreen(fixture('quota')), 'quota');
  assert.equal(classifyAgyScreen('Update available! Press enter to install'), 'unknown');
  assert.equal(classifyAgyScreen(''), 'unknown');
});

test('the /quota panel parses into both pools with weekly and 5-hour windows', () => {
  const q = parseAgyQuota(fixture('quota'), 123);
  assert.deepEqual(q, {
    at: 123,
    pools: [
      { name: 'GEMINI MODELS', label: 'gem',
        weekly: { remaining: 86.09, note: 'Refreshes in 72h 46m' },
        fiveHour: { remaining: 88.57, note: 'Refreshes in 20m' } },
      { name: 'CLAUDE AND GPT MODELS', label: 'claude',
        weekly: { remaining: 100, note: 'Quota available' },
        fiveHour: { remaining: 100, note: 'Quota available' } }
    ]
  });
  assert.equal(bindingRemaining(q.pools[0]), 86.09);
  assert.ok(!JSON.stringify(q).includes('@'), 'the account line is never carried');
});

test('a partial or absent panel is no reading', () => {
  const text = fixture('quota');
  assert.equal(parseAgyQuota(text.slice(0, text.indexOf('CLAUDE AND GPT MODELS')), 1), null);
  assert.equal(parseAgyQuota(fixture('ready'), 1), null);
  assert.equal(parseAgyQuota(fixture('menu-quota'), 1), null);
});

test('refreshInMs reads agy refresh notes', () => {
  const { refreshInMs } = loadTs('src/main/agyQuotaParse.ts');
  assert.equal(refreshInMs('Refreshes in 72h 46m'), (72 * 60 + 46) * 60_000);
  assert.equal(refreshInMs('Refreshes in 1d 2h'), 26 * 3_600_000);
  assert.equal(refreshInMs('Quota available'), 0);
  assert.equal(refreshInMs(undefined), undefined);
  assert.equal(refreshInMs('Refreshes in soon'), undefined);
});

// Captured 2026-10-02 07:47 CDT while the Claude pool's 5-hour window was spent.
test('a spent Claude pool parses: 5-hour 0% with its refresh, weekly still 61%', () => {
  const { agyPoolWindows } = loadTs('src/main/agyQuotaParse.ts');
  const at = 1_790_000_000_000;
  const q = parseAgyQuota(fixture('quota-exhausted'), at);
  assert.equal(classifyAgyScreen(fixture('quota-exhausted')), 'quota');
  const claude = q.pools.find((p) => p.label === 'claude');
  assert.deepEqual(claude.fiveHour, { remaining: 0, note: 'Refreshes in 4h 18m' });
  assert.deepEqual(claude.weekly, { remaining: 61.22, note: 'Refreshes in 158h 4m' });
  assert.equal(bindingRemaining(claude), 0);
  assert.deepEqual(agyPoolWindows(claude, at), [
    { percent: 100, resetsAtMs: at + (4 * 60 + 18) * 60_000, lengthMs: 5 * 3_600_000 },
    { percent: 100 - 61.22, resetsAtMs: at + (158 * 60 + 4) * 60_000, lengthMs: 7 * 86_400_000 }
  ]);
  const gem = q.pools.find((p) => p.label === 'gem');
  assert.deepEqual(agyPoolWindows(gem, at)[0], { percent: 0, resetsAtMs: at, lengthMs: 5 * 3_600_000 });
});

test('durationMs reads agy\'s run-together refusal form and ignores words', () => {
  const { durationMs } = loadTs('src/shared/agyRefresh.ts');
  assert.equal(durationMs('4h16m24s'), ((4 * 60 + 16) * 60 + 24) * 1000);
  assert.equal(durationMs('72h 46m'), (72 * 60 + 46) * 60_000);
  assert.equal(durationMs('5 minutes'), undefined);
});

test('a pool whose weekly limit is spent shows no 5-hour bar and still parses', () => {
  const at = 1_000_000;
  const q = parseAgyQuota(fixture('quota-weekly-spent'), at);
  assert.ok(q, 'the reading must not be dropped');
  const claude = q.pools.find((p) => p.label === 'claude');
  assert.deepEqual(claude.weekly, { remaining: 0, note: 'Refreshes in 159h 0m' });
  assert.equal(claude.fiveHour, undefined);
  assert.equal(bindingRemaining(claude), 0);
  assert.deepEqual(agyPoolWindows(claude, at), [undefined, { percent: 100, resetsAtMs: at + 159 * 3_600_000, lengthMs: 7 * 86_400_000 }]);
  assert.equal(q.pools.find((p) => p.label === 'gem').fiveHour.remaining, 89.54);
});

test('the live panel has two pools, GEMINI MODELS and CLAUDE AND GPT MODELS, and no Argon pool', () => {
  const q = parseAgyQuota(fixture('quota'), 1);
  assert.deepEqual(q.pools.map((p) => p.label), ['gem', 'claude']);
});

test('a spent 5-hour window stops holding its engine once its own refresh time passes', () => {
  const { spentUntil } = loadTs('src/main/providerLimits.ts');
  const at = 1_000_000;
  const q = parseAgyQuota(fixture('quota-exhausted'), at);
  const windows = agyPoolWindows(q.pools.find((p) => p.label === 'claude'), at);
  const resetAt = at + (4 * 60 + 18) * 60_000;
  assert.equal(spentUntil(windows, at), resetAt);
  assert.equal(spentUntil(windows, resetAt - 1), resetAt);
  assert.equal(spentUntil(windows, resetAt), undefined);
});

test('a reading older than three probe intervals is no reading for engine choice', () => {
  const { agyQuotaForEngines, AGY_QUOTA_STALE_MS, AGY_PROBE_EVERY_MS } = loadTs('src/main/agyQuotaParse.ts');
  assert.equal(AGY_QUOTA_STALE_MS, 3 * AGY_PROBE_EVERY_MS);
  const at = 1_000_000;
  const q = parseAgyQuota(fixture('quota-exhausted'), at);
  assert.equal(agyQuotaForEngines(q, at), q);
  assert.equal(agyQuotaForEngines(q, at + AGY_QUOTA_STALE_MS), q);
  assert.equal(agyQuotaForEngines(q, at + AGY_QUOTA_STALE_MS + 1), null);
  assert.equal(agyQuotaForEngines(null, at), null);
});

test('probe failures reach log.jsonl once per reason, and the recovery once', () => {
  const { agyProbeLogEvent } = loadTs('src/main/agyQuotaParse.ts');
  const okAt = Date.UTC(2026, 9, 22, 0, 0, 0);
  assert.equal(agyProbeLogEvent(null, null, 0, okAt), null);
  assert.deepEqual(agyProbeLogEvent(null, 'agy did not reach its prompt (unknown)', 1, okAt),
    { kind: 'agy-quota-probe', ok: false, error: 'agy did not reach its prompt (unknown)', failures: 1, lastOk: '2026-10-22T00:00:00.000Z' });
  assert.equal(agyProbeLogEvent('agy did not reach its prompt (unknown)', 'agy did not reach its prompt (unknown)', 2, okAt), null);
  assert.deepEqual(agyProbeLogEvent('agy did not reach its prompt (unknown)', 'the /quota menu entry did not appear', 3, undefined),
    { kind: 'agy-quota-probe', ok: false, error: 'the /quota menu entry did not appear', failures: 3, lastOk: null });
  assert.deepEqual(agyProbeLogEvent('the /quota menu entry did not appear', null, 0, okAt),
    { kind: 'agy-quota-probe', ok: true, after: 'the /quota menu entry did not appear' });
});

test('agy pool windows feed readEngine with resetsAtMs so spendBeforeReset fires at 86% with 1h left', () => {
  const { readEngine } = loadTs('src/main/engineChoice.ts');
  const at = 1_792_800_000_000;
  const pool = {
    name: 'GEMINI MODELS',
    label: 'gem',
    weekly: { remaining: 14, note: 'Refreshes in 1h 0m' },
    fiveHour: { remaining: 95, note: 'Refreshes in 4h 45m' }
  };
  const windows = agyPoolWindows(pool, at);
  assert.equal(windows[1].percent, 86);
  assert.equal(windows[1].resetsAtMs, at + 3_600_000);
  assert.equal(windows[1].lengthMs, 7 * 86_400_000);

  const reading = readEngine(windows, at);
  assert.equal(reading.percent, 86);
  assert.equal(reading.spendBeforeReset, true);
  assert.equal(reading.resetInMs, 3_600_000);
  assert.equal(reading.lockoutMs, 0);
});

test('each captured agy 1.5.23 screen is recognised without false-ready on sign-in', () => {
  assert.equal(classifyAgyScreen(fixture('1.5.23-ready')), 'ready');
  assert.equal(classifyAgyScreen(fixture('1.5.23-ready-banner')), 'ready');
  assert.equal(
    classifyAgyScreen(fixture('1.5.23-ready-banner').replace(
      '> Auto mode: Ask anything, @ to mention, / for workflows',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
    )),
    'ready'
  );
  assert.equal(classifyAgyScreen(fixture('1.5.23-menu-quota')), 'menu-quota');
  assert.equal(classifyAgyScreen(fixture('1.5.23-menu-exit')), 'menu-exit');
  assert.equal(classifyAgyScreen(fixture('1.5.23-quota')), 'quota');
  assert.equal(
    classifyAgyScreen('Welcome to the Antigravity CLI. You are currently not signed in.\n\n ⣽  Signing in...\nOrchestrator (Neon) │ ctx 0% ░░░░░░'),
    'unknown'
  );
});

test('the agy 1.5.23 /quota panel parses both pools and 3-part refresh durations', () => {
  const at = 1_800_000_000_000;
  const q = parseAgyQuota(fixture('1.5.23-quota'), at);
  assert.deepEqual(q, {
    at,
    pools: [
      {
        name: 'GEMINI MODELS',
        label: 'gem',
        weekly: { remaining: 33.17, note: 'Refreshes in 5d 1h 23m' },
        fiveHour: { remaining: 87.6, note: 'Refreshes in 4h 10m' }
      },
      {
        name: 'CLAUDE AND GPT MODELS',
        label: 'claude',
        weekly: { remaining: 0, note: 'Refreshes in 5d 5h 35m' }
      }
    ]
  });
  assert.ok(!JSON.stringify(q).includes('@'), 'no account email is carried');
  const [gem5h, gemWk] = agyPoolWindows(q.pools[0], at);
  assert.equal(gem5h.resetsAtMs, at + (4 * 60 + 10) * 60_000);
  assert.equal(gemWk.resetsAtMs, at + ((5 * 24 + 1) * 60 + 23) * 60_000);
  const [claude5h, claudeWk] = agyPoolWindows(q.pools[1], at);
  assert.equal(claude5h, undefined);
  assert.equal(claudeWk.percent, 100);
  assert.equal(claudeWk.resetsAtMs, at + ((5 * 24 + 5) * 60 + 35) * 60_000);
});
