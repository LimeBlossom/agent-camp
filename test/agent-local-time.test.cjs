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

test('the env-path fallback re-reads the config file only when its mtime moves', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-time-'));
  const cfg = path.join(dir, 'config.json');
  const before = process.env.CAMP_CONFIG_PATH;
  setAgentTimeZoneReader(null);
  process.env.CAMP_CONFIG_PATH = cfg;
  t.after(() => { if (before === undefined) delete process.env.CAMP_CONFIG_PATH; else process.env.CAMP_CONFIG_PATH = before; invalidateAgentTimeZone(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(cfg, JSON.stringify({ timeZone: CHI }));
  fs.utimesSync(cfg, 1000, 1000);
  assert.equal(agentClock(INSTANT), '09:24 CST');
  fs.writeFileSync(cfg, JSON.stringify({ timeZone: 'America/Los_Angeles' }));
  fs.utimesSync(cfg, 2000, 2000);
  assert.equal(agentClock(INSTANT), '07:24 PST', 'a newer file is picked up');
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

test('handoffGather stamps the memory line in the configured zone', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  setAgentTimeZoneReader(() => CHI);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-time-mem-'));
  t.after(() => { setAgentTimeZoneReader(null); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, 'agents', 'a'), { recursive: true });
  const memFile = path.join(dir, 'agents', 'a', 'memory.md');
  fs.writeFileSync(memFile, 'x');
  fs.utimesSync(memFile, Date.parse(INSTANT) / 1000, Date.parse(INSTANT) / 1000);
  const { gatherHandoff } = loadTs('src/main/handoffGather.ts');
  const g = await gatherHandoff({ hiveRoot: dir, scratchRoot: path.join(dir, 'scratch'), nowMs: Date.parse(INSTANT) + 1000, tasks: [], agentId: 'a' });
  assert.match(g.memory, /last written 2026-12-05 09:24 CST/);
});

test('hive.send writes created_local in the configured zone', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  setAgentTimeZoneReader(() => CHI);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-time-hive-'));
  t.after(() => { setAgentTimeZoneReader(null); fs.rmSync(home, { recursive: true, force: true }); });
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home, () => true);
  await hive.ensureAgent({ id: 'worker-1', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.send({ to: 'worker-1', act: 'inform', subject: 's', body: 'b', created_at: INSTANT }, 'boss');
  const inbox = path.join(home, 'hive', 'agents', 'worker-1', 'inbox');
  const file = fs.readdirSync(inbox).find((f) => f.endsWith('.json'));
  const msg = JSON.parse(fs.readFileSync(path.join(inbox, file), 'utf8'));
  assert.equal(msg.created_local, '2026-12-05 09:24 CST');
});
