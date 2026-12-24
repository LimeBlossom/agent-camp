'use strict';

// Live 2026-12-22 00:55 CST: a Camp restart spawned 8 sessions within 2 s, and every one missed the MCP limit.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');

const { LaunchPacer } = loadTs('src/main/launchPacer.ts');

const flush = () => new Promise((r) => setImmediate(r));

function rig() {
  const s = { now: 1000, up: new Set(), sessions: new Map(), ticks: [], started: [], logs: [] };
  const pacer = new LaunchPacer({
    now: () => s.now,
    sessionRef: (pty) => s.sessions.get(pty),
    toolsUpSince: (id) => s.up.has(id),
    schedule: (fn) => { s.ticks.push(fn); },
    log: (r) => s.logs.push(r),
    slots: 2,
    holdMs: 60_000
  });
  /** A launch whose session comes up on `pty-<id>`. */
  const launch = (id) => pacer.run(id, 'pty-' + id, async () => { s.started.push(id); s.sessions.set('pty-' + id, {}); return { ok: true }; });
  const tick = async () => { for (const fn of s.ticks.splice(0)) fn(); await flush(); };
  return { s, pacer, launch, tick };
}

test('a burst of launches starts two, and each next one only when an earlier session has its tools', async () => {
  const { s, launch, tick } = rig();
  for (const id of ['a', 'b', 'c', 'd']) void launch(id);
  await flush();
  assert.deepEqual(s.started, ['a', 'b']);
  s.now += 5000;
  await tick();
  assert.deepEqual(s.started, ['a', 'b'], 'time alone frees nothing');
  s.up.add('a');
  await tick();
  assert.deepEqual(s.started, ['a', 'b', 'c']);
  assert.equal(s.logs.find((r) => r.agentId === 'c').kind, 'launch-paced');
});

test('a refused or thrown spawn starts the next launch at once', async () => {
  const { s, pacer, launch } = rig();
  const refused = pacer.run('a', 'pty-a', async () => ({ ok: false }));
  const thrown = assert.rejects(pacer.run('b', 'pty-b', async () => { throw new Error('boom'); }), /boom/);
  for (const id of ['c', 'd']) void launch(id);
  assert.deepEqual(await refused, { ok: false });
  await thrown;
  await flush();
  assert.deepEqual(s.started, ['c', 'd'], 'without a poll');
});

test('a spawn refused because its pty id is taken does not hold a slot for the older session there', async () => {
  const { s, pacer, launch, tick } = rig();
  s.sessions.set('pty-a', {});
  for (const agent of ['a', 'x']) void pacer.run(agent, 'pty-a', async () => ({ ok: false }));
  for (const id of ['c', 'd']) void launch(id);
  await tick();
  assert.deepEqual(s.started, ['c', 'd']);
});

test('a session killed before its spawn call returned holds nothing', async () => {
  const { s, pacer, launch } = rig();
  for (const id of ['a', 'b']) void pacer.run(id, 'pty-' + id, async () => ({ ok: true }));
  void launch('c');
  await flush();
  assert.deepEqual(s.started, ['c']);
});

test('a running spawn call holds its slot whatever an older session of that agent does, and a hung one only to the limit', async () => {
  const { s, pacer, launch, tick } = rig();
  s.up.add('a');
  for (const id of ['a', 'b']) void pacer.run(id, 'pty-' + id, () => new Promise(() => {}));
  void launch('c');
  await tick();
  assert.deepEqual(s.started, []);
  s.now += 60_000;
  await tick();
  assert.deepEqual(s.started, ['c']);
});

test('a session that never checks in cannot hold the queue past the limit', async () => {
  const { s, launch, tick } = rig();
  for (const id of ['a', 'b', 'c']) void launch(id);
  await flush();
  s.now += 60_000;
  await tick();
  assert.deepEqual(s.started, ['a', 'b', 'c']);
});

test('a lone launch is not delayed and schedules no polling', async () => {
  const { s, launch } = rig();
  await launch('a');
  assert.deepEqual(s.started, ['a']);
  assert.equal(s.ticks.length, 0);
});

test('a queued launch cancelled by agent or pty id never starts and leaves the queue', async () => {
  const { s, pacer, launch, tick } = rig();
  const answers = {};
  for (const id of ['a', 'b', 'c', 'd', 'e']) void launch(id).then((r) => { answers[id] = !!r; });
  await flush();
  assert.equal(pacer.cancel('pty-c'), true);
  assert.equal(pacer.cancel('d'), true);
  assert.equal(pacer.cancel('a'), false, 'a is already starting');
  s.up.add('a');
  await tick();
  assert.deepEqual(answers, { a: true, b: true, c: false, d: false, e: true });
});

test('archiving an agent tells the harness, so its queued launch can be cancelled', async (t) => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pacer-archive-'));
  const hive = new HiveManager(() => home, () => true);
  t.after(async () => { try { await hive.flushCommits(); } finally { rmTree(home); } });
  await hive.ensureAgent({ id: 'boss', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: home });
  const archived = [];
  hive.onArchived = (id) => archived.push(id);
  hive.setArchived('charm', false, { caller: 'ipc:hive:unarchive', reason: 'test' });
  hive.setArchived('charm', true, { caller: 'card-close', reason: 'test' });
  assert.deepEqual(archived, ['charm']);
});
