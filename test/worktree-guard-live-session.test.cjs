'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card camp-live-session-worktree-deleted. 2026-12-24 05:13:55 CST: Charmander's start recycled the card folder
 * made for Snivy 29 s earlier, because a session still starting counted as not live. One module now removes and
 * moves worktrees; it refuses a folder of a live or starting session and logs every removal and refusal.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, cloneFolder } = loadTs('src/main/cardClone.ts');
const { liveHolder } = loadTs('src/main/hiveContext.ts');
const guard = loadTs('src/main/worktreeGuard.ts');
const { handleWorkerToolCall } = loadTs('src/main/workerTools.ts');
const { handleHelperMcpCall } = loadTs('src/main/claudeHelper.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const run = (repo) => (args) => git(repo, ...args);

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-wtguard-')));
  t.after(() => { guard.watchSessionFolders(null); rmTree(tmp); });
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const dirOf = (agent) => path.join(scratch, agent);
  const tree = (agent, card) => {
    const dir = path.join(dirOf(agent), cloneFolder(repo, card));
    fs.mkdirSync(dirOf(agent), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', agent + '/' + card, dir, 'lime/local');
    return dir;
  };
  const rows = [];
  const watch = (sessions) => guard.watchSessionFolders({
    sessions: () => sessions, starting: () => sessions.filter((s) => s.starting).map((s) => s.agentId), scratchRoots: () => [scratch], log: (row) => rows.push(row)
  });
  return { tmp, repo, scratch, dirOf, tree, rows, watch };
}

test('a start never recycles the folder of a session that is still starting', async (t) => {
  const f = fixture(t);
  const snivy = f.tree('snivy', 'ui-pause-r1');
  f.watch([{ agentId: 'snivy', starting: true, cwd: null, card: 'ui-pause-r1' }]);
  fs.mkdirSync(f.dirOf('charmander'), { recursive: true });
  const got = await ensureCardClone({
    repo: f.repo, base: 'lime/local', own: f.dirOf('charmander'), scratchRoots: [f.scratch], cardId: 'snip-1',
    dir: path.join(f.dirOf('charmander'), cloneFolder(f.repo, 'snip-1')), branch: 'charmander/snip-1',
    liveHolder: () => null // what the hive answered at 05:13:55: Snivy had no PTY yet
  });
  assert.ok('cwd' in got, got.error);
  assert.ok(fs.existsSync(snivy), 'the starting session keeps its folder');
  const refused = f.rows.find((r) => r.kind === 'worktree-refused');
  assert.equal(refused.path, snivy);
  assert.equal(refused.holder, 'snivy');
  assert.equal(refused.card, 'ui-pause-r1');
  assert.match(refused.reason, /reuse/);
});

test('a starting session is a branch holder, mid-turn', (t) => {
  const f = fixture(t);
  f.watch([{ agentId: 'snivy', starting: true, cwd: null, card: null }]);
  const hive = { isLive: () => false, ledgerTasks: () => [], agentAtRestSource: () => true };
  assert.deepEqual(liveHolder.call(hive, 'snivy'), { card: null, atRest: false, atRestKnown: false });
  assert.equal(liveHolder.call(hive, 'nobody'), null);
});

test('removal refuses a live session\'s working folder and logs both outcomes', (t) => {
  const f = fixture(t);
  const current = f.tree('snivy', 'now');
  const finished = f.tree('snivy', 'done');
  f.watch([{ agentId: 'snivy', starting: false, cwd: path.join(current), card: 'now' }]);
  const kept = guard.removeWorktreeGuarded(current, { reason: 'card closeout' }, run(f.repo));
  assert.match(kept.refused, /snivy/);
  assert.ok(fs.existsSync(current));
  const gone = guard.removeWorktreeGuarded(finished, { reason: 'card closeout', card: 'done' }, run(f.repo));
  assert.equal(gone.refused, undefined);
  assert.ok(!fs.existsSync(finished), 'a live session\'s finished card is still cleaned up');
  assert.deepEqual(f.rows.map((r) => [r.kind, r.path, r.holder, r.card, r.reason]), [
    ['worktree-refused', current, 'snivy', 'now', 'card closeout'],
    ['worktree-remove', finished, 'snivy', 'done', 'card closeout']
  ]);
});

test('a removal git throws on is still logged', (t) => {
  const f = fixture(t);
  const dir = f.tree('snivy', 'stuck');
  f.watch([]);
  assert.throws(() => guard.removeWorktreeGuarded(dir, { reason: 'card closeout' }, () => { throw new Error('locked'); }), /locked/);
  assert.deepEqual(f.rows.map((r) => [r.kind, r.path, r.ok]), [['worktree-remove', dir, false]]);
});

test('only worktreeGuard.ts spells a worktree remove or move', () => {
  const root = path.join(__dirname, '..', 'src');
  const raw = /['"]worktree['"]\s*,\s*['"](remove|move)['"]/;
  const bypass = fs.readdirSync(root, { recursive: true })
    .filter((n) => /\.ts$/.test(n) && !n.endsWith('worktreeGuard.ts'))
    .filter((n) => raw.test(fs.readFileSync(path.join(root, n), 'utf8')));
  assert.deepEqual(bypass, []);
});

const gone = (t) => path.join(fixture(t).tmp, 'removed-worktree');

test('finish_card and patch_my_card say the session folder is gone', async (t) => {
  const cwd = gone(t);
  for (const name of ['finish_card', 'patch_my_card']) {
    const res = await handleWorkerToolCall(name, { id: 'c', cardId: 'c' }, { hiveRoot: path.dirname(cwd), agentId: 'snivy', cwd });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /session folder .*removed-worktree is gone/);
  }
});

test('claude_helper says the session folder is gone', async (t) => {
  const res = await handleHelperMcpCall('claude_helper', { task: 'look' }, {
    cwd: '/', sessionFolder: gone(t), run: () => assert.fail('no helper starts'), resolvePlan: () => assert.fail('no plan is asked for')
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /session folder .*removed-worktree is gone/);
});

// The server is started in a folder that is then removed, before its first tool call, as Snivy's was.
test('the camp tool server answers a call from a session whose folder was removed', async (t) => {
  const f = fixture(t);
  const cwd = path.join(f.tmp, 'session');
  fs.mkdirSync(cwd);
  const loader = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');
  const child = spawn(process.execPath, ['-e', 'require(' + JSON.stringify(loader) + ')(' + JSON.stringify(path.join(__dirname, '..', 'src/main/campMcpServer.ts')) + ')'], {
    cwd, env: { ...process.env, HIVE_ROOT: f.tmp, AGENT_ID: 'snivy', CAMP_ROLE: 'worker' }, stdio: ['pipe', 'pipe', 'inherit']
  });
  t.after(() => child.kill());
  const lines = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const call = async (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return JSON.parse((await lines.next()).value);
  };
  await call(1, 'initialize', {});
  fs.rmSync(cwd, { recursive: true });
  const reply = await call(2, 'tools/call', { name: 'patch_my_card', arguments: { id: 'c' } });
  assert.equal(reply.id, 2, 'a reply with no id leaves the caller waiting for good');
  assert.match(reply.result.content[0].text, /session folder .* is gone/);
});
