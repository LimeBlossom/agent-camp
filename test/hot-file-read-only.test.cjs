'use strict';

// A hot file review card is read-only (card camp-weekly-hot-file-check): finish_card counts what its session changed
// since it started, and nothing that was already in the checkout.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
require('../test-support/fixture-identity.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-ro-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
test.after(() => rmTree(scratchRoot));

const { finishCard } = loadTs('src/main/workerTools.ts');
const { recordStart } = loadTs('src/main/readOnlyCheckouts.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const AGENT = 'w1';
const CARD = 'hot-file-20270111-hot';
const HOT = 'src/main/hot.ts';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const edit = (repo, file, text) => fs.writeFileSync(path.join(repo, file), text);
function commit(repo, file, subject) {
  edit(repo, file, subject + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', subject);
}

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(dir));
  return dir;
}

function makeRepo(t) {
  const repo = tmp(t, 'hot-ro-repo-');
  git(repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'README.md', 'base');
  return repo;
}

/** A finish_card rig on a checkout of the card's branch, with a stand-in harness that applies patches. */
function closeRig(t) {
  const root = tmp(t, 'hot-ro-');
  const card = { id: CARD, assignee: AGENT, status: 'doing', project: 'PokeCamp', kind: 'research', hotFile: { file: HOT } };
  const save = () => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  save();
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  const repo = makeRepo(t);
  git(repo, 'checkout', '-q', '-b', AGENT + '/' + CARD);
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo }]));
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const payload = JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8'));
      fs.unlinkSync(path.join(outbox, f));
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  return {
    repo,
    /** What the harness does as the card's session starts. */
    start: async () => {
      const start = await recordStart(repo, repo, CARD, card.hotFile.start);
      if (start) { card.hotFile.start = start; save(); }
    },
    finish: () => finishCard({ cardId: CARD, summary: 'read it', brief: 'one shared cause' }, { hiveRoot: root, agentId: AGENT, cwd: repo }, fast),
    done: () => fs.readdirSync(outbox).filter((n) => n.includes('done-'))
  };
}

async function closes(r) {
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done().length, 1);
}
async function refused(r, why) {
  const res = await r.finish();
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, why);
  assert.equal(r.done().length, 0);
}

test('edits and commits that were there before the session started do not block the close', async (t) => {
  const r = closeRig(t);
  commit(r.repo, 'earlier.ts', 'feat: left by an earlier holder');
  edit(r.repo, 'README.md', 'edited before\n');
  edit(r.repo, 'notes.txt', 'untracked before\n');
  await r.start();
  await closes(r);
});

test('a new uncommitted file is refused', async (t) => {
  const r = closeRig(t);
  await r.start();
  edit(r.repo, 'new.ts', 'x\n');
  await refused(r, /read-only; move the change to a bug card .*new\.ts/);
});

test('a second edit to a file that was already dirty is refused', async (t) => {
  const r = closeRig(t);
  edit(r.repo, 'README.md', 'edited before\n');
  await r.start();
  edit(r.repo, 'README.md', 'edited by the review\n');
  await refused(r, /README\.md/);
});

test('discarding an edit that was there at the start is refused', async (t) => {
  const r = closeRig(t);
  edit(r.repo, 'README.md', 'edited before\n');
  await r.start();
  git(r.repo, 'checkout', '--', 'README.md');
  await refused(r, /README\.md/);
});

test('a commit made by the session is refused', async (t) => {
  const r = closeRig(t);
  commit(r.repo, 'earlier.ts', 'feat: left by an earlier holder');
  await r.start();
  commit(r.repo, 'sneaked.ts', 'fix: sneaked in');
  await refused(r, /1 new commit\(s\)/);
});

test('base branch commits pulled in by the session are not its changes', async (t) => {
  const r = closeRig(t);
  await r.start();
  git(r.repo, 'checkout', '-q', 'lime/local');
  commit(r.repo, 'upstream.ts', 'feat: landed meanwhile');
  git(r.repo, 'checkout', '-q', AGENT + '/' + CARD);
  git(r.repo, 'merge', '-q', '--ff-only', 'lime/local');
  await closes(r);
});

test('a session with no recorded start is refused and says why', async (t) => {
  const r = closeRig(t);
  await refused(r, /no start state was recorded/);
});

test('a restarted session does not take its own edits as the start', async (t) => {
  const r = closeRig(t);
  await r.start();
  edit(r.repo, 'new.ts', 'x\n');
  await r.start();
  await refused(r, /new\.ts/);
});

test('a worktree added on the card branch after the start counts whole', async (t) => {
  const r = closeRig(t);
  await r.start();
  const other = path.join(tmp(t, 'hot-ro-wt-'), 'wt');
  git(r.repo, 'worktree', 'add', '-q', '-b', 'x/' + CARD, other, 'lime/local');
  commit(other, 'sneaked.ts', 'fix: sneaked in');
  await refused(r, /new commit\(s\)/);
});

test('a card session start records the checkout on the card', async (t) => {
  const home = tmp(t, 'hot-ro-home-');
  const hiveRoot = path.join(home, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo, base: 'lime/local' }]));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: AGENT, name: 'Worker', provider: 'claude', cwd: path.join(home, AGENT) });
  hive.stopRouter?.();
  hive.writeTasks([{ id: CARD, title: 'Hot file review: ' + HOT, assignee: AGENT, status: 'doing', kind: 'research', project: 'PokeCamp', hotFile: { file: HOT }, dependsOn: [], createdAt: '2027-01-11T00:00:00.000Z' }]);
  const ctx = await hive.workerContext(hive.registry().agents[AGENT], hiveRoot, false);
  const start = hive.ledgerTasks().find((c) => c.id === CARD).hotFile.start;
  assert.deepEqual(start[fs.realpathSync(ctx.cwd)], { head: git(repo, 'rev-parse', 'lime/local'), dirty: {} });
});
