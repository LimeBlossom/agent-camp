'use strict';

// Card 3557: finish_card binds the head of the card's own branch, whatever repo the session cwd is in.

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
const CARD = 'task-20261210000000-3557';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

function repo(dir, branch, text) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  fs.writeFileSync(path.join(dir, 'a.txt'), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', text);
}

function rig(t, card) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-wt-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', ...card(root) }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  repo(path.join(root, 'gt'), 'gt/other', 'gt\n');
  repo(path.join(root, 'pc'), 'pc/card', 'pc\n');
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
  return { root, seen, ctx: { hiveRoot: root, agentId: AGENT, cwd: path.join(root, 'gt') } };
}

test('a done binds the head of the card branch in its own repo, not the session cwd', async (t) => {
  const r = rig(t, (root) => ({ testsReady: { branch: 'pc/card', worktree: path.join(root, 'pc'), head: 'x' } }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const tr = r.seen[0].body.testsReady;
  assert.equal(tr.branch, 'pc/card');
  assert.equal(tr.worktree, path.join(r.root, 'pc'));
  assert.equal(tr.head, git(path.join(r.root, 'pc'), 'rev-parse', 'HEAD').stdout.trim());
});

test('a card branch checked out nowhere reachable is refused, not answered with the cwd head', async (t) => {
  const r = rig(t, () => ({ branch: 'pc/missing' }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /pc\/missing.*not checked out/);
  assert.equal(r.seen.length, 0);
});

test('a branch-only card whose branch name exists in the session repo too binds its project repo', async (t) => {
  const r = rig(t, () => ({ project: 'PC', branch: 'shared/name' }));
  git(path.join(r.root, 'gt'), 'checkout', '-q', '-b', 'shared/name');
  git(path.join(r.root, 'pc'), 'checkout', '-q', '-b', 'shared/name');
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: path.join(r.root, 'pc') }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const tr = r.seen[0].body.testsReady;
  assert.equal(tr.worktree, path.join(r.root, 'pc'));
  assert.equal(tr.head, git(path.join(r.root, 'pc'), 'rev-parse', 'HEAD').stdout.trim());
});

test('a project missing from projects.json is refused, even when the session repo holds the branch', async (t) => {
  const r = rig(t, () => ({ project: 'Nope', branch: 'gt/other' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: path.join(r.root, 'pc') }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /project Nope's repo was not looked up \(Project "Nope" has no entry in projects\.json/);
  assert.equal(r.seen.length, 0);
});

test('a card with a bad project and no branch is refused, not given the session cwd', async (t) => {
  const r = rig(t, () => ({ project: 'Nope' }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /project Nope's repo was not looked up/);
  assert.equal(r.seen.length, 0);
});

test('a refusal names the project repo it searched', async (t) => {
  const r = rig(t, () => ({ project: 'PC', branch: 'pc/missing' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: path.join(r.root, 'pc') }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /pc\/missing.*not checked out/);
  assert.ok(res.content[0].text.includes(`project PC's repo ${path.join(r.root, 'pc')}`), res.content[0].text);
  assert.equal(r.seen.length, 0);
});

test('a refusal carries a failed project lookup', async (t) => {
  const r = rig(t, () => ({ project: 'Nope', branch: 'pc/missing' }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /project Nope's repo was not looked up/);
  assert.equal(r.seen.length, 0);
});

test('a projects.json repo path that does not exist is refused, even when the session repo holds the branch', async (t) => {
  const gone = path.join(os.tmpdir(), 'fc-wt-gone-' + process.pid, 'pc');
  const r = rig(t, () => ({ project: 'PC', branch: 'gt/other' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: gone }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes(`project PC's repo ${gone} does not exist`), res.content[0].text);
  assert.equal(r.seen.length, 0);
});

test('a projects.json repo path that is not a git repository is refused, even when the session repo holds the branch', async (t) => {
  const r = rig(t, () => ({ project: 'PC', branch: 'gt/other' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: r.root }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes(`project PC's repo ${r.root} is not a git repository`), res.content[0].text);
  assert.equal(r.seen.length, 0);
});

test('a refusal says the projects.json repo path does not exist', async (t) => {
  const gone = path.join(os.tmpdir(), 'fc-wt-gone-' + process.pid, 'pc');
  const r = rig(t, () => ({ project: 'PC', branch: 'pc/missing' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: gone }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes(`project PC's repo ${gone} does not exist`), res.content[0].text);
  assert.equal(r.seen.length, 0);
});

test('a project card whose branch is only in the session repo is refused, not bound to the session worktree', async (t) => {
  const r = rig(t, () => ({ project: 'PC', branch: 'gt/only' }));
  git(path.join(r.root, 'gt'), 'checkout', '-q', '-b', 'gt/only');
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: path.join(r.root, 'pc') }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /gt\/only.*not checked out in project PC's repo/);
  assert.equal(r.seen.length, 0);
});

// Leftover of 3557: a card naming no branch used to fall back to whatever the session cwd had checked out.
test('a card naming no branch is refused when the session cwd is on the integration branch or detached', async (t) => {
  for (const prep of [(dir) => git(dir, 'checkout', '-q', '-b', 'lime/local'), (dir) => git(dir, 'checkout', '-q', '--detach')]) {
    const r = rig(t, () => ({}));
    prep(r.ctx.cwd);
    const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /names no branch.*(lime\/local|detached)/);
    assert.match(res.content[0].text, /Nothing was committed or sent/);
    assert.equal(r.seen.length, 0);
  }
});

test('a card naming no branch still finishes from a session cwd on a work branch', async (t) => {
  const r = rig(t, () => ({}));
  const work = `gt/${CARD}`;
  git(r.ctx.cwd, 'checkout', '-q', '-b', work);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.branch, work);
});

test('a missing projects.json is refused, even when the session repo holds the branch', async (t) => {
  const r = rig(t, () => ({ project: 'PC', branch: 'gt/other' }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /project PC's repo was not looked up \(.*projects\.json/);
  assert.equal(r.seen.length, 0);
});

test('a relative projects.json repo path is refused, even when the session repo holds the branch', async (t) => {
  const r = rig(t, () => ({ project: 'PC', branch: 'gt/other' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: 'rel/pc' }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /project PC's repo was not looked up \(.*absolute path/);
  assert.equal(r.seen.length, 0);
});

test('a deleted recorded worktree with an unusable project entry is refused, not bound to the session repo', async (t) => {
  const r = rig(t, (root) => ({ project: 'PC', branch: 'gt/other', testsReady: { branch: 'gt/other', worktree: path.join(root, 'deleted-wt'), head: 'x' } }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify(['PC']));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /project PC's repo was not looked up \(.*bare name/);
  assert.equal(r.seen.length, 0);
});
