'use strict';
// Card task-20261207142701-2231: workers write the close paperwork; Camp closes after the merge lands.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage, autoCloseVerdict } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-07T15:00:00Z';
const HEAD = 'f'.repeat(40);
const TOKENS = { net: 'lower', adds: 'none', removes: 'a Boss close turn', payer: 'boss', reason: 'no close turn' };
const COVERAGE = [{ step: 1, evidence: 'abc1234 test t1' }];
const paperwork = (extra = {}) => ({ id: 'c1', title: 'c1', status: 'doing', assignee: 'w1', dependsOn: [], project: 'PokeCamp', kind: 'code', lane: 'small', steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, coverage: COVERAGE, ...extra });
const ctx = (extra = {}) => ({ archived: () => false, findingIds: [], exists: () => true, branchFiles: () => [], ...extra });

test('complete paperwork closes; nothing else is needed', () => {
  assert.deepEqual(autoCloseVerdict(paperwork(), [paperwork()], ctx()), { close: true });
});

test('a blocked card with complete paperwork is the Boss\'s to close, never auto-closed', () => {
  const v = autoCloseVerdict(paperwork({ status: 'blocked' }), [], ctx());
  assert.equal(v.close, false); assert.equal(v.who, 'boss');
});

test('missing coverage or tokens waits on the worker, and the reason names the field', () => {
  const noCov = autoCloseVerdict(paperwork({ coverage: undefined }), [], ctx());
  assert.equal(noCov.close, false); assert.equal(noCov.who, 'worker'); assert.match(noCov.reason, /coverage/);
  const noTok = autoCloseVerdict(paperwork({ tokens: undefined }), [], ctx());
  assert.equal(noTok.who, 'worker'); assert.match(noTok.reason, /tokens/);
  const partial = autoCloseVerdict(paperwork({ steps: [{ title: 'a', kind: 'code' }, { title: 'b', kind: 'code' }] }), [], ctx());
  assert.equal(partial.who, 'worker'); assert.match(partial.reason, /missing step 2/);
});

test('merge-review findings and the video gate leave the close to the Boss, never the worker', () => {
  const open = autoCloseVerdict(paperwork(), [], ctx({ findingIds: ['abc#1', 'abc#2'] }));
  assert.equal(open.close, false); assert.equal(open.who, 'boss'); assert.match(open.reason, /abc#1, abc#2/);
  const judged = paperwork({ reviewVerdicts: { 'abc#1': 'false', 'abc#2': { verdict: 'real', card: 'c9', outOfScope: 'lives in another repo' } } });
  assert.equal(autoCloseVerdict(judged, [judged, { id: 'c9' }], ctx({ findingIds: ['abc#1', 'abc#2'] })).close, true, 'Boss-set verdicts count');
  assert.equal(autoCloseVerdict(judged, [judged], ctx({ findingIds: ['abc#1', 'abc#2'] })).who, 'boss', 'a follow-up id that is no card');
});

test('a net higher without approval, an open approval hold or an open ask waits on Lime, not the worker', () => {
  const higher = autoCloseVerdict(paperwork({ tokens: { ...TOKENS, net: 'higher' } }), [], ctx());
  assert.equal(higher.close, false); assert.equal(higher.who, 'lime');
  assert.equal(autoCloseVerdict(paperwork({ approvalRequired: true }), [], ctx()).who, 'lime');
  assert.equal(autoCloseVerdict(paperwork({ humanQA: [{ q: 'ok?', answers: 'yes_no' }] }), [], ctx()).who, 'lime');
  assert.equal(autoCloseVerdict(paperwork({ tokens: { ...TOKENS, net: 'higher', limeApproval: 'Lime said yes' } }), [], ctx()).close, true);
});

test('a renderer change with no screenshot waits on the worker; a game card needs video evidence', () => {
  const shot = autoCloseVerdict(paperwork({ approveAction: { worktree: '/w', branch: 'b', head: HEAD } }), [], ctx({ branchFiles: () => ['src/renderer/a.ts'] }));
  assert.equal(shot.who, 'worker'); assert.match(shot.reason, /screenshot/);
  const withShot = paperwork({ approveAction: { worktree: '/w', branch: 'b', head: HEAD }, result: '/tmp/s.png' });
  assert.equal(autoCloseVerdict(withShot, [], ctx({ branchFiles: () => ['src/renderer/a.ts'] })).close, true);
  // Card 930: a fix card also needs a verified symptom check; this one carries one so the video gate decides.
  const symptom = { symptomCheck: { command: 'run', parentSha: 'abcdef1', branchSha: 'fffffff', parentOutput: 'hits caster', branchOutput: 'hits target', branchExit: 0, symptom: 'caster', fixed: 'target' },
    symptomCheckVerified: { head: HEAD, at: NOW }, reviewPassed: { head: HEAD } };
  assert.equal(autoCloseVerdict(paperwork({ project: 'WWR', bugFix: true }), [], ctx()).who, 'worker', 'no symptom check: the worker owes it');
  const game = paperwork({ project: 'WWR', bugFix: true, ...symptom });
  assert.equal(autoCloseVerdict(game, [], ctx()).who, 'boss');
  assert.equal(autoCloseVerdict({ ...game, videoEvidence: '/v/run.mp4' }, [], ctx()).close, true);
});

test('a worker patch may not carry reviewVerdicts, videoEvidence or noVideoReason: only the Boss judges and waives', () => {
  const tasks = [paperwork()];
  const send = (body) => planTaskMessage({ act: 'task-patch', body: { id: 'c1', ...body }, sender: 'w1', isBoss: false, tasks, now: NOW });
  for (const body of [{ reviewVerdicts: { 'abc#1': 'false' } }, { videoEvidence: '/v/run.mp4' }, { noVideoReason: 'headless' }]) {
    const p = send(body); assert.equal(p.ok, false, JSON.stringify(body)); assert.match(p.reason, /not allowed/);
  }
  assert.equal(send({ coverage: COVERAGE }).ok, true, 'coverage stays a worker field');
  assert.equal(send({ coverage: [] }).reason, 'coverage needs at least one {step, evidence} entry', 'an empty coverage is refused for being empty, not as a Boss-only field');
});

test('a patch steps override is what coverage is checked against (card loem12)', () => {
  const tasks = [paperwork()];
  const send = (body) => planTaskMessage({ act: 'task-patch', body: { id: 'c1', ...body }, sender: 'god', isBoss: true, tasks, now: NOW });
  const two = [{ title: 'a', kind: 'code' }, { title: 'b', kind: 'code' }];
  const over = send({ steps: two, coverage: COVERAGE });
  assert.equal(over.ok, false); assert.match(over.reason, /missing step 2/);
  assert.equal(send({ coverage: COVERAGE }).ok, true, 'without the override the stored 1-step card accepts it');
});

test('a worker cannot create cards, judge findings or send the video gate fields (merge review 2231)', () => {
  const tasks = [paperwork()];
  const make = (body) => planTaskMessage({ act: 'task-create', body, sender: 'w1', isBoss: false, tasks, now: NOW, knownAgentIds: new Set(['w1']), bossId: 'god' });
  assert.equal(make({ title: 't', description: 'd', related: ['c1'] }).ok, false);
});

async function hiveWith(t, cards, findings = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-close-2231-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(cards.map((x) => ({ createdAt: '2026-12-07T00:00:00Z', ...x })));
  hive.reviewFindingIdsOf = () => findings;
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  const closeouts = [];
  hive.postMergeCloseout = (o, kind, id) => { closeouts.push({ worktree: o.worktree, kind, id }); return { ok: true }; };
  const patch = (body) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `p${Math.random()}.json`), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c1', ...body } }), 'utf8');
    hive.routeOnce();
  };
  return { hive, sent, closeouts, patch, read: () => hive.tasks().tasks };
}
const merged = { repo: '/r', branch: 'w1/x', head: HEAD, target: 'lime/local', cardId: 'c1' };

test('a merge that lands closes the card from its own paperwork, runs the worktree closeout and mails nobody', async (t) => {
  const { hive, sent, closeouts, read } = await hiveWith(t, [paperwork({ lane: undefined })]);
  hive.recordAutoMergeSuccess('w1', 'god', { ...merged, worktree: '/w/c1' }, false);
  assert.deepEqual(closeouts, [{ worktree: '/w/c1', kind: 'auto-merge-closeout', id: 'c1' }]);
  const c = read()[0];
  assert.equal(c.status, 'done');
  assert.match(c.result, /Closed by the harness/); assert.match(c.result, /abc1234 test t1/); assert.match(c.result, /net: lower/);
  assert.equal(sent.length, 0, 'no Boss turn and no worker nudge');
});

test('missing paperwork mails the worker once with the refusal, at the merge; a worker patch that repeats the same reason is silent', async (t) => {
  const { hive, sent, patch, read } = await hiveWith(t, [paperwork({ lane: undefined, coverage: undefined, merges: [{ sha: HEAD, repo: '/r' }] })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.equal(read()[0].status, 'doing');
  const toWorker = () => sent.filter((m) => m.to === 'w1');
  assert.equal(toWorker().length, 1, 'the merge mails the worker why the card stays open');
  assert.match(toWorker()[0].body, /coverage/);
  patch({ tokens: TOKENS });
  assert.equal(read()[0].status, 'doing');
  assert.equal(toWorker().length, 1, 'the same refusal is not mailed twice');
});

test('a net higher waits for Lime: the card stays open and the worker is not asked for anything', async (t) => {
  const { hive, sent, read } = await hiveWith(t, [paperwork({ lane: undefined, tokens: { ...TOKENS, net: 'higher' } })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.equal(read()[0].status, 'doing');
  assert.equal(sent.filter((m) => m.to === 'w1').length, 0);
});

test('a finding that lands after the done is left to the Boss: no worker mail, no auto close, a worker patch cannot judge it', async (t) => {
  const { hive, sent, read } = await hiveWith(t, [paperwork({ lane: undefined, merges: [{ sha: HEAD, repo: '/r' }] })], ['abc#1']);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.equal(read()[0].status, 'doing');
  assert.equal(hive.closeAfterMerge('w1', read()[0], true, true), 'boss');
  assert.equal(sent.filter((m) => m.to === 'w1').length, 0);
  assert.equal(read()[0].status, 'doing');
});

test('a merge that never lands closes nothing', async (t) => {
  const { hive, read } = await hiveWith(t, [paperwork({ lane: undefined })]);
  hive.closeAfterMerge('w1', read()[0], false);
  assert.equal(read()[0].status, 'doing');
});
