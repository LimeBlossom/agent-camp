'use strict';

// The no-progress notice for a headless SDK agent names the last wake's refusal, not the codex rollout,
// and the quota-blocked value is the one the fleet row shows.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { sdkStallReason, sdkWakeNoProgressReason, noProgressReason, noProgressReasonFor, quotaBlocked, noProgressMail, NoProgressWatch } = loadTs('src/main/quotaWatch.ts');
const { StallLadder, runStallLadderBeat } = loadTs('src/main/stallLadder.ts');

const NOW = 10_000_000;
const WAKE_STALL_MS = 10 * 60_000;
const SDK_IDLE = 'no headless SDK wake is running';
const SDK_NO_OUTPUT = 'its headless SDK wake is running but has streamed no output';
const SDK_STALLED = 'its headless SDK wake has streamed no output for 10 minutes';

test('an enrolled SDK agent with no running wake is named by its SDK wake, never a codex rollout', () => {
  const reason = sdkWakeNoProgressReason({ enrolled: true, wake: { running: false, lastStreamAt: null }, now: NOW, stallMs: WAKE_STALL_MS });
  assert.equal(reason, SDK_IDLE);
  assert.doesNotMatch(reason, /codex|rollout/);
});

test('a running SDK wake that has never streamed is not reported as an unreadable rollout', () => {
  const reason = sdkWakeNoProgressReason({ enrolled: true, wake: { running: true, lastStreamAt: null }, now: NOW, stallMs: WAKE_STALL_MS });
  assert.equal(reason, SDK_NO_OUTPUT);
  assert.doesNotMatch(reason, /codex|rollout/);
});

test('a running SDK wake whose stream went quiet for the stall window is named as stalled', () => {
  const quiet = { running: true, lastStreamAt: NOW - WAKE_STALL_MS - 1 };
  assert.equal(sdkWakeNoProgressReason({ enrolled: true, wake: quiet, now: NOW, stallMs: WAKE_STALL_MS }), SDK_STALLED);
});

test('a recent SDK stream is not named as a stall', () => {
  const recent = { running: true, lastStreamAt: NOW - 1000 };
  assert.equal(sdkWakeNoProgressReason({ enrolled: true, wake: recent, now: NOW, stallMs: WAKE_STALL_MS }), undefined);
});

test('an agent not opted in to the SDK engine gets no SDK wake reason', () => {
  assert.equal(sdkWakeNoProgressReason({ enrolled: false, wake: { running: false, lastStreamAt: null }, now: NOW, stallMs: WAKE_STALL_MS }), undefined);
});

test('a codex-provider PTY agent with no rollout still gets the codex rollout reason', () => {
  const startup = { codexHome: '/no-such-codex-home', spawnedAt: 0, now: 0, hasRollout: false };
  assert.match(noProgressReason('codex', false, startup), /activity unknown \(codex\)/);
});

const SDK_CODEX_PROVIDER = { enrolled: true, provider: 'codex', hasUsage: false, startup: undefined, last: undefined, activityAt: 1000 };

test('an enrolled SDK agent whose stream is healthy gets no notice and never the codex rollout reason', () => {
  const healthy = { running: true, lastStreamAt: NOW - 1000 };
  assert.equal(noProgressReasonFor({ ...SDK_CODEX_PROVIDER, wake: healthy, now: NOW, stallMs: WAKE_STALL_MS }), undefined);
});

test('an enrolled SDK agent whose stream is exactly at the stall window is not yet stalled', () => {
  const edge = { running: true, lastStreamAt: NOW - WAKE_STALL_MS };
  assert.equal(noProgressReasonFor({ ...SDK_CODEX_PROVIDER, wake: edge, now: NOW, stallMs: WAKE_STALL_MS }), undefined);
  const past = { running: true, lastStreamAt: NOW - WAKE_STALL_MS - 1 };
  assert.equal(noProgressReasonFor({ ...SDK_CODEX_PROVIDER, wake: past, now: NOW, stallMs: WAKE_STALL_MS }), SDK_STALLED);
});

test('an enrolled SDK agent with no running wake is named by its wake, not the codex rollout', () => {
  const reason = noProgressReasonFor({ ...SDK_CODEX_PROVIDER, wake: { running: false, lastStreamAt: null }, now: NOW, stallMs: WAKE_STALL_MS });
  assert.equal(reason, SDK_IDLE);
  assert.doesNotMatch(reason, /codex|rollout/);
});

test('an enrolled SDK agent names its last failed wake ahead of its stream state', () => {
  const reason = noProgressReasonFor({
    ...SDK_CODEX_PROVIDER, last: REFUSAL, activityAt: 1000, wake: { running: true, lastStreamAt: NOW - 1000 }, now: NOW, stallMs: WAKE_STALL_MS
  });
  assert.equal(reason, 'the last headless SDK wake was refused: the credit is marked exhausted after a billing error');
});

test('an agent not opted in to the SDK engine keeps the provider reason', () => {
  const startup = { codexHome: '/no-such-codex-home', spawnedAt: 0, now: 0, hasRollout: false };
  const input = { enrolled: false, provider: 'codex', hasUsage: false, startup, last: undefined, activityAt: 1000, wake: { running: false, lastStreamAt: null }, now: NOW, stallMs: WAKE_STALL_MS };
  assert.match(noProgressReasonFor(input), /activity unknown \(codex\)/);
  assert.equal(noProgressReasonFor({ ...input, provider: 'claude' }), 'no model activity');
});

test('a stall shorter than a minute is not described as 0 minutes', () => {
  const reason = sdkWakeNoProgressReason({ enrolled: true, wake: { running: true, lastStreamAt: NOW - 30_001 }, now: NOW, stallMs: 30_000 });
  assert.equal(reason, 'its headless SDK wake has streamed no output for less than a minute');
});

test('a one-minute stall window reads as 1 minute, not 1 minutes', () => {
  const reason = sdkWakeNoProgressReason({ enrolled: true, wake: { running: true, lastStreamAt: NOW - 60_001 }, now: NOW, stallMs: 60_000 });
  assert.equal(reason, 'its headless SDK wake has streamed no output for 1 minute');
});

const REFUSAL = { exit: 'refused', error: 'the credit is marked exhausted after a billing error', at: 2000 };

test('an enrolled SDK agent names its last refused wake when that failure is newer than its last progress', () => {
  assert.equal(
    sdkStallReason({ enrolled: true, last: REFUSAL, activityAt: 1000 }),
    'the last headless SDK wake was refused: the credit is marked exhausted after a billing error'
  );
});

test('the notice does not name a failure older than the agent last made progress', () => {
  assert.equal(sdkStallReason({ enrolled: true, last: REFUSAL, activityAt: 2000 }), undefined);
  assert.equal(sdkStallReason({ enrolled: true, last: REFUSAL, activityAt: 9000 }), undefined);
});

test('the notice does not name a failure for an agent no longer opted in to the SDK engine, or with no failure', () => {
  assert.equal(sdkStallReason({ enrolled: false, last: REFUSAL, activityAt: 1000 }), undefined);
  assert.equal(sdkStallReason({ enrolled: true, last: undefined, activityAt: 1000 }), undefined);
});

test('a non-refusal failure is named as failed', () => {
  assert.match(sdkStallReason({ enrolled: true, last: { exit: 'error', error: 'boom', at: 5 }, activityAt: 1 }), /^the last headless SDK wake was failed: boom$/);
});

const none = { has: () => false };
const base = { id: 'a1', checkpointRestarts: none, limitWaits: none, pendingSwitches: none, engineLimitHits: none, agyRefused: false, engineExhausted: false };

test('quota-blocked is true for real limits only; a checkpoint restart or model switch is a hold, not quota', () => {
  assert.equal(quotaBlocked({ ...base }), false);
  assert.equal(quotaBlocked({ ...base, checkpointRestarts: new Set(['a1']) }), false);
  assert.equal(quotaBlocked({ ...base, engine: 'claude', engineLimitHits: new Map([['claude', {}]]) }), true);
  assert.equal(quotaBlocked({ ...base, engine: 'claude', engineLimitHits: new Map([['codex', {}]]) }), false);
  assert.equal(quotaBlocked({ ...base, engine: 'claude', engineExhausted: true }), true);
  assert.equal(quotaBlocked({ ...base, limitWaits: new Map([['a1', {}]]) }), true);
  assert.equal(quotaBlocked({ ...base, pendingSwitches: new Map([['a1', {}]]) }), false);
  assert.equal(quotaBlocked({ ...base, agyRefused: true }), true);
});

test('the stall notice carries the same quotaBlocked value it is given', () => {
  const m = noProgressMail({ id: 'squirtle', name: 'Squirtle' }, { reason: 'x', quotaBlocked: true, switchPending: false });
  assert.match(m.body, /Quota blocked: true; switch pending: false\./);
});

// Drives the real per-beat check (runStallLadderBeat, src/main/stallLadder.ts) with a fake clock, one beat a minute.
// The stream's last output is at minute 0: healthy at the minute-10 beat (exactly on the window), stale from minute 11.
test('a healthy SDK stream at the window edge does not restart the watch: silence after it starts the ladder on the first beat past the stall window', () => {
  const MINUTE = 60_000;
  const STREAM_AT = 0;
  const watch = new NoProgressWatch();
  const ladder = new StallLadder({ rungMs: WAKE_STALL_MS });
  const acts = [];
  for (let minute = 0; minute <= 30; minute++) {
    const now = minute * MINUTE;
    runStallLadderBeat(watch, ladder, now, [{
      id: 'squirtle',
      pending: 'work',
      activity: 0,
      live: true,
      isBoss: false,
      quotaBlocked: false,
      reason: () => noProgressReasonFor({
        enrolled: true, provider: 'codex', hasUsage: false, startup: undefined, last: undefined, activityAt: 0,
        wake: { running: true, lastStreamAt: STREAM_AT }, now, stallMs: WAKE_STALL_MS
      }),
      unstarted: () => [],
      act: {
        nudge: (reason) => acts.push({ minute, rung: 'nudge', reason }),
        restart: (reason) => acts.push({ minute, rung: 'restart', reason }),
        release: (ids) => acts.push({ minute, rung: 'release', ids }),
        escalate: (reason) => acts.push({ minute, rung: 'escalate', reason })
      }
    }], { held: false });
  }
  // One rung per stall window: nudge at minute 11, a fresh session at minute 21, release not reached before minute 31.
  assert.deepEqual(acts.map((a) => [a.minute, a.rung]), [[11, 'nudge'], [21, 'restart']]);
  assert.equal(acts[0].reason, SDK_STALLED);
});
