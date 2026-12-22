'use strict';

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
const CARD = 'task-20261219000000-title';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };
const LONG = 'x'.repeat(71);
const onPc = (root) => ({ testsReady: { branch: 'pc/card', worktree: path.join(root, 'pc'), head: 'x' } });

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


function dirty(r) {
  fs.writeFileSync(path.join(r.root, 'pc', 'b.txt'), 'b\n');
}
const lastSubject = (r) => git(path.join(r.root, 'pc'), 'log', '-1', '--format=%s').stdout.trim();

test('a summary longer than a commit title is refused when it would be the commit message', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: LONG, paths: ['b.txt'] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /commit title is 71 characters/);
  assert.equal(r.seen.length, 0);
  assert.equal(lastSubject(r), 'pc');
});

test('a long commitMessage title is refused too', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['b.txt'], commitMessage: LONG + '\n\n- bullet' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.equal(r.seen.length, 0);
});

test('a short commitMessage commits under a long summary', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: LONG, paths: ['b.txt'], commitMessage: 'Add b\n\n- one bullet' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(lastSubject(r), 'Add b');
});

test('a long summary is fine when nothing is committed', async (t) => {
  const r = rig(t, onPc);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: LONG, uncovered: [] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
});
