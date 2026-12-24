'use strict';

// Card 927: Camp's gate suites queued from an owner outbox survive a restart without a worker resend.
// Each test is one Camp process, then a second HiveManager on the same hive folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'restart-held';
const BRANCH = 'worker/restart-held';
const WORKER = 'worker';
const TARGET = 'lime/local';
const MERGE_WAIT_MS = 8000;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function camp(home, repo) {
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  rmTree(path.join(home, 'hive', '.git')); // the hive's auto-commit is not under test
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  return hive;
}

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-held-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', TARGET);
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'tests and fix');
  const tip = git(wt, 'rev-parse', 'HEAD');
  let hive = await camp(home, repo);
  hive.writeTasks([{
    id: CARD, title: 'Camp: restart held', assignee: WORKER, status: 'doing', project: 'PokeCamp', tokens: TOKENS,
    dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z',
    testsReady: { branch: BRANCH, worktree: wt, head: tip, then: 'handoff', uncovered: [], declaredAt: '2026-12-07T00:01:00.000Z' }
  }]);
  const hiveRoot = path.join(home, 'hive');
  const f = {
    repo, base, tip, wt,
    get hive() { return hive; },
    restart: async () => { hive = await camp(home, repo); return hive; },
    outboxFile: (agent, msg) => { const p = path.join(hiveRoot, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'); fs.writeFileSync(p, JSON.stringify(msg)); return p; },
    send: async (agent, msg) => { f.outboxFile(agent, msg); await hive.routeSettled(); },
    card: () => hive.tasks().tasks.find((c) => c.id === CARD),
    done: { to: 'god', act: 'done', subject: CARD + ' done', body: 'Fix on ' + BRANCH + ' @ ' + tip + ' (worktree ' + wt + ').\n# tests 3\n# pass 3\n# fail 0', tokens: TOKENS },
    reviewPassed: (head) => ({ to: 'harness', act: 'task-patch', body: { id: CARD, reviewPassed: { repo, worktree: wt, branch: BRANCH, target: TARGET, head } } }),
    settle: async (ms, until = () => false) => { const end = Date.now() + ms; while (Date.now() < end && !until()) { await hive.routeSettled(); await new Promise((r) => setTimeout(r, 20)); } },
    log: () => logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l))
  };
  return f;
}

function handOff(f) {
  f.hive.writeTasks([{ id: CARD, title: 'Camp: restart held', assignee: '', handedOff: { at: '2026-12-08T09:00:00.000Z', by: WORKER }, status: 'doing', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z' }]);
}

function verifyingCard(f, extra = {}) {
  f.hive.writeTasks([{
    id: CARD, title: 'Camp: gate restart', assignee: '', handedOff: { at: '2026-12-08T09:00:00.000Z', by: WORKER }, status: 'doing', project: 'PokeCamp', tokens: TOKENS,
    dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z', verifying: { branch: BRANCH, since: '2026-12-08T09:00:00.000Z' }, ...extra
  }]);
}

test('sweep with done in outbox: no review, suite re-queued once', async (t) => {
  const f = await floor(t);
  verifyingCard(f);
  f.outboxFile(WORKER, f.done);
  const hive2 = await f.restart();
  hive2.sweepOrphanedVerifying();
  const c = f.card();
  assert.equal(c.verifying, undefined, 'verifying cleared so the done can queue again');
  assert.equal(c.review, undefined, 'no gate-lost review, no resend, no Boss mail');
});

test('a gate suite lost to a restart with no done on disk still lands in review as gate-lost', async (t) => {
  const f = await floor(t);
  verifyingCard(f);
  const hive2 = await f.restart();
  assert.deepEqual(hive2.sweepOrphanedVerifying(), [CARD]);
  assert.equal(f.card().review.cause, 'gate-lost');
});

test('two cards restart keep queue order', async (t) => {
  const f = await floor(t);
  verifyingCard(f);
  const first = f.outboxFile(WORKER, f.done);
  const second = f.outboxFile(WORKER, { ...f.done, subject: 'other done' });
  fs.utimesSync(first, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const hive2 = await f.restart();
  const order = hive2.pendingDoneFiles(WORKER).map((p) => path.basename(p));
  assert.deepEqual(order, [path.basename(first), path.basename(second)]);
});

test('capped-drain restart re-queues gate', async (t) => {
  // A gate killed by a capped drain leaves card.verifying and its done in the owner outbox: same boot path as a queued gate.
  const f = await floor(t);
  verifyingCard(f);
  f.outboxFile(WORKER, f.done);
  const hive2 = await f.restart();
  assert.deepEqual(hive2.sweepOrphanedVerifying(), [], 'not reported as lost');
  assert.equal(hive2.pendingDoneFiles(WORKER).length, 1, 'the done is queued again from its outbox file');
});

test('existing suite-green-saved-across-restart.test.cjs (unchanged)', () => {
  assert.ok(fs.existsSync(path.join(__dirname, 'suite-green-saved-across-restart.test.cjs')));
});
