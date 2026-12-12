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

test('same branch name in the session repo and the card repo binds the card repo head', async (t) => {
  const r = rig(t, (root) => ({ testsReady: { branch: 'pc/card', worktree: path.join(root, 'pc'), head: 'x' } }));
  repo(path.join(r.root, 'gt2'), 'pc/card', 'gt2\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, { ...r.ctx, cwd: path.join(r.root, 'gt2') }, fast);
  assert.ok(!res.isError, res.content[0].text);
  const tr = r.seen[0].body.testsReady;
  assert.equal(tr.worktree, path.join(r.root, 'pc'));
  assert.equal(tr.head, git(path.join(r.root, 'pc'), 'rev-parse', 'HEAD').stdout.trim());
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

test('a branch-only card binds its project repo, not a same-named branch in the session repo', async (t) => {
  const r = rig(t, () => ({ branch: 'pc/card', project: 'PC' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: path.join(r.root, 'pc') }]));
  repo(path.join(r.root, 'gt2'), 'pc/card', 'gt2\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, { ...r.ctx, cwd: path.join(r.root, 'gt2') }, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.head, git(path.join(r.root, 'pc'), 'rev-parse', 'HEAD').stdout.trim());
});

test('a named but missing project repo refuses instead of falling back to a same-named branch in the session repo', async (t) => {
  const r = rig(t, () => ({ branch: 'pc/card', project: 'PC' }));
  const gone = path.join(r.root, 'unmounted', 'pc');
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: gone }]));
  repo(path.join(r.root, 'gt2'), 'pc/card', 'gt2\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, { ...r.ctx, cwd: path.join(r.root, 'gt2') }, fast);
  assert.ok(res.isError);
  assert.match(res.content[0].text, /unmounted/);
  assert.equal(r.seen.length, 0);
});

test('a project missing from projects.json still binds the session repo, but the done says so', async (t) => {
  const r = rig(t, () => ({ project: 'Nope', branch: 'gt/other' }));
  fs.writeFileSync(path.join(r.root, 'projects.json'), JSON.stringify([{ name: 'PC', repo: path.join(r.root, 'pc') }]));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(res.content[0].text, /warning: project Nope's repo was not looked up \(Project "Nope" has no entry in projects\.json/);
  assert.match(res.content[0].text, /bound .*gt from the session repo/);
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
  assert.match(res.content[0].text, /pc\/missing.*not checked out.*project Nope's repo was not looked up/);
  assert.equal(r.seen.length, 0);
});
