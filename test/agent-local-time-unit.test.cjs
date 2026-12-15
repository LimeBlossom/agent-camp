'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { agentClock, agentStamp, setAgentTimeZoneReader, invalidateAgentTimeZone } = loadTs('src/main/agentTime.ts');
const { formatLocalClock, formatLocalStamp, resolveTimeZone } = loadTs('src/shared/localTime.ts');

const INSTANT = '2026-12-05T15:24:00.000Z';
const CHI = 'America/Chicago';

test('a UTC instant renders in the configured zone with its label', () => {
  assert.equal(formatLocalClock(INSTANT, CHI), '09:24 CST');
  assert.equal(formatLocalStamp(INSTANT, CHI), '2026-12-05 09:24 CST');
  assert.equal(formatLocalClock(Date.parse(INSTANT), CHI), '09:24 CST');
});

test('summer time takes the daylight label', () => {
  assert.equal(formatLocalClock('2026-07-05T15:24:00Z', CHI), '10:24 CDT');
});

test('unset or bogus zone falls back to Chicago, whatever the machine zone is', () => {
  assert.equal(resolveTimeZone(undefined), CHI);
  assert.equal(resolveTimeZone('Not/AZone'), CHI);
  assert.equal(formatLocalClock('2026-12-07T15:43:00Z'), '09:43 CST');
  assert.equal(formatLocalStamp('2026-07-07T15:43:00Z'), '2026-07-07 10:43 CDT');
  assert.equal(resolveTimeZone(CHI), CHI);
});

test('an unparseable input is returned as given', () => {
  assert.equal(formatLocalStamp('garbage', CHI), 'garbage');
});

test('the zone is read once across many stamps, and again only after an invalidation', (t) => {
  let reads = 0;
  let zone = CHI;
  setAgentTimeZoneReader(() => { reads++; return zone; });
  t.after(() => setAgentTimeZoneReader(null));
  for (let i = 0; i < 50; i++) { agentStamp(INSTANT); agentClock(INSTANT); }
  assert.equal(reads, 1, 'one read across 100 formatter calls');
  zone = 'America/Los_Angeles';
  assert.equal(agentStamp(INSTANT), '2026-12-05 09:24 CST', 'a config nobody announced is not re-read');
  invalidateAgentTimeZone();
  assert.equal(agentStamp(INSTANT), '2026-12-05 07:24 PST');
  assert.equal(reads, 2);
});

test('a throwing zone reader degrades to the machine zone instead of failing the stamp', (t) => {
  setAgentTimeZoneReader(() => { throw new Error('config unreadable'); });
  t.after(() => setAgentTimeZoneReader(null));
  assert.equal(agentStamp(INSTANT), formatLocalStamp(INSTANT, undefined));
});

test('restart banner, handoff header, reset clock and mail stamps render in the configured zone', (t) => {
  setAgentTimeZoneReader(() => CHI);
  t.after(() => setAgentTimeZoneReader(null));
  const { restartPendingLines } = loadTs('src/main/restartPending.ts');
  const { buildHandoff } = loadTs('src/main/handoff.ts');
  const banner = restartPendingLines({ since: INSTANT, by: 'boss', inFlight: [], working: [] }).join('\n');
  assert.match(banner, /set by boss at 09:24 CST\)/);
  const nowMs = Date.parse(INSTANT);
  const text = buildHandoff({
    agentName: 'Pikachu', from: 'claude/opus', nowMs, resetAtMs: nowMs + 3_600_000,
    digest: { messages: [], tools: [] }, cards: [], repos: [],
    mail: [{ atMs: nowMs, dir: 'in', peer: 'boss', act: 'request', subject: 'hi', body: '' }]
  });
  assert.match(text, /Written by the harness 2026-12-05 09:24 CST\./);
  assert.match(text, /resets 10:24 CST\)/);
  assert.match(text, /- 2026-12-05 09:24 CST from boss, request: hi/);
});
