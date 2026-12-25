'use strict';

// The merge gate reads the card's repo, target and approval from the same facts everywhere. Each test drives a worker's
// done (or a Boss close) through hive.autoFfMergeOnDone on a real git repo, with the hive wired as the app wires it:
// projects.json in the hive root and no pinned repo map.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const WORKER = 'squirtle-abc123';
const ID = 'task-20261223010101-facts1';
const OLD = 'grookey/' + ID;
const WORK = 'squirtle/' + ID;
const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const RED = 'Failed!  - Failed:     2, Passed:    29, Skipped:     0, Total:    31';

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', 'add ' + rel);
  return git(dir, 'rev-parse', 'HEAD');
};
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-facts-'));
  t.after(() => rmTree(dir));
  return dir;
};

/** A repo checked out on `base` with one commit, and `branch` one commit ahead of it in its own worktree. */
function workRepo(t, base, branch = WORK) {
  const tmp = tempDir(t);
  const repo = path.join(tmp, 'main');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', base);
  commit(repo, 'base.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, base);
  const head = commit(wt, 'work.txt', 'work\n');
  return { tmp, repo, wt, head, tipOf: (ref) => git(repo, 'rev-parse', ref) };
}

async function floor(t, project, card) {
  const home = tempDir(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Squirtle', provider: 'claude', cwd: home });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([project]));
  hive.setFfMergeDeps({ localOnlyAgents: () => [] });
  hive.writeTasks([{
    id: ID, title: 'work', brief: 'b', assignee: WORKER, status: 'doing', project: project.name, dependsOn: [],
    createdAt: '2026-12-11T00:00:00Z', steps: [{ title: 'work', kind: 'code' }], ...card
  }]);
  return { hive, card: () => hive.tasks().tasks.find((c) => c.id === ID) };
}
const done = (r, branch, tests = GREEN) => ({
  act: 'done', to: 'boss', from: WORKER, subject: ID + ' done', body: ID + ' done: worktree ' + r.wt + ' branch ' + branch + ' @ ' + r.head + '\n' + tests
});

// ─── Fix-forward reads projects.json ────────────────────────────────────────

/** OLD is hand-merged into `base` and recorded on the card; WORK holds the fix on top of that merge. */
function fixForwardRepo(t, base) {
  const r = workRepo(t, base, OLD);
  git(r.repo, 'merge', '--no-ff', '-q', '-m', 'hand merge', OLD);
  const mergeSha = r.tipOf('HEAD');
  const wt = path.join(r.tmp, 'wt-fix');
  git(r.repo, 'worktree', 'add', '-q', '-b', WORK + '-fix', wt, base);
  const head = commit(wt, 'fix.txt', 'fix forward\n');
  return { ...r, wt, head, mergeSha };
}

for (const [label, name] of [['a project outside the three built-in ones', 'Side Game'], ['a built-in project with its own base branch', 'HoverboardHostile']]) {
  test('a fix-forward done merges its new branch for ' + label, async (t) => {
    const r = fixForwardRepo(t, 'trunk');
    const f = await floor(t, { name, repo: r.repo, base: 'trunk' }, { branch: OLD, resolvedBranch: OLD, merges: [{ sha: r.mergeSha, repo: r.repo, target: 'trunk' }] });
    f.hive.autoFfMergeOnDone(WORKER, done(r, WORK + '-fix'));
    assert.equal(r.tipOf('trunk'), r.head, 'trunk fast-forwards to the fix');
    assert.equal(f.card().branch, WORK + '-fix', 'the card follows the branch that merged');
  });
}

// ─── Lime's approval by a custom option label ───────────────────────────────

/** A card whose image ask Lime answered with `answer`, with the visual PASS an image card needs at its head. */
async function askedFloor(t, r, answer) {
  const image = path.join(r.tmp, 'shot.png');
  fs.writeFileSync(image, 'image bytes');
  const imageSha256 = crypto.createHash('sha256').update(fs.readFileSync(image)).digest('hex');
  return floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, {
    branch: WORK,
    humanQA: [{ q: '![shot](' + image + ') Which take ships?', answers: ['Take A', 'Take B'], approves: ['Take A'], a: answer, answeredAt: '2026-12-12T00:00:00Z' }],
    visualVerdict: { verdict: 'PASS', by: 'snivy', head: r.head, imagePath: image, imageSha256, at: '2026-12-12T00:00:00Z', question: 'ok?', depicts: 'none: layout still' }
  });
}

test('an image ask answered with the custom label it flagged as approving does not hold the merge', async (t) => {
  const r = workRepo(t, 'main');
  const f = await askedFloor(t, r, 'Take A');
  f.hive.autoFfMergeOnDone(WORKER, done(r, WORK));
  assert.equal(r.tipOf('main'), r.head);
});

test('an image ask answered with the other label still holds the merge', async (t) => {
  const r = workRepo(t, 'main');
  const before = r.tipOf('main');
  const f = await askedFloor(t, r, 'Take B');
  const held = f.hive.autoFfMergeOnDone(WORKER, done(r, WORK));
  assert.match(String(held), /Auto-merge held/);
  assert.equal(r.tipOf('main'), before);
});

// ─── Work that exists only inside a merge commit ────────────────────────────

test('a Boss close merges a branch whose only missing work is inside a merge commit', async (t) => {
  const r = workRepo(t, 'main');
  // main takes the branch's commit by cherry-pick; the branch then merges main and adds a file in the merge itself.
  commit(r.repo, 'other.txt', 'other\n');
  git(r.repo, 'cherry-pick', r.head);
  git(r.wt, 'merge', '--no-ff', '--no-commit', '-q', 'main');
  fs.writeFileSync(path.join(r.wt, 'only-in-merge.txt'), 'work\n');
  git(r.wt, 'add', 'only-in-merge.txt');
  git(r.wt, 'commit', '-qm', 'merge main');
  r.head = git(r.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, { branch: WORK });
  f.hive.autoFfMergeOnDone(WORKER, done(r, WORK), f.hive.tasks().tasks, true);
  assert.equal(git(r.repo, 'ls-tree', '--name-only', 'main', 'only-in-merge.txt'), 'only-in-merge.txt', 'main holds the work from the merge commit');
  assert.equal(r.tipOf('main'), r.head);
});

test('a Boss close does not call a branch landed when main has its commits but not the work inside its merge commit', async (t) => {
  const r = workRepo(t, 'main');
  commit(r.repo, 'other.txt', 'other\n');
  git(r.wt, 'merge', '--no-ff', '--no-commit', '-q', 'main');
  fs.writeFileSync(path.join(r.wt, 'only-in-merge.txt'), 'work\n');
  git(r.wt, 'add', 'only-in-merge.txt');
  git(r.wt, 'commit', '-qm', 'merge main');
  // main takes the plain commit after that merge, so git cherry lists it as landed and never lists the merge.
  git(r.repo, 'cherry-pick', r.head);
  r.head = git(r.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, { branch: WORK });
  f.hive.autoFfMergeOnDone(WORKER, done(r, WORK), f.hive.tasks().tasks, true);
  assert.deepEqual(f.hive.logTail(200).filter((row) => /by patch-id/.test(String(row.reason))), []);
});

test('a Boss close still skips a branch whose every commit was cherry-picked', async (t) => {
  const r = workRepo(t, 'main');
  commit(r.repo, 'other.txt', 'other\n');
  git(r.repo, 'cherry-pick', r.head);
  const before = r.tipOf('main');
  const f = await floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, { branch: WORK });
  f.hive.autoFfMergeOnDone(WORKER, done(r, WORK), f.hive.tasks().tasks, true);
  assert.equal(r.tipOf('main'), before);
  const rows = f.hive.logTail(200).filter((row) => row.kind === 'auto-merge-skip');
  assert.equal(rows.length, 1);
  assert.match(rows[0].reason, /already on main by patch-id/);
});

// ─── A red test line is recorded on an accepted card ────────────────────────

for (const [label, tests, reason] of [['a failing', RED, /tests failed/], ['no', 'work is in', /missing a verbatim test result line/]]) {
  test('an accepted done with ' + label + ' test line records replayDecline at the accepted head', async (t) => {
    const r = workRepo(t, 'main');
    const before = r.tipOf('main');
    const f = await floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, {
      branch: WORK, reviewPassed: { repo: r.repo, worktree: r.wt, branch: WORK, target: 'main', head: r.head }
    });
    f.hive.autoFfMergeOnDone(WORKER, done(r, WORK, tests));
    assert.equal(r.tipOf('main'), before, 'nothing merged');
    assert.equal(f.card().replayDecline?.head, r.head);
    assert.match(f.card().replayDecline.reason, reason);
  });
}

test('a red test line on a card with no accept records no replayDecline', async (t) => {
  const r = workRepo(t, 'main');
  const f = await floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, { branch: WORK });
  f.hive.autoFfMergeOnDone(WORKER, done(r, WORK, RED));
  assert.equal(f.card().replayDecline, undefined);
});

test('a red test line ends a small done\'s review skip as gate-red', async (t) => {
  const r = workRepo(t, 'main');
  const f = await floor(t, { name: 'HoverboardHostile', repo: r.repo, base: 'main' }, { branch: WORK });
  f.hive.skippedDones.set(ID, { head: r.head });
  f.hive.autoFfMergeOnDone(WORKER, done(r, WORK, RED));
  assert.deepEqual(f.hive.logTail(200).filter((row) => row.kind === 'review-skip-revoked').map((row) => row.reason), ['gate-red']);
});

// ─── Every outcome names its kind ───────────────────────────────────────────

test('each merge outcome carries the kind the hive switches on', (t) => {
  const r = workRepo(t, 'main');
  const run = (project, repos, over = {}, tests = GREEN, dryRun = true) => {
    const card = { id: ID, title: 'work', assignee: WORKER, status: 'doing', project, branch: WORK, steps: [{ title: 'work', kind: 'code' }], ...over };
    return handleHarnessFfMerge(WORKER, done(r, WORK, tests), [card], { repos }, [{ id: WORKER, name: 'Squirtle' }], false, undefined, dryRun);
  };
  const hoho = { HoHo: r.repo };
  assert.equal(run('HoverboardHostile', hoho).kind, 'passed');
  assert.equal(run('HoverboardHostile', hoho, {}, RED).kind, 'declined');
  assert.equal(run('HoverboardHostile', hoho, { merge: false }).kind, 'skipped');
  assert.equal(run('HoverboardHostile', hoho, { assignee: 'grookey-xyz789' }).kind, 'refused');
  git(r.repo, 'branch', 'master', 'main');
  assert.equal(run('WWR', { GT: r.repo }).kind, 'pending-suite');
  assert.equal(run('HoverboardHostile', hoho, {}, GREEN, false).kind, 'passed');
  assert.equal(r.tipOf('main'), r.head);
});
