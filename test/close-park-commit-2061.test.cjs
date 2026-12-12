'use strict';

// Card 2061: a card the Boss merged by hand closes without merging its branch tip again. A park commit the harness
// put on the card branch after that merge (leftover work from the next card) never rides into the target.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const git = (repo, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file, message = file) => {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', message);
};

test('a card the Boss merged by hand closes without merging a harness park commit on its branch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'park-close-'));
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

  const branch = 'bulbasaur/park-card';
  git(repo, 'checkout', '-q', '-b', branch);
  commit(repo, 'work.txt', 'card work');
  const work = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'lime/local');
  git(repo, 'merge', '-q', '--ff-only', branch); // the Boss's hand merge of the card's work
  git(repo, 'checkout', '-q', branch);
  // The harness parks leftover files from the next card onto this branch after the merge.
  commit(repo, 'stray.txt', 'Park leftover work from card park-card (2026-12-06)\n\n1 uncommitted files parked by the harness.');
  git(repo, 'checkout', '-q', 'lime/local');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  const tokens = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
  hive.writeTasks([{
    id: 'park-card', title: 'Park', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens, dependsOn: [],
    createdAt: '2026-12-06T08:00:00.000Z', branch, brief: 'Merged by hand.\n# tests 3\n# pass 3\n# fail 0',
    notes: 'awaiting boss merge', merges: [{ sha: work.slice(0, 9), repo, target: 'lime/local' }]
  }]);
  const sent = patchCard({
    hiveRoot: path.join(home, 'hive'), id: 'park-card', status: 'done', tokens,
    outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
  });
  assert.equal(sent.ok, true, sent.error);
  hive.routeOnce();
  const receipt = JSON.parse(fs.readFileSync(path.join(home, 'hive', 'agents', 'god', 'outbox', '.receipts', `${sent.patchPayload.receiptId}.json`), 'utf8'));
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  // A queued Camp suite (if the close queued one) runs on the hive's suite queue; wait for it to drain before asserting.
  await hive.campSuiteQueue;
  await new Promise((r) => setTimeout(r, 500));
  const card = hive.readLedger().find((c) => c.id === 'park-card');
  assert.equal(card.status, 'done');
  assert.notEqual(card.merge, false, 'a card that merged is not closed as dropped');
  assert.equal(git(repo, 'rev-parse', 'lime/local'), work, 'the target stays at the Boss merge: the park commit does not ride in');
  const onTarget = spawnSync('git', ['-C', repo, 'cat-file', '-e', 'lime/local:stray.txt']);
  assert.notEqual(onTarget.status, 0, 'stray.txt from the park commit is not on the target');
});
