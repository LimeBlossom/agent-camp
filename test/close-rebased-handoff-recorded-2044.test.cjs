'use strict';

// Card 2044: a Boss-merged tests-first handoff. The worker's red-tests commit X is the testsReady head; the Boss
// rebases it onto the moved target by hand (X' is a patch-id twin) and records X' on the card through the merge.
// The close must read that recorded merge as the handoff merged: applied, card done, no awaits-Boss-review skip.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'camp-rebased-handoff';
const OWN = 'bulbasaur/camp-rebased-handoff';
const TESTS_LINE = '# tests 3\n# pass 2\n# fail 1';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function floorWithHandoff(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-rebased-handoff-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'bulbasaur-camp-rebased-handoff');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', OWN, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'red.test.cjs'), 'red\n');
  git(wt, 'add', 'red.test.cjs');
  git(wt, 'commit', '-qm', 'red tests');
  const head = git(wt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.setApprovedMergeDeps({ scratchRoot: root, cleanup: () => true });
  hive.writeTasks([{
    id: CARD,
    title: 'Rebased handoff',
    assignee: 'bulbasaur',
    status: 'blocked',
    project: 'PokeCamp',
    tokens: TOKENS,
    dependsOn: [],
    createdAt: '2026-12-06T04:00:00.000Z',
    brief: `Tests first on ${OWN}.\n${TESTS_LINE}`,
    notes: 'bulbasaur: done sent; awaiting boss merge',
    branch: OWN,
    testsReady: { branch: OWN, worktree: wt, head, then: 'handoff', uncovered: [], declaredAt: '2026-12-06T03:00:00.000Z' }
  }]);

  const close = () => {
    const sent = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
      tokens: TOKENS,
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(sent.ok, true, sent.error);
    hive.routeOnce();
    const receiptPath = path.join(home, 'hive', 'agents', 'god', 'outbox', '.receipts', `${sent.patchPayload.receiptId}.json`);
    return JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  };
  const cardNow = () => hive.readLedger().find((c) => c.id === CARD);
  const rows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  return { repo, head, hive, close, cardNow, rows };
}

test('a Boss-rebased tests-first handoff merged with its landed sha recorded closes done, with no awaiting-review skip', async (t) => {
  const f = await floorWithHandoff(t);
  // The target moves, the Boss rebases the handoff onto it by hand, and the landed commit is recorded on the card.
  fs.writeFileSync(path.join(f.repo, 'moved.txt'), 'moved\n');
  git(f.repo, 'add', 'moved.txt');
  git(f.repo, 'commit', '-qm', 'moved');
  git(f.repo, 'cherry-pick', f.head);
  const landed = git(f.repo, 'rev-parse', 'HEAD');
  const card = f.cardNow();
  f.hive.writeTasks(f.hive.readLedger().map((c) => c.id === CARD ? { ...card, merges: [{ sha: landed, repo: f.repo, target: 'lime/local' }] } : c));

  const res = f.close();
  await f.hive.campSuiteQueue;

  assert.equal(res.outcome, 'applied', JSON.stringify(res));
  assert.equal(f.cardNow().status, 'done', 'the card closes done on its recorded merge');
  const skips = f.rows('auto-merge-skip').filter((r) => /awaits Boss review/.test(r.reason ?? ''));
  assert.deepEqual(skips, [], JSON.stringify(skips));
});
