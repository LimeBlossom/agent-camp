'use strict';

// A worker who takes over a reworked card and finishes on the former worker's branch of it is never left with a skipped
// merge nobody hears about: a done citing that branch's tip merges, and any other skip goes back to the sender.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const { spawnSync } = require('node:child_process');
const { logText } = require('../test-support/hive-log.cjs');
const GATED_TARGET = 'lime/local';
const { until } = require('../test-support/wait.cjs');

const ID = 'task-20261228140130-413';
const FORMER_ID = 'bulbasaur-mv1d931e';
const FORMER = `bulbasaur/${ID}`;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commitFile(repo, name) {
  fs.writeFileSync(path.join(repo, `${name.replace(/\//g, '-')}.txt`), `${name}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', name);
}

/** Ada holds a card Bulbasaur started: its branch holds the only work, and Ada's worktree is on it. */
async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-former-done-'));
  t.after(() => rmTree(home));
  const root = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commitFile(repo, 'base');
  git(repo, 'worktree', 'add', '-q', '-b', FORMER, path.join(home, 'wt'), 'main');
  commitFile(path.join(home, 'wt'), 'fix');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
  const hive = new HiveManager(() => home);
  for (const [id, name, isGod] of [['god', 'Boss', true], ['ada', 'Ada'], [FORMER_ID, 'Bulbasaur']]) {
    await hive.ensureAgent({ id, name, provider: 'claude', cwd: home, isGod });
  }
  const card = { id: ID, title: 'Card', status: 'doing', assignee: 'ada', priorBranches: [FORMER], dependsOn: [], priority: 'medium', createdAt: '2026-12-28T10:00:00.000Z', project: 'TestProj', kind: 'code', brief: 'b' };
  assert.equal(hive.writeTasks([card]), true);
  return { hive, repo, card, tip: git(repo, 'rev-parse', FORMER) };
}

const done = (body) => ({ act: 'done', from: 'ada', to: 'boss', cardId: ID, subject: `${ID}: fixed`, body });

test('a taken-over card finished on the former branch is not skipped as another worker\'s', async (t) => {
  const f = await floor(t);
  const roster = [{ id: 'ada', name: 'Ada' }, { id: FORMER_ID, name: 'Bulbasaur' }];
  const out = handleHarnessFfMerge('ada', done(`Branch ${FORMER} @ ${f.tip}.\nTests: node --test: 1 pass, 0 fail`), [f.card], { repos: { TestProj: f.repo }, bases: { TestProj: 'main' } }, roster);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.tip);
});

test('a done that does not cite the former branch\'s tip is returned to the sender with how to move the commits', async (t) => {
  const f = await floor(t);
  const sent = [];
  f.hive.send = (msg) => { sent.push(msg); };
  f.hive.autoFfMergeOnDone('ada', done('Fixed.'), [f.card]);
  assert.equal(git(f.repo, 'rev-parse', 'main'), git(f.repo, 'rev-parse', `${FORMER}~1`), 'nothing merged');
  assert.deepEqual(sent.map((m) => m.to), ['ada'], 'the sender hears, the Boss does not');
  assert.match(sent[0].body, new RegExp(`git checkout -b ada/${ID} ${FORMER}`));
});

/** The same takeover in a suite-gated repo whose target moved after the branch was cut: the gate rebases the branch. */
async function gatedFloor(t, { reviewed = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-former-gated-'));
  t.after(() => rmTree(home));
  const repo = path.join(home, 'repo');
  const wt = path.join(home, 'scratch', 'ada', 'wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', GATED_TARGET);
  commitFile(repo, 'base');
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'test', 'ok.test.cjs'), "require('node:test')('ok', () => {});\n");
  commitFile(repo, 'suite');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', FORMER, wt, GATED_TARGET);
  commitFile(wt, 'fix');
  commitFile(repo, 'target-moved');
  const tip = git(repo, 'rev-parse', FORMER);
  const hive = new HiveManager(() => home);
  for (const [id, name, isGod] of [['god', 'Boss', true], ['ada', 'Ada'], [FORMER_ID, 'Bulbasaur']]) {
    await hive.ensureAgent({ id, name, provider: 'claude', cwd: home, isGod });
  }
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: path.join(home, 'scratch') });
  const suites = [];
  if (reviewed) hive.mergeReviewer = { reviewBranch: async () => ({ ok: true, blocking: [], nonBlocking: [], findings: [] }) };
  hive.campSuiteRunner = async (plan) => { suites.push(plan); return { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' }; };
  assert.equal(hive.writeTasks([{
    id: ID, title: 'Card', status: 'doing', assignee: 'ada', priorBranches: [FORMER], dependsOn: [], priority: 'medium', createdAt: '2026-12-28T10:00:00.000Z',
    project: 'PokeCamp', kind: 'code', brief: 'b', notes: '', result: '', steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }
  }]), true);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'ada', 'outbox', `done-${Date.now()}.json`), JSON.stringify({
    to: 'boss', act: 'done', subject: `${ID} done`,
    body: `Branch: ${FORMER} @ ${tip}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
  }));
  const landed = () => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${GATED_TARGET}:fix.txt`]).status === 0;
  const stopped = () => /"kind":"(auto-merge-skipped|auto-merge-held|ff-merge-refused)"/.test(logText(hive)) || /belongs to/.test(logText(hive));
  return { hive, repo, tip, suites, landed, stopped };
}

for (const reviewed of [false, true]) {
  test(`a taken-over former branch still merges after the suite gate rebased it off the cited tip (${reviewed ? 'merge review' : 'no reviewer'})`, async (t) => {
    const f = await gatedFloor(t, { reviewed });
    f.hive.routeOnce();
    await until(() => f.landed() || f.stopped());
    assert.equal(f.landed(), true, logText(f.hive).split('\n').filter((l) => /merge|held|skip/.test(l)).join('\n').slice(-3000));
    assert.ok(f.suites.length >= 1);
    assert.notEqual(git(f.repo, 'rev-parse', FORMER), f.tip, 'the gate moved the branch off the tip the done cited');
    const toBoss = logText(f.hive).split('\n').filter((l) => l.includes('"kind":"message"') && l.includes('"to":"god"')).map((l) => JSON.parse(l).subject);
    assert.deepEqual(toBoss.filter((subject) => !/auto-merged/.test(subject)), [], 'the Boss hears of the merge only');
  });
}
