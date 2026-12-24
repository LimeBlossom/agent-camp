'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card 711: a symptom check verified at head A counts at head B when B is a real git rebase of A with the same
 * ordered patch ids. The branch has a red-tests commit as parentSha, so the rebase rewrites parentSha too
 * (snip-20261202-044337: d68fe3ba3 / 893a934d8 rebased to a4029b45f).
 */
const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { symptomCloseError } = loadTs('src/main/symptomCheck.ts');
Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();

/** base -> (branch) red tests [parentSha] -> fix [A]; main then advances, ready for a rebase. */
function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-carry-'));
  t.after(() => rmTree(root));
  const dir = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', dir);
  const g = (...a) => git(dir, ...a);
  const commit = (file, text, msg) => { fs.writeFileSync(path.join(dir, file), text); g('add', '.'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  commit('a.txt', 'a\n', 'base');
  g('checkout', '-q', '-b', 'w1/fix-1');
  const parent = commit('t.txt', 'red\n', 'red tests');
  const head = commit('a.txt', 'b\n', 'fix');
  g('checkout', '-q', 'main');
  commit('other.txt', 'o\n', 'main moves');
  g('checkout', '-q', 'w1/fix-1');
  return { dir, parent, head, g, commit, rebase: () => { g('rebase', '-q', 'main'); return g('rev-parse', 'HEAD'); } };
}

const sc = (r, over = {}) => ({
  command: 'mgba-timer2 fish.lua', parentSha: r.parent, branchSha: r.head,
  parentOutput: 'frame 12 stutter freeze 60 frames', branchOutput: 'frame 12 smooth fixed no freeze', branchExit: 0,
  symptom: 'stutter', fixed: 'smooth', ...over
});

async function floor(t, r, card = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-carry-home-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'CSD', repo: null }, { name: 'PokeCamp', repo: r.dir }]));
  hive.writeTasks([{ id: 'fix-1', title: 'Fish stutter', assignee: 'w1', status: 'doing', project: 'PokeCamp', kind: 'code', tests: false, bugFix: true,
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' },
    dependsOn: [], createdAt: '2026-12-15T00:00:00Z', brief: 'did it', notes: '',
    symptomCheck: sc(r), testsReady: { worktree: r.dir, branch: 'w1/fix-1' }, ...card }]);
  hive.setFfMergeDeps({ repos: { Camp: r.dir }, bases: { Camp: 'main' } });
  const pass = async () => { hive.routeOnce(); await hive.routeSettled(); };
  const outbox = (msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
  return {
    hive, pass,
    done: async () => { outbox({ act: 'done', to: 'boss', subject: 'fix-1 done', body: 'Implemented fix-1' }); await pass(); await pass(); },
    bossDones: () => handledDones(hive, 'god-1'),
    workerMail: () => hive.inbox('w1').filter((m) => /symptom/i.test(m.subject + m.body)),
    card: () => hive.cardRecord('fix-1'),
    held: () => hive.pieceHeldDones.get('fix-1')
  };
}

test('same ordered patches: the check counts at the rebased head and the notes say A to B', async (t) => {
  const r = repo(t); const b = r.rebase(); const f = await floor(t, r);
  await f.done();
  assert.notEqual(f.held()?.piece, 'symptomCheck', 'the symptom hold lifted');
  assert.equal(f.workerMail().length, 0);
  assert.equal(f.card().symptomCheckVerified.head, b);
  assert.match(f.card().notes, new RegExp('symptom check carried from ' + r.head.slice(0, 12) + ' to ' + b.slice(0, 12)));
});

test('the close gate accepts the carried check at the rebased or the reviewed old head, and no other', async (t) => {
  const r = repo(t); const b = r.rebase(); const f = await floor(t, r);
  await f.done();
  const close = (head) => symptomCloseError('fix-1', { ...f.card(), reviewPassed: { head } }, {});
  assert.equal(close(b), undefined);
  assert.equal(close(r.head), undefined);
  assert.ok(close('c'.repeat(40)));
});

const changes = {
  added: (r) => { r.rebase(); r.commit('c.txt', 'c\n', 'extra'); },
  dropped: (r) => { r.g('rebase', '-q', '--onto', 'main', r.parent); },
  changed: (r) => { r.rebase(); fs.writeFileSync(path.join(r.dir, 'a.txt'), 'z\n'); r.g('add', '.'); r.g('commit', '-q', '--amend', '--no-edit'); },
  reordered: (r) => {
    const fix = r.head;
    r.g('reset', '-q', '--hard', 'main'); r.g('cherry-pick', fix); r.g('cherry-pick', r.parent);
  }
};
for (const [name, change] of Object.entries(changes)) {
  test(name + ' patch: stale', async (t) => {
    const r = repo(t); change(r); const f = await floor(t, r);
    await f.done();
    assert.equal(f.bossDones().length, 0);
    assert.match(f.held().reason, /check is stale/);
    assert.equal(f.card().symptomCheckVerified, undefined);
  });
}

/** The branch's fix also built a Game.dll (the NUL makes git treat it as binary), and the check ran on that build. */
function withDll(t) {
  const r = repo(t);
  r.head = r.commit('Game.dll', 'built\0A', 'build dll');
  return r;
}

test('a rebase with an unchanged dll still carries', async (t) => {
  const r = withDll(t); const head = r.rebase(); const f = await floor(t, r);
  await f.done();
  assert.equal(f.card().symptomCheckVerified.head, head);
});

test('an extra dll-only commit after the check: stale', async (t) => {
  const r = withDll(t); r.rebase(); r.commit('Game.dll', 'built\0B', 'rebuild dll'); const f = await floor(t, r);
  await f.done();
  assert.equal(f.bossDones().length, 0);
  assert.match(f.held().reason, /check is stale/);
});

test('unreadable patch ids: stale, and the message says why', async (t) => {
  const r = repo(t); r.rebase(); const gone = 'd'.repeat(40);
  const f = await floor(t, r, { symptomCheck: sc(r, { branchSha: gone }) });
  await f.done();
  assert.equal(f.bossDones().length, 0);
  assert.match(f.held().reason, /check is stale.*patch ids of .*d{12}.* could not be read/s);
  assert.match(f.workerMail()[0].body, /could not be read/);
});

test('a done held as stale replays once the rebased head carries the check', async (t) => {
  const r = repo(t);
  r.commit('c.txt', 'c\n', 'extra'); const f = await floor(t, r);
  await f.done();
  assert.equal(f.held().piece, 'symptomCheck');
  r.g('reset', '-q', '--hard', r.head); const b = r.rebase();
  await f.pass(); await f.pass(); await f.pass();
  assert.notEqual(f.held()?.piece, 'symptomCheck', 'replayed past the symptom gate');
  assert.equal(f.card().symptomCheckVerified.head, b);
});

const passedAt = (r, head) => ({ repo: r.dir, worktree: r.dir, branch: 'w1/fix-1', target: 'main', head });
const closeError = (f) => symptomCloseError('fix-1', f.card(), { status: 'done' });
const advance = (r, file) => { r.g('checkout', '-q', 'main'); r.commit(file, 'm\n', file); r.g('checkout', '-q', 'w1/fix-1'); return r.rebase(); };

test('done at A, review passes at a same-patch rebase B: the close is accepted, also after B lands', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  await f.done();
  const b = r.rebase();
  f.hive.patchTask('fix-1', { reviewPassed: passedAt(r, b) });
  r.g('checkout', '-q', 'main'); r.g('merge', '-q', '--ff-only', b);
  assert.equal(closeError(f), undefined);
  assert.match(f.card().notes, new RegExp(`carried from ${r.head.slice(0, 12)} to ${b.slice(0, 12)}`));
});

test('review passes at a changed patch: the close is refused as stale', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  await f.done();
  r.rebase(); const b = r.commit('c.txt', 'c\n', 'extra');
  f.hive.patchTask('fix-1', { reviewPassed: passedAt(r, b) });
  assert.match(closeError(f).reason, /check is stale/);
});

test('A carried to B and then to C: closing at either reviewed head is accepted', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  const b = r.rebase();
  f.hive.patchTask('fix-1', { reviewPassed: passedAt(r, b) });
  const c = advance(r, 'again.txt');
  await f.done();
  for (const head of [b, c]) {
    f.hive.patchTask('fix-1', { reviewPassed: passedAt(r, head) });
    assert.equal(closeError(f), undefined, head);
  }
});

test('a merge of main with extra edits inside the merge commit is stale', async (t) => {
  const r = repo(t);
  r.g('merge', '-q', '--no-ff', '--no-commit', 'main');
  const head = r.commit('sneak.txt', 'unchecked\n', 'merge main');
  const f = await floor(t, r);
  await f.done();
  assert.equal(f.bossDones().length, 0);
  assert.match(f.held().reason, /check is stale/);
  assert.ok(head);
});

test('a clean merge of main adds no code, so the check carries', async (t) => {
  const r = repo(t);
  r.g('merge', '-q', '--no-ff', '-m', 'merge main', 'main');
  const f = await floor(t, r);
  await f.done();
  assert.equal(f.card().symptomCheckVerified.head, r.g('rev-parse', 'HEAD'));
});
