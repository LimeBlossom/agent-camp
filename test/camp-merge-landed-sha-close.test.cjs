'use strict';

require('../test-support/fixture-identity.cjs');

// Card 1922: a card merged by cherry-pick closes without a branch. The merge tool with a cardId records the sha
// that landed on the target, and the close gate accepts a recorded merge sha reachable from the target.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { mergeBranch, patchCard } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (repo, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file) => {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
};

test('the merge tool with a cardId links the sha that landed after a cherry-pick, not only the source sha', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landed-sha-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt');
  spawnSync('git', ['clone', '-q', repo, wt]);
  git(wt, 'checkout', '-q', '-b', 'feature');
  commit(wt, 'b.txt');
  const source = git(wt, 'rev-parse', 'HEAD');
  commit(repo, 'c.txt'); // the target moves, so the merge cherry-picks

  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(outboxDir);
  const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main', cardId: 'card-x', outboxDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.mode, 'cherry-pick');
  assert.notEqual(res.newHead, source);

  const shas = fs.readdirSync(outboxDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8')))
    .map((m) => m.body && m.body.mergesAppend && m.body.mergesAppend.sha)
    .filter(Boolean);
  assert.ok(shas.includes(res.newHead), `landed sha ${res.newHead} recorded in ${JSON.stringify(shas)}`);
  assert.ok(shas.includes(source), 'the source sha stays linked for the merge-review findings');
});

test('a Camp close of a card with no branch accepts a recorded merge sha reachable from the target', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landed-close-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  commit(repo, 'landed.txt');
  const landed = git(repo, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  const tokens = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
  hive.writeTasks([{
    id: 'landed-card', title: 'Landed', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens, dependsOn: [],
    createdAt: '2026-12-05T13:00:00.000Z', brief: 'Cherry-picked by hand.\n# tests 3\n# pass 3\n# fail 0',
    notes: 'awaiting boss merge', merges: [{ sha: landed, repo, target: 'lime/local' }]
  }]);
  const sent = patchCard({
    hiveRoot: path.join(home, 'hive'), id: 'landed-card', status: 'done', tokens,
    outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
  });
  assert.equal(sent.ok, true, sent.error);
  hive.routeOnce();
  const receipt = JSON.parse(fs.readFileSync(path.join(home, 'hive', 'agents', 'god', 'outbox', '.receipts', `${sent.patchPayload.receiptId}.json`), 'utf8'));
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  const card = hive.readLedger().find((c) => c.id === 'landed-card');
  assert.equal(card.status, 'done');
  assert.notEqual(card.merge, false, 'a card that merged is not closed as dropped');
});

// Fixture for a Camp close of a card with no branch whose recorded merge link is given by the caller.
// The sha is on lime/local in the Camp repo, so only the link's repo or target can make the close skip it.
async function closeWithLinks(t, linkFor) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landed-link-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  commit(repo, 'landed.txt');
  const landed = git(repo, 'rev-parse', 'HEAD');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  const tokens = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
  hive.writeTasks([{
    id: 'landed-card', title: 'Landed', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens, dependsOn: [],
    createdAt: '2026-12-05T13:00:00.000Z', brief: 'Cherry-picked by hand.\n# tests 3\n# pass 3\n# fail 0',
    notes: 'awaiting boss merge', merges: [linkFor({ sha: landed, repo, target: 'lime/local', elsewhere })]
  }]);
  const sent = patchCard({
    hiveRoot: path.join(home, 'hive'), id: 'landed-card', status: 'done', tokens,
    outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
  });
  assert.equal(sent.ok, true, sent.error);
  const logs = [];
  const appendLog = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { logs.push(e); appendLog(e); };
  hive.routeOnce();
  const receipt = JSON.parse(fs.readFileSync(path.join(home, 'hive', 'agents', 'god', 'outbox', '.receipts', `${sent.patchPayload.receiptId}.json`), 'utf8'));
  const alreadyMerged = logs.filter((e) => e.kind === 'auto-merge-skip' && /already on/.test(String(e.reason)));
  return { card: hive.readLedger().find((c) => c.id === 'landed-card'), receipt, alreadyMerged };
}

test('a recorded merge in another repo does not make a Camp close report alreadyMerged', async (t) => {
  const { receipt, alreadyMerged } = await closeWithLinks(t, (l) => ({ sha: l.sha, repo: l.elsewhere, target: l.target }));
  assert.equal(receipt.outcome, 'refused', JSON.stringify(receipt));
  assert.match(receipt.reason, /its merge did not happen/);
  assert.deepEqual(alreadyMerged, [], 'a merge recorded for another repo is not this close\'s merge');
});

test('a recorded merge for another target does not make a Camp close report alreadyMerged', async (t) => {
  const { receipt, alreadyMerged } = await closeWithLinks(t, (l) => ({ sha: l.sha, repo: l.repo, target: 'main' }));
  assert.equal(receipt.outcome, 'refused', JSON.stringify(receipt));
  assert.match(receipt.reason, /its merge did not happen/);
  assert.deepEqual(alreadyMerged, [], 'a merge recorded for main is not this close\'s merge on lime/local');
});
