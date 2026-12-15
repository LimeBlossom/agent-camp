'use strict';

/**
 * The title-bar limits chip showed a 7d reading five hours stale (2% while the
 * account sat at 7%) and no 5h at all: the only session writing a status-line
 * file had `rate_limits: null`, so the chip kept the last one that did not.
 * The usage endpoint's limits.json had the right numbers the whole time.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { ipcMain: { handle() {} } } };

const { readClaudeLimits } = loadTs('src/main/claudeLimits.ts');

function withCache(files) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'md-limits-'));
  const dir = path.join(runtime, 'cc-usage');
  fs.mkdirSync(dir);
  const now = Date.now() / 1000;
  for (const [name, body, ageSec] of files) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, JSON.stringify(body));
    fs.utimesSync(p, now - ageSec, now - ageSec);
  }
  process.env.XDG_RUNTIME_DIR = runtime;
}

const endpoint = {
  five_hour: { utilization: 0.0, resets_at: '2026-09-28T09:20:00.222452+00:00' },
  seven_day: { utilization: 7.0, resets_at: '2026-10-04T17:00:00.222514+00:00' }
};

test('a fresher endpoint reading beats an old session reading and a null one', () => {
  withCache([
    ['old.json', { rate_limits: { seven_day: { used_percentage: 2, resets_at: 1791133200 } } }, 5 * 3600],
    ['null.json', { rate_limits: null }, 60],
    ['limits.json', endpoint, 30]
  ]);
  const got = readClaudeLimits();
  assert.equal(got.sevenDay.percent, 7);
  assert.equal(got.fiveHour.percent, 0);
  assert.equal(got.fiveHour.resetsAt, Math.floor(Date.parse('2026-09-28T09:20:00Z') / 1000));
});

test('a newer session reading beats a stale endpoint', () => {
  withCache([
    ['limits.json', endpoint, 3600],
    ['s.json', { rate_limits: { five_hour: { used_percentage: 40 }, seven_day: { used_percentage: 9 } } }, 10]
  ]);
  const got = readClaudeLimits();
  assert.equal(got.fiveHour.percent, 40);
  assert.equal(got.sevenDay.percent, 9);
});

test('an endpoint error body falls back to the session files', () => {
  withCache([
    ['limits.json', { error: { type: 'rate_limit_error' } }, 5],
    ['s.json', { rate_limits: { seven_day: { used_percentage: 3 } } }, 600]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 3);
});

test('no cache directory hides the chip', () => {
  process.env.XDG_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'md-limits-empty-'));
  assert.equal(readClaudeLimits(), null);
});

test('a Status payload rate_limits feeds the chip and a null one does not erase it', () => {
  const { noteLiveRateLimits } = loadTs('src/main/claudeLimits.ts');
  withCache([['limits.json', endpoint, 3600]]);
  noteLiveRateLimits({ five_hour: { used_percentage: 33, resets_at: 1791133200 }, seven_day: { used_percentage: 12 } });
  noteLiveRateLimits(null);
  noteLiveRateLimits({});
  const got = readClaudeLimits();
  assert.equal(got.fiveHour.percent, 33);
  assert.equal(got.sevenDay.percent, 12);
});

// 2026-11-29: Camp declared Claude restored six times before the real 05:50 reset. A
// session status file re-stamped with a lagging 5h figure was newer than the endpoint's
// 100%, so the newest-wins read dropped the meter and every held agent was woken.
const WINDOW = Math.floor(Date.parse('2026-11-29T11:50:00Z') / 1000);
const spentEndpoint = (pct, resets = '2026-11-29T11:50:00.399+00:00') => ({
  five_hour: { utilization: pct, resets_at: resets },
  seven_day: { utilization: 60, resets_at: '2026-12-04T21:00:00+00:00' }
});

test('a newer session reading cannot lower a same-window endpoint percent', () => {
  withCache([
    ['limits.json', spentEndpoint(100), 60],
    ['lag.json', { rate_limits: { five_hour: { used_percentage: 94, resets_at: WINDOW } } }, 5]
  ]);
  assert.equal(readClaudeLimits().fiveHour.percent, 100);
});

test('an older session file at 100% holds a newer lagging one in the same window', () => {
  withCache([
    ['hit.json', { rate_limits: { five_hour: { used_percentage: 100, resets_at: WINDOW } } }, 120],
    ['lag.json', { rate_limits: { five_hour: { used_percentage: 91, resets_at: WINDOW } } }, 5]
  ]);
  assert.equal(readClaudeLimits().fiveHour.percent, 100);
});

test('without an endpoint a stale session file at the same window end cannot outvote a newer one', () => {
  const WEEK = Math.floor(Date.parse('2026-12-14T21:00:00Z') / 1000);
  withCache([
    ['old.json', { rate_limits: { seven_day: { used_percentage: 83, resets_at: WEEK } } }, 3 * 3600],
    ['new.json', { rate_limits: { seven_day: { used_percentage: 66, resets_at: WEEK } } }, 5]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 66);
});

test('a newer endpoint reading may lower the same window (a spent reset grant)', () => {
  withCache([
    ['hit.json', { rate_limits: { five_hour: { used_percentage: 100, resets_at: WINDOW } } }, 120],
    ['limits.json', spentEndpoint(0), 5]
  ]);
  assert.equal(readClaudeLimits().fiveHour.percent, 0);
});

test('a reading for the next window is not held by the last window', () => {
  withCache([
    ['limits.json', spentEndpoint(100), 120],
    ['next.json', { rate_limits: { five_hour: { used_percentage: 3, resets_at: WINDOW + 5 * 3600 } } }, 5]
  ]);
  const got = readClaudeLimits();
  assert.equal(got.fiveHour.percent, 3);
  assert.equal(got.fiveHour.resetsAt, WINDOW + 5 * 3600);
});

test('a post-reset endpoint reading beats session files still carrying the pre-reset figure', () => {
  // 21:58Z 100%, 22:01Z 0% with the same resetsAt, then 1..9: sessions kept saying 83.
  const resets = '2026-12-11T21:00:00+00:00';
  const resetsSec = Math.floor(Date.parse(resets) / 1000);
  withCache([
    ['limits.json', { five_hour: { utilization: 1, resets_at: '2026-12-09T05:00:00+00:00' }, seven_day: { utilization: 9, resets_at: resets } }, 120],
    ['stale.json', { rate_limits: { seven_day: { used_percentage: 83, resets_at: resetsSec } } }, 5],
    ['older.json', { rate_limits: { seven_day: { used_percentage: 83, resets_at: resetsSec } } }, 300]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 9);
});

test('a small lag in a fresh endpoint still lets a same-window session figure win', () => {
  const resetsSec = 1791133200;
  withCache([
    ['limits.json', { seven_day: { utilization: 40, resets_at: new Date(resetsSec * 1000).toISOString() } }, 120],
    ['s.json', { rate_limits: { seven_day: { used_percentage: 43, resets_at: resetsSec } } }, 5]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 43);
});

test('a stale endpoint far below a same-window session figure marks the reading disputed', () => {
  const resets = '2026-12-11T21:00:00+00:00';
  const resetsSec = Math.floor(Date.parse(resets) / 1000);
  withCache([
    ['limits.json', { seven_day: { utilization: 9, resets_at: resets } }, 3600],
    ['s.json', { rate_limits: { seven_day: { used_percentage: 83, resets_at: resetsSec } } }, 5]
  ]);
  assert.equal(readClaudeLimits().disputed, true);
});

test('a stale endpoint within lag of the session figure is not disputed', () => {
  const resets = '2026-12-11T21:00:00+00:00';
  const resetsSec = Math.floor(Date.parse(resets) / 1000);
  withCache([
    ['limits.json', { seven_day: { utilization: 40, resets_at: resets } }, 3600],
    ['s.json', { rate_limits: { seven_day: { used_percentage: 43, resets_at: resetsSec } } }, 5]
  ]);
  assert.equal(readClaudeLimits().disputed, undefined);
});

// 2026-12-11: the chip said wk 83% while /usage said 67%. A session file last written
// three days earlier, before the weekly reset, shared the window end and sat 16 points
// above the endpoint, under RESET_DROP_POINTS, so the same-window hold kept it.
const WEEK = '2026-12-11T21:00:00+00:00';
const WEEK_S = Math.floor(Date.parse(WEEK) / 1000);
const PRE_RESET_AGE_S = 3 * 24 * 3600;
const preReset = ['pre-reset.json', { rate_limits: { seven_day: { used_percentage: 83, resets_at: WEEK_S } } }, PRE_RESET_AGE_S];

test('a session figure written before the endpoint reading cannot be held above it', () => {
  withCache([
    preReset,
    ['limits.json', { seven_day: { utilization: 67, resets_at: WEEK } }, 120],
    ['now.json', { rate_limits: { seven_day: { used_percentage: 66, resets_at: WEEK_S } } }, 5]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 67);
});

test('a stale endpoint still outranks a session figure older than itself', () => {
  withCache([
    preReset,
    ['limits.json', { seven_day: { utilization: 67, resets_at: WEEK } }, 3600],
    ['now.json', { rate_limits: { seven_day: { used_percentage: 66, resets_at: WEEK_S } } }, 5]
  ]);
  const got = readClaudeLimits();
  assert.equal(got.sevenDay.percent, 67);
  assert.equal(got.disputed, undefined);
});

test('a session figure written after the endpoint reading still holds a newer lagging one', () => {
  withCache([
    ['limits.json', { seven_day: { utilization: 60, resets_at: WEEK } }, 300],
    ['hit.json', { rate_limits: { seven_day: { used_percentage: 70, resets_at: WEEK_S } } }, 120],
    ['lag.json', { rate_limits: { seven_day: { used_percentage: 62, resets_at: WEEK_S } } }, 5]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 70);
});

const DAY = 24 * 3600;
const WEEK_END = Math.floor(Date.now() / 1000) + 2 * DAY;
const cacheFile = (name) => path.join(process.env.XDG_RUNTIME_DIR, 'cc-usage', name);

test('a session file older than any seven-day window is deleted and no longer counts', () => {
  withCache([
    // Same reset end as the fresh file, so only its age can keep its 100% out.
    ['abandoned.json', { rate_limits: { seven_day: { used_percentage: 100, resets_at: WEEK_END } } }, 16 * DAY],
    ['live.json', { rate_limits: { seven_day: { used_percentage: 40, resets_at: WEEK_END } } }, 10],
    ['limits.json', { error: 'stale endpoint body' }, 16 * DAY]
  ]);
  const got = readClaudeLimits();
  assert.equal(got.sevenDay.percent, 40);
  assert.equal(fs.existsSync(cacheFile('abandoned.json')), false, 'the abandoned session file is pruned');
  assert.equal(fs.existsSync(cacheFile('live.json')), true);
  assert.equal(fs.existsSync(cacheFile('limits.json')), true, 'limits.json belongs to the endpoint poll, not the prune');
});

test('a session resumed between the age check and the prune keeps its fresh reading', () => {
  withCache([
    ['resumed.json', { rate_limits: { seven_day: { used_percentage: 20, resets_at: WEEK_END } } }, 9 * DAY]
  ]);
  const target = cacheFile('resumed.json');
  const realStat = fs.statSync;
  let refreshed = false;
  fs.statSync = function (p, ...rest) {
    const st = realStat.call(this, p, ...rest);
    if (!refreshed && p === target) {
      refreshed = true; // the statusline rewrites the file right after the age check
      fs.writeFileSync(p, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 37, resets_at: WEEK_END } } }));
    }
    return st;
  };
  try {
    assert.equal(readClaudeLimits().sevenDay.percent, 37);
  } finally {
    fs.statSync = realStat;
  }
  assert.equal(refreshed, true);
  assert.equal(fs.existsSync(target), true, 'the refreshed file stays');
  assert.deepEqual(fs.readdirSync(path.dirname(target)).filter((f) => f.includes('.prune-')), []);
});

test('a session file a few days old stays on disk but no longer holds the seven-day window', () => {
  withCache([
    ['tuesday.json', { rate_limits: { seven_day: { used_percentage: 83, resets_at: WEEK_END } } }, 3 * DAY],
    ['live.json', { rate_limits: { seven_day: { used_percentage: 40, resets_at: WEEK_END } } }, 10]
  ]);
  assert.equal(readClaudeLimits().sevenDay.percent, 40);
  assert.equal(fs.existsSync(cacheFile('tuesday.json')), true);
});

test('a session file that vanishes between listing and stat does not hide the others', () => {
  withCache([
    ['live.json', { rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 40 } } }, 10]
  ]);
  // A dangling link is listed by readdir but fails stat, like a file a session CLI removed mid-poll.
  fs.symlinkSync(cacheFile('gone-target.json'), cacheFile('gone.json'));
  const got = readClaudeLimits();
  assert.equal(got.fiveHour.percent, 12);
  assert.equal(got.sevenDay.percent, 40);
});
