'use strict';

// Card camp-finish-card-commits-stale-worktree: finish_card committed a whole stale tree (533 files reverted) from the
// approve action's worktree after the branch was moved there with git update-ref. The resolver binding the card's branch is
// cards 3557/loj58v/4167/loi15s/lo7lru/lodkvk (finish-card-card-worktree.test.cjs); these tests cover the commit guard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { finishCard } = loadTs('src/main/workerTools.ts');
require('../test-support/fixture-identity.cjs');
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const CARD = 'task-20261211000000-stale';
const AGENT = 'tepig-test';
const BRANCH = `${AGENT}/${CARD}`;
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

function commit(dir, name, text) {
  fs.writeFileSync(path.join(dir, name), text);
  git(dir, 'add', name);
  git(dir, 'commit', '-q', '-m', name);
}

/** A hive with the card, an outbox that applies patches, and the repo's main checkout in the agent's own scratch folder. */
function rig(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-stale-')));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', branch: BRANCH }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  const main = path.join(root, 'scratch', AGENT, 'main');
  fs.mkdirSync(main, { recursive: true });
  git(main, 'init', '-q', '-b', 'lime/local');
  for (let i = 0; i < 5; i++) commit(main, `f${i}.txt`, `base ${i}\n`);
  git(main, 'branch', BRANCH);
  const seen = [];
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  return { root, main, seen, ctx: { hiveRoot: root, agentId: AGENT, cwd: main } };
}

const head = (dir, ref = 'HEAD') => git(dir, 'rev-parse', ref).stdout.trim();

test('the card branch checked out outside the agent\'s own scratch folder is refused by path, nothing committed', async (t) => {
  const r = rig(t);
  const god = path.join(r.root, 'god', 'camp-2961');
  git(r.main, 'worktree', 'add', '-q', god, BRANCH);
  fs.writeFileSync(path.join(god, 'f0.txt'), 'changed\n');
  git(god, 'add', 'f0.txt');
  const before = head(r.main, BRANCH);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  const text = res.content[0].text;
  assert.ok(text.includes(god), text);
  assert.match(text, /own scratch folder/);
  assert.match(text, /Nothing was committed or sent/);
  assert.equal(head(r.main, BRANCH), before);
  assert.equal(r.seen.length, 0);
});

test('a worktree the agent cannot write is refused by path, nothing committed', { skip: process.getuid && process.getuid() === 0 ? 'root ignores chmod' : false }, async (t) => {
  const r = rig(t);
  const wt = path.join(r.root, 'scratch', AGENT, 'card');
  git(r.main, 'worktree', 'add', '-q', wt, BRANCH);
  fs.writeFileSync(path.join(wt, 'f0.txt'), 'changed\n');
  git(wt, 'add', 'f0.txt');
  const before = head(r.main, BRANCH);
  fs.chmodSync(wt, 0o555);
  let res;
  try { res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast); } finally { fs.chmodSync(wt, 0o755); }
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes(wt), res.content[0].text);
  assert.match(res.content[0].text, /cannot write/);
  assert.equal(head(r.main, BRANCH), before);
  assert.equal(r.seen.length, 0);
});

/** The incident: the card worktree sits at the old tree; a detached worktree rebases the branch onto a newer base and moves
 *  it with git update-ref, so the card worktree's index now reads as a revert of everything the rebase brought in. */
function movedRef(r) {
  const wt = path.join(r.root, 'scratch', AGENT, 'card');
  git(r.main, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'card.txt', 'card work\n');
  for (let i = 0; i < 5; i++) commit(r.main, `f${i}.txt`, `newer base ${i}\n`);
  const det = path.join(r.root, 'scratch', AGENT, 'rebase');
  git(r.main, 'worktree', 'add', '-q', '--detach', det, BRANCH);
  git(det, 'rebase', '-q', 'lime/local');
  git(det, 'update-ref', `refs/heads/${BRANCH}`, 'HEAD');
  return { wt, moved: head(r.main, BRANCH), stale: git(wt, 'reflog', '-1', '--format=%H', 'HEAD').stdout.trim() };
}

test('fixture: the moved ref leaves the card worktree reading the whole rebase as a staged revert', async (t) => {
  const r = rig(t);
  const m = movedRef(r);
  assert.notEqual(m.moved, m.stale);
  assert.equal(head(m.wt), m.moved);
  assert.match(git(m.wt, 'diff', '--cached', '--name-only').stdout, /f0\.txt/);
});

test('a worktree whose branch moved under it (git update-ref elsewhere) is refused with no paths, nothing committed', async (t) => {
  const r = rig(t);
  const m = movedRef(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  const text = res.content[0].text;
  assert.ok(text.includes(m.wt), text);
  assert.ok(text.includes(m.moved.slice(0, 9)) && text.includes(m.stale.slice(0, 9)), text);
  assert.match(text, /Nothing was committed or sent/);
  assert.equal(head(r.main, BRANCH), m.moved);
  assert.equal(r.seen.length, 0);
});

test('a moved ref is refused when paths are named too', async (t) => {
  const r = rig(t);
  const m = movedRef(r);
  fs.writeFileSync(path.join(m.wt, 'new.txt'), 'n\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['new.txt'] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.equal(head(r.main, BRANCH), m.moved);
  assert.equal(r.seen.length, 0);
});

test('the refusal tells the worker to commit from its own worktree and pass that head', async (t) => {
  const r = rig(t);
  movedRef(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.match(res.content[0].text, /commit .*your own worktree/i);
  assert.match(res.content[0].text, /head/);
});

test('control: an in-scratch worktree whose HEAD it moved itself still commits its staged change', async (t) => {
  const r = rig(t);
  const wt = path.join(r.root, 'scratch', AGENT, 'card');
  git(r.main, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'card.txt', 'card work\n');
  for (let i = 0; i < 2; i++) commit(r.main, `g${i}.txt`, 'g\n');
  git(wt, 'rebase', '-q', 'lime/local');
  fs.writeFileSync(path.join(wt, 'more.txt'), 'more\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['more.txt'] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(res.content[0].text, /committed/);
  assert.equal(git(wt, 'show', '--name-only', '--format=', 'HEAD').stdout.trim(), 'more.txt');
});
