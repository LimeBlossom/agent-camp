'use strict';

// Card 5582 floor: a card holding worker A's accept, worker B's done on a branch already on the target.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { logText } = require('./hive-log.cjs');

const { HiveManager, REVIEW_LOOP_LIMIT } = loadTs('src/main/hive.ts');

const CARD = 'loop5582';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'accepted-integrated-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  // Worker A's branch landed on the target; worker B's branch sits at the same commit.
  git(repo, 'checkout', '-q', '-b', `tepig/${CARD}`);
  fs.writeFileSync(path.join(repo, 'fix.txt'), 'fix\n');
  git(repo, 'add', 'fix.txt');
  git(repo, 'commit', '-qm', 'fix: the thing');
  const tip = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'lime/local');
  git(repo, 'merge', '-q', '--ff-only', `tepig/${CARD}`);
  git(repo, 'branch', `bulbasaur/${CARD}`, tip);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
  await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'tepig', name: 'Tepig', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Accepted', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-12T10:00:00.000Z', steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }], stepsDone: [{ step: 1, summary: 'tests', at: '2026-12-12T10:30:00.000Z' }], branch: `tepig/${CARD}`,
    reviewPassed: { repo, worktree: '', branch: `tepig/${CARD}`, target: 'lime/local', head: tip }
  }]);
  const opened = [];
  hive.openReviewCard = (...args) => { opened.push(args[0]); return undefined; };
  const done = () => {
    const msg = hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${tip}.` }, 'bulbasaur');
    return hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false);
  };
  // A routed done: the way the loop re-entered, one worker outbox file per cycle.
  let routedDones = 0;
  const route = async () => {
    const outbox = path.join(hive.root(), 'agents', 'bulbasaur', 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    const file = path.join(outbox, `done-${routedDones++}.json`);
    fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${tip}.` }));
    // The router waits out a file still being written; back-date it past that window.
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file, old, old);
    // routeSettled passes again as each child git read or merge eval settles, until none is in flight: no clock polling.
    await hive.routeSettled();
    assert.equal(fs.existsSync(file), false, 'the done file is consumed once the router settles');
    await hive.campSuiteQueue;
  };
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, home, repo, tip, done, route, card, opened };
}

function addCommit(repo, branch, name) {
  git(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, name), name + '\n');
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', name);
  const h = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'lime/local');
  return h;
}

function floorOpen(f) {
  delete f.hive.openReviewCard;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch: undefined, reviewPassed: undefined }]);
  const mails = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
  return mails;
}

const loopMails = (mails) => mails.filter((m) => /loop/i.test(String(m.subject)));
const reviewCount = (f) => f.hive.readLedger().filter((c) => c.kind === 'review').length;
function closeReviews(f) {
  for (const rc of f.hive.readLedger().filter((c) => c.kind === 'review' && c.status !== 'done')) f.hive.patchTask(rc.id, { status: 'done' });
}

function seedReviews(f, n, createdAt) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({ id: 'rv-old-' + i, title: 'review', kind: 'review', status: 'done', assignee: 'sprig', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt, reviewOf: { card: CARD, head: f.tip } });
  }
  f.hive.writeTasks([...f.hive.tasks().tasks.map((x) => (x.id === CARD ? { ...x, status: 'doing', branch: undefined, reviewPassed: undefined } : x)), ...rows]);
}

const OP_ROW = 'accept-close-skipped-git-error';
function skipRows(f) {
  f.hive.flushWritesSync();
  return logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === OP_ROW);
}

module.exports = { CARD, TOKENS, git, floor, seedReviews, addCommit, floorOpen, loopMails, reviewCount, closeReviews, HiveManager, REVIEW_LOOP_LIMIT, OP_ROW, skipRows };
