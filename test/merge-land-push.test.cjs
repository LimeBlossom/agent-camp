'use strict';

// Card 2232: every merge route lands its target and pushes it through one helper (src/main/mergeLandPush.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { landAndPush, LAND_ROUTES } = loadTs('src/main/mergeLandPush.ts');

const TARGET = 'master';
const ROOT = path.join(__dirname, '..');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** A repo on TARGET with one base commit; optionally pushed to a bare origin and tracking it. */
function fixture(t, { upstream }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-land-push-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'main');
  const bare = path.join(root, 'origin.git');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', TARGET);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  if (upstream) {
    spawnSync('git', ['init', '-q', '--bare', '-b', TARGET, bare]);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', '-u', 'origin', TARGET);
  }
  return { root, repo, bare };
}

/** A worker branch one commit ahead of TARGET, fast-forwarded into TARGET the way the merge routes do. */
function landFastForward(repo) {
  git(repo, 'checkout', '-q', '-b', 'worker/feature-1');
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
  git(repo, 'add', 'feature.txt');
  git(repo, 'commit', '-qm', 'feature');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', TARGET);
  git(repo, 'merge', '--ff-only', '-q', 'worker/feature-1');
  return head;
}

function deps() {
  const asks = [];
  const logs = [];
  return { asks, logs, ask: (q) => asks.push(q), log: (e) => logs.push(e) };
}

test('a fast-forwarded target with an upstream is pushed, state pushed, nothing asked', (t) => {
  const { repo, bare } = fixture(t, { upstream: true });
  const head = landFastForward(repo);
  const d = deps();
  const out = landAndPush({ route: 'auto-merge', repo, target: TARGET, head, cardId: 'task-1' }, d);
  assert.equal(out.state, 'pushed');
  assert.equal(git(bare, 'rev-parse', TARGET), head, 'the bare remote now holds the merged head');
  assert.deepEqual(d.asks, []);
  assert.equal(d.logs.length, 1);
  assert.equal(d.logs[0].route, 'auto-merge');
  assert.equal(d.logs[0].state, 'pushed');
});

test('a failed push keeps the local merge (never rewound, never forced) and files one ASK ME with the push error', (t) => {
  const { repo } = fixture(t, { upstream: true });
  const head = landFastForward(repo);
  // Break the upstream so the push fails without any network: the remote path no longer exists.
  git(repo, 'remote', 'set-url', 'origin', path.join(repo, 'no-such-remote.git'));
  const d = deps();
  const out = landAndPush({ route: 'merge-tool', repo, target: TARGET, head, cardId: 'task-2' }, d);
  assert.equal(out.state, 'push-failed');
  assert.ok(out.pushError && out.pushError.length > 0, 'the push error text is returned');
  assert.equal(git(repo, 'rev-parse', TARGET), head, 'the target still holds the merged head');
  assert.equal(d.asks.length, 1, 'exactly one ASK ME is filed');
  assert.ok(d.asks[0].includes(out.pushError), 'the ASK ME carries the pushError text');
  assert.ok(d.asks[0].includes(TARGET), 'the ASK ME names the target');
  assert.equal(d.logs[0].state, 'push-failed');
  assert.equal(d.logs[0].route, 'merge-tool');
});

test('a target with no upstream is local only: no push, no ASK ME, not a failure', (t) => {
  const { repo } = fixture(t, { upstream: false });
  const head = landFastForward(repo);
  const d = deps();
  const out = landAndPush({ route: 'review-passed', repo, target: TARGET, head, cardId: 'task-3' }, d);
  assert.equal(out.state, 'no-upstream');
  assert.deepEqual(d.asks, []);
  assert.equal(d.logs[0].state, 'no-upstream');
});

test('every merge route is accepted, and each logs the route it came from', (t) => {
  const expected = ['auto-merge', 'close', 'small-batch', 'approved-merge', 'review-passed', 'held-done', 'merge-tool'];
  assert.deepEqual([...LAND_ROUTES].sort(), [...expected].sort());
  const { repo } = fixture(t, { upstream: false });
  const head = landFastForward(repo);
  for (const route of expected) {
    const d = deps();
    landAndPush({ route, repo, target: TARGET, head }, d);
    assert.equal(d.logs[0].route, route);
  }
});

test('an unknown route is refused without touching the repo', (t) => {
  const { repo } = fixture(t, { upstream: true });
  const head = landFastForward(repo);
  const before = git(repo, 'rev-parse', TARGET);
  const d = deps();
  assert.throws(() => landAndPush({ route: 'nightly-cron', repo, target: TARGET, head }, d), /route/);
  assert.equal(git(repo, 'rev-parse', TARGET), before);
  assert.deepEqual(d.logs, []);
});

test('every route that merges calls the helper: no "Nothing pushed." note survives in the merge paths', () => {
  const hive = fs.readFileSync(path.join(ROOT, 'src/main/hive.ts'), 'utf8');
  const ff = fs.readFileSync(path.join(ROOT, 'src/main/harnessFfMerge.ts'), 'utf8');
  assert.equal(hive.includes('Nothing pushed.'), false, 'hive.ts still says Nothing pushed.');
  assert.ok(/landAndPush\(/.test(hive), 'hive.ts calls landAndPush');
  assert.ok(/landAndPush\(/.test(ff), 'harnessFfMerge.ts calls landAndPush');
});

test('the worker guard says Camp pushes the target, not the Boss', () => {
  const guard = fs.readFileSync(path.join(ROOT, 'src/main/agentGuard.ts'), 'utf8');
  assert.equal(guard.includes('the Boss pushes after review'), false);
  assert.ok(guard.includes('Camp pushes the target after the merge'));
});
