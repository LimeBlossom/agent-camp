'use strict';

/**
 * Fable meter from the usage endpoint (card task-20261208162025-2414).
 * limits.json no longer carries seven_day_fable / seven_day_overage_included; the Fable
 * weekly figure now sits in `limits[]` as a weekly_scoped entry scoped to model "Fable".
 * Contract: readClaudeLimits reads it even when a session file is the newest reading,
 * readClaudeLimitsWithFallback needs no `claude /usage` run for it, and both the desktop
 * chip and the phone page get a fable segment with its reset.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { ipcMain: { handle() {} } } };

const { readClaudeLimits, readClaudeLimitsWithFallback } = loadTs('src/main/claudeLimits.ts');
const { formatAllLimits, formatClaudeLimits } = loadTs('src/shared/engineLimits.ts');

const WEEK_RESETS = '2026-12-11T21:00:00.212311+00:00';
const WEEK_RESETS_SEC = Math.floor(Date.parse(WEEK_RESETS) / 1000);
const FIVE_RESETS = '2026-12-09T18:00:00.212288+00:00';

/** limits.json in the shape the endpoint served on 2026-12-09 (trimmed to the read fields). */
const ENDPOINT = {
  five_hour: { utilization: 6.0, resets_at: FIVE_RESETS },
  seven_day: { utilization: 19.0, resets_at: WEEK_RESETS },
  seven_day_opus: null,
  limits: [
    { kind: 'session', group: 'session', percent: 6, resets_at: FIVE_RESETS, scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 19, resets_at: WEEK_RESETS, scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 3, resets_at: '2026-12-11T21:00:00.212485+00:00',
      scope: { model: { id: null, display_name: 'Fable' }, surface: null }, percent_precise: 2.7 }
  ]
};

function withCache(files) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'md-limits-fable-scoped-'));
  const dir = path.join(runtime, 'cc-usage');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now() / 1000;
  for (const [name, body, ageSec] of files) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, JSON.stringify(body));
    fs.utimesSync(p, now - ageSec, now - ageSec);
  }
  process.env.XDG_RUNTIME_DIR = runtime;
  return dir;
}

const SESSION = { rate_limits: { five_hour: { used_percentage: 6 }, seven_day: { used_percentage: 19, resets_at: WEEK_RESETS_SEC } } };

test('a fresh endpoint with a weekly_scoped Fable limit yields sevenDayFable with its reset', () => {
  withCache([['limits.json', ENDPOINT, 30]]);
  const got = readClaudeLimits();
  assert.ok(got.sevenDayFable, 'sevenDayFable must come from limits[] weekly_scoped Fable');
  assert.equal(got.sevenDayFable.percent, 3);
  assert.equal(got.sevenDayFable.resetsAt, WEEK_RESETS_SEC);
});

test('the endpoint Fable figure survives when a session file is the newest reading', () => {
  withCache([['limits.json', ENDPOINT, 120], ['s.json', SESSION, 2]]);
  const got = readClaudeLimits();
  assert.ok(got.sevenDayFable, 'a newer session file (no Fable) must not drop the endpoint Fable');
  assert.equal(got.sevenDayFable.percent, 3);
});

test('a scoped limit for another model is not read as Fable', () => {
  const other = { ...ENDPOINT, limits: [{ kind: 'weekly_scoped', group: 'weekly', percent: 40, resets_at: WEEK_RESETS, scope: { model: { display_name: 'Opus' } } }] };
  withCache([['limits.json', other, 30]]);
  assert.equal(readClaudeLimits().sevenDayFable, undefined);
});

test('the desktop fallback path serves the endpoint Fable without running claude /usage', async () => {
  withCache([['limits.json', ENDPOINT, 30], ['s.json', SESSION, 2]]);
  let spawned = 0;
  const spawnFn = () => { spawned++; throw new Error('must not spawn'); };
  const got = await readClaudeLimitsWithFallback({ spawnFn, now: Date.now() });
  assert.equal(spawned, 0);
  assert.equal(got.sevenDayFable.percent, 3);
  const row = formatClaudeLimits(got, Date.parse('2026-12-09T14:30:00Z'));
  const fable = row.segments.find((s) => s.label === 'fable');
  assert.ok(fable && fable.reset, 'chip fable segment carries its reset countdown');
});

test('the phone page claude row carries 5h, wk and fable with a reset', () => {
  withCache([['limits.json', ENDPOINT, 120], ['s.json', SESSION, 2]]);
  const row = formatAllLimits({ claude: readClaudeLimits() }, Date.parse('2026-12-09T14:30:00Z')).find((r) => r.id === 'claude');
  assert.deepEqual(row.segments.map((s) => s.label), ['5h', 'wk', 'fable']);
  assert.equal(row.segments[2].reset, '2d 6h');
});
