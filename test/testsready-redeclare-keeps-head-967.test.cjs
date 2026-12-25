'use strict';

// Card 967: past a done tests checkpoint, a re-declared testsReady that brings implementation commits past the first
// tests head must not move the head (card 858: it did, and a later test-only done was held as tests-only-past-head).
// A re-declare that adds only test commits still moves it. Real git, real judge.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { judgeTestsStepHead } = loadTs('src/main/testsStepJudge.ts');

const NOW = '2026-12-15T19:36:00Z';
const git = (cwd, args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' }; };
const commit = (wt, file, text, msg) => {
  fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
  fs.writeFileSync(path.join(wt, file), text);
  git(wt, ['add', '-A']);
  git(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg]);
  return git(wt, ['rev-parse', 'HEAD']).stdout.trim();
};

function repo() {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'r967-'));
  git(wt, ['init', '-q', '-b', 'main']);
  commit(wt, 'README.md', 'base', 'base');
  git(wt, ['checkout', '-q', '-b', 'w1/red']);
  const A = commit(wt, 'test/x.test.cjs', 'a', 'tests');
  return { wt, A };
}
const card = (wt, A) => ({
  id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW,
  testsReady: { branch: 'w1/red', worktree: wt, head: A, then: 'implement', uncovered: [], declaredAt: NOW },
  testsCheckpoint: { state: 'done', head: A, askedAt: NOW, resolvedAt: NOW },
});
const redeclare = (c, wt, head) => planTaskMessage({
  act: 'task-patch', sender: 'w1', isBoss: false, now: NOW, tasks: [c],
  body: { id: 'c1', testsReady: { branch: 'w1/red', worktree: wt, head, then: 'implement', uncovered: [] } },
});
const judge = (wt, ready, head) => judgeTestsStepHead(git, ready, head, [wt], () => false);

test('re-declare at an implementation commit keeps head A; a later test-only done is not held', () => {
  const { wt, A } = repo();
  const B = commit(wt, 'src/impl.ts', 'impl', 'impl');
  const p = redeclare(card(wt, A), wt, B);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.testsReady.head, A);
  const C = commit(wt, 'test/y.test.cjs', 'c', 'more tests');
  assert.equal(judge(wt, p.patch.testsReady, C).held, undefined);
});

test('without the pin the same done would be held (the 858 symptom)', () => {
  const { wt } = repo();
  const B = commit(wt, 'src/impl.ts', 'impl', 'impl');
  const C = commit(wt, 'test/y.test.cjs', 'c', 'more tests');
  assert.equal(judge(wt, { head: B, branch: 'w1/red' }, C).held, 'tests-only-past-head');
});

test('a card with only test commits past its tests head is still held', () => {
  const { wt, A } = repo();
  const C = commit(wt, 'test/y.test.cjs', 'c', 'more tests');
  assert.equal(judge(wt, { head: A, branch: 'w1/red' }, C).held, 'tests-only-past-head');
});

// A takeover leaves testsReady with a head and a worktree but no branch.
test('with no branch recorded the recorded worktree\'s HEAD is judged, never a repo\'s', () => {
  const { wt, A } = repo();
  const ready = { head: A, worktree: wt };
  assert.equal(judge(wt, ready).held, 'tests-head');
  assert.equal(judge(wt, { head: A }).held, 'tip-unresolved', 'a repo HEAD is not the card\'s work');
  const B = commit(wt, 'src/impl.ts', 'impl', 'impl');
  assert.deepEqual(judge(wt, ready), { held: undefined, head: B, repo: wt });
});

test('with no branch recorded, implement commits on the inherited branch count for a branch built on it', () => {
  const { wt, A } = repo();
  commit(wt, 'src/impl.ts', 'impl', 'impl');
  git(wt, ['checkout', '-q', '-b', 'w2/own']);
  commit(wt, 'test/y.test.cjs', 'c', 'more tests');
  assert.equal(judge(wt, { head: A, worktree: wt, formerBranch: 'w1/red' }).held, undefined);
});

test('with no branch recorded, a rebased copy of the tests commit with its stub is still held', () => {
  const lines = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'r967-'));
  git(wt, ['init', '-q', '-b', 'main']);
  commit(wt, 'src/lib.rs', lines.join('\n') + '\n', 'base');
  git(wt, ['checkout', '-q', '-b', 'w1/red']);
  fs.mkdirSync(path.join(wt, 'test'));
  fs.writeFileSync(path.join(wt, 'test', 'x.test.cjs'), 'a');
  const A = commit(wt, 'src/lib.rs', [...lines, 'stub'].join('\n') + '\n', 'tests and stub');
  git(wt, ['checkout', '-q', 'main']);
  commit(wt, 'src/lib.rs', ['ONE', ...lines.slice(1)].join('\n') + '\n', 'base moves');
  git(wt, ['checkout', '-q', '-b', 'w2/own']);
  assert.equal(git(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'cherry-pick', A]).status, 0);
  assert.equal(judge(wt, { head: A, worktree: wt, formerBranch: 'w1/red' }).held, 'tests-only-past-head');
});

test('a test-only re-declare past the checkpoint moves the head', () => {
  const { wt, A } = repo();
  const C = commit(wt, 'test/y.test.cjs', 'c', 'more tests');
  const p = redeclare(card(wt, A), wt, C);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.testsReady.head, C);
});

test('with no checkpoint yet, a re-declare moves the head as before', () => {
  const { wt, A } = repo();
  const B = commit(wt, 'src/impl.ts', 'impl', 'impl');
  const c = card(wt, A); delete c.testsCheckpoint;
  const p = redeclare(c, wt, B);
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.testsReady.head, B);
});
