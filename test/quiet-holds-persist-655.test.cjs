const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const L = loadTs('src/main/stallLadder.ts');
const { quietHoldStep, quietHoldEscalated, sweepQuietHolds, readQuietHolds, writeQuietHolds, QUIET_HOLDS_FILE, QUIET_HELD_ESCALATE_MS } = L;
const { OPS_STANDUP_MISSION } = loadTs('src/main/config.ts');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qh655-'));

test('send stub fails once -> retried next beat; ok -> once only', () => {
  const a = quietHoldStep(undefined, 'k', 0);
  const at = QUIET_HELD_ESCALATE_MS;
  const s1 = quietHoldStep(a.rec, 'k', at);
  assert.equal(s1.escalate, true);
  assert.equal(s1.rec.escalated, false, 'step never commits: the caller commits after the send is ok');
  const s2 = quietHoldStep(s1.rec, 'k', at + 60_000);
  assert.equal(s2.escalate, true, 'retried after a failed send');
  const done = quietHoldEscalated(s2.rec);
  assert.equal(done.escalated, true);
  assert.equal(quietHoldStep(done, 'k', at + 120_000).escalate, false);
});

test('agent leaves roster / card closed while escalated -> entry gone', () => {
  const holds = new Map([['a', { key: 'k', since: 0, escalated: true }], ['b', { key: 'k', since: 0, escalated: false }]]);
  assert.equal(sweepQuietHolds(holds, new Set(['b'])), true);
  assert.deepEqual([...holds.keys()], ['b']);
  assert.equal(sweepQuietHolds(holds, new Set(['b'])), false, 'nothing changed');
});

test('returns with same key -> clock restarts, no instant escalate', () => {
  const holds = new Map();
  const first = quietHoldStep(holds.get('a'), 'k', 0);
  holds.set('a', quietHoldEscalated(first.rec));
  sweepQuietHolds(holds, new Set());
  const back = quietHoldStep(holds.get('a'), 'k', 10 * QUIET_HELD_ESCALATE_MS);
  assert.deepEqual([back.first, back.escalate], [true, false]);
});

test('wiring: save, rebuild the map from the file, step at since+61 min -> escalate; a 30 min restart cycle still escalates', () => {
  const p = path.join(tmp(), QUIET_HOLDS_FILE);
  assert.equal(QUIET_HOLDS_FILE, 'quiet-holds.json');
  let holds = new Map();
  const r0 = quietHoldStep(undefined, 'k', 0);
  holds.set('a', r0.rec);
  writeQuietHolds(p, holds);
  holds = readQuietHolds(p);
  const r1 = quietHoldStep(holds.get('a'), 'k', 30 * 60_000);
  assert.equal(r1.escalate, false);
  writeQuietHolds(p, new Map([['a', r1.rec]]));
  holds = readQuietHolds(p);
  assert.equal(quietHoldStep(holds.get('a'), 'k', 61 * 60_000).escalate, true);
});

test('escalated survives a restart, so no duplicate request goes out', () => {
  const p = path.join(tmp(), QUIET_HOLDS_FILE);
  writeQuietHolds(p, new Map([['a', { key: 'k', since: 0, escalated: true }]]));
  assert.equal(quietHoldStep(readQuietHolds(p).get('a'), 'k', 5 * QUIET_HELD_ESCALATE_MS).escalate, false);
});

test('a missing, corrupt, truncated or wrong-shaped file loads as empty and does not throw', () => {
  const d = tmp();
  const p = path.join(d, QUIET_HOLDS_FILE);
  assert.equal(readQuietHolds(p).size, 0, 'missing');
  fs.writeFileSync(p, 'not json');
  assert.equal(readQuietHolds(p).size, 0, 'corrupt');
  fs.writeFileSync(p, '{"a":{"key":"k","since":0,"escal');
  assert.equal(readQuietHolds(p).size, 0, 'truncated');
  fs.writeFileSync(p, JSON.stringify({ a: { key: 'k', since: 'x', escalated: 1 }, b: { key: 'k', since: 5, escalated: false }, c: null }));
  assert.deepEqual([...readQuietHolds(p).keys()], ['b'], 'bad entries drop, good ones stay');
});

test('the write is atomic and never throws: a failed rename keeps the old file whole', () => {
  const d = tmp();
  const p = path.join(d, QUIET_HOLDS_FILE);
  writeQuietHolds(p, new Map([['a', { key: 'k', since: 1, escalated: false }]]));
  assert.doesNotThrow(() => writeQuietHolds(p, new Map([['z', { key: 'k', since: 2, escalated: true }]]), { renameSync: () => { throw new Error('EXDEV'); } }));
  assert.deepEqual([...readQuietHolds(p).keys()], ['a']);
});

test('test: standup text points at the file, not old log rows', () => {
  assert.match(OPS_STANDUP_MISSION.body, /quiet-holds\.json/);
  assert.doesNotMatch(OPS_STANDUP_MISSION.body, /stall-quiet-held/);
});

test('after the boss parks the card and the sweep runs, the file has no entry for that worker', () => {
  const p = path.join(tmp(), QUIET_HOLDS_FILE);
  const holds = new Map([['a', { key: 'k', since: 0, escalated: true }]]);
  writeQuietHolds(p, holds);
  sweepQuietHolds(holds, new Set());
  writeQuietHolds(p, holds);
  assert.equal(readQuietHolds(p).has('a'), false);
});

test('camp-capacity-restored-wake stub: quietWaitTold still set each quiet beat', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/mainLimits.ts'), 'utf8');
  assert.match(src, /told: quietWaitTold/);
  assert.match(fs.readFileSync(path.join(__dirname, "../src/main/stallLadder.ts"), "utf8"), /d\.told\.set\(d\.agentId, d\.waitKey\)/);
  assert.match(src, /sweepQuietHolds\(/);
  assert.match(src, /runQuietBeat\(/);
});

// Behavioral: the real beat code (card 655 send-back), not a regex over the source.
test('runQuietBeat: first notice, escalation parks held doing cards, failed send retries and parks nothing', () => {
  const { runQuietBeat, QUIET_HELD_ESCALATE_MS } = loadTs('src/main/stallLadder.ts');
  const holds = new Map(), told = new Map(), sent = [], logs = [], patches = [];
  let failSend = false;
  const beat = (now) => runQuietBeat({
    holds, told, agentId: 'a', name: 'A', waitKey: 'k', now, taskIds: ['c1', 'c2'], messageIds: [], doingIds: ['c1'],
    appendLog: (r) => logs.push(r.kind),
    send: (m) => { if (failSend && m.act === 'request') throw new Error('x'); sent.push(m.act); },
    patchTask: (id, p) => patches.push([id, p])
  });
  assert.equal(beat(0), true);
  assert.deepEqual(sent, ['inform']);
  assert.equal(told.get('a'), 'k');
  assert.equal(beat(1000), false);
  failSend = true;
  assert.equal(beat(QUIET_HELD_ESCALATE_MS), false);
  assert.equal(holds.get('a').escalated, false);
  assert.equal(patches.length, 0);
  failSend = false;
  assert.equal(beat(QUIET_HELD_ESCALATE_MS + 1), true);
  assert.deepEqual(sent, ['inform', 'request']);
  assert.equal(holds.get('a').escalated, true);
  assert.equal(patches.length, 1);
  assert.equal(patches[0][0], 'c1');
  assert.equal(patches[0][1].bossTriage.waitingOn, 'boss');
  assert.equal(beat(QUIET_HELD_ESCALATE_MS * 3), false);
  assert.equal(patches.length, 1, 'no second park or request');
});
