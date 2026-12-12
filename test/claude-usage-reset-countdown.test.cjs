'use strict';

/**
 * Reset countdowns on the Claude usage chip (card snip-20261201-012356).
 * With no fresh cc-usage reading the chip falls back to `claude /usage`, whose
 * reset lines read "Resets 8:59am (America/Chicago)" and "Resets Nov 20, 2:59pm
 * (America/Chicago)". Contract: those become resetsAt (unix seconds) so the chip
 * shows its countdown; a reset with no clock time stays undefined, never invented.
 */

process.env.TZ = 'America/Chicago';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const loadTs = require('../test-support/load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { ipcMain: { handle() {} } } };

const { parseClaudeUsageOutput, readClaudeLimitsWithFallback } = loadTs('src/main/claudeLimits.ts');

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-usage-fable-multiline.txt'), 'utf8');

/** 2026-11-16 12:00 in America/Chicago (CST, UTC-6). */
const NOON_CST = Date.parse('2026-11-16T18:00:00Z');
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

class FakeClaudeProcess extends EventEmitter {
  constructor(stdoutText) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.pid = 54321;
    process.nextTick(() => {
      this.stdout.write(stdoutText);
      this.stdout.end();
      this.emit('exit', 0, null);
      this.emit('close', 0, null);
    });
  }
  kill() { return true; }
}

test('a clock-only session reset becomes the next such time', () => {
  const got = parseClaudeUsageOutput(fixture, NOON_CST);
  assert.equal(got.fiveHour.resetsAt, sec('2026-11-17T14:59:00Z'));
});

test('dated weekly and Fable resets become timestamps', () => {
  const got = parseClaudeUsageOutput(fixture, NOON_CST);
  assert.equal(got.sevenDay.resetsAt, sec('2026-11-20T20:59:00Z'));
  assert.equal(got.sevenDayFable.resetsAt, sec('2026-11-20T20:59:00Z'));
});

test('the single-line form with a middle dot parses the same way', () => {
  const raw = 'Current session: 5% used · resets Nov 16, 3pm (America/Chicago)\nCurrent week (all models): 72% used · resets Nov 20, 2:59pm (America/Chicago)\n';
  const got = parseClaudeUsageOutput(raw, NOON_CST);
  assert.equal(got.fiveHour.resetsAt, sec('2026-11-16T21:00:00Z'));
  assert.equal(got.sevenDay.resetsAt, sec('2026-11-20T20:59:00Z'));
});

test('a reset with a date but no clock time stays undefined', () => {
  const got = parseClaudeUsageOutput('Current week: 45% used · resets Nov 18\n', NOON_CST);
  assert.equal(got.sevenDay.percent, 45);
  assert.equal(got.sevenDay.resetsAt, undefined);
});

test('the stale-cache fallback hands the chip a resetsAt for every meter', async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'md-reset-countdown-'));
  fs.mkdirSync(path.join(runtime, 'cc-usage'));
  process.env.XDG_RUNTIME_DIR = runtime;
  const got = await readClaudeLimitsWithFallback({ spawnFn: () => new FakeClaudeProcess(fixture), now: NOON_CST });
  assert.equal(got.fiveHour.percent, 2);
  assert.equal(got.fiveHour.resetsAt, sec('2026-11-17T14:59:00Z'));
  assert.equal(got.sevenDay.resetsAt, sec('2026-11-20T20:59:00Z'));
  assert.equal(got.sevenDayFable.resetsAt, sec('2026-11-20T20:59:00Z'));
});
