'use strict';

// Card 2762: the send-back head comes from the card's own branch, never from whatever branch the worker's
// worktree has checked out at that moment (a worker reuses one worktree across cards).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'wt-own-branch';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/wt-own-branch';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const commit = (dir, rel, msg) => { put(dir, rel, msg); git(dir, 'add', '.'); git(dir, 'commit', '-qm', msg); return git(dir, 'rev-parse', 'HEAD'); };

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-own-branch-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'bulbasaur-wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main', repo);
  commit(repo, 'a.txt', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  const head = commit(wt, 'src/b.ts', 'work');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Own branch', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-06T04:00:00.000Z', branch: BRANCH,
    testsReady: { branch: BRANCH, worktree: wt, head, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-06T03:00:00.000Z' }
  }]);
  const outbox = (who) => { const d = path.join(home, 'hive', 'agents', who, 'outbox'); fs.mkdirSync(d, { recursive: true }); return d; };
  const sendBack = async () => {
    fs.writeFileSync(path.join(outbox('god'), 'rework.json'), JSON.stringify({ to: WORKER, act: 'request', subject: 'fix', body: 'details', rework: CARD, escalate: false }));
    await hive.routeSettled();
  };
  const sendDone = async (name) => {
    fs.writeFileSync(path.join(outbox(WORKER), name), JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: 'ready for merge.', cardId: CARD }));
    await hive.routeSettled();
  };
  const card = () => hive.readLedger().find((c) => c.id === CARD);
  const refusals = () => hive.logTail(500).filter((r) => r.kind === 'done-refused-sent-back' && r.id === CARD);
  // The worker moves its one worktree to another card's branch, which has a commit of its own.
  const moveToOtherCard = (withCommit = true) => {
    git(wt, 'checkout', '-q', '-b', 'bulbasaur/other-card', 'main');
    if (!withCommit) return git(wt, 'rev-parse', 'HEAD');
    return commit(wt, 'src/other.ts', 'other card work');
  };
  return { hive, wt, head, sendBack, sendDone, card, refusals, moveToOtherCard };
}

test('a rework while the worker sits on another card branch stamps the card own head', async (t) => {
  const f = await floor(t);
  const other = f.moveToOtherCard();
  await f.sendBack();
  assert.notEqual(f.card().sentBackHead?.head, other, 'stamped with the other card branch head');
  assert.equal(f.card().sentBackHead?.head, f.head, JSON.stringify(f.hive.logTail(10)));
});

test('a done with new commits on the card branch is not refused because the worktree sits on another branch', async (t) => {
  const f = await floor(t);
  await f.sendBack();
  git(f.wt, 'checkout', '-q', BRANCH);
  commit(f.wt, 'src/fix.ts', 'the fixes');
  f.moveToOtherCard(false); // sits at main, an ancestor of the sent-back head
  await f.sendDone('done-fixed.json');
  assert.deepEqual(f.refusals(), [], 'refused on the head of the branch the worktree sits on');
});
