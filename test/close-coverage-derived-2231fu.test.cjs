'use strict';

// Card task-20261207-2231fu-protocol (rework 3, Lime 12-12): Camp derives a merged card's coverage from its tests-first
// handoff (testsReady.uncovered) and the reviewer's pass, and asks the worker only for a step with neither.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { autoCloseVerdict, derivedCoverage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const HEAD = 'a'.repeat(40);
const REVIEWED = 'b'.repeat(40);
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no prompt change' };
const STEPS = [{ title: 'one', kind: 'code' }, { title: 'two', kind: 'code' }, { title: 'three', kind: 'code' }];
const ready = (uncovered) => ({ branch: 'w1/x', worktree: '/tmp/w', head: HEAD, then: 'implement', uncovered, declaredAt: '2026-12-12T10:00:00.000Z' });
const passed = (extra = {}) => ({ repo: '/r', worktree: '/tmp/w', branch: 'w1/x', target: 'lime/local', head: REVIEWED, ...extra });
const card = (extra = {}) => ({ id: 'c1', title: 'c1', status: 'doing', assignee: 'w1', dependsOn: [], project: 'PokeCamp', kind: 'code', steps: STEPS, tokens: TOKENS, merges: [{ sha: HEAD, repo: '/r', target: 'lime/local' }], ...extra });
const ctx = { archived: () => false, findingIds: [], exists: () => true, branchFiles: () => [] };
const byStep = (list) => Object.fromEntries(list.map((e) => [e.step, e.evidence]));

test('every step tested at the tests-first head: coverage is derived and the card closes without the worker', () => {
  const c = card({ testsReady: ready([]) });
  const cov = byStep(derivedCoverage(c));
  assert.deepEqual(Object.keys(cov), ['1', '2', '3']);
  assert.match(cov[2], /test at tests-first head aaaaaaaa/);
  assert.deepEqual(autoCloseVerdict(c, [c], ctx), { close: true });
});

test('a step declared untested is covered by the reviewer\'s pass, with the why and the reviewed head', () => {
  const c = card({ testsReady: ready([{ step: 3, why: 'docs only' }]), reviewPassed: passed() });
  const cov = byStep(derivedCoverage(c));
  assert.match(cov[3], /no test \(docs only\); the reviewer passed head bbbbbbbb/);
  assert.deepEqual(autoCloseVerdict(c, [c], ctx), { close: true });
});

test('a step with neither a test nor a reviewer pass is the one the worker is asked for', () => {
  const c = card({ testsReady: ready([{ step: 2, why: 'manual' }]) });
  const v = autoCloseVerdict(c, [c], ctx);
  assert.equal(v.close, false); assert.equal(v.who, 'worker');
  assert.match(v.reason, /coverage is missing step 2 \(two\)/);
});

test('no tests-first handoff and no reviewer coverage: nothing is invented, the worker is asked', () => {
  const c = card();
  assert.equal(derivedCoverage(c), undefined);
  assert.equal(autoCloseVerdict(c, [c], ctx).who, 'worker');
});

test('the worker\'s own entries and the reviewer\'s typed coverage win over derived evidence', () => {
  const own = card({ coverage: [{ step: 1, evidence: 'worker said' }], testsReady: ready([]), reviewPassed: passed({ coverage: [{ step: 1, evidence: 'reviewer said 1' }, { step: 2, evidence: 'reviewer said 2' }, { step: 3, evidence: 'reviewer said 3' }] }) });
  assert.deepEqual(byStep(derivedCoverage(own)), { 1: 'worker said', 2: 'reviewer said 2', 3: 'reviewer said 3' });
  const complete = [{ step: 1, evidence: 'a' }, { step: 2, evidence: 'b' }, { step: 3, evidence: 'c' }];
  assert.equal(derivedCoverage(card({ coverage: complete, testsReady: ready([]) })), complete, 'complete worker coverage is kept as is');
});

test('a merged card closes with the derived coverage written on it and no mail to the worker', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-close-derived-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ createdAt: '2026-12-12T00:00:00Z', ...card({ testsReady: ready([{ step: 3, why: 'docs only' }]), reviewPassed: passed(), replayedHead: REVIEWED, merges: [{ sha: REVIEWED, repo: '/r', target: 'lime/local' }] }) }]);
  hive.reviewFindingIdsOf = () => [];
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  const read = () => hive.tasks().tasks.find((x) => x.id === 'c1');
  assert.equal(hive.closeAfterMerge('w1', read(), true, true), 'closed');
  assert.equal(read().status, 'done');
  assert.deepEqual(read().coverage.map((e) => e.step), [1, 2, 3]);
  assert.match(read().result, /Coverage 3: no test \(docs only\)/);
  assert.equal(sent.filter((m) => m.to === 'w1').length, 0);
});
