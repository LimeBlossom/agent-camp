'use strict';

// Live 2026-12-05: a spawned worker fired no SessionStart for 13 minutes and left no evidence.
// The startup watchdog saves evidence, logs spawn-stalled and restarts once; a second stall mails the Boss.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { SpawnStallWatch, SPAWN_STALL_DEFAULT_MIN, SPAWN_STALL_CEILING_FACTOR } = loadTs('src/main/spawnStall.ts');

function rig() {
  const s = { now: 1_000_000, timers: [], logs: [], restarts: [], mails: [], evidence: [], live: true, sample: null, loaded: false };
  const w = new SpawnStallWatch({
    now: () => s.now,
    schedule: (fn, ms) => { const t = { fn, ms, on: true }; s.timers.push(t); return () => { t.on = false; }; },
    isLive: () => s.live,
    sample: () => s.sample && { ...s.sample },
    machineLoaded: () => s.loaded,
    saveEvidence: (e) => { s.evidence.push(e); return `/agents/${e.agentId}/spawn-stall-${e.attempt}.txt`; },
    log: (row) => s.logs.push(row),
    restart: (id, reason) => s.restarts.push({ id, reason }),
    mailBoss: (id, subject, body) => s.mails.push({ id, subject, body })
  });
  const step = () => { const t = s.timers.filter((x) => x.on).pop(); s.now += t.ms; t.on = false; t.fn(); };
  // The baseline step, then the threshold.
  const fire = () => { step(); step(); };
  return { s, w, fire, step };
}
const MS = SPAWN_STALL_DEFAULT_MIN * 60_000;

test('a spawn with no SessionStart saves evidence, logs spawn-stalled and restarts exactly once', () => {
  const { s, w, fire } = rig();
  w.spawned('a', 'pty-a', 'card1', MS);
  fire();
  assert.equal(s.evidence.length, 1);
  assert.equal(s.evidence[0].card, 'card1');
  assert.equal(s.restarts.length, 1);
  assert.equal(s.mails.length, 0);
  const row = s.logs.find((r) => r.kind === 'spawn-stalled');
  assert.equal(row.action, 'restart');
  assert.equal('alive' in row, false, 'a constant alive field is not an observation');
  assert.match(row.evidence, /spawn-stall-1\.txt/);
  assert.match(s.restarts[0].reason, /spawn-stall-1\.txt/);
});

test('a second stall on the same card mails the Boss with the file and does not restart again', () => {
  const { s, w, fire } = rig();
  w.spawned('a', 'pty-a', 'card1', MS); fire();
  w.spawned('a', 'pty-a2', 'card1', MS); fire();
  assert.equal(s.restarts.length, 1);
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].body, /spawn-stall-2\.txt/);
  assert.equal(s.logs.filter((r) => r.kind === 'spawn-stalled')[1].action, 'mail-boss');
});

test('SessionStart cancels the watch and resets the count', () => {
  const { s, w, fire } = rig();
  w.spawned('a', 'pty-a', 'card1', MS); fire();
  w.spawned('a', 'pty-a2', 'card1', MS);
  w.sessionStarted('a');
  assert.equal(s.timers.filter((t) => t.on).length, 0);
  w.spawned('a', 'pty-a3', 'card1', MS); fire();
  assert.equal(s.restarts.length, 2);
  assert.equal(s.mails.length, 0);
});

test('a stall on a different card counts separately; an exited pty is not watched', () => {
  const { s, w, fire } = rig();
  w.spawned('a', 'pty-a', 'card1', MS); fire();
  w.spawned('a', 'pty-a2', 'card2', MS); fire();
  assert.equal(s.restarts.length, 2);
  w.spawned('b', 'pty-b', 'c', MS);
  w.exited('b', 'pty-b');
  assert.equal(s.timers.filter((t) => t.on).length, 0);
});

test('a refused spawn logs its reason once until the reason changes or a spawn is accepted', () => {
  const { s, w } = rig();
  w.refusedSpawn('a', 'no longer ready');
  w.refusedSpawn('a', 'no longer ready');
  w.refusedSpawn('a', 'restart-pending');
  assert.deepEqual(s.logs.map((r) => r.reason), ['no longer ready', 'restart-pending']);
  w.spawnAccepted('a');
  w.refusedSpawn('a', 'restart-pending');
  assert.equal(s.logs.length, 3);
  assert.equal(s.logs[0].kind, 'spawn-refused');
});

test('a pty closed on purpose before the deadline is not a stall', () => {
  const { s, w, fire } = rig();
  w.spawned('a', 'pty-a', 'card1', MS);
  s.live = false;
  fire();
  assert.equal(s.restarts.length, 0);
  assert.equal(s.evidence.length, 0);
});

test('the stall row carries the attempt, minutes and evidence, no constant alive field', () => {
  const { s, w, fire } = rig();
  w.spawned('a', 'pty-a', 'card1', MS); fire();
  const row = s.logs.find((r) => r.kind === 'spawn-stalled');
  assert.equal(row.minutes, SPAWN_STALL_DEFAULT_MIN);
  assert.equal(row.attempt, 1);
  assert.ok(row.evidence);
});

test('one refused spawn yields one spawn-refused row even when the same refusal is reported again', () => {
  const { s, w } = rig();
  w.refusedSpawn('a', 'restart-pending');
  w.refusedSpawn('a', 'restart-pending');
  assert.equal(s.logs.filter((r) => r.kind === 'spawn-refused').length, 1);
});

test('spawn-refused rows are written only by the limited refusedSpawn, never by a direct appendLog in index.ts', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const index = indexSource();
  const watch = fs.readFileSync(path.join(__dirname, '..', 'src/main/spawnStall.ts'), 'utf8');
  assert.equal((index.match(/appendLog\(\{ kind: 'spawn-refused'/g) ?? []).length, 0);
  assert.equal((watch.match(/kind: 'spawn-refused'/g) ?? []).length, 1);
});

test('a refusal whose own site already wrote its audit row adds no second spawn-refused row but is still recorded', () => {
  const { s, w } = rig();
  w.refusedSpawn('a', 'runs headless on agent-sdk', { audited: true });
  assert.equal(s.logs.filter((r) => r.kind === 'spawn-refused').length, 0);
  assert.equal(w.lastRefusal('a', 0), 'runs headless on agent-sdk');
});

test('index.ts marks the SDK-agent refusal as audited, so one refused SDK spawn is one row', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const index = indexSource();
  assert.match(index, /audited: reason === SDK_AGENT_SPAWN_REFUSAL/);
});

// ---- slow is not hung: progress and load hold the kill off, a ceiling ends the wait ---------------------------------

const stalled = (s) => s.logs.filter((r) => r.kind === 'spawn-stalled').length;
const STEP = MS / 3;

for (const [name, work] of [['CPU', (sm) => { sm.cpuMs += STEP * 0.1; }], ['disk reads', (sm) => { sm.readBytes += 2 * 1024 * 1024; }]]) {
  test(`a start still spending ${name} at the threshold is not killed, and is once it stops`, () => {
    const { s, w, step } = rig();
    s.sample = { cpuMs: 0, readBytes: 0 };
    w.spawned('a', 'pty-a', 'card1', MS);
    step(); work(s.sample); step();
    assert.equal(stalled(s), 0);
    assert.equal(w.starting('a'), true);
    assert.equal(s.logs.filter((r) => r.kind === 'spawn-slow')[0].why, 'progress');
    step();
    assert.equal(stalled(s), 1, 'nothing more since the last look');
    assert.equal(w.starting('a'), false);
  });
}

test('an idle CLI (timers only) is not progress', () => {
  const { s, w, step } = rig();
  s.sample = { cpuMs: 0, readBytes: 0 };
  w.spawned('a', 'pty-a', 'card1', MS);
  step(); s.sample.cpuMs += STEP * 0.026; step();
  assert.equal(stalled(s), 1);
});

test('a loaded machine holds the kill off until the ceiling, which catches a hung start anyway', () => {
  const { s, w, step } = rig();
  s.loaded = true;
  const start = s.now;
  w.spawned('a', 'pty-a', 'card1', MS);
  while (!stalled(s)) step();
  assert.equal(s.now - start, MS * SPAWN_STALL_CEILING_FACTOR);
  assert.equal(s.restarts.length, 1);
  assert.equal(s.logs.filter((r) => r.kind === 'spawn-slow').length, 1, 'one row per start');
});

test('SessionStart during an extension cancels the watch and records when the CLI became ready', () => {
  const { s, w, step } = rig();
  s.loaded = true;
  w.spawned('a', 'pty-a', 'card1', MS);
  step(); step();
  w.sessionStarted('a');
  assert.equal(w.readyAt('a'), s.now);
  assert.equal(s.timers.some((t) => t.on), false);
  assert.equal(w.starting('a'), false);
});

test('the process tree sample sums CPU (with reaped children) and disk reads over descendants only', () => {
  const { sampleProcessTree, machineIsLoaded } = loadTs('src/main/startSample.ts');
  const stat = (ppid, ticks) => `1 (a b) c) S ${ppid} 0 0 0 0 0 0 0 0 0 ${ticks.join(' ')} 0 0`;
  const files = {
    '/proc/10/stat': stat(1, [1, 2, 3, 4]), '/proc/10/io': 'rchar: 9\nread_bytes: 100\n',
    '/proc/11/stat': stat(10, [5, 0, 0, 0]), '/proc/11/io': 'read_bytes: 20\n',
    '/proc/12/stat': stat(11, [1, 0, 0, 0]),
    '/proc/99/stat': stat(1, [500, 0, 0, 0]), '/proc/99/io': 'read_bytes: 999\n'
  };
  const proc = { list: () => ['10', '11', '12', '99', 'self'], read: (p) => { if (!(p in files)) throw new Error(p); return files[p]; } };
  assert.deepEqual(sampleProcessTree(10, proc), { cpuMs: 160, readBytes: 120 });
  assert.equal(sampleProcessTree(7, proc), null);
  const load = { load1: 10, cpus: 32, cpuPressure: 0, ioPressure: 5 };
  assert.equal(machineIsLoaded(load), false);
  assert.equal(machineIsLoaded({ ...load, load1: 70 }), true);
  assert.equal(machineIsLoaded({ ...load, ioPressure: 46 }), true);
});
