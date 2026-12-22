'use strict';

// An auto-merge costs the worker no turn (log only, no mail), and a worktree kept at merge
// time because its card was still open is cleaned up when the Boss closes that card.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const CARD = 'camp-closeout-at-close';
const BRANCH = `bulbasaur/${CARD}`;

function git(repo, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args],
    { encoding: 'utf8' }
  ).trim();
}

async function floor(t, extraTasks = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-closeout-at-close-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const scratch = path.join(root, 'scratch');
  const wt = path.join(scratch, 'bulbasaur', 'MD-bulbasaur');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(wt), { recursive: true });

  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');

  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'fix: the thing');
  const tip = git(wt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => true });
  hive.writeTasks([{
    id: CARD,
    title: 'Closeout at close',
    assignee: 'bulbasaur',
    status: 'blocked',
    project: 'PokeCamp', tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, 
    dependsOn: [],
    branch: BRANCH,
    steps: [{ title: 'work', kind: 'code' }],
    createdAt: '2026-11-30T01:00:00.000Z',
    brief: `Branch ${BRANCH} @ ${tip} (worktree ${wt}).`,
    notes: 'bulbasaur: done sent; awaiting boss merge'
  }, ...extraTasks(wt)]);

  const workerDone = async () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'bulbasaur', 'outbox', 'done.json'), JSON.stringify({
      to: 'boss', act: 'done', subject: `${CARD} done`,
      body: `Branch ${BRANCH} (worktree ${wt})\n# tests 3\n# pass 3\n# fail 0`
    }));
    await hive.routeSettled();
    await hive.campSuiteQueue;
    await hive.routeSettled();
    return hive.campSuiteQueue;
  };
  const close = async () => {
    const res = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
      tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(res.ok, true, res.error);
    await hive.routeSettled();
  };
  const rows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  const workerHarnessMail = () => hive.inbox('bulbasaur').filter((m) => m.from === 'harness');

  return { repo, wt, tip, hive, workerDone, close, rows, workerHarnessMail };
}

const none = () => [];

test('an auto-merge on a worker done mails the worker nothing; the closeout is logged', async (t) => {
  const f = await floor(t, none);

  await f.workerDone();

  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.tip, 'merged');
  assert.deepEqual(f.workerHarnessMail().map((m) => m.subject), []);
  const closeout = f.rows('auto-merge-closeout');
  assert.equal(closeout.length, 1, JSON.stringify(closeout));
  assert.equal(closeout[0].removed, false, 'its own open card still names the tree');
  assert.ok(fs.existsSync(f.wt));
});

test('closing a card whose branch is already integrated removes the kept worktree', async (t) => {
  const f = await floor(t, none);
  await f.workerDone();
  assert.ok(fs.existsSync(f.wt), 'kept while the card was open');

  await f.close();

  assert.equal(f.rows('auto-merge-skip').length, 1);
  const closeout = f.rows('auto-merge-closeout');
  assert.equal(closeout.length, 2, JSON.stringify(closeout));
  assert.equal(closeout[1].removed, true, closeout[1].reason);
  assert.equal(fs.existsSync(f.wt), false);
  assert.equal(spawnSync('git', ['-C', f.repo, 'rev-parse', '--verify', '-q', `refs/heads/${BRANCH}`]).status, 1, 'merged branch deleted at close');
  assert.ok(f.rows('branch-deleted').some((r) => r.branch === BRANCH && r.sha === f.tip));
  assert.deepEqual(f.workerHarnessMail().map((m) => m.subject), []);
});

test('a branch merged by hand before the close is cleaned up at the close', async (t) => {
  const f = await floor(t, none);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);

  await f.close();

  const closeout = f.rows('auto-merge-closeout');
  assert.equal(closeout.length, 1, JSON.stringify(closeout));
  assert.equal(closeout[0].removed, true, closeout[0].reason);
  assert.equal(fs.existsSync(f.wt), false);
});

test('closing keeps a worktree with uncommitted work', async (t) => {
  const f = await floor(t, none);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);
  fs.writeFileSync(path.join(f.wt, 'wip.txt'), 'wip\n');

  await f.close();

  const closeout = f.rows('auto-merge-closeout');
  assert.equal(closeout.length, 1, JSON.stringify(closeout));
  assert.equal(closeout[0].removed, false);
  assert.match(closeout[0].reason, /uncommitted or untracked/);
  assert.ok(fs.existsSync(path.join(f.wt, 'wip.txt')));
});

test('closing keeps a worktree another open card references', async (t) => {
  const f = await floor(t, (wt) => [{
    id: 'camp-other-open', title: 'Other', assignee: 'bulbasaur', status: 'todo', project: 'PokeCamp',
    dependsOn: [], createdAt: '2026-11-30T01:00:00.000Z', brief: `Work in ${wt}.`
  }]);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);

  await f.close();

  const closeout = f.rows('auto-merge-closeout');
  assert.equal(closeout.length, 1, JSON.stringify(closeout));
  assert.equal(closeout[0].removed, false);
  assert.match(closeout[0].reason, /camp-other-open/);
  assert.ok(fs.existsSync(f.wt));
});
