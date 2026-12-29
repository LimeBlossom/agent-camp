'use strict';

// finish_card files only the mail that names its own card as a whole id, and commits on whatever branch
// cardWorktree picked, even one whose name does not carry the card id.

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

const CARD = 'camp-card-x-1';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A project repo on main, the worker's scratch folder, the roster, and a stand-in harness that applies patches. */
function rig(t, card = () => ({})) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ack-')));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'pc');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  const own = path.join(root, 'scratch', AGENT);
  /** A worktree on `branch` with one commit of its own, in the worker's scratch folder. */
  const worktree = (name, branch) => {
    const dir = path.join(own, name);
    git(repo, 'worktree', 'add', '-q', '-b', branch, dir);
    fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', name);
    return dir;
  };
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: { [AGENT]: { id: AGENT, name: 'Tepig' } } }));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'PC', repo, base: 'main' }]));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', project: 'PC', ...card({ repo, worktree }) }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  const inbox = path.join(root, 'agents', AGENT, 'inbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(inbox, { recursive: true });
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
  const finish = (cwd) => finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, { hiveRoot: root, agentId: AGENT, cwd }, fast);
  return { repo, own, inbox, seen, worktree, finish };
}

test('mail about a card whose id only starts with this one stays unread', async (t) => {
  const r = rig(t);
  const dir = r.worktree('pc-a', `tepig/${CARD}`);
  const mail = (name, msg) => fs.writeFileSync(path.join(r.inbox, name), JSON.stringify(msg));
  mail('longer.json', { subject: `${CARD}0: review`, body: `about ${CARD}-c2` });
  mail('subject.json', { subject: `${CARD}: note`, body: '' });
  mail('newline.json', { subject: 'note', body: `two cards:\n${CARD}` });
  mail('tab.json', { subject: 'note', body: `card\t${CARD}` });
  mail('field.json', { subject: 'note', cardId: CARD });
  const res = await r.finish(dir);
  assert.ok(!res.isError, res.content[0].text);
  assert.deepEqual(fs.readdirSync(r.inbox).filter((f) => f.endsWith('.json')), ['longer.json']);
});

/** The card's recorded branch holds nothing, so the merge path's pick is the branch a review or approval names. */
for (const field of ['reviewPassed', 'approveAction']) {
  test(`the branch ${field} names is committed to, without the card id in its name`, async (t) => {
    let dir;
    const r = rig(t, ({ repo, worktree }) => {
      git(repo, 'branch', 'tepig/empty-start');
      dir = worktree('pc-fix', 'tepig/some-fix');
      const head = git(dir, 'rev-parse', 'HEAD');
      return { testsReady: { branch: 'tepig/empty-start' }, [field]: { branch: 'tepig/some-fix', head, target: 'main' } };
    });
    const res = await r.finish(r.repo);
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(r.seen[0].body.testsReady.branch, 'tepig/some-fix');
    assert.equal(r.seen[0].body.testsReady.worktree, dir);
  });
}
