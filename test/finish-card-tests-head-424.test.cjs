'use strict';

// Card 424: finish_card declared the worktree HEAD as the testsReady head, so a worktree already at the fix commit F
// declared F and the base check cleared it as "already passes". testsHead names the tests commit T instead.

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
const CARD = 'task-20261220000000-424';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-th-'));
  t.after(() => rmTree(root));
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt);
  git(wt, 'init', '-q', '-b', 'w/card');
  const commit = (name, msg) => { fs.writeFileSync(path.join(wt, name), msg); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', msg); return git(wt, 'rev-parse', 'HEAD').stdout.trim(); };
  const base = commit('a.txt', 'base');
  git(wt, 'branch', 'main');
  fs.mkdirSync(path.join(wt, 'test'));
  const tests = commit('test/t.test.cjs', 'tests');
  const fix = commit('f.txt', 'fix');
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', branch: 'w/card', testsReady: { branch: 'w/card', worktree: wt, head: 'x' } }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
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
  return { seen, base, tests, fix, ctx: { hiveRoot: root, agentId: AGENT, cwd: wt } };
}

const call = (r, extra) => finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [], ...extra }, r.ctx, fast);

test('testsHead declares the tests commit while the worktree sits at the fix', async (t) => {
  const r = rig(t);
  const res = await call(r, { testsHead: r.tests.slice(0, 9) });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.head, r.tests);
});

test('without testsHead the declaration is still the tests commit under the fix', async (t) => {
  const r = rig(t);
  const res = await call(r, {});
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.head, r.tests);
});

test('an explicit testsHead at the fix still declares the fix, so the base check refuses it', async (t) => {
  const r = rig(t);
  const res = await call(r, { testsHead: r.fix });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.head, r.fix);
});

test('a head that mixes src into the first commit has no tests prefix: the worktree head is declared', async (t) => {
  const r = rig(t);
  git(r.ctx.cwd, 'reset', '-q', '--hard', r.base);
  fs.mkdirSync(path.join(r.ctx.cwd, 'test'), { recursive: true });
  fs.writeFileSync(path.join(r.ctx.cwd, 'test/u.test.cjs'), 'x');
  fs.writeFileSync(path.join(r.ctx.cwd, 'src.txt'), 'x');
  git(r.ctx.cwd, 'add', '.'); git(r.ctx.cwd, 'commit', '-q', '-m', 'both');
  const head = git(r.ctx.cwd, 'rev-parse', 'HEAD').stdout.trim();
  const res = await call(r, {});
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.head, head);
});

test('a testsHead that is not an ancestor of the head, or unknown, is refused and nothing is sent', async (t) => {
  const r = rig(t);
  for (const testsHead of ['f'.repeat(40), 'not-a-sha']) {
    const res = await call(r, { testsHead });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /testsHead/);
  }
  assert.equal(r.seen.length, 0);
});

test('testsHead without uncovered is refused', async (t) => {
  const r = rig(t);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', testsHead: r.tests }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /testsHead/);
  assert.equal(r.seen.length, 0);
});

test('nothingToImplement rides on the testsReady the patch records, and only with uncovered', async (t) => {
  const r = rig(t);
  const res = await call(r, { nothingToImplement: true });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.nothingToImplement, true);
  const { withAppends } = loadTs('src/main/taskPatchAppends.ts');
  const card = withAppends({ id: CARD }, r.seen[0].body, '2026-12-24T00:00:00.000Z', AGENT);
  assert.equal(card.testsReady.nothingToImplement, true, 'the harness keeps the field on the card');
  const bare = await finishCard({ cardId: CARD, brief: 'b', summary: 's', nothingToImplement: true }, r.ctx, fast);
  assert.ok(bare.isError);
  assert.match(bare.content[0].text, /goes with uncovered/);
});
