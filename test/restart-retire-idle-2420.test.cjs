'use strict';

// Card task-20261208164309-2420 (restart stage 1c), report section 4 step 5: with resume in place (1a, 1b),
// restart_camp when:"idle", spawn-held for restarts and the WRAP-UP broadcast for resumable agents retire.
// The restart-pending switch stays for "Shut down when idle" (kind 'shutdown') only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { validateCampRestart } = loadTs('src/main/campRestart.ts');
const { RestartPending, spawnHeldByRestart, holdsDormantWake, restartPendingRefusal } = loadTs('src/main/restartPending.ts');
const { admitSpawn, HeldStarts } = loadTs('src/main/spawnGate.ts');
const { restartPendingBody } = loadTs('src/main/phone.ts');
const { ClosingTimeController } = loadTs('src/main/closingTime.ts');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const busyWork = () => ({ working: [{ agentId: 'bulba', cards: ['a'] }], inToolCall: [], maintenance: [] });
const todo = (id, assignee = 'bulba') => ({ id, title: 'T ' + id, assignee, status: 'todo', dependsOn: [] });
const restartState = { since: '2026-12-13T20:00:00.000Z', by: 'god', kind: 'restart' };
const legacyState = { since: '2026-12-13T20:00:00.000Z', by: 'god' };
const shutdownState = { since: '2026-12-13T20:00:00.000Z', by: 'lime', kind: 'shutdown' };

function gate(state) {
  const held = new HeldStarts();
  const deps = {
    state: () => state,
    hasMail: () => true,
    cards: () => [todo('c1')],
    begin: () => () => {},
    held,
    bossHold: () => null
  };
  const result = admitSpawn({ id: 'bulba', hive: { id: 'bulba' } }, null, deps);
  return { result, held: held.take() };
}

test('restart_camp when "idle" is refused; now, no field, force and cancel still validate', () => {
  const idle = validateCampRestart('god', 'god', { when: 'idle' });
  assert.equal(idle.ok, false, JSON.stringify(idle));
  assert.match(idle.error, /now/);
  assert.deepEqual(validateCampRestart('god', 'god', { when: 'now' }), { ok: true, request: { when: 'now' } });
  assert.deepEqual(validateCampRestart('god', 'god', {}), { ok: true, request: {} });
  assert.deepEqual(validateCampRestart('god', 'god', { force: true }), { ok: true, request: { force: true } });
  assert.deepEqual(validateCampRestart('god', 'god', { cancel: true }), { ok: true, request: { cancel: true } });
});

test('the restart_camp tool schema offers only when "now" and no idle hold', () => {
  const src = read('src/main/campToolDefsCamp.ts');
  const start = src.indexOf("name: 'restart_camp'");
  assert.ok(start > 0, 'restart_camp tool definition');
  const block = src.slice(start, src.indexOf("required:", start) > 0 ? src.indexOf('\n};', start) : start + 2000);
  assert.doesNotMatch(block, /'idle'/, 'when enum still offers idle');
  assert.doesNotMatch(block, /when "idle"|holds new work|restarts itself once the floor is idle/i, 'description still sells the idle hold');
});

test('the restart-pending switch refuses kind restart; shutdown when idle still sets it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-idle-2420-'));
  t.after(() => rmTree(root));
  const sw = new RestartPending({
    root: () => root,
    fire: () => ({ ok: true }),
    released: () => {},
    mailBoss: () => {},
    log: () => {},
    now: () => new Date('2026-12-13T20:00:00.000Z')
  });
  const restart = sw.set('lime', [], busyWork(), 'restart');
  assert.equal(restart.ok, false, JSON.stringify(restart));
  assert.equal(sw.isOn(), false, 'no restart-kind switch may be set');
  const shutdown = sw.set('lime', [], busyWork(), 'shutdown');
  assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
  assert.equal(sw.state().kind, 'shutdown');
});

test('the phone and desktop switch bodies refuse a restart-when-idle; shutdown and off still parse', () => {
  assert.equal(restartPendingBody({ on: true, kind: 'restart' }).ok, false);
  assert.equal(restartPendingBody({ on: true }).ok, false, 'a bare on:true used to mean restart when idle');
  assert.deepEqual(restartPendingBody({ on: true, kind: 'shutdown' }), { ok: true, on: true, kind: 'shutdown' });
  assert.equal(restartPendingBody({ on: false }).ok, true);
});

test('a restart-kind or legacy state holds no spawn, no dormant wake and no card start; a shutdown still holds', () => {
  for (const state of [restartState, legacyState]) {
    assert.equal(spawnHeldByRestart(state, { hasMail: true, cards: [todo('c1')] }), null, JSON.stringify(state));
    assert.equal(holdsDormantWake(state, { live: false, hasMail: true, cards: [todo('c1')] }), false);
    assert.equal(restartPendingRefusal(state, 'c1', { status: 'doing' }, [todo('c1')]), null);
    const g = gate(state);
    assert.equal(typeof g.result.release, 'function', 'spawn-held for a restart is retired: ' + JSON.stringify(g.result));
    assert.deepEqual(g.held, [], 'nothing is queued for replay');
  }
  assert.ok(spawnHeldByRestart(shutdownState, { hasMail: true, cards: [todo('c1')] }));
  assert.equal(holdsDormantWake(shutdownState, { live: false, hasMail: true, cards: [] }), true);
  const g = gate(shutdownState);
  assert.equal(g.result.reason, 'spawn-held');
  assert.equal(g.held.length, 1);
});

test('a restart with every agent resumable sends no WRAP-UP and holds no spawn', async (t) => {
  const sent = [];
  const steered = [];
  let concluded = 0;
  const hive = {
    registry: () => ({ godId: 'god', agents: { god: { isGod: true }, grookey: {}, bulba: {} } }),
    send: (m) => sent.push(m),
    appendLog: () => {},
    tasks: () => ({ tasks: [{ id: 'c1', assignee: 'grookey', status: 'doing' }, { id: 'c2', assignee: 'bulba', status: 'doing' }] })
  };
  const control = { steer: (id) => steered.push(id), unhalt: () => {}, clearSteers: () => {} };
  const ct = new ClosingTimeController(hive, () => ['god', 'grookey', 'bulba'], () => null, () => { concluded++; }, control, () => ({ canAnswer: true, idle: false }));
  t.after(() => ct.cancel());
  assert.deepEqual(ct.start('restart', { resumable: ['god', 'grookey', 'bulba'] }), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent.filter((m) => /WRAP.?UP/.test(m.subject || '') || m.to === 'broadcast'), []);
  assert.deepEqual(steered, []);
  assert.equal(concluded, 1);
  // The restart sets no switch; even a stale restart-kind state on disk must not hold a start.
  const g = gate(restartState);
  assert.equal(typeof g.result.release, 'function', JSON.stringify(g.result));
});

test('no caller is left for the idle restart: hook, IPC default, titlebar button and weekly timer', () => {
  const main = indexSource();
  assert.doesNotMatch(main, /request\.when === 'idle'/, 'mainStall still routes when:"idle" to the switch');
  assert.doesNotMatch(main, /setRestartPending\(sender\)/, 'restart_camp still sets the switch');
  assert.doesNotMatch(main, /kind === 'shutdown' \? 'shutdown' : 'restart'/, 'IPC still defaults the switch to a restart');
  assert.doesNotMatch(main, /setRestartPending\(by: string, kind: RestartPendingKind = 'restart'\)/, 'setRestartPending still defaults to restart');
  const banner = read('src/renderer/src/components/RestartPendingBanner.tsx');
  assert.doesNotMatch(banner, /RestartWhenIdleButton|kind="restart"|Restart when idle/);
  assert.doesNotMatch(read('src/renderer/src/App.tsx'), /RestartWhenIdleButton/);
  assert.doesNotMatch(read('tools/camp-weekly-model-check.cjs'), /when: 'idle'/, 'the weekly timer must ask for a restart now');
  // The weekly CLI check rides a restart now: it no longer needs the idle-fired restart to run.
  const pool = read('src/main/mainPool.ts');
  const line = pool.split('\n').find((l) => l.includes('weeklyModelCheck:')) || '';
  assert.doesNotMatch(line, /floorIdle/, line);
});
