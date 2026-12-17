'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const {
  StallLadder,
  unstartedTodoCardIds,
  runStallLadderBeat,
  createCampFailureFiler,
  restartStalledAgent,
  releaseStalledCards,
  releaseNote,
  appendCardNote
} = loadTs('src/main/stallLadder.ts');
const { NoProgressWatch } = loadTs('src/main/quotaWatch.ts');
const { RestartPending } = loadTs('src/main/restartPending.ts');

const RUNG = 10 * 60_000;
const T0 = 1_000_000;
const base = { id: 'w', activity: 5, live: true, isBoss: false, quotaBlocked: false };

function ladder() { return new StallLadder({ rungMs: RUNG }); }

test('a confirmed stall climbs nudge, restart, release, escalate one rung per window', () => {
  const l = ladder();
  l.start('w', T0, 5);
  assert.equal(l.step({ ...base, now: T0 }), 'nudge');
  assert.equal(l.state('w'), 'nudged');
  assert.equal(l.step({ ...base, now: T0 + RUNG - 1 }), 'none');
  assert.equal(l.step({ ...base, now: T0 + RUNG }), 'restart');
  assert.equal(l.state('w'), 'restarted');
  assert.equal(l.step({ ...base, now: T0 + 2 * RUNG }), 'release');
  assert.equal(l.state('w'), 'released');
  assert.equal(l.step({ ...base, now: T0 + 3 * RUNG }), 'escalate');
  assert.equal(l.state('w'), 'escalated');
  assert.equal(l.step({ ...base, now: T0 + 9 * RUNG }), 'none');
});

test('model activity newer than the stall clears the ladder', () => {
  const l = ladder();
  l.start('w', T0, 5);
  assert.equal(l.step({ ...base, now: T0 }), 'nudge');
  assert.equal(l.step({ ...base, activity: 6, now: T0 + RUNG }), 'none');
  assert.equal(l.state('w'), 'ok');
  l.start('w', T0 + 5 * RUNG, 6);
  assert.equal(l.step({ ...base, activity: 6, now: T0 + 5 * RUNG }), 'nudge');
});

test('a dormant agent has nothing to nudge: first rung is the fresh restart', () => {
  const l = ladder();
  l.start('w', T0, 5);
  assert.equal(l.step({ ...base, live: false, now: T0 }), 'restart');
  assert.equal(l.step({ ...base, live: false, now: T0 + RUNG }), 'release');
});

test('the Boss is never restarted or released: a stall goes straight to the one mail', () => {
  const l = ladder();
  l.start('boss', T0, 5);
  assert.equal(l.step({ ...base, id: 'boss', isBoss: true, now: T0 }), 'escalate');
  assert.equal(l.step({ ...base, id: 'boss', isBoss: true, now: T0 + 9 * RUNG }), 'none');
});

test('a quota-blocked stall keeps the single Boss mail: a restart cannot fix it', () => {
  const l = ladder();
  l.start('w', T0, 5);
  assert.equal(l.step({ ...base, quotaBlocked: true, now: T0 }), 'escalate');
  assert.equal(l.step({ ...base, quotaBlocked: true, now: T0 + RUNG }), 'none');
});

test('clear forgets the agent', () => {
  const l = ladder();
  l.start('w', T0, 5);
  l.step({ ...base, now: T0 });
  l.clear('w');
  assert.equal(l.state('w'), 'ok');
});

test('unstartedTodoCardIds: only own todo cards that never started, not backlogged, not waiting on a run', () => {
  const tasks = [
    { id: 'a', status: 'todo', assignee: 'w' },
    { id: 'b', status: 'todo', assignee: 'w', startedAt: '2026-12-07T00:00:00Z' },
    { id: 'c', status: 'doing', assignee: 'w' },
    { id: 'd', status: 'todo', assignee: 'w', backloggedAt: '2026-12-07T00:00:00Z' },
    { id: 'e', status: 'todo', assignee: 'other' },
    { id: 'f', status: 'todo', assignee: 'w' },
    { id: 'g', status: 'blocked', assignee: 'w' }
  ];
  assert.deepEqual(unstartedTodoCardIds('w', tasks, new Set(['f'])), ['a']);
});

function rowFor(calls, over = {}) {
  return {
    id: 'w', pending: { taskIds: ['a'], messageIds: [] }, activity: 5, live: true, isBoss: false, quotaBlocked: false,
    reason: () => 'no model output', unstarted: () => ['a'],
    act: {
      nudge: () => calls.push('nudge'), restart: () => calls.push('restart'),
      release: (ids) => calls.push('release:' + ids.join(',')), escalate: () => calls.push('escalate')
    },
    ...over
  };
}

test('beat: the Boss mail (escalate) arrives only after nudge, restart and release all ran', () => {
  const watch = new NoProgressWatch();
  const l = ladder();
  const calls = [];
  const row = rowFor(calls);
  runStallLadderBeat(watch, l, T0, [row], { held: false }); // the watch times its 10 minute window from here
  assert.deepEqual(calls, []);
  runStallLadderBeat(watch, l, T0 + RUNG, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + 2 * RUNG, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + 3 * RUNG, [row], { held: false });
  assert.deepEqual(calls, ['nudge', 'restart', 'release:a']);
  runStallLadderBeat(watch, l, T0 + 4 * RUNG, [row], { held: false });
  assert.deepEqual(calls, ['nudge', 'restart', 'release:a', 'escalate']);
});

test('beat: a healthy stream (no reason) acts on nothing', () => {
  const watch = new NoProgressWatch();
  const l = ladder();
  const calls = [];
  const row = rowFor(calls, { reason: () => undefined });
  runStallLadderBeat(watch, l, T0, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + 3 * RUNG, [row], { held: false });
  assert.deepEqual(calls, []);
});

test('beat: no pending work clears the ladder mid-climb', () => {
  const watch = new NoProgressWatch();
  const l = ladder();
  const calls = [];
  const row = rowFor(calls);
  runStallLadderBeat(watch, l, T0, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + RUNG, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + RUNG + 1, [rowFor(calls, { pending: null })], { held: false });
  assert.equal(l.state('w'), 'ok');
  assert.deepEqual(calls, ['nudge']);
});

test('beat: fresh session.atMs after restart does not reset the ladder; real workActivity clears it', () => {
  const watch = new NoProgressWatch();
  const l = ladder();
  const calls = [];
  let sessionAtMs = T0;
  let workActivity = 5;
  const makeRow = () => rowFor(calls, {
    activity: l.state('w') === 'ok' ? Math.max(workActivity, sessionAtMs) : workActivity,
    act: {
      nudge: () => calls.push('nudge'),
      restart: () => { calls.push('restart'); sessionAtMs = T0 + 2 * RUNG; },
      release: (ids) => calls.push('release:' + ids.join(',')),
      escalate: () => calls.push('escalate')
    }
  });
  runStallLadderBeat(watch, l, T0, [makeRow()], { held: false });
  runStallLadderBeat(watch, l, T0 + RUNG, [makeRow()], { held: false });
  runStallLadderBeat(watch, l, T0 + 2 * RUNG, [makeRow()], { held: false });
  assert.deepEqual(calls, ['nudge', 'restart']);
  assert.equal(l.state('w'), 'restarted');
  // Next beat sees the new session.atMs, which must not clear the episode.
  runStallLadderBeat(watch, l, T0 + 2 * RUNG + 5_000, [makeRow()], { held: false });
  assert.equal(l.state('w'), 'restarted');
  // Without real workActivity, release and escalate are reached on schedule.
  runStallLadderBeat(watch, l, T0 + 3 * RUNG, [makeRow()], { held: false });
  runStallLadderBeat(watch, l, T0 + 4 * RUNG, [makeRow()], { held: false });
  assert.deepEqual(calls, ['nudge', 'restart', 'release:a', 'escalate']);
  assert.equal(l.state('w'), 'escalated');

  // Real workActivity above the episode baseline clears the ladder immediately on the next beat.
  workActivity = T0 + 4 * RUNG + 1;
  runStallLadderBeat(watch, l, T0 + 4 * RUNG + 2, [makeRow()], { held: false });
  assert.equal(l.state('w'), 'ok');
});

test('createCampFailureFiler produces unique ids in the same millisecond and falls back to mailBoss on refusal', () => {
  const added = [];
  const mailed = [];
  let allowAdd = true;
  const file = createCampFailureFiler({
    addTask: (c) => { if (!allowAdd) return false; added.push(c); return true; },
    mailBoss: (subject, body) => mailed.push({ subject, body }),
    priority: 'medium',
    now: () => 1_700_000_000_000
  });
  file('Build failed', 'first');
  file('Build failed', 'second');
  assert.equal(added.length, 2);
  assert.notEqual(added[0].id, added[1].id);
  assert.equal(added[0].assignment, 'pool');
  assert.equal(added[0].status, 'todo');
  assert.equal(mailed.length, 0);

  allowAdd = false;
  file('Restart failed', 'disk full');
  assert.deepEqual(mailed, [{ subject: 'Restart failed', body: 'disk full' }]);
});

test('restartStalledAgent logs, invokes forced restart, handles missing godId and async errors', async () => {
  const logs = [];
  const restarts = [];
  const errors = [];
  restartStalledAgent(
    'w', 'no model output', 'god-1',
    async (god, opts) => { restarts.push({ god, opts }); },
    (id, rung, extra) => logs.push({ id, rung, extra }),
    (e) => errors.push(e)
  );
  assert.deepEqual(logs, [{ id: 'w', rung: 'restart', extra: { reason: 'no model output' } }]);
  assert.deepEqual(restarts, [{ god: 'god-1', opts: { agentId: 'w', reason: 'Camp stall ladder: no model output', force: true } }]);

  restartStalledAgent(
    'w', 'no model output', undefined,
    async () => { restarts.push('should-not-run'); },
    (id, rung, extra) => logs.push({ id, rung, extra }),
    (e) => errors.push(e)
  );
  assert.equal(restarts.length, 1);
  assert.deepEqual(logs.map((l) => l.rung), ['restart', 'restart-skipped']);

  restartStalledAgent(
    'w', 'boom', 'god-1',
    async () => { throw new Error('failed'); },
    () => {},
    (e) => errors.push(e.message)
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(errors, ['failed']);
});

test('releaseStalledCards patches each card to pool and logs release rows', () => {
  const patches = [];
  const logs = [];
  const notes = [];
  releaseStalledCards(
    'w', ['c1', 'c2'],
    (id, patch) => patches.push({ id, patch }),
    (id, rung, extra) => logs.push({ id, rung, extra }),
    () => ({ assignee: '', claimedBy: '' }),
    'NOTE',
    (id, note) => notes.push({ id, note })
  );
  assert.deepEqual(notes, [{ id: 'c1', note: 'NOTE' }, { id: 'c2', note: 'NOTE' }]);
  assert.deepEqual(patches, [
    { id: 'c1', patch: { assignee: '', claimedBy: '', assignment: 'pool' } },
    { id: 'c2', patch: { assignee: '', claimedBy: '', assignment: 'pool' } }
  ]);
  assert.deepEqual(logs, [
    { id: 'w', rung: 'release', extra: { card: 'c1' } },
    { id: 'w', rung: 'release', extra: { card: 'c2' } }
  ]);
});

test('RestartPending routes fire failure to fileFailure instead of mailBoss when provided', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-fail-'));
  const mailed = [];
  const filed = [];
  const sw = new RestartPending({
    root: () => dir,
    fire: () => ({ ok: false, error: 'preflight failed' }),
    released: () => {},
    mailBoss: (s, b) => mailed.push({ s, b }),
    fileFailure: (s, b) => filed.push({ s, b }),
    log: () => {}
  });
  const idle = { working: [], inToolCall: [], maintenance: [] };
  sw.set('boss', [], idle, 'shutdown');
  assert.equal(sw.state(), null);
  assert.equal(mailed.length, 0);
  assert.equal(filed.length, 1);
  assert.equal(filed[0].s, 'Camp shutdown did not start');
  assert.match(filed[0].b, /preflight failed/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('beat: a restart skipped for no god id logs once, never a restart row, and the ladder moves on', () => {
  const l = new StallLadder({ rungMs: RUNG });
  const w = new NoProgressWatch();
  const logs = [];
  const calls = [];
  const row = {
    id: 'w', pending: {}, activity: 1, live: true, isBoss: false, quotaBlocked: false, thresholdMs: 1,
    reason: () => 'stalled', unstarted: () => ['a'],
    act: {
      nudge: () => calls.push('nudge'),
      restart: (reason) => restartStalledAgent('w', reason, undefined, async () => {}, (id, rung) => logs.push(rung), () => {}),
      release: () => calls.push('release'),
      escalate: () => calls.push('escalate')
    }
  };
  runStallLadderBeat(w, l, T0, [row], { held: false });
  runStallLadderBeat(w, l, T0 + 2, [row], { held: false });
  for (let i = 1; i <= 5; i++) runStallLadderBeat(w, l, T0 + RUNG + 3 + i * 1000, [row], { held: false });
  assert.deepEqual(logs, ['restart-skipped']);
  assert.equal(l.state('w'), 'restarted');
  runStallLadderBeat(w, l, T0 + 2 * RUNG + 10_000, [row], { held: false });
  runStallLadderBeat(w, l, T0 + 3 * RUNG + 20_000, [row], { held: false });
  assert.deepEqual(calls, ['nudge', 'release', 'escalate']);
  assert.deepEqual(logs, ['restart-skipped']);
});

test('releaseNote names who stalled, when, and the rungs run before the release', () => {
  const note = releaseNote('w', '09:45 CST', ['nudge', 'restart']);
  assert.match(note, /w stalled \(09:45 CST\)/);
  assert.match(note, /nudge, restart/);
  assert.match(releaseNote('w', 't', []), /none/);
});

test('the ladder records the rungs it ran', () => {
  const l = ladder();
  l.start('w', T0, 5);
  l.step({ ...base, now: T0 });
  l.step({ ...base, now: T0 + RUNG });
  l.step({ ...base, now: T0 + 2 * RUNG });
  assert.deepEqual(l.rungsRun('w'), ['nudge', 'restart', 'release']);
});

function noteOf(cards, id) {
  const patches = [];
  appendCardNote(cards, id, 'N', (pid, patch) => patches.push({ pid, patch }));
  return patches;
}

test('appendCardNote keeps a string note above the new one', () => {
  assert.deepEqual(noteOf([{ id: 'c1', notes: 'old' }], 'c1'), [{ pid: 'c1', patch: { notes: 'old\nN' } }]);
});

test('appendCardNote keeps a list of notes a list and adds the line as an entry', () => {
  assert.deepEqual(noteOf([{ id: 'c1', notes: ['a', 'b'] }], 'c1'), [{ pid: 'c1', patch: { notes: ['a', 'b', 'N'] } }]);
});

test('appendCardNote leaves a notes field of another shape alone', () => {
  assert.deepEqual(noteOf([{ id: 'c1', notes: { x: 1 } }], 'c1'), []);
});

test('appendCardNote on a card with no notes writes the note alone', () => {
  assert.deepEqual(noteOf([{ id: 'c1' }], 'c1'), [{ pid: 'c1', patch: { notes: 'N' } }]);
});

test('appendCardNote only reads the matching card and tolerates an unknown id', () => {
  assert.deepEqual(noteOf([{ id: 'c2', notes: 'other' }, null, { id: 'c1', notes: 'mine' }], 'c1'), [{ pid: 'c1', patch: { notes: 'mine\nN' } }]);
  assert.deepEqual(noteOf([{ id: 'c2', notes: 'other' }], 'zz'), [{ pid: 'zz', patch: { notes: 'N' } }]);
});

test('releaseStalledCards with appendCardNote writes the note on every released card', () => {
  const cards = [{ id: 'c1', notes: 'x' }, { id: 'c2' }];
  const patches = [];
  const patch = (id, p) => patches.push({ id, p });
  releaseStalledCards('w', ['c1', 'c2'], patch, () => {}, () => ({}), 'NOTE', (id, n) => appendCardNote(cards, id, n, patch));
  assert.deepEqual(patches.filter((x) => x.p.notes).map((x) => [x.id, x.p.notes]), [['c1', 'x\nNOTE'], ['c2', 'NOTE']]);
});
