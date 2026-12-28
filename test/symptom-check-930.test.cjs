'use strict';

/**
 * Card 930: a fix card cannot close without a symptom check that fails on the parent and passes on the branch.
 * Pure verdict (src/main/symptomCheck.ts), the shape check, the close sites in taskPatch.ts, and the reviewer prompt.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { symptomCheckError, staleShaError } = loadTs('src/main/symptomCheck.ts');
const { planTaskMessage, autoCloseVerdict } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-15T09:00:00.000Z';
const PARENT = '48ba9c5';
const BRANCH = '41b6f8d';
const HEAD = '41b6f8d0000000000000000000000000000000aa';

const check = (over = {}) => ({
  command: 'mgba-timer2 fish.lua', parentSha: PARENT, branchSha: BRANCH,
  parentOutput: 'frame 12 stutter freeze 60 frames', branchOutput: 'frame 12 smooth fixed no freeze', branchExit: 0,
  symptom: 'stutter', fixed: 'smooth', ...over
});
const metricCheck = (over = {}) => check({
  symptom: undefined, fixed: undefined,
  parentOutput: 'fish turn cycles 225', branchOutput: 'fish turn cycles 90',
  metric: { name: 'cycles', parent: 225, branch: 90, better: 'lower' }, ...over
});

// ---- the pure verdict ----

test('missing check refused', () => {
  assert.match(String(symptomCheckError(undefined)), /symptomCheck/);
});

test('identical outputs refused', () => {
  const e = symptomCheckError(check({ branchOutput: 'frame 12 stutter freeze 60 frames' }));
  assert.ok(e); assert.match(e, /identical|same/i);
});

test('replay passed without parent symptom refused', () => {
  const e = symptomCheckError(check({ parentOutput: 'replay passed, 12 tests ok', branchOutput: 'replay passed, 12 tests ok smooth' }));
  assert.ok(e); assert.match(e, /symptom/);
});

test('crashed branch refused', () => {
  assert.ok(symptomCheckError(check({ branchOutput: 'error: build failed', branchExit: 1 })));
});

test('empty branch output refused', () => {
  assert.ok(symptomCheckError(check({ branchOutput: '  ' })));
});

test('missing fixed marker refused', () => {
  const e = symptomCheckError(check({ branchOutput: 'frame 12 done' }));
  assert.ok(e); assert.match(e, /fixed/);
});

test('substring matches do not count', () => {
  assert.ok(symptomCheckError(check({ parentOutput: 'several stutters seen' })), 'stutter only inside stutters');
  assert.ok(symptomCheckError(metricCheck({ metric: { name: 'cycles', parent: 125, branch: 90, better: 'lower' }, parentOutput: 'cycles 1250' })), '125 only inside 1250');
});

test('perf metric not better refused', () => {
  assert.ok(symptomCheckError(metricCheck({ metric: { name: 'cycles', parent: 225, branch: 225, better: 'lower' }, branchOutput: 'cycles 225' })));
  assert.ok(symptomCheckError(metricCheck({ metric: { name: 'cycles', parent: 90, branch: 225, better: 'lower' }, parentOutput: 'cycles 90', branchOutput: 'cycles 225' })));
});

test('failing parent passing branch accepted', () => {
  assert.equal(symptomCheckError(check()), undefined);
});

test('perf metric better accepted', () => {
  assert.equal(symptomCheckError(metricCheck()), undefined);
});

test('staleShaError: branchSha must prefix the head, parentSha must be an ancestor', () => {
  assert.equal(staleShaError(check(), HEAD, true), undefined);
  assert.match(String(staleShaError(check({ branchSha: 'deadbee' }), HEAD, true)), /branchSha/);
  assert.match(String(staleShaError(check(), HEAD, false)), /parentSha/);
});

// ---- shape ----

const fixCard = (over = {}) => ({
  id: 'fix-1', title: 'Fish stutter', description: 'x', assignee: 'w1', project: 'CSD', status: 'doing', kind: 'code',
  dependsOn: [], priority: 'high', bugFix: true, ...over
});
const patch = (c, body, extra = {}) => planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks: [c], now: NOW,
  body: { id: c.id, ...body }, ...extra });
const bossPatch = (c, body, extra = {}) => planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [c], now: NOW,
  fileExists: () => true, body: { id: c.id, ...body }, ...extra });

test('symptomCheck shape refused with the field named', () => {
  const cases = [
    [{ ...check(), command: '' }, /command/],
    [{ ...check(), parentSha: 'xyz' }, /parentSha/],
    [{ ...check(), branchSha: 'abc' }, /branchSha/],
    [{ ...check(), parentOutput: 'x'.repeat(8001) }, /parentOutput/],
    [{ ...check(), metric: { name: 'c', parent: 1, branch: 0, better: 'lower' } }, /symptom|metric/]
  ];
  for (const [sc, re] of cases) {
    const plan = patch(fixCard(), { symptomCheck: sc });
    assert.equal(plan.ok, false, JSON.stringify(sc).slice(0, 60));
    assert.match(plan.reason, re);
  }
  assert.equal(patch(fixCard(), { symptomCheck: check() }).ok, true, 'a well-formed check is settable by the worker');
});

// ---- the close sites ----

const verified = (over = {}) => fixCard({ symptomCheck: check(), symptomCheckVerified: { head: HEAD, at: NOW }, reviewPassed: { head: HEAD }, ...over });

test('create-as-done fix card refused', () => {
  const plan = planTaskMessage({ act: 'task-create', sender: 'god-1', isBoss: true, tasks: [], now: NOW, fileExists: () => true,
    body: { id: 'new-fix', title: 'Fix stutter', kind: 'code', project: 'CSD', bugFix: true, status: 'done', assignee: 'w1', result: 'fixed' } });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /symptomCheck/);
});

test('done patch fix card refused', () => {
  const plan = bossPatch(fixCard(), { status: 'done', result: 'fixed' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /symptomCheck/);
});

test('done patch with stale check refused', () => {
  const c = verified({ reviewPassed: { head: 'bbbbbbb0000000000000000000000000000000bb' } });
  const plan = bossPatch(c, { status: 'done', result: 'fixed' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /symptomCheck|head/);
});

test('done patch with check and video accepted', () => {
  const c = verified({ project: 'WWR' });
  const first = bossPatch(c, { status: 'done', result: 'fixed' }, { fileExists: () => false });
  assert.equal(first.ok, false);
  assert.match(first.reason, /video/i);
  assert.doesNotMatch(first.reason, /symptomCheck is missing/);
  assert.equal(bossPatch(c, { status: 'done', result: 'fixed', videoEvidence: '/tmp/v.mp4' }).ok, true);
  assert.equal(bossPatch(verified(), { status: 'done', result: 'fixed' }).ok, true, 'a non-game project needs no video');
});

test('close with stale check refused', () => {
  const c = verified({ symptomCheckVerified: { head: 'aaaaaaa0000000000000000000000000000000aa', at: NOW } });
  const plan = bossPatch(c, { status: 'done', result: 'fixed' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /symptomCheck|head/);
});

test('close with no reviewed head refused as unverified', () => {
  const c = verified({ reviewPassed: undefined });
  const plan = bossPatch(c, { status: 'done', result: 'fixed' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /unverified|head/i);
  const noVerified = bossPatch(verified({ symptomCheckVerified: undefined }), { status: 'done', result: 'fixed' });
  assert.equal(noVerified.ok, false);
});

test('harness and merge false bypass close gate', () => {
  const c = fixCard();
  assert.equal(planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [c], now: NOW, fileExists: () => true,
    body: { id: c.id, status: 'done', result: 'x' } }).ok, true);
  assert.equal(bossPatch(c, { status: 'done', result: 'x', merge: false }).ok, true);
});

const ctx = { archived: () => false, exists: () => true, findingIds: [], branchFiles: () => [] };
const raw = (c) => ({ ...c });

test('auto-close routes missing symptom to worker', () => {
  const v = autoCloseVerdict(raw(fixCard({ result: 'fixed' })), [raw(fixCard())], ctx);
  assert.equal(v.close, false);
  assert.equal(v.who, 'worker');
  assert.match(v.reason, /symptomCheck/);
  const bad = fixCard({ symptomCheck: check({ branchOutput: 'frame 12 stutter freeze 60 frames' }) });
  assert.equal(autoCloseVerdict(raw(bad), [raw(bad)], ctx).who, 'worker');
});

test('auto-close routes unverified to the Boss, never the worker', () => {
  for (const c of [verified({ symptomCheckVerified: undefined }), verified({ reviewPassed: undefined }),
    verified({ symptomCheckVerified: { head: 'aaaaaaa0000000000000000000000000000000aa', at: NOW } })]) {
    const v = autoCloseVerdict(raw(c), [raw(c)], ctx);
    assert.equal(v.close, false);
    assert.equal(v.who, 'boss');
    assert.match(v.reason, /unverified|infra-unknown|head/i);
  }
});

test('auto-close routes missing video to the Boss', () => {
  const c = verified({ project: 'WWR' });
  const v = autoCloseVerdict(raw(c), [raw(c)], { ...ctx, exists: () => false });
  assert.equal(v.close, false);
  assert.equal(v.who, 'boss');
  assert.match(v.reason, /video/i);
});

test('non-fix card close unaffected', () => {
  const plain = { id: 'feat-1', title: 'Add duration', description: 'x', assignee: 'w1', project: 'CSD', status: 'doing', kind: 'code', dependsOn: [], priority: 'high' };
  assert.equal(bossPatch(plain, { status: 'done', result: 'ok' }).ok, true);
  const snipOptOut = { ...plain, id: 'snip-1', bugFix: false, attachments: [{ kind: 'snip', path: '/s.png' }] };
  assert.equal(bossPatch(snipOptOut, { status: 'done', result: 'ok', noVideoReason: 'x'.repeat(50) }).ok, true, 'bugFix:false lifts it');
  const v = autoCloseVerdict(raw({ ...plain, result: 'ok' }), [raw(plain)], ctx);
  assert.doesNotMatch(v.close ? '' : v.reason, /symptomCheck|symptom check/, 'the fix gate never judges a non-fix card');
});

test('review prompt says equivalence is not proof', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/reviewRoute.ts'), 'utf8');
  assert.match(src, /equivalence tests, "?replay passed"? and "?no profile taken"? are not proof/i);
});
