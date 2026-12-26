'use strict';
/**
 * Card camp-crash-leaves-old-sessions: on 12-23 Camp died of SIGBUS and five sessions of the Camps before it kept
 * working beside the new ones. Whatever systemd did or did not do, the first agent spawn of a new owner returns only
 * once the leftovers of this hive are gone, and nothing else is touched. No systemd here (load-ts turns it off).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { rig, alive } = require('../test-support/session-rig.cjs');
const { until } = require('../test-support/wait.cjs');

const linux = { skip: process.platform !== 'linux' && 'linux only: the sweep reads /proc' };
const leftoverRows = (rows) => rows.filter((r) => r.kind === 'session-leftover');

test('no systemd: leftover trapping TERM and HUP is gone before the first spawn returns, signal=SIGKILL in the row', linux, async (t) => {
  const r = rig(t);
  const old = await r.leftover(r.identity('oshawott'));
  await r.owner([{ agentId: 'oshawott' }]);
  assert.equal(alive(old.pid), false, 'the old session ended');
  assert.equal(alive(old.child), false, 'its setsid child ended');
  const [row, ...more] = leftoverRows(r.rows());
  assert.equal(more.length, 0, 'one row per session, not per process');
  assert.equal(row.agent, 'oshawott');
  assert.equal(row.pid, old.pid);
  assert.equal(row.how, 'swept');
  assert.equal(row.signal, 'SIGKILL');
  assert.ok(row.ageSec >= 0 && Date.parse(row.startedAt) <= Date.now(), JSON.stringify(row));
});

test('a leftover read in the middle of an exec is ended before the first spawn returns', linux, async (t) => {
  const r = rig(t);
  const old = await r.leftover(r.identity('oshawott'));
  const owner = await r.owner([{ agentId: 'oshawott' }], { midExec: { pids: [old.pid], reads: 1 } });
  assert.equal(owner.results[0].ok, true, owner.results[0].error);
  assert.equal(alive(old.pid), false, 'the old session ended');
  assert.equal(alive(old.child), false, 'its setsid child ended');
});

test('a leftover still mid-exec at the pass limit blocks the spawn and is ended once it can be read', linux, async (t) => {
  const r = rig(t);
  const old = await r.leftover(r.identity('oshawott'));
  // As many empty reads as one scan makes (procEnviron.ts), so the second spawn's sweep is the one that reads it.
  const owner = await r.owner([{ agentId: 'oshawott' }, { agentId: 'oshawott' }], { midExec: { pids: [old.pid], reads: 150 } });
  const [first, second] = owner.results;
  assert.equal(first.ok, false, 'no session starts beside a process that may be an earlier one');
  assert.match(first.error, new RegExp(`pid ${old.pid}\\b`));
  assert.equal(second.ok, true, second.error);
  assert.equal(alive(old.pid), false, 'the old session ended');
  assert.ok(leftoverRows(r.rows()).some((x) => x.how === 'unread' && x.pid === old.pid), JSON.stringify(r.rows()));
});

test('leftover PTY, SDK child and hidden session each swept; a hidden row has agent null', linux, async (t) => {
  for (const first of ['tepig', null]) {
    const r = rig(t);
    const old = await r.leftover(r.identity('totodile'));
    const sdk = await r.leftover({ ...r.identity('pichu'), ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/x' });
    const hidden = await r.leftover({ CAMP_HIDDEN_HIVE: r.hiveRoot });
    await r.owner([{ agentId: first }]);
    assert.equal([old, sdk, hidden].some((s) => alive(s.pid) || alive(s.child)), false, 'first spawn: ' + first);
    assert.deepEqual(leftoverRows(r.rows()).map((x) => x.agent).sort(), [null, 'pichu', 'totodile'].sort());
  }
});

test('no AGENT_ID and no marker; other HIVE_ROOT; an MD_UNITY_OUT run: all alive after the sweep', linux, async (t) => {
  const r = rig(t);
  const kept = [
    await r.leftover({}),
    await r.leftover({ AGENT_ID: 'god' }),
    await r.leftover({ AGENT_ID: 'god', HIVE_ROOT: r.hiveRoot + '-other-profile' }),
    await r.leftover({ CAMP_HIDDEN_HIVE: r.hiveRoot + '-other-profile' }),
    await r.leftover({ ...r.identity('tepig'), MD_UNITY_OUT: '/x' })
  ];
  await r.owner([{ agentId: 'god' }]);
  for (const [i, k] of kept.entries()) assert.ok(alive(k.pid) && alive(k.child), 'case ' + i);
  assert.deepEqual(leftoverRows(r.rows()), []);
});

test('a second spawn does not sweep the sessions this owner started', linux, async (t) => {
  const r = rig(t);
  const o = await r.owner([{ agentId: 'god' }, { agentId: 'tepig' }]);
  for (const i of [0, 1]) assert.ok(alive((await o.session(i)).pid));
  assert.deepEqual(leftoverRows(r.rows()), []);
});

// The cases below need cgroups, reused pids or undying processes, so they run on an injected process table.
const HIVE = '/tmp/fake-hive';
const OWNER_AT = 1_000_000;
const MIN = 60_000;
const APP = '/user.slice/user-1000.slice/user@1000.service/';
let seq = 0;

function table(t, procs, { undying = [] } = {}) {
  const { AgentSessions } = loadTs('src/main/agentSession.ts');
  const live = new Map(procs.map((p) => [p.pid, { ppid: 1, start: p.pid * 10, startedAt: OWNER_AT - MIN, args: 'claude', env: {}, cgroup: APP + 'app.slice/x.scope', ...p }]));
  live.set(900, { pid: 900, ppid: 899, start: 9000, startedAt: OWNER_AT, args: 'camp-hive', env: {}, cgroup: APP + 'camp-ui.slice/run-u1.scope' });
  live.set(899, { pid: 899, ppid: 1, start: 8990, startedAt: OWNER_AT - 1, args: 'poke-camp', env: {}, cgroup: APP + 'camp-ui.slice/run-u1.scope' });
  const immortal = new Set(undying);
  const signals = []; const rows = [];
  const ledgerFile = require('node:path').join(require('node:os').tmpdir(), `md-session-table-${process.pid}-${seq++}.json`);
  t.after(() => fs.rmSync(ledgerFile, { force: true }));
  const make = () => new AgentSessions({
    hiveRoot: HIVE, ledgerFile, log: (row) => rows.push(row), owner: { pid: 900, start: 9000, startedAt: OWNER_AT },
    systemd: null, graceMs: 0, now: () => OWNER_AT,
    procs: () => [...live.values()],
    kill: (pid, signal) => { signals.push([pid, signal]); if (!immortal.has(pid)) live.delete(pid); }
  });
  const spawnOne = (s, agentId) => s.prepare({ agentId, file: '/usr/bin/claude', args: [], env: {} });
  return { live, immortal, signals, rows, make, spawnOne, ended: () => leftoverRows(rows) };
}
const id = (agentId) => ({ AGENT_ID: agentId, HIVE_ROOT: HIVE });

// /proc start times are in 10 ms ticks, so a leftover can share the owner's (start 9000 in this table).
test("a leftover that started in the owner's own tick is swept", (t) => {
  const f = table(t, [{ pid: 40, start: 9000, env: id('tepig') }]);
  assert.equal(f.spawnOne(f.make(), 'tepig').ok, true);
  assert.deepEqual([...f.live.keys()].sort(), [899, 900], 'the leftover is gone, the owner is not');
  assert.deepEqual(f.ended().map((r) => [r.pid, r.how]), [[40, 'swept']]);
});

test("an unread process that started in the owner's own tick refuses the spawn", (t) => {
  const f = table(t, [{ pid: 41, start: 9000, unread: true }]);
  assert.equal(f.spawnOne(f.make(), 'tepig').ok, false);
  assert.deepEqual(f.ended().map((r) => [r.pid, r.how]), [[41, 'unread']]);
});

test('child started with env -i and setsid is gone; a scope that is not agents.slice, is a camp-job or holds the owner is never expanded', (t) => {
  const scope = APP + 'agents.slice/run-u7.scope';
  const f = table(t, [
    { pid: 10, env: id('god'), cgroup: scope },
    { pid: 11, args: 'mcp-server', cgroup: scope }, // started with env -i
    { pid: 20, env: id('pichu'), cgroup: APP + 'app.slice/terminal.scope' },
    { pid: 21, args: "Lime's shell", cgroup: APP + 'app.slice/terminal.scope' }
  ]);
  assert.equal(f.spawnOne(f.make(), 'tepig').ok, true);
  assert.deepEqual([...f.live.keys()].sort(), [21, 899, 900]);
  assert.deepEqual(f.ended().map((r) => r.pid).sort(), [10, 20], 'a row per session');
});

test("Unity (unity.slice or MD_UNITY_OUT); camp-job; camp-restart; AppImage runtime; Camp's own tree: all alive", (t) => {
  const f = table(t, [
    { pid: 30, env: id('a'), cgroup: APP + 'unity.slice/camp-unity-1.scope' },
    { pid: 31, env: id('a'), cgroup: APP + 'agents.slice/camp-job-a-1.scope' },
    { pid: 32, env: id('a'), args: 'python3 /repo/tools/camp-restart' },
    { pid: 33, env: id('a'), args: '/home/x/.local/share/pokecamp/current.AppImage', cgroup: APP + 'camp-ui.slice/run-u1.scope' },
    { pid: 34, ppid: 900, env: id('a') }
  ]);
  f.live.get(899).env = id('a'); // Camp restarted from an agent's shell
  f.spawnOne(f.make(), 'a');
  assert.deepEqual(f.signals, []);
});

test("Camp's own tree: what Electron main started is spared when the owner is the hive host below it", (t) => {
  const f = table(t, [{ pid: 35, ppid: 899, env: id('a') }, { pid: 36, env: id('a') }]);
  const s = f.make();
  s.deps.campPid = 899;
  f.spawnOne(s, 'a');
  assert.deepEqual([...f.live.keys()].sort(), [35, 899, 900]);
});

test("a session whose prompt names camp-restart or an AppImage is still swept: only the program itself is spared", (t) => {
  const f = table(t, [{ pid: 37, env: id('a'), args: 'claude --append-system-prompt run tools/camp-restart or current.AppImage now' }]);
  f.spawnOne(f.make(), 'a');
  assert.equal(f.live.has(37), false);
});

test("an old session in Camp's own scope is swept: camp-ui.slice alone does not exclude", (t) => {
  const f = table(t, [{ pid: 40, env: id('god'), cgroup: APP + 'camp-ui.slice/run-u1.scope' }]);
  f.spawnOne(f.make(), 'god');
  assert.equal(f.live.has(40), false);
  assert.ok(f.live.has(900) && f.live.has(899), 'the scope holding Camp is not expanded');
});

test('a reused pid gets no signal', (t) => {
  const f = table(t, [{ pid: 50, env: id('god') }]);
  const s = f.make();
  const stale = f.live.get(50);
  let scans = 0;
  // From the second look on, pid 50 is a newer process.
  s.deps.procs = () => (scans++ === 0 ? [stale] : [{ ...stale, start: 99999, startedAt: OWNER_AT + 5, env: {} }]);
  f.spawnOne(s, 'god');
  assert.deepEqual(f.signals, []);
});

test('undying leftover: that agent refused, others start', (t) => {
  const f = table(t, [{ pid: 60, env: id('oshawott') }], { undying: [60] });
  const s = f.make();
  assert.equal(f.spawnOne(s, 'god').ok, true);
  const refused = f.spawnOne(s, 'oshawott');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /60/, 'the refusal names the pid');
  assert.deepEqual(f.ended().map((r) => r.how), ['still-alive']);
});

test('survivor exits later, or its pid is reused: the next spawn starts, one ended row', (t) => {
  const exits = table(t, [{ pid: 62, env: id('oshawott') }], { undying: [62] });
  const e = exits.make();
  assert.equal(exits.spawnOne(e, 'oshawott').ok, false);
  exits.immortal.clear(); // the next KILL works
  assert.equal(exits.spawnOne(e, 'oshawott').ok, true);
  assert.deepEqual(exits.ended().map((r) => r.how), ['still-alive', 'swept']);

  const f = table(t, [{ pid: 61, env: id('oshawott') }], { undying: [61] });
  const s = f.make();
  assert.equal(f.spawnOne(s, 'oshawott').ok, false);
  f.live.set(61, { ...f.live.get(61), start: 77777, startedAt: OWNER_AT + 1, env: {} });
  const before = f.signals.length;
  assert.equal(f.spawnOne(s, 'oshawott').ok, true);
  assert.equal(f.signals.length, before, 'the new process is not signalled');
});

test('a later sweep keeps what an earlier one could not end, also a child with no identity whose root has died', (t) => {
  // 65 is the session, 66 its child that dropped its env and will not end, 67 the unread process that makes Camp look again.
  const f = table(t, [{ pid: 65, env: id('oshawott') }, { pid: 66, ppid: 65 }, { pid: 67, unread: true }], { undying: [66] });
  f.make().started({ agentId: 'oshawott', pid: 65 });
  const s = f.make();
  assert.equal(f.spawnOne(s, 'oshawott').ok, false);
  f.live.delete(67);
  f.live.get(66).unread = true;
  assert.equal(f.spawnOne(s, 'tepig').ok, true, 'a known survivor that cannot be read blocks only its own agent');
  const refused = f.spawnOne(s, 'oshawott');
  assert.equal(refused.ok, false, 'no session starts beside the survivor');
  assert.match(refused.error, /pid 66\b/);
  assert.deepEqual(f.ended().map((r) => r.how), ['still-alive', 'unread']);
  f.immortal.clear();
  assert.equal(f.spawnOne(s, 'oshawott').ok, true);
  assert.equal(f.live.has(66), false);
  assert.deepEqual(f.ended().map((r) => r.how), ['still-alive', 'unread', 'swept']);
});

test('a process that stays unread across two refused spawns gets one unread row', (t) => {
  const f = table(t, [{ pid: 67, unread: true }]);
  const s = f.make();
  assert.equal(f.spawnOne(s, 'a').ok, false);
  assert.equal(f.spawnOne(s, 'b').ok, false);
  assert.deepEqual(f.ended().map((r) => [r.pid, r.how]), [[67, 'unread']]);
});

test('a spawn that sweeps again also retries the survivors of the earlier sweep', (t) => {
  const f = table(t, [{ pid: 68, env: id('oshawott') }, { pid: 69, unread: true }], { undying: [68] });
  const s = f.make();
  assert.equal(f.spawnOne(s, 'oshawott').ok, false);
  f.live.delete(69);
  f.immortal.clear();
  assert.equal(f.spawnOne(s, 'oshawott').ok, true);
  assert.equal(f.live.has(68), false);
  assert.deepEqual(f.ended().map((r) => r.how), ['still-alive', 'unread', 'swept']);
});

test('ledger, dead session: one row how=died-with-camp, entry cleared', (t) => {
  const f = table(t, []);
  const first = f.make();
  f.live.set(70, { pid: 70, ppid: 900, start: 700, startedAt: OWNER_AT - 90_000, args: 'claude', env: id('god'), cgroup: APP + 'agents.slice/camp-agent-god.scope' });
  first.started({ agentId: 'god', pid: 70, unit: 'camp-agent-god' });
  f.live.delete(70);
  f.spawnOne(f.make(), 'tepig'); // the next owner, a Camp boot or a host restart
  const [row, ...more] = f.ended();
  assert.equal(more.length, 0);
  assert.deepEqual([row.agent, row.pid, row.how, row.ageSec], ['god', 70, 'died-with-camp', 90]);
  f.spawnOne(f.make(), 'tepig');
  assert.equal(f.ended().length, 1, 'the entry is cleared once logged');
});

test('ledger, live session: it goes to the sweep: exactly one row, how=swept, written after it is gone; never died-with-camp', (t) => {
  const f = table(t, [{ pid: 71, env: id('god') }]);
  f.make().started({ agentId: 'god', pid: 71 });
  f.spawnOne(f.make(), 'god');
  assert.deepEqual(f.ended().map((r) => [r.pid, r.how]), [[71, 'swept']]);
});

test('ledger, undying session: row how=still-alive, entry kept; one ended row when it does go', (t) => {
  const f = table(t, [{ pid: 72, env: id('god') }], { undying: [72] });
  f.make().started({ agentId: 'god', pid: 72 });
  f.spawnOne(f.make(), 'god');
  f.live.delete(72);
  f.spawnOne(f.make(), 'god');
  assert.deepEqual(f.ended().map((r) => r.how), ['still-alive', 'died-with-camp']);
});

test("ledger: entry present after spawn; respawn of the same agent keeps the old owner's entry", (t) => {
  const f = table(t, [{ pid: 73, env: id('god') }, { pid: 74, env: id('god') }]);
  const s = f.make();
  s.started({ agentId: 'god', pid: 73 });
  s.started({ agentId: 'god', pid: 74 });
  f.live.delete(73); f.live.delete(74);
  f.spawnOne(f.make(), 'tepig');
  assert.deepEqual(f.ended().map((r) => r.pid).sort(), [73, 74]);
});

test('ledger, ended session: entry gone, no row at the next owner start', (t) => {
  const f = table(t, [{ pid: 76, env: id('god') }]);
  const s = f.make();
  s.started({ agentId: 'god', pid: 76 });
  f.live.delete(76);
  s.ended(76);
  f.spawnOne(f.make(), 'god');
  assert.deepEqual(f.ended(), []);
});

test('a session from an older build, not in the ledger, is swept and logged', (t) => {
  const f = table(t, [{ pid: 77, env: id('god'), cgroup: APP + 'agents.slice/run-u9.scope' }]);
  f.spawnOne(f.make(), 'god');
  assert.deepEqual(f.ended().map((r) => [r.agent, r.pid, r.how]), [['god', 77, 'swept']]);
});

/** An SDK wake in flight: the real broker and runner, and a fake SDK whose claude child is a fake session. */
test("SDK wake: runner and claude child both outlive the owner; the next owner's first spawn for that agent returns only after both are gone, one ended row", linux, async (t) => {
  const r = rig(t);
  const o = await r.owner([{ agentId: 'pichu', sdk: true }]);
  const child = await o.session(0);
  const runner = Number(fs.readFileSync(o.outOf(0) + '.runner', 'utf8'));
  o.child.kill('SIGKILL');
  await until(() => !alive(o.child.pid));
  assert.ok(alive(runner) && alive(child.pid), 'control: nothing ended them at the crash');
  await r.owner([{ agentId: 'pichu' }]);
  assert.deepEqual([runner, child.pid, child.child].filter(alive), []);
  assert.deepEqual(leftoverRows(r.rows()).map((x) => [x.agent, x.pid]), [['pichu', runner]]);
});

test('ledger missing or corrupt: the sweep still runs and logs; spawns proceed', (t) => {
  const f = table(t, [{ pid: 75, env: id('god') }]);
  const s = f.make();
  fs.writeFileSync(s.deps.ledgerFile, '{not json');
  assert.equal(f.spawnOne(s, 'god').ok, true);
  assert.deepEqual(f.ended().map((r) => [r.pid, r.how]), [[75, 'swept']]);
});
