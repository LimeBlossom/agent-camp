'use strict';

// A merged worktree whose ignored files are byte-identical to the main checkout's is removed whatever the file
// dates say. The hive compares them in the background, remembers the answers, and checks again right before the delete.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const { cleanupMergedWorktree } = loadTs('src/main/approvedMerge.ts');
const { MainCopyMemory } = loadTs('src/main/mainCopies.ts');
const { auditWorktree, realLeftoverDeps } = loadTs('src/main/leftovers.ts');
const { CLEANUP_RETRY_EVERY_MS } = loadTs('src/main/cleanupRetry.ts');
const { readPendingCleanups } = loadTs('src/main/cleanupRetry.ts');

const ART = 'Paid/pack/effect.asset';
const OTHER = 'Paid/pack/other.asset';
const MAIN_DATE = 1_700_000_000;
const WORKTREE_DATE = 1_600_000_000;

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function put(dir, rel, body, date) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.utimesSync(p, date, date);
}

/** A merged worktree holding main's ignored art under older dates. */
function fixture(t) {
  const root = makeTempDir(t, 'camp-main-copies-');
  const repo = path.join(root, 'repo');
  const scratchRoot = path.join(root, 'scratch');
  const wt = path.join(scratchRoot, 'w1', 'tree');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'Paid/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'w1/feature', wt);
  for (const rel of [ART, OTHER]) {
    put(repo, rel, `bytes of ${rel}`, MAIN_DATE);
    put(wt, rel, `bytes of ${rel}`, WORKTREE_DATE);
  }
  const head = git(wt, 'rev-parse', 'HEAD');
  const merge = { repo, worktree: wt, branch: 'w1/feature', target: 'lime/local', head, workerId: 'w1' };
  return { root, repo, wt, scratchRoot, merge, opts: { ...merge, scratchRoot } };
}

/** A memory that records which worktree files it read. */
function recording() {
  const reads = [];
  const memory = new MainCopyMemory(async (x, y) => {
    reads.push(path.basename(x));
    return fs.readFileSync(x).equals(fs.readFileSync(y));
  });
  return { memory, reads };
}

test('a worktree whose identical ignored files carry other dates is removed, and main keeps its copies', (t) => {
  const f = fixture(t);
  const r = cleanupMergedWorktree(f.opts);
  assert.equal(r.removed, true, r.reason);
  assert.equal(fs.existsSync(f.wt), false);
  assert.equal(fs.readFileSync(path.join(f.repo, ART), 'utf8'), `bytes of ${ART}`);
});

test('with a memory the first closeout only starts the comparison, and a later one removes the tree', async (t) => {
  const f = fixture(t);
  const o = { ...f.opts, mainCopies: new MainCopyMemory() };
  const first = cleanupMergedWorktree(o);
  assert.equal(first.removed, false);
  assert.equal(first.comparing, true, first.reason);
  assert.ok(fs.existsSync(f.wt));
  await o.mainCopies.settled();
  const second = cleanupMergedWorktree(o);
  assert.equal(second.removed, true, second.reason);
});

test('a same-size file with other bytes holds the tree and is named, and an unchanged tree is not read again', async (t) => {
  const f = fixture(t);
  put(f.wt, ART, `BYTES of ${ART}`, WORKTREE_DATE);
  const { memory, reads } = recording();
  const o = { ...f.opts, mainCopies: memory };
  assert.equal(cleanupMergedWorktree(o).comparing, true);
  await memory.settled();
  assert.deepEqual([...reads].sort(), ['effect.asset', 'other.asset']);
  for (let i = 0; i < 2; i++) {
    const r = cleanupMergedWorktree(o);
    assert.equal(r.removed, false);
    assert.equal(r.comparing, undefined);
    assert.match(r.reason, /effect\.asset/);
    assert.doesNotMatch(r.reason, /other\.asset/);
    await memory.settled();
  }
  assert.equal(reads.length, 2, 'the answers were remembered');
});

test('a file only in the worktree holds the tree with nothing read', async (t) => {
  const f = fixture(t);
  put(f.wt, 'Paid/only-here.asset', 'irreplaceable', WORKTREE_DATE);
  const { memory, reads } = recording();
  const r = cleanupMergedWorktree({ ...f.opts, mainCopies: memory });
  assert.equal(r.removed, false);
  assert.match(r.reason, /only-here\.asset/);
  await memory.settled();
  assert.deepEqual(reads, []);
});

/** Rewrites one side's copy at its old size and date after the comparison said it matched. */
async function changedAfterComparison(t, side) {
  const f = fixture(t);
  const { memory, reads } = recording();
  const o = { ...f.opts, mainCopies: memory };
  cleanupMergedWorktree(o);
  await memory.settled();
  reads.length = 0;
  put(f[side], ART, `BYTES of ${ART}`, side === 'wt' ? WORKTREE_DATE : MAIN_DATE);
  const r = cleanupMergedWorktree(o);
  assert.equal(r.removed, false, 'the remembered answer no longer counts');
  assert.equal(r.comparing, true, r.reason);
  await memory.settled();
  assert.deepEqual(reads, ['effect.asset'], 'only the changed file is read');
  assert.match(cleanupMergedWorktree(o).reason, /effect\.asset/);
  assert.ok(fs.existsSync(f.wt));
}

test('a file changed in the worktree after the comparison is read again before any delete, even at its old size and date', (t) => changedAfterComparison(t, 'wt'));

test('a file changed in the main checkout after the comparison is read again before any delete, even at its old size and date', (t) => changedAfterComparison(t, 'repo'));

/** A hive over the fixture, with its pending-cleanup store on disk. */
function hiveOver(f, card) {
  const m = memoryHive();
  m.hive.setFfMergeDeps({ repos: { Camp: f.repo }, bases: { Camp: 'lime/local' } });
  m.hive.approvedMergeDeps = { cleanup: () => true, scratchRoot: f.scratchRoot };
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  const store = path.join(f.root, 'hive');
  fs.mkdirSync(store);
  m.hive.root = () => store;
  m.write(store + '/tasks.json', { tasks: [card] });
  return { hive: m.hive, rows, store };
}

async function removedOnRetry(f, h) {
  assert.ok(fs.existsSync(f.wt), 'nothing is removed before the comparison ends');
  assert.deepEqual(readPendingCleanups(h.store).map((p) => p.worktree), [f.wt], JSON.stringify(h.rows));
  await h.hive.mainCopies.settled();
  h.hive.retryInUseCleanups(Date.now());
  assert.equal(fs.existsSync(f.wt), false, JSON.stringify(h.rows));
  assert.ok(h.rows.some((r) => r.kind === 'merge-cleanup-retry' && r.removed === true), JSON.stringify(h.rows));
  assert.deepEqual(readPendingCleanups(h.store), []);
}

test('the hive stores a merge closeout that is still comparing and the retry removes the tree', async (t) => {
  const f = fixture(t);
  const h = hiveOver(f, { id: 'c1', title: 'x', status: 'done', assignee: 'w1', merges: [{ sha: f.merge.head, repo: f.repo, target: 'lime/local' }] });
  assert.equal(h.hive.closeoutNow(f.merge, 'auto-merge-closeout', 'c1').comparing, true);
  await removedOnRetry(f, h);
});

test("the hive stores a dropped card's closeout that is still comparing and the retry removes the tree, keeping the branch", async (t) => {
  const f = fixture(t);
  const card = { id: 'c1', title: 'x', status: 'done', assignee: 'w1', testsReady: { worktree: f.wt, branch: 'w1/feature', head: f.merge.head } };
  const h = hiveOver(f, card);
  h.hive.closeDroppedWorktree(card);
  await removedOnRetry(f, h);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/w1/feature'), f.merge.head);
});

test('a caller that retries its own closeout leaves nothing in the retry store', (t) => {
  const f = fixture(t);
  const h = hiveOver(f, { id: 'c1', title: 'x', status: 'done', assignee: 'w1' });
  const r = h.hive.closeoutNow({ ...f.merge, review: false, picked: true, callerRetries: true }, 'passed-review-closeout', 'c1');
  assert.equal(r.comparing, true, r.reason);
  assert.deepEqual(readPendingCleanups(h.store), []);
});

test('a handoff tree still being compared is stored with the merge and removed by the retry', async (t) => {
  const f = fixture(t);
  const hand = path.join(f.scratchRoot, 'w2', 'tests');
  fs.mkdirSync(path.dirname(hand), { recursive: true });
  git(f.repo, 'worktree', 'add', '-q', '-b', 'w2/tests', hand);
  put(hand, ART, `bytes of ${ART}`, WORKTREE_DATE);
  const card = { id: 'c1', title: 'x', status: 'done', assignee: 'w1', testsReady: { worktree: hand, branch: 'w2/tests', head: f.merge.head } };
  const h = hiveOver(f, card);
  h.hive.closeoutNow(f.merge, 'auto-merge-closeout', 'c1');
  assert.ok(fs.existsSync(hand));
  assert.deepEqual(readPendingCleanups(h.store).map((p) => p.worktree).sort(), [f.wt, hand].sort(), JSON.stringify(h.rows));
  await h.hive.mainCopies.settled();
  h.hive.retryInUseCleanups(Date.now());
  assert.equal(fs.existsSync(hand), false, JSON.stringify(h.rows));
  assert.deepEqual(readPendingCleanups(h.store), []);
});

test('the answers for a removed tree are forgotten when the next comparison starts', async (t) => {
  const f = fixture(t);
  const g = fixture(t);
  const { memory } = recording();
  cleanupMergedWorktree({ ...f.opts, mainCopies: memory });
  await memory.settled();
  assert.equal(cleanupMergedWorktree({ ...f.opts, mainCopies: memory }).removed, true);
  cleanupMergedWorktree({ ...g.opts, mainCopies: memory });
  await memory.settled();
  assert.deepEqual([...memory.trees.keys()], [fs.realpathSync(g.wt)]);
});

test('a file rewritten while it is being compared is read again before any delete', async (t) => {
  const f = fixture(t);
  let rewrite = true;
  const memory = new MainCopyMemory(async (x, y) => {
    const same = fs.readFileSync(x).equals(fs.readFileSync(y));
    if (rewrite && x.endsWith('effect.asset')) { rewrite = false; put(f.wt, ART, `BYTES of ${ART}`, WORKTREE_DATE); }
    return same;
  });
  const o = { ...f.opts, mainCopies: memory };
  cleanupMergedWorktree(o);
  await memory.settled();
  assert.equal(cleanupMergedWorktree(o).comparing, true);
  await memory.settled();
  assert.match(cleanupMergedWorktree(o).reason, /effect\.asset/);
  assert.ok(fs.existsSync(f.wt));
});

test('a read that fails is not remembered: the tree stays and the file is read again', async (t) => {
  const f = fixture(t);
  let fail = true;
  const memory = new MainCopyMemory(async (x, y) => {
    if (fail && x.endsWith('effect.asset')) { fail = false; throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); }
    return fs.readFileSync(x).equals(fs.readFileSync(y));
  });
  const o = { ...f.opts, mainCopies: memory };
  cleanupMergedWorktree(o);
  await memory.settled();
  const again = cleanupMergedWorktree(o);
  assert.equal(again.comparing, true, again.reason);
  assert.ok(fs.existsSync(f.wt));
  await memory.settled();
  assert.equal(cleanupMergedWorktree(o).removed, true);
});

const doneCard = (f) => ({ id: 'c1', title: 'x', status: 'done', assignee: 'w1', merges: [{ sha: f.merge.head, repo: f.repo, target: 'lime/local' }] });

test('a dropped card with an unmerged commit keeps its branch through the retry', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.wt, 'work.txt'), 'unmerged');
  git(f.wt, 'add', 'work.txt');
  git(f.wt, 'commit', '-qm', 'unmerged work');
  const tip = git(f.wt, 'rev-parse', 'HEAD');
  const card = { id: 'c1', title: 'x', status: 'done', assignee: 'w1', testsReady: { worktree: f.wt, branch: 'w1/feature', head: tip } };
  const h = hiveOver(f, card);
  h.hive.closeDroppedWorktree(card);
  await removedOnRetry(f, h);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/w1/feature'), tip);
});

test('a stored closeout waits while its card is open again, and runs once it closes', async (t) => {
  const f = fixture(t);
  const h = hiveOver(f, doneCard(f));
  h.hive.closeoutNow(f.merge, 'auto-merge-closeout', 'c1');
  await h.hive.mainCopies.settled();
  h.hive.readLedger = () => [{ ...doneCard(f), status: 'doing' }];
  const at = Date.now();
  h.hive.retryInUseCleanups(at);
  assert.ok(fs.existsSync(f.wt), JSON.stringify(h.rows));
  assert.equal(readPendingCleanups(h.store).length, 1);
  h.hive.readLedger = () => [doneCard(f)];
  h.hive.retryInUseCleanups(at + CLEANUP_RETRY_EVERY_MS);
  assert.equal(fs.existsSync(f.wt), false, JSON.stringify(h.rows));
});

test('after a restart the retry compares again and keeps the entry until it has', async (t) => {
  const f = fixture(t);
  const h = hiveOver(f, doneCard(f));
  h.hive.closeoutNow(f.merge, 'auto-merge-closeout', 'c1');
  await h.hive.mainCopies.settled();
  Object.defineProperty(h.hive, 'mainCopies', { value: new MainCopyMemory() });
  const at = Date.now();
  h.hive.retryInUseCleanups(at);
  assert.ok(fs.existsSync(f.wt));
  assert.equal(readPendingCleanups(h.store).length, 1, JSON.stringify(h.rows));
  await h.hive.mainCopies.settled();
  h.hive.retryInUseCleanups(at + CLEANUP_RETRY_EVERY_MS);
  assert.equal(fs.existsSync(f.wt), false, JSON.stringify(h.rows));
});

test('a stored closeout whose comparison finds other bytes logs the file and leaves the store', async (t) => {
  const f = fixture(t);
  put(f.wt, ART, `BYTES of ${ART}`, WORKTREE_DATE);
  const h = hiveOver(f, doneCard(f));
  h.hive.closeoutNow(f.merge, 'auto-merge-closeout', 'c1');
  await h.hive.mainCopies.settled();
  h.hive.retryInUseCleanups(Date.now());
  assert.ok(fs.existsSync(f.wt));
  assert.ok(h.rows.some((r) => r.kind === 'merge-cleanup-retry' && /effect\.asset/.test(r.reason)), JSON.stringify(h.rows));
  assert.deepEqual(readPendingCleanups(h.store), []);
});

test('the standup audit reads in place and names a redated file with other bytes', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await auditWorktree(realLeftoverDeps, f.wt, {}), { ok: true, issues: [] });
  put(f.wt, ART, `BYTES of ${ART}`, WORKTREE_DATE);
  const audit = await auditWorktree(realLeftoverDeps, f.wt, {});
  assert.equal(audit.ok, false);
  assert.match(audit.issues.join(), /effect\.asset/);
});

test('the default read does not remember an unreadable file as differing', async (t) => {
  const f = fixture(t);
  const locked = path.join(f.wt, ART);
  fs.chmodSync(locked, 0);
  t.after(() => { try { fs.chmodSync(locked, 0o644); } catch { /* removed with its tree */ } });
  const o = { ...f.opts, mainCopies: new MainCopyMemory() };
  cleanupMergedWorktree(o);
  await o.mainCopies.settled();
  const again = cleanupMergedWorktree(o);
  assert.equal(again.comparing, true, again.reason);
  await o.mainCopies.settled();
  assert.ok(fs.existsSync(f.wt));
});
