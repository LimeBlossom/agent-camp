'use strict';

// Card task-20261215094310-798: a branch the gate keeps declining no longer jumps the whole queue on card priority.
// card.queueDecline {branch, head, count, at} is recorded on every decline; nextCampSuiteJob ranks a same-tip job as
// low and caps a new tip with count >= 2 at medium. Stale (24 h), foreign-branch and done-card records are ignored.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const types = loadTs('src/main/hiveTypes.ts');

const HOUR = 60 * 60 * 1000;
const TIP_A = 'a'.repeat(40);
const TIP_B = 'b'.repeat(40);

function floor(t, tasks, tips = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-cap-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const ledger = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  // Only a rev-parse that names a branch with a known tip answers; every other git call fails as in the 3559 floor.
  const git = (cwd, args) => {
    if (args[0] === 'rev-parse') {
      const branch = Object.keys(tips).find((b) => args.some((a) => typeof a === 'string' && a.includes(b)));
      if (branch) return { status: 0, stdout: `${tips[branch]}\n`, stderr: '' };
    }
    throw new Error('no git');
  };
  hive.setFfMergeDeps({ repos: { Camp: home }, git });
  const order = [];
  const queue = (branch, cardId, agentId) => hive.queueCampSuite(
    { repo: home, target: 'lime/local', branch, worktree: home, base: '1', candidate: '2' },
    () => true, () => order.push(branch), undefined, cardId ? { cardId, ...(agentId ? { agentId } : {}) } : undefined);
  const rows = () => logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const card = (id) => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks.find((c) => c.id === id);
  const setCard = (id, patch) => {
    const all = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    all.tasks = all.tasks.map((c) => (c.id === id ? { ...c, ...patch } : c));
    fs.writeFileSync(ledger, JSON.stringify(all));
  };
  return { hive, order, queue, rows, card, setCard, home };
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const lowMedHigh = (hiPatch = {}) => [
  { id: 'l', status: 'doing', priority: 'low', branch: 'w/l' },
  { id: 'm', status: 'doing', priority: 'medium', branch: 'w/m' },
  { id: 'h', status: 'doing', priority: 'high', branch: 'w/h', ...hiPatch }
];
async function runLowMedHigh(f) {
  f.queue('w/l', 'l');
  f.queue('w/m', 'm');
  f.queue('w/h', 'h');
  await f.hive.campSuiteQueue;
  await f.hive.appends?.flush?.();
}

// ---- queueDeclineRecord (hiveTypes) ----

test('unit: two declines of the same branch -> count 2', () => {
  assert.equal(typeof types.queueDeclineRecord, 'function', 'hiveTypes exports queueDeclineRecord');
  assert.equal(types.QUEUE_DECLINE_TTL_MS, 24 * HOUR);
  const now = Date.parse('2026-12-15T09:00:00Z');
  const first = types.queueDeclineRecord(undefined, 'w/x', TIP_A, now - HOUR);
  assert.deepEqual(first, { branch: 'w/x', head: TIP_A, count: 1, at: new Date(now - HOUR).toISOString() });
  const second = types.queueDeclineRecord(first, 'w/x', TIP_B, now);
  assert.deepEqual(second, { branch: 'w/x', head: TIP_B, count: 2, at: new Date(now).toISOString() });
});

test('prev count 2 with at 3 days old, then a decline -> count 1 with a fresh at', () => {
  const now = Date.parse('2026-12-15T09:00:00Z');
  const stale = { branch: 'w/x', head: TIP_A, count: 2, at: new Date(now - 72 * HOUR).toISOString() };
  assert.deepEqual(types.queueDeclineRecord(stale, 'w/x', TIP_B, now), { branch: 'w/x', head: TIP_B, count: 1, at: new Date(now).toISOString() });
});

test('prev on another branch -> 1', () => {
  const now = Date.parse('2026-12-15T09:00:00Z');
  const other = { branch: 'w/old', head: TIP_A, count: 3, at: new Date(now - HOUR).toISOString() };
  assert.equal(types.queueDeclineRecord(other, 'w/x', TIP_B, now).count, 1);
});

// ---- set path: the pool decline funnel ----

test('integration: two declines of pool card w/x run through returnDeclinedToPool (the card returns to the pool both times, with preferredAssignee set) -> card.queueDecline.count === 2 and the next job on w/x at a new tip is capped', async (t) => {
  const f = floor(t, [
    { id: 'l', status: 'doing', priority: 'low', branch: 'w/l' },
    { id: 'm', status: 'doing', priority: 'medium', branch: 'w/m' },
    { id: 'p', status: 'doing', priority: 'high', assignment: 'pool', project: 'PokeCamp', kind: 'code', assignee: 'grookey', branch: 'w/h' }
  ], { 'w/h': TIP_B });
  const decline = (head) => f.hive.returnDeclinedToPool({ branch: 'w/h', reason: 'Camp suite found regressions', cardId: 'p', head, failing: ['test/x.test.cjs: breaks'], repo: f.home, cause: 'camp-suite' }, 'grookey');
  assert.equal(decline(TIP_A), true);
  assert.equal(f.card('p').status, 'todo');
  assert.equal(f.card('p').preferredAssignee, 'grookey');
  assert.equal(f.card('p').queueDecline?.count, 1, 'the pool return keeps the record it just wrote');
  // The pool hands the card back to its worker, who sends a new done.
  f.setCard('p', { status: 'doing', assignee: 'grookey' });
  assert.equal(decline(TIP_A), true);
  assert.equal(f.card('p').queueDecline?.count, 2, JSON.stringify(f.card('p').queueDecline));
  assert.equal(f.card('p').queueDecline?.branch, 'w/h');
  f.setCard('p', { status: 'doing', assignee: 'grookey' });
  f.queue('w/l', 'l');
  f.queue('w/m', 'm');
  f.queue('w/h', 'p');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/m', 'w/h', 'w/l']);
});

test('an infra-unknown decline with no failing tests -> count increments and suiteDecline is NOT written', (t) => {
  const f = floor(t, [{ id: 'p', status: 'doing', priority: 'high', assignment: 'pool', project: 'PokeCamp', kind: 'code', assignee: 'grookey', branch: 'w/h',
    queueDecline: { branch: 'w/h', head: TIP_A, count: 1, at: ago(HOUR) } }]);
  assert.equal(f.hive.returnDeclinedToPool({ branch: 'w/h', reason: 'gate could not run', cardId: 'p', head: TIP_B, failing: [], repo: f.home, cause: 'infra-unknown' }, 'grookey'), true);
  assert.equal(f.card('p').queueDecline?.count, 2);
  assert.equal(f.card('p').queueDecline?.head, TIP_B);
  assert.equal(f.card('p').suiteDecline, undefined);
});

// ---- read path: nextCampSuiteJob ----

test('same-tip high card does not jump an older medium job (suite-promoted capped: same-tip, asserted in the same-tip and count-2 tests)', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/h', head: TIP_A, count: 1, at: ago(HOUR) } }), { 'w/h': TIP_A });
  await runLowMedHigh(f);
  assert.deepEqual(f.order, ['w/m', 'w/l', 'w/h']);
  const promoted = f.rows().filter((r) => r.kind === 'suite-promoted');
  assert.equal(promoted[0]?.branch, 'w/m');
  assert.equal(promoted[0]?.capped, 'same-tip');
});

test('count 2 at a new tip -> does not jump older medium, still beats older low (suite-promoted capped: repeat-declined)', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR) } }), { 'w/h': TIP_B });
  await runLowMedHigh(f);
  assert.deepEqual(f.order, ['w/m', 'w/h', 'w/l']);
  const promoted = f.rows().filter((r) => r.kind === 'suite-promoted');
  assert.equal(promoted[0]?.branch, 'w/m');
  assert.equal(promoted[0]?.capped, 'repeat-declined');
});

test('count 1 at a new tip -> jumps as today', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/h', head: TIP_A, count: 1, at: ago(HOUR) } }), { 'w/h': TIP_B });
  await runLowMedHigh(f);
  assert.deepEqual(f.order, ['w/h', 'w/m', 'w/l']);
  for (const r of f.rows().filter((r) => r.kind === 'suite-promoted')) assert.equal(r.capped, undefined, JSON.stringify(r));
});

test('record older than 24 h -> not capped', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/h', head: TIP_A, count: 3, at: ago(30 * HOUR) } }), { 'w/h': TIP_A });
  await runLowMedHigh(f);
  assert.deepEqual(f.order, ['w/h', 'w/m', 'w/l']);
});

test('job on a different branch (reassigned card, new worker branch) -> not capped', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/old', head: TIP_A, count: 3, at: ago(HOUR) } }), { 'w/h': TIP_A, 'w/old': TIP_A });
  await runLowMedHigh(f);
  assert.deepEqual(f.order, ['w/h', 'w/m', 'w/l']);
});

test("done card's job -> not capped", async (t) => {
  const f = floor(t, lowMedHigh({ status: 'done', queueDecline: { branch: 'w/h', head: TIP_A, count: 3, at: ago(HOUR) } }), { 'w/h': TIP_A });
  await runLowMedHigh(f);
  assert.deepEqual(f.order, ['w/h', 'w/m', 'w/l']);
});

// ---- clear path: patchTask ----

test('unit: close then reopen -> no record', (t) => {
  const f = floor(t, [{ id: 'h', status: 'doing', priority: 'high', branch: 'w/h', queueDecline: { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR) } }]);
  assert.equal(f.hive.patchTask('h', { status: 'closed' }), true);
  assert.equal(f.card('h').queueDecline, undefined);
  assert.equal(f.hive.patchTask('h', { status: 'todo' }), true);
  assert.equal(f.card('h').queueDecline, undefined);
});

test('a card going done drops its queueDecline', (t) => {
  const f = floor(t, [{ id: 'h', status: 'doing', priority: 'high', branch: 'w/h', queueDecline: { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR) } }]);
  assert.equal(f.hive.patchTask('h', { status: 'done' }), true);
  assert.equal(f.card('h').queueDecline, undefined);
});

test('an owner or pool change alone keeps queueDecline', (t) => {
  const rec = { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR) };
  const f = floor(t, [{ id: 'h', status: 'doing', priority: 'high', assignment: 'pool', project: 'PokeCamp', kind: 'code', assignee: 'grookey', branch: 'w/h', queueDecline: rec }]);
  assert.equal(f.hive.requeuePoolCard('h', 'requeued'), true);
  assert.deepEqual(f.card('h').queueDecline, rec);
  assert.equal(f.hive.patchTask('h', { assignee: 'chimchar' }), true);
  assert.deepEqual(f.card('h').queueDecline, rec);
});

test('pool reassign to another agent on the same branch does not inherit the cap; the record names its agent', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR), agent: 'grookey' } }), { 'w/h': TIP_B });
  f.queue('w/l', 'l');
  f.queue('w/m', 'm');
  f.queue('w/h', 'h', 'chimchar');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/h', 'w/m', 'w/l'], 'chimchar on the same branch jumps as an uncapped high card');
});

test('the same agent keeps the cap, and a decline by another agent starts the count at 1', async (t) => {
  const f = floor(t, lowMedHigh({ queueDecline: { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR), agent: 'grookey' } }), { 'w/h': TIP_B });
  f.queue('w/l', 'l');
  f.queue('w/m', 'm');
  f.queue('w/h', 'h', 'grookey');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/m', 'w/h', 'w/l']);
  const { queueDeclineRecord } = loadTs('src/main/hiveTypes.ts');
  const prev = { branch: 'w/h', head: TIP_A, count: 2, at: ago(HOUR), agent: 'grookey' };
  assert.equal(queueDeclineRecord(prev, 'w/h', TIP_B, Date.now(), 'chimchar').count, 1);
  assert.equal(queueDeclineRecord(prev, 'w/h', TIP_B, Date.now(), 'grookey').count, 3);
  assert.equal(queueDeclineRecord(prev, 'w/h', TIP_B, Date.now()).count, 3, 'no agent given matches (legacy)');
});
