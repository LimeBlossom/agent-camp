'use strict';

// A ~/.claude change travels as a patch in the done (claudeChange), so the card's branch has no commit for it. The
// tests-step gate counts the patch's files as the implement work.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const ID = 'card-claude-only';
const BRANCH = 'w1/claude-only';
const SKILL = 'skills/x/SKILL.md';
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

/** A card on its tests step whose branch tip is the declared tests commit; `extra` commits one more file past it. */
async function setup(t, { extra, stored, mark = '0:', sendBacks, testsReady = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-tests-step-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.claudeConfigDir = path.join(home, 'claude');
  const repo = path.join(home, 'repo');
  const commit = (file) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), file);
    git('-C', repo, 'add', file);
    git('-C', repo, 'commit', '-qm', file);
    return git('-C', repo, 'rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'lime/local', repo);
  commit('a.txt');
  git('-C', repo, 'checkout', '-qb', BRANCH);
  const head = commit('test/x.test.cjs');
  if (extra) commit(extra);
  const ready = { branch: BRANCH, worktree: repo, head, then: 'implement', declaredAt: '2026-12-13T18:36:03.459Z' };
  hive.writeTasks([{
    id: ID, title: 'Change a skill', assignee: 'w1', status: 'doing', project: 'WWR', kind: 'code',
    steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }],
    ...(testsReady ? { testsReady: ready, testsCheckpoint: { state: 'done', outcome: 'restart', head, assignee: 'w1', askedAt: '2026-12-13T18:37:00.000Z', resolvedAt: '2026-12-13T18:37:00.000Z' } } : {}),
    ...(stored ? { claudeChange: { paths: stored, mark } } : {}),
    sendBacks,
    dependsOn: [], createdAt: '2026-12-13T18:12:58.000Z'
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  /** The done gate's answer to a done carrying a patch of `paths` (none when absent). */
  const done = (paths) => {
    const msg = { id: 'd1', from: 'w1', to: 'boss', act: 'done', subject: ID + ': x', cardId: ID, body: 'x' };
    const claude = paths ? { claudeChange: { dir: path.join(home, 'clone'), base: head, paths } } : {};
    const full = path.join(outbox, 'd1.json');
    fs.writeFileSync(full, JSON.stringify({ ...msg, ...claude }));
    return hive.refuseDoneAtTestsStep(msg, { ...msg, ...claude }, Date.now(), full, full + '.done');
  };
  const held = () => hive.testsStepHeadHeld(ID, ready, undefined, [repo]);
  return { hive, done, held };
}

test('a done whose ~/.claude patch holds a non-test file passes the tests-step gate', async (t) => {
  assert.equal((await setup(t)).done([SKILL, 'test/y.test.cjs']), false);
});

test('a ~/.claude patch of only test files is still held', async (t) => {
  assert.equal((await setup(t)).done(['test/y.test.cjs']), true);
});

test('a done with no ~/.claude patch at the tests head is still held', async (t) => {
  assert.equal((await setup(t)).done(), true);
});

test('a withdrawn ~/.claude change (no paths) is still held, whatever the card stored', async (t) => {
  assert.equal((await setup(t, { stored: [SKILL] })).done([]), true);
});

test('a done with no or a malformed ~/.claude patch never counts the stored one', async (t) => {
  assert.equal((await setup(t, { stored: [SKILL] })).done(), true);
  assert.equal((await setup(t, { stored: [SKILL] })).done('not-a-list'), true);
});

test('a stored patch from before the last send-back is not counted', async (t) => {
  assert.equal((await setup(t, { stored: [SKILL], sendBacks: 1 })).held(), 'tests-head');
  assert.equal((await setup(t, { stored: [SKILL], mark: null })).held(), 'tests-head');
});

test('a ~/.claude patch is not counted when Camp has no claude-config folder to apply it to', async (t) => {
  const f = await setup(t);
  f.hive.claudeConfigDir = null;
  assert.equal(f.done([SKILL]), true);
});

test('review, accept and replay count the change stored on the card', async (t) => {
  assert.equal((await setup(t, { stored: [SKILL] })).held(), undefined);
  assert.equal((await setup(t, { stored: ['test/y.test.cjs'] })).held(), 'tests-head');
  assert.equal((await setup(t)).held(), 'tests-head');
});

test('repo commits past the tests head keep their own check beside a ~/.claude patch', async (t) => {
  const tests = await setup(t, { extra: 'test/more.test.cjs' });
  assert.equal(tests.done([SKILL]), true);
  const work = await setup(t, { extra: 'src/a.ts' });
  assert.equal(work.done(['test/y.test.cjs']), false);
});

test('a tests-first ~/.claude card still declares testsReady first', async (t) => {
  const f = await setup(t, { testsReady: false });
  const msg = { id: 'd1', from: 'w1', to: 'boss', act: 'done', subject: ID + ': x', cardId: ID, body: 'x', claudeChange: { dir: 'd', base: 'b', paths: [SKILL] } };
  const full = path.join(os.tmpdir(), 'unused-' + process.pid + '.json');
  let refused;
  f.hive.store.rename = () => { refused = true; };
  assert.equal(f.hive.refuseDoneWithoutTestsReady(msg, msg, Date.now(), full, full + '.done'), true);
  assert.ok(refused);
});
