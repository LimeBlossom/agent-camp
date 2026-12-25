'use strict';

// Card 2506: the jailed Boss has no github.com route and no GH_TOKEN. Its pushes go through Camp main:
// the push_branch tool queues a push-branch outbox message, and main (bossPush.ts) checks the repo is a
// Boss push repo, the branch name is plain, and every push URL belongs to an approved GitHub owner
// before it pushes with its own credentials. Never forced.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { BOSS_PUSH_ACT, validateBossPush, runBossPush } = loadTs('src/main/bossPush.ts');
const { mergeBranch, handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const OWNER = 'acme-studio';
const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });

function fixture(t, remoteUrl, { pushUrl } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boss-push-broker-')));
  t.after(() => rmTree(base));
  const repo = path.join(base, 'game');
  git('init', '-q', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('-C', repo, 'add', 'a.txt');
  git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one');
  git('-C', repo, 'remote', 'add', 'origin', remoteUrl);
  if (pushUrl) git('-C', repo, 'remote', 'set-url', '--push', 'origin', pushUrl);
  git('-C', repo, 'config', 'branch.main.remote', 'origin');
  git('-C', repo, 'config', 'branch.main.merge', 'refs/heads/main');
  return { base, repo };
}

const pushStub = () => { const calls = []; return { calls, push: (repo, branch) => { calls.push([repo, branch]); return { push: 'pushed' }; } }; };

test('a push to a repo whose owner is not approved is refused and nothing is pushed', (t) => {
  const f = fixture(t, 'https://github.com/someone-else/game.git');
  const s = pushStub();
  const r = runBossPush({ repo: f.repo, branch: 'main' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push });
  assert.equal(r.ok, false);
  assert.match(r.error, /owner/i);
  assert.deepEqual(s.calls, []);
});

test('a push to an approved owner works, owner case-insensitive, over https and ssh forms', (t) => {
  for (const url of ['https://github.com/ACME-Studio/game.git', 'git@github.com:acme-studio/game.git', 'ssh://git@github.com/acme-studio/game.git']) {
    const f = fixture(t, url);
    const s = pushStub();
    const r = runBossPush({ repo: f.repo, branch: 'main' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push });
    assert.equal(r.ok, true, url + ' ' + r.error);
    assert.equal(r.push, 'pushed');
    assert.deepEqual(s.calls, [[f.repo, 'main']]);
  }
});

test('every push URL must be approved: a foreign pushurl behind an approved url is refused', (t) => {
  const f = fixture(t, 'https://github.com/' + OWNER + '/game.git', { pushUrl: 'https://github.com/attacker/loot.git' });
  const s = pushStub();
  const r = runBossPush({ repo: f.repo, branch: 'main' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push });
  assert.equal(r.ok, false);
  assert.deepEqual(s.calls, []);
});

test('a non-github remote and a repo outside the Boss push scope are refused', (t) => {
  const local = fixture(t, path.join(os.tmpdir(), 'not-github.git'));
  const s = pushStub();
  assert.equal(runBossPush({ repo: local.repo, branch: 'main' }, { repos: [local.repo], owners: [OWNER] }, { push: s.push }).ok, false, 'non-github remote');
  const gh = fixture(t, 'https://github.com/' + OWNER + '/game.git');
  const r = runBossPush({ repo: gh.repo, branch: 'main' }, { repos: ['/somewhere/else'], owners: [OWNER] }, { push: s.push });
  assert.equal(r.ok, false);
  assert.match(r.error, /scope|push repo/i);
  assert.deepEqual(s.calls, []);
});

test('a branch name that could smuggle a refspec, option or force is refused', (t) => {
  const f = fixture(t, 'https://github.com/' + OWNER + '/game.git');
  const s = pushStub();
  for (const branch of ['-f', '--force', '+main', 'main:other', 'refs/heads/main:refs/heads/x', '', 'a b', '../x']) {
    const r = runBossPush({ repo: f.repo, branch }, { repos: [f.repo], owners: [OWNER] }, { push: s.push });
    assert.equal(r.ok, false, JSON.stringify(branch));
  }
  assert.deepEqual(s.calls, []);
});

test('validateBossPush: only the Boss, with a repo and a branch', () => {
  assert.equal(BOSS_PUSH_ACT, 'push-branch');
  assert.equal(validateBossPush('god', 'god', { repo: '/r', branch: 'main' }).ok, true);
  assert.equal(validateBossPush('pika-1', 'god', { repo: '/r', branch: 'main' }).ok, false);
  assert.equal(validateBossPush('god', 'god', { repo: '/r' }).ok, false);
  assert.equal(validateBossPush('god', 'god', null).ok, false);
});

test('push_branch queues a push-branch message for Camp main with a receipt; it pushes nothing itself', (t) => {
  assert.ok(CAMP_MCP_TOOLS.some((x) => x.name === 'push_branch'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-push-tool-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: 'god', agents: {} }));
  const outboxDir = path.join(root, 'agents', 'god', 'outbox');
  const res = handleCampMcpCall('push_branch', { repo: '/r', branch: 'main' }, { hiveRoot: root, agentId: 'god', outboxDir });
  assert.notEqual(res.isError, true, JSON.stringify(res));
  const files = fs.readdirSync(outboxDir);
  assert.equal(files.length, 1);
  const msg = JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8'));
  assert.equal(msg.to, 'harness');
  assert.equal(msg.act, 'push-branch');
  assert.ok(msg.receiptId);
  assert.deepEqual(msg.body, { repo: '/r', branch: 'main' });
});

// Both spellings the merge tool accepts: Camp main and the merge listener compare the bare branch name.
for (const target of ['main', 'refs/heads/main']) test(`the merge tool inside the jail queues the push for Camp main instead of pushing (never forced, never from the jail), target ${target}`, (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boss-merge-broker-')));
  t.after(() => rmTree(base));
  const commit = (dir, file) => {
    fs.writeFileSync(path.join(dir, file), file);
    git('-C', dir, 'add', file);
    git('-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', file);
  };
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'repo');
  const wt = path.join(base, 'wt');
  git('init', '--bare', '-b', 'main', remote);
  git('clone', remote, repo);
  git('-C', repo, 'checkout', '-b', 'main');
  commit(repo, 'a.txt');
  git('-C', repo, 'push', '-u', 'origin', 'main');
  git('clone', repo, wt);
  git('-C', wt, 'checkout', '-b', 'feature');
  commit(wt, 'b.txt');
  const outboxDir = path.join(base, 'outbox');
  const before = git('-C', remote, 'rev-parse', 'main').stdout.trim();
  const r = mergeBranch({ repo, worktree: wt, branch: 'feature', target, outboxDir, brokerPush: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.push, 'queued');
  assert.equal(git('-C', remote, 'rev-parse', 'main').stdout.trim(), before, 'the jail did not push');
  const msgs = fs.readdirSync(outboxDir).map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8')));
  const q = msgs.find((m) => m.act === 'push-branch');
  assert.ok(q, JSON.stringify(msgs));
  assert.deepEqual(q.body, { repo, branch: 'main', merged: r.newHead }, 'the landed head reaches Camp main for the merge listener');
});


// Leftover of card 2506: a refused or failed push tied to a card also reaches Lime's ASK ME.
test('validateBossPush keeps an optional card id; the merge tool queues it with the push', () => {
  assert.deepEqual(validateBossPush('god', 'god', { repo: '/r', branch: 'main', card: ' task-1 ' }).request, { repo: '/r', branch: 'main', card: 'task-1' });
  assert.deepEqual(validateBossPush('god', 'god', { repo: '/r', branch: 'main' }).request, { repo: '/r', branch: 'main' });
});

test('a refused push on a card files an ASK ME as well as the inform; without a card only the inform', async (t) => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-push-ask-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushCommits(); rmTree(home); });
  await hive.ensureAgent({ id: 'chief', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const asks = [];
  hive.landDeps = () => ({ ask: (q, c) => asks.push([q, c]), log: () => {} });
  hive.setBossPushHook(() => ({ ok: false, error: 'Refused: the owner is not approved.' }));
  const outbox = path.join(home, 'hive', 'agents', 'chief', 'outbox');
  const send = (name, body) => fs.writeFileSync(path.join(outbox, name + '.json'), JSON.stringify({ to: 'harness', act: BOSS_PUSH_ACT, body }));
  send('a', { repo: '/r', branch: 'main', card: 'task-9' });
  hive.routeOnce();
  assert.equal(asks.length, 1);
  assert.equal(asks[0][1], 'task-9');
  assert.match(asks[0][0], /not approved/);
  send('b', { repo: '/r', branch: 'main' });
  hive.routeOnce();
  assert.equal(asks.length, 1, 'no card, no ASK ME');});

test('a linked worktree of an in-scope repo is pushed as its main repo', (t) => {
  const f = fixture(t, 'https://github.com/' + OWNER + '/game.git');
  const wt = path.join(f.base, 'game-wt');
  git('-C', f.repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
  const s = pushStub();
  const r = runBossPush({ repo: wt, branch: 'main' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push });
  assert.equal(r.ok, true);
  assert.deepEqual(s.calls, [[f.repo, 'main']]);
});

test('a scope entry that is a linked worktree or a repo subfolder still admits its repo', (t) => {
  const f = fixture(t, 'https://github.com/' + OWNER + '/game.git');
  const wt = path.join(f.base, 'game-wt');
  git('-C', f.repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
  const s = pushStub();
  assert.equal(runBossPush({ repo: wt, branch: 'main' }, { repos: [wt], owners: [OWNER] }, { push: s.push }).ok, true);
  assert.equal(runBossPush({ repo: f.repo, branch: 'main' }, { repos: [wt], owners: [OWNER] }, { push: s.push }).ok, true);
  const sub = path.join(f.repo, 'sub');
  require('node:fs').mkdirSync(sub);
  assert.equal(runBossPush({ repo: f.repo, branch: 'main' }, { repos: [sub], owners: [OWNER] }, { push: s.push }).ok, true);
});

test('a new branch with no upstream is pushed to the only remote, never reported as a no-op success', (t) => {
  const f = fixture(t, 'https://github.com/' + OWNER + '/game.git');
  git('-C', f.repo, 'branch', 'feat');
  const s = pushStub();
  const r = runBossPush({ repo: f.repo, branch: 'feat' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push });
  assert.equal(r.ok, true);
  assert.equal(r.push, 'pushed');
  assert.deepEqual(s.calls, [[f.repo, 'feat']]);
  assert.equal(git('-C', f.repo, 'config', 'branch.feat.remote').stdout.trim(), 'origin');
});

test('a no-upstream branch with several remotes or no such branch comes back ok:false', (t) => {
  const f = fixture(t, 'https://github.com/' + OWNER + '/game.git');
  git('-C', f.repo, 'branch', 'feat');
  const s = pushStub();
  assert.equal(runBossPush({ repo: f.repo, branch: 'nope' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push }).ok, false);
  git('-C', f.repo, 'remote', 'add', 'other', 'https://github.com/' + OWNER + '/x.git');
  assert.equal(runBossPush({ repo: f.repo, branch: 'feat' }, { repos: [f.repo], owners: [OWNER] }, { push: s.push }).ok, false);
  assert.deepEqual(s.calls, []);
});
