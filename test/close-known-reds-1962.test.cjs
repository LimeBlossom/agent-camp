'use strict';

// Card 1962: a close never re-merges or re-gates work that its recorded merge already landed (the convention
// branch is ignored once merges[] names a merge on the target). No merge passes with known red tests: the
// refusal names them and routes the card to wait on a fix card via dependsOn (Lime's ruling).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const CARD = 'wwr-policy-model-layout-red';
const WORKER = 'bulbasaur';
const CONVENTION = `${WORKER}/${CARD}`;
const APPROVED = `${WORKER}/wwr-policy-layout-approval-refresh`;
const TARGET = 'main'; // Card 3987: HoHo keeps worker-test-line gating (a GT done now queues Camp's suite).
const RED = 'Failed: 1, Passed: 0 ... GravityTactics.Core.Tests.dll';
const MODEL_TEST = 'WwrPolicyModelLayoutTests.ModelConsumerLayout';

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

// A HoHo repo on main with one worker branch per name. `landed` fast-forwards the approved branch onto the target.
function fixture(t, { landed = true, branches = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-known-reds-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'gt-repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', TARGET);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'branch', 'lime/local', base);
  const tips = {};
  for (const name of [CONVENTION, APPROVED, ...branches]) {
    const wt = path.join(root, `wt-${name.replace(/[^a-z0-9]/gi, '-')}`);
    git(repo, 'worktree', 'add', '-q', '-b', name, wt, TARGET);
    fs.writeFileSync(path.join(wt, `${name.replace(/[^a-z0-9]/gi, '-')}.txt`), 'work\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', `work on ${name}`);
    tips[name] = git(repo, 'rev-parse', name);
  }
  if (landed) git(repo, 'merge', '-q', '--ff-only', APPROVED);
  return { root, repo, base, tips, deps: { repos: { GT: '', HoHo: repo, Camp: '' } } };
}

const merges = (sha, repo) => [{ sha, repo, target: TARGET }];

const card = (extra = {}) => ({
  id: CARD,
  status: 'blocked',
  assignee: WORKER,
  project: 'HoHo',
  ...extra
});

const doneMsg = (body) => ({ act: 'done', to: 'boss', subject: `${CARD} closed`, body: `${CARD}: ${body}` });

function closeIt(f, c, body) {
  return handleHarnessFfMerge(WORKER, doneMsg(body), [c], f.deps, [{ id: WORKER, name: WORKER }], true);
}

test('a close whose recorded merge is on the target skips the superseded convention branch without a test gate', (t) => {
  // The convention branch carries an older, superseded red; the approved branch is the one merges[] records.
  const f = fixture(t, { landed: true });
  const c = card({ merges: merges(f.tips[APPROVED], f.repo) });
  const r = closeIt(f, c, `red on the superseded branch. ${RED}`);
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true, JSON.stringify(r));
  assert.equal(r.alreadyMerged, true, JSON.stringify(r));
  assert.equal(r.cause, undefined, 'no test gate ran');
  assert.equal(git(f.repo, 'rev-parse', TARGET), f.tips[APPROVED], 'the target did not move');
});

test('a close with a recorded merge still gates a declared branch that has new work beyond the merge', (t) => {
  const f = fixture(t, { landed: true, branches: ['bulbasaur/wwr-policy-layout-round-2'] });
  const round2 = 'bulbasaur/wwr-policy-layout-round-2';
  const c = card({ merges: merges(f.tips[APPROVED], f.repo), branch: round2 });
  const r = closeIt(f, c, `round 2 work. ${RED}`);
  assert.equal(r.alreadyMerged, undefined, JSON.stringify(r));
  assert.equal(r.cause, 'tests', 'the red line on new work is still refused');
});

test('a non-close done on a card with a recorded merge still merges its convention branch (card 2152)', (t) => {
  const f = fixture(t, { landed: true });
  const c = card({ merges: merges(f.tips[APPROVED], f.repo) });
  const r = handleHarnessFfMerge(WORKER, doneMsg('round 2 work, 1 passed, 0 failed'), [c], f.deps, [{ id: WORKER, name: WORKER }], false);
  assert.ok(r && !r.refused, JSON.stringify(r));
  assert.notEqual(r.branch, '', JSON.stringify(r));
  assert.equal(r.branch, CONVENTION, JSON.stringify(r));
});

test('a done with no test result line is not told to file a fix card when nothing is red (card 2152)', (t) => {
  const f = fixture(t, { landed: false });
  const c = card({ branch: APPROVED });
  const r = handleHarnessFfMerge(WORKER, doneMsg('finished, no test line here'), [c], f.deps, [{ id: WORKER, name: WORKER }], false);
  assert.equal(r.cause, 'tests', JSON.stringify(r));
  assert.doesNotMatch(r.reason, /dependsOn|known red/);
  assert.match(r.reason, /verbatim test result line/);
});

test('typedMergeBranch picks approveAction.branch when it exists (card 2152)', (t) => {
  const f = fixture(t, { landed: false });
  const { typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');
  const b = typedMergeBranch(f.repo, { id: 'other-card', approveAction: { branch: APPROVED } }, WORKER, [{ id: WORKER, name: WORKER }]);
  assert.equal(b, APPROVED);
});

test('a red close names the fix-card route: create or name a fix card and set dependsOn', (t) => {
  const f = fixture(t, { landed: false });
  const c = card({ branch: APPROVED });
  const r = closeIt(f, c, `${MODEL_TEST} is red. ${RED}`);
  assert.equal(r.ok, false);
  assert.equal(r.cause, 'tests');
  assert.match(r.reason, /No merge passes with red tests/);
  assert.match(r.reason, /dependsOn/);
});

test('the Camp suite refusal names the failing tests and the fix-card route', (t) => {
  const f = fixture(t, { landed: false });
  const evidence = { repo: f.repo, base: f.base, candidate: f.tips[APPROVED], target: 'lime/local', branch: APPROVED, worktree: f.root, result: { ok: false, reason: 'tests failed', failing: [MODEL_TEST], redOnTarget: [MODEL_TEST] } };
  const deps = { repos: { GT: '', HoHo: '', Camp: f.repo } };
  const cc = card({ project: 'PokeCamp', branch: APPROVED });
  const r = handleHarnessFfMerge(WORKER, doneMsg('ready'), [cc], deps, [{ id: WORKER, name: WORKER }], true, evidence);
  assert.equal(r.ok, false);
  assert.match(r.reason, new RegExp(MODEL_TEST));
  assert.match(r.reason, /Camp filed a card that fixes them.*set dependsOn/);
});
