'use strict';
// Card 869: what each Review-column card waits on (pure, injected fakes only).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const RW = loadTs('src/shared/reviewWait.ts');
const { reviewWait, waitReasonLine, waitReasonCounts, suiteLaneOrder, clearReviewerStampFor, clearDeadReviewerStamps } = RW;

const SEE = 'task-20261214052744-858';
const stamp = (over = {}) => ({ head: 'abc1234', requestedAt: '2026-12-14T10:00:00Z', ...over });
const parent = (over = {}) => ({ id: 'p1', status: 'doing', branch: 'agent/p1', ...over });
const rcard = (id, over = {}) => ({ id, status: 'doing', reviewOf: { card: 'p1' }, ...over });
const job = (cardId, over = {}) => ({ cardId, branch: 'agent/' + cardId, target: 'main', position: 1, ...over });

test('merge-suite: camp lane, position N of M in lane order', () => {
  const p = parent({ review: stamp({ stage: 'merge-review' }) });
  const q = [job('x'), job('y'), job('p1'), job('g1', { gtRepo: '/gt' })];
  assert.deepEqual(reviewWait(p, [p], q), { kind: 'merge-suite', lane: 'camp', pos: 3, of: 3 });
});

test('merge-suite: gt lane counts only its own lane', () => {
  const p = parent({ review: stamp({ stage: 'merge-review' }) });
  const q = [job('x'), job('g0', { gtRepo: '/gt' }), job('p1', { gtRepo: '/gt' })];
  assert.deepEqual(reviewWait(p, [p], q), { kind: 'merge-suite', lane: 'gt', pos: 2, of: 2 });
});

test('merge-suite: a queued job beats a plain Boss stamp', () => {
  const p = parent({ review: stamp() });
  assert.equal(reviewWait(p, [p], [job('p1')]).kind, 'merge-suite');
});

test('reviewer: open review card names the agent and the card', () => {
  const p = parent({ review: stamp({ by: 'rev-agent', stage: 'reviewer', reviewCard: 'rv1' }) });
  const ledger = [p, rcard('rv1')];
  assert.deepEqual(reviewWait(p, ledger, []), { kind: 'reviewer', agent: 'rev-agent', reviewCard: 'rv1' });
});

test('boss-review: a stamp with no reviewer', () => {
  const p = parent({ review: stamp() });
  assert.deepEqual(reviewWait(p, [p], []), { kind: 'boss-review' });
});

test('boss-review: bossTriage on an accepted card', () => {
  const p = parent({ review: stamp({ stage: 'merge-review' }), bossTriage: { at: '2026-12-14T11:00:00Z' } });
  assert.deepEqual(reviewWait(p, [p], []), { kind: 'boss-review' });
});

test('merge-approval: approveAction with no review stamp', () => {
  const p = parent({ approveAction: { q: 'Merge it?' } });
  assert.deepEqual(reviewWait(p, [p], []), { kind: 'merge-approval' });
});

test('merge-approval: approvalRequired on an accepted card', () => {
  const p = parent({ review: stamp({ stage: 'merge-review' }), approvalRequired: true });
  assert.deepEqual(reviewWait(p, [p], []), { kind: 'merge-approval' });
});

test('stranded test: stale reviewer stamp (review card done or missing) links 858', () => {
  const p = parent({ review: stamp({ by: 'rev-agent', stage: 'reviewer', reviewCard: 'rv1' }) });
  for (const ledger of [[p, rcard('rv1', { status: 'done' })], [p]]) {
    const r = reviewWait(p, ledger, []);
    assert.equal(r.kind, 'stranded');
    assert.equal(r.see, SEE);
    assert.match(r.why, /stale reviewer stamp/);
  }
});

test('stranded: no reviewer seat, accepted but not queued, no recorded waiter', () => {
  const a = parent({ review: stamp({ stage: 'no-reviewer' }) });
  const b = parent({ review: stamp({ stage: 'merge-review' }), reviewPassed: { head: 'abc1234' } });
  assert.match(reviewWait(a, [a], []).why, /no reviewer seat/);
  assert.match(reviewWait(b, [b], []).why, /accepted, not queued/);
  assert.equal(reviewWait(b, [b], []).see, SEE);
});

test('merge-review: a card in the review before the queue is waiting on it, not stranded', () => {
  const p = parent({ review: stamp({ stage: 'merge-review' }) });
  assert.deepEqual(reviewWait(p, [p], []), { kind: 'merge-review' });
});

test('a card outside the Review column has no reason', () => {
  const p = parent();
  assert.equal(reviewWait(p, [p], []), null);
});

test('every kind has a line, and counts are keyed by kind', () => {
  const rs = [
    { kind: 'merge-suite', lane: 'camp', pos: 2, of: 5 },
    { kind: 'reviewer', agent: 'rev-agent', reviewCard: 'rv1' },
    { kind: 'boss-review' }, { kind: 'merge-approval' },
    { kind: 'stranded', why: 'x', see: SEE }, { kind: 'merge-review' },
  ];
  const lines = rs.map(waitReasonLine);
  assert.match(lines[0], /2.*5/);
  assert.match(lines[1], /rev-agent/); assert.match(lines[1], /rv1/);
  assert.match(lines[4], new RegExp(SEE));
  assert.equal(new Set(lines).size, 6);
  const c = waitReasonCounts([...rs, { kind: 'boss-review' }]);
  assert.equal(c['boss-review'], 2);
  assert.equal(c['merge-suite'], 1);
  assert.equal(c.stranded, 1);
});

test('exhaustive switch: waitReasonLine ends in a never check', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src/shared/reviewWait.ts'), 'utf8');
  assert.match(src, /:\s*never\s*=/);
});

test('suiteLaneOrder is read-only', () => {
  const jobs = [job('a'), job('b'), job('c', { gtRepo: '/gt' })];
  const copy = JSON.stringify(jobs);
  const ctx = { batchOrder: ['agent/b'], priority: new Map(), depended: new Set() };
  assert.deepEqual(suiteLaneOrder(jobs, ctx, false).map((j) => j.cardId), ['b', 'a']);
  assert.equal(JSON.stringify(jobs), copy);
});

// ---- the board's position is the picker's real run position (send-back 1) ----
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
require('../test-support/fixture-identity.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const TIP = 'a'.repeat(40);

function pickerFloor(t, cards, tips = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-869-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: cards }));
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: home }, git: (cwd, args) => {
    const b = Object.keys(tips).find((x) => args.some((a) => typeof a === 'string' && a.includes(x)));
    if (args[0] === 'rev-parse' && b) return { status: 0, stdout: tips[b] + '\n', stderr: '' };
    throw new Error('no git');
  } });
  const add = (id, over = {}) => hive.campSuiteJobs.push({ cardId: id, branch: 'w/' + id, repo: home, target: 'main', position: 1, ...over });
  const boardOrder = () => {
    const view = hive.campSuiteJobs.map((j) => ({ id: j.cardId, w: reviewWait({ id: j.cardId, status: 'doing', review: stamp() }, cards, hive.campSuiteJobs, hive.suiteOrderInputs()) }));
    return view.sort((x, y) => x.w.pos - y.w.pos).map((x) => x.id);
  };
  const pickOrder = () => { const out = []; for (let j; (j = hive.nextCampSuiteJob(false)); ) out.push(j.cardId); return out; };
  return { hive, add, boardOrder, pickOrder, cards };
}

test('board position equals nextCampSuiteJob order: batch landing order', (t) => {
  const f = pickerFloor(t, [{ id: 'a', status: 'doing' }, { id: 'b', status: 'doing' }]);
  f.add('a'); f.add('b');
  f.hive.batchLandingOrder.set(false, ['w/b']);
  const board = f.boardOrder();
  assert.deepEqual(board, ['b', 'a']);
  assert.deepEqual(f.pickOrder(), board);
});

test('board position equals nextCampSuiteJob order: starved head runs first', (t) => {
  const f = pickerFloor(t, [{ id: 'a', status: 'doing', priority: 'low' }, { id: 'b', status: 'doing', priority: 'high' }]);
  f.add('a', { passedOver: types8() }); f.add('b');
  const board = f.boardOrder();
  assert.deepEqual(board, ['a', 'b']);
  assert.deepEqual(f.pickOrder(), board);
});
test('board position equals the picker order while a job on its target runs', (t) => {
  const f = pickerFloor(t, [{ id: 'a', status: 'doing' }, { id: 'b', status: 'doing' }]);
  f.add('a'); f.add('b', { target: 'other' });
  f.hive.campRunningKeys.set({}, f.hive.campSuiteJobs[0].repo + '\0main');
  const board = f.boardOrder();
  assert.deepEqual(board, ['b', 'a']);
  assert.equal(f.hive.nextCampSuiteJob(false, (j) => new Set(f.hive.campRunningKeys.values()).has(j.repo + '\0' + j.target)).cardId, 'b');
});
function types8() { return loadTs('src/main/hiveTypes.ts').SUITE_JOB_PASSED_OVER_MAX; }

test('board position equals nextCampSuiteJob order: a live decline at the tip caps the head', (t) => {
  const f = pickerFloor(t, [
    { id: 'a', status: 'doing', priority: 'high', queueDecline: { branch: 'w/a', head: TIP, count: 1, at: new Date().toISOString() } },
    { id: 'b', status: 'doing', priority: 'medium' }
  ], { 'w/a': TIP });
  f.add('a'); f.add('b');
  const board = f.boardOrder();
  assert.deepEqual(board, ['b', 'a']);
  assert.deepEqual(f.pickOrder(), board);
});

// Stamp clearing (item 3)
const rev = (over = {}) => stamp({ by: 'rev-agent', stage: 'reviewer', reviewCard: 'rv1', ...over });

test('closing clears by/stage/reviewCard, keeps head/requestedAt', () => {
  const ledger = [parent({ review: rev() }), rcard('rv1', { status: 'done' })];
  const out = clearReviewerStampFor(ledger, 'p1', 'rv1');
  assert.deepEqual(out.find((t) => t.id === 'p1').review, stamp());
});

test('an accepted review keeps its stamp: the merge replay reads review.by (reviewPassed, or an accept report at the open round)', () => {
  for (const extra of [{ reviewPassed: { head: 'h' } }, { reviewReport: { verdict: 'accept', round: 1 } }]) {
    const ledger = [parent({ review: rev({ round: 1 }), ...extra }), rcard('rv1', { status: 'done' })];
    assert.deepEqual(clearReviewerStampFor(ledger, 'p1', 'rv1'), ledger);
    assert.deepEqual(clearDeadReviewerStamps(ledger).cleared, []);
  }
});

test('one test per status via table-driven fake: failed, declined, cancelled, reassigned', () => {
  for (const status of ['failed', 'declined', 'cancelled', 'reassigned']) {
    const ledger = [parent({ review: rev() }), rcard('rv1', { status })];
    const { ledger: out, cleared } = clearDeadReviewerStamps(ledger);
    assert.deepEqual(cleared, ['p1'], status);
    assert.equal(out.find((t) => t.id === 'p1').review.by, undefined, status);
  }
});

test('delete fake store, parent cleared', () => {
  const out = clearReviewerStampFor([parent({ review: rev() })], 'p1', 'rv1');
  assert.deepEqual(out.find((t) => t.id === 'p1').review, stamp());
});

test('parent keeps round 2 stamp untouched when round 1 closes late', () => {
  const ledger = [parent({ review: rev({ reviewCard: 'rv2' }) }), rcard('rv1', { status: 'done' }), rcard('rv2')];
  const out = clearReviewerStampFor(ledger, 'p1', 'rv1');
  assert.equal(out.find((t) => t.id === 'p1').review.reviewCard, 'rv2');
});

test('stamp unchanged for a merge-review stamp or a finished parent', () => {
  const a = [parent({ review: stamp({ stage: 'merge-review' }) })];
  const b = [parent({ status: 'done', review: rev() })];
  assert.deepEqual(clearReviewerStampFor(a, 'p1', 'rv1'), a);
  assert.deepEqual(clearReviewerStampFor(b, 'p1', 'rv1'), b);
});

test('sweep fake ledger: dead/missing cleared, live kept, second run no-op', () => {
  const p1 = parent({ id: 'p1', review: rev({ reviewCard: 'dead' }) });
  const p2 = parent({ id: 'p2', review: rev({ reviewCard: 'gone' }) });
  const p3 = parent({ id: 'p3', review: rev({ reviewCard: 'live' }) });
  const ledger = [p1, p2, p3, rcard('dead', { status: 'done' }), rcard('live', { reviewOf: { card: 'p3' } })];
  const first = clearDeadReviewerStamps(ledger);
  assert.deepEqual(first.cleared.sort(), ['p1', 'p2']);
  assert.equal(first.ledger.find((t) => t.id === 'p3').review.reviewCard, 'live');
  const second = clearDeadReviewerStamps(first.ledger);
  assert.deepEqual(second.cleared, []);
});

test('wiring: patchTask close, delete and startup sweep call the helpers', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(rd('src/main/hiveTaskMessages.ts'), /clearReviewerStampFor/);
  assert.match(rd('src/main/hiveContext.ts'), /clearDeadReviewerStamps/);
});

test('patchTask: closing the review card drops the parent reviewer stamp, only if it is the parent\'s current reviewCard', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-869-close-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const ledger = path.join(home, 'hive', 'tasks.json');
  const rd = (id) => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks.find((c) => c.id === id);
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [
    { id: 'p1', status: 'doing', review: rev({ reviewCard: 'rv1' }) },
    { id: 'rv1', status: 'doing', reviewOf: { card: 'p1' } },
    { id: 'p2', status: 'doing', review: rev({ reviewCard: 'rv-new' }) },
    { id: 'rv-old', status: 'doing', reviewOf: { card: 'p2' } }
  ] }));
  const hive = new HiveManager(() => home);
  assert.equal(hive.patchTask('rv-old', { status: 'done' }), true);
  assert.equal(rd('p2').review.reviewCard, 'rv-new', 'a late round-1 close keeps round 2 stamp');
  assert.equal(hive.patchTask('rv1', { status: 'done' }), true);
  // Card 453: the dead card's record is cleared and the review reissued; this fixture has no reviewer, so it parks as no-reviewer.
  assert.notEqual(rd('p1').review?.stage, 'reviewer');
  assert.equal(rd('p1').review?.reviewCard, undefined);
  assert.equal(rd('p1').review?.head, 'abc1234', 'head and requestedAt survive');
});

test('merge-approval: by:lime stamp with an open ask, with or without approveAction, beats Boss review', () => {
  const ask = [{ q: 'ok to merge?' }];
  for (const extra of [{}, { approveAction: 'merge' }, { bossTriage: true }]) {
    const p = parent({ review: stamp({ by: 'lime', asks: 1 }), humanQA: ask, ...extra });
    assert.deepEqual(reviewWait(p, [p], []), { kind: 'merge-approval' });
  }
});

test('by:lime stamp whose ask is answered or dismissed has no actor: stranded', () => {
  for (const qa of [[], [{ q: 'x', a: 'yes' }], [{ q: 'x', dismissedAt: 'now' }]]) {
    const p = parent({ review: stamp({ by: 'lime', asks: 1 }), humanQA: qa });
    assert.equal(reviewWait(p, [p], []).kind, 'stranded');
  }
});

test('table: every review.by value against every queue state', () => {
  const byCases = {
    reviewer: { review: stamp({ by: 'rev-agent', stage: 'reviewer', reviewCard: 'rv1' }), want: 'reviewer' },
    'reviewer, no stage': { review: stamp({ by: 'rev-agent' }), want: 'boss-review' },
    lime: { review: stamp({ by: 'lime', asks: 1 }), humanQA: [{ q: 'ok?' }], want: 'merge-approval' },
    boss: { review: stamp({ by: 'boss' }), want: 'boss-review' },
    'camp-route': { review: stamp({ by: RW.ROUTE_PENDING }), want: 'boss-review' },
    none: { review: stamp(), want: 'boss-review' },
  };
  const states = {
    'no job': { q: [], inputs: {}, suite: false },
    queued: { q: [job('p1')], inputs: {}, suite: true },
    running: { q: [job('p1')], inputs: { skip: () => true }, suite: true },
    declined: { q: [job('p1')], inputs: { capOf: () => 'repeat-declined' }, suite: true },
  };
  for (const [bn, { want, ...fields }] of Object.entries(byCases)) {
    for (const [sn, s] of Object.entries(states)) {
      const p = parent(fields);
      const r = reviewWait(p, [p, rcard('rv1')], s.q, s.inputs);
      assert.equal(r.kind, s.suite ? 'merge-suite' : want, bn + ' / ' + sn);
    }
  }
});
