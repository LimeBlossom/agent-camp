'use strict';

// An accept must settle every finding an earlier round called real. Seeded from card task-20261221010415-564: round 1 sent
// 85496e267 back with #1 and #2 {verdict: real, missed: true}, round 2 accepted c044863ff with no word on either, and the
// card merged and closed with both still in the code. missed:true scores the review; it does not settle the finding.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HiveManager, ID, TARGET, REVIEWER, TOKENS, quiet, commit, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const verdictsModule = loadTs('src/main/reviewVerdicts.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const F1 = '85496e267#1';
const F2 = '85496e267#2';
const TEXT1 = "src/main/hiveTaskMessages.ts:1225 parked recordJobResult refuses status 'blocked'; a card parked after markJobWaiting may still be blocked+unityBroker";
const TEXT2 = 'src/main/mainServices.ts:601 unguarded iteration of hive.tasks().tasks; a null ledger throws and the catch skips all worker-wait releases at app start';
const MISSED = { verdict: 'real', missed: true };
const STANDING = { [F1]: MISSED, [F2]: MISSED, '85496e267#3': 'false' };
const SEEDED = {
  mergeReview: { findings: [{ id: F1, text: TEXT1 }, { id: F2, text: TEXT2 }] },
  reviewVerdicts: STANDING, reviewVerdictsBy: REVIEWER
};
const FOLLOW_UP = { id: 'task-20261221020000-follow', title: 'Follow-up', status: 'todo', project: 'PokeCamp', dependsOn: [], tokens: TOKENS, createdAt: '2026-12-21T02:00:00Z', brief: 'x' };
const OUT = 'the null ledger guard belongs to app start, not this card';

const refusals = (f) => f.hive.logTail(500).filter((r) => r.kind === 'review-report' && r.ok === false);

async function openSeeded(t, card = SEEDED) {
  const f = await floor(t, { card });
  f.done();
  await f.waitReview();
  await quiet(f);
  return f;
}

test('round 2 lists the findings round 1 called real, refuses an accept that skips them, then merges once they are fixed', async (t) => {
  const f = await floor(t);
  const ids = [`${f.head().slice(0, 9)}#1`, `${f.head().slice(0, 9)}#2`];
  const findings = [{ id: ids[0], text: TEXT1 }, { id: ids[1], text: TEXT2 }];
  f.state.rev = { ok: true, skipped: false, blocking: [], nonBlocking: findings, findings };
  f.done();
  await f.waitReview();
  f.report(f.sendBack({ reviewVerdicts: { [ids[0]]: MISSED, [ids[1]]: MISSED } }));
  await f.settled(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  await quiet(f);

  f.state.rev = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
  f.hive.writeTasks(f.ledger().map((c) => (c && c.id === ID ? { ...c, assignee: 'w1', status: 'doing' } : c)));
  commit(f.wt, 'fix.txt', 'fix\n');
  f.done();
  await f.waitReview();
  await quiet(f);
  const rc = f.openReview();
  assert.equal(rc.reviewOf.head, f.head());
  for (const [i, text] of [TEXT1, TEXT2].entries()) {
    assert.ok(rc.description.includes(`${ids[i]}: ${text}`), 'the round 2 prompt lists ' + ids[i]);
    assert.ok(rc.reviewOf.findings.some((x) => x.id === ids[i]));
  }

  f.report(f.accept());
  await f.settled(() => refusals(f).length === 1 || f.card().status === 'done', 'the refusal');
  await quiet(f);
  assert.equal(refusals(f).length, 1, 'an accept with no verdict on them is refused');
  assert.ok(ids.every((id) => refusals(f)[0].reason.includes(id)), 'the refusal names each finding');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.equal(f.openReview()?.id, rc.id, 'the review card stays open');

  f.report(f.accept({ reviewVerdicts: { [ids[0]]: 'fixed', [ids[1]]: 'fixed' } }));
  await f.settled(() => f.card().status === 'done', 'the close');
  assert.notEqual(f.tip(), f.base, 'the branch merged');
  assert.equal(refusals(f).length, 1, 'the second accept passed the first time');
  assert.deepEqual(f.bossMail(), []);
});

test('missed:true, "unjudged", a missing follow-up card and the card itself do not settle a real finding', async (t) => {
  const f = await openSeeded(t);
  const tries = [
    MISSED,
    'unjudged',
    { verdict: 'real', card: 'task-no-such-card', outOfScope: OUT },
    { verdict: 'real', card: ID, outOfScope: OUT }
  ];
  for (const [i, v] of tries.entries()) {
    f.report(f.accept({ reviewVerdicts: { [F1]: 'fixed', [F2]: v } }));
    await f.settled(() => refusals(f).length === i + 1 || f.card().status === 'done', 'refusal ' + (i + 1));
    const last = refusals(f)[i];
    assert.ok(last, JSON.stringify(v) + ' is refused');
    assert.ok(last.reason.includes(F2), 'the refusal names the unsettled finding');
    assert.ok(!last.reason.includes(F1), 'and not the one judged fixed');
  }
  await quiet(f);
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.card().reviewVerdicts, STANDING, 'a refused accept records nothing');
  assert.deepEqual(f.bossMail(), []);
});

test('an accept passes with one finding judged false and the other sent to an existing follow-up card', async (t) => {
  const f = await openSeeded(t);
  f.hive.writeTasks([...f.ledger(), FOLLOW_UP]);
  f.report(f.accept({ reviewVerdicts: { [F1]: 'false', [F2]: { verdict: 'real', card: FOLLOW_UP.id, outOfScope: OUT } } }));
  await f.settled(() => f.card().status === 'done' || refusals(f).length > 0, 'the close');
  assert.deepEqual(refusals(f), []);
  assert.equal(f.card().status, 'done');
  assert.notEqual(f.tip(), f.base);
});

test('a real finding whose text is on neither the card nor the scorecard is still listed and can still be judged', async (t) => {
  const f = await openSeeded(t, { reviewVerdicts: { [F1]: MISSED }, reviewVerdictsBy: REVIEWER });
  assert.ok(f.openReview().description.includes(F1));
  f.report(f.accept({ reviewVerdicts: { [F1]: 'fixed' } }));
  await f.settled(() => f.card().status === 'done' || refusals(f).length > 0, 'the close');
  assert.deepEqual(refusals(f), []);
});

test('a stored accept that skips a standing real finding is not reapplied; a new review lists the finding', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-accept-real-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rvA', name: 'RevA', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  const head = 'c044863ff3eee6d84e1a6e3baa4632b64c78e7c9';
  hive.writeTasks([{
    id: 'c1', title: 'c1', status: 'doing', assignee: 'bulbasaur', branch: 'bulbasaur/c1', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-21T01:00:00.000Z', brief: 'b',
    mergeReview: SEEDED.mergeReview, reviewVerdicts: STANDING, reviewVerdictsBy: 'rvA',
    review: { requestedAt: '2026-12-21T01:49:20.141Z', by: 'rvA', stage: 'reviewer', round: 2, reviewCard: 'rc-gone', head, done: { from: 'bulbasaur', subject: 'c1 done', body: 'Fix on bulbasaur/c1 @ ' + head } },
    reviewReport: { card: 'c1', head, verdict: 'accept', fixes: [], escalate: false, coverage: [], leftovers: [], by: 'rvA', round: 2, at: '2026-12-21T01:55:00.000Z' },
    reviewHistory: [{ round: 1, verdict: 'send_back', head: '85496e267'.padEnd(40, '0'), by: 'rvA', at: '2026-12-21T01:40:00.000Z' }, { round: 2, verdict: 'accept', head, by: 'rvA', at: '2026-12-21T01:55:00.000Z' }]
  }]);
  hive.clearDeadReviewStamps();
  const kinds = hive.logTail(300).map((r) => r.kind);
  assert.ok(!kinds.includes('review-accept-reapplied'), 'the accept was not applied');
  assert.ok(kinds.includes('review-accept-refused-real-findings'));
  const open = hive.openReviewCardsOf('c1');
  assert.equal(open.length, 1, 'a new review opened');
  assert.equal(open[0].reviewOf.head, head);
  assert.ok(open[0].description.includes(F1) && open[0].description.includes(F2));
});

test('withVerdicts and unsettledRealFindings', () => {
  const { realFindingIds, withVerdicts, unsettledRealFindings } = verdictsModule;
  const card = { reviewVerdicts: { ...STANDING, 'abcdef123#1': 'real' } };
  assert.deepEqual(realFindingIds(card), [F1, F2, 'abcdef123#1'], 'string and object verdicts both count');
  assert.deepEqual(realFindingIds({}), []);
  assert.deepEqual(withVerdicts({ a: MISSED, b: 'false' }, { a: 'unjudged', b: 'unjudged', c: 'fixed' }), { a: MISSED, b: 'unjudged', c: 'fixed' });
  assert.deepEqual(withVerdicts({ a: MISSED }, { a: 'fixed' }), { a: 'fixed' });
  const settled = { [F1]: { verdict: 'real', card: 'c2', outOfScope: OUT }, [F2]: 'fixed', 'abcdef123#1': 'false' };
  assert.deepEqual(unsettledRealFindings(card, settled, (id) => id === 'c2'), []);
  assert.deepEqual(unsettledRealFindings(card, settled, () => false), [F1]);
  assert.deepEqual(unsettledRealFindings({}, undefined, () => false), []);
});

test('a follow-up card that is only in the done archive still settles its finding, through the accept and the close', async (t) => {
  const f = await floor(t, { card: SEEDED });
  fs.appendFileSync(path.join(f.home, 'hive', 'tasks-archive.jsonl'), JSON.stringify({ ...FOLLOW_UP, status: 'done', archivedAt: '2026-12-23T02:00:00Z' }) + '\n');
  f.done();
  await f.waitReview();
  await quiet(f);
  f.report(f.accept({ reviewVerdicts: { [F1]: 'false', [F2]: { verdict: 'real', card: FOLLOW_UP.id, outOfScope: OUT } } }));
  await f.settled(() => f.card().status === 'done' || refusals(f).length > 0, 'the close');
  assert.deepEqual(refusals(f), []);
  assert.equal(f.card().status, 'done');
  assert.notEqual(f.tip(), f.base);
});

test('the auto-close and a patch_card close count a follow-up card that is only in the done archive', async (t) => {
  const settled = { [F1]: 'false', [F2]: { verdict: 'real', card: FOLLOW_UP.id, outOfScope: OUT } };
  const f = await floor(t, { card: { ...SEEDED, reviewVerdicts: settled, tokens: TOKENS, merges: [{ sha: F1.split('#')[0], repo: 'Camp', target: TARGET }] } });
  const root = path.join(f.home, 'hive');
  fs.appendFileSync(path.join(root, 'tasks-archive.jsonl'), JSON.stringify({ ...FOLLOW_UP, status: 'done', archivedAt: '2026-12-23T02:00:00Z' }) + '\n');

  assert.doesNotMatch(f.hive.closeVerdictOf(f.card()).reason ?? '', /does not exist/);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'archived-follow-up-'));
  t.after(() => rmTree(out));
  const patched = patchCard({ hiveRoot: root, id: ID, status: 'done', outboxDir: out });
  assert.equal(patched.ok, true, patched.error);
});
