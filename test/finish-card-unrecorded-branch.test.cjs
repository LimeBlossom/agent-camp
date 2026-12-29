'use strict';

// A card that records no branch is finished from its own worktree: the worker's worktree whose checked-out
// branch names the card, whatever folder the session sits in. The session folder is fixed at start, so a
// refusal may only ask for git commands, never for a card field or another session folder.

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

const A = 'camp-unrecorded-branch-card';
const B = 'camp-other-card';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A project repo, the worker's scratch folder, and the session in card B's worktree there on a detached head. */
function rig(t, card = {}, prefix = 'fc-ub-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'pc');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  const own = path.join(root, 'scratch', AGENT);
  const sessionDir = path.join(own, 'pc-other');
  git(repo, 'worktree', 'add', '-q', '-b', `tepig/${B}`, sessionDir);
  git(sessionDir, 'checkout', '-q', '--detach');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'PC', repo }]));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: A, assignee: AGENT, status: 'doing', project: 'PC', ...card }] }));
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
  /** A worktree on `branch` with one commit of its own, in the worker's scratch folder unless `dir` says otherwise. */
  const worktree = (name, branch, dir = path.join(own, name)) => {
    git(repo, 'worktree', 'add', '-q', '-b', branch, dir);
    fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', name);
    return dir;
  };
  const finish = (extra = {}, cwd = sessionDir) => finishCard({ cardId: A, brief: 'b', summary: 's', uncovered: [], ...extra }, { hiveRoot: root, agentId: AGENT, cwd }, fast);
  return { root, repo, own, sessionDir, seen, worktree, finish };
}

function bound(r, res, dir, branch) {
  assert.ok(!res.isError, res.content[0].text);
  const ready = r.seen[0].body.testsReady;
  assert.equal(ready.worktree, dir);
  assert.equal(ready.branch, branch);
  assert.equal(ready.head, git(dir, 'rev-parse', 'HEAD'));
}

function refused(r, res) {
  assert.equal(res.isError, true, res.content[0].text);
  const text = res.content[0].text;
  assert.match(text, /Nothing was committed or sent/);
  assert.doesNotMatch(text, /patch_my_card|patch_card|(?:run|call) \S*finish_card from/);
  assert.equal(r.seen.length, 0);
  return text;
}

test('a card with no recorded branch finishes on its own worktree from another card\'s detached one', async (t) => {
  const r = rig(t);
  const dir = r.worktree('pc-a', `tepig/${A}`);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const sessionHead = git(r.sessionDir, 'rev-parse', 'HEAD');
  const res = await r.finish({ paths: ['a.txt'] });
  bound(r, res, dir, `tepig/${A}`);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the named path is committed in the card worktree');
  assert.equal(git(r.sessionDir, 'rev-parse', 'HEAD'), sessionHead, 'the session worktree gets no commit');
});

test('a later round of the card that the card text names is found', async (t) => {
  const r = rig(t, { brief: `work is on tepig/${A}-c2.` });
  const dir = r.worktree('pc-a', `tepig/${A}-c2`);
  bound(r, await r.finish(), dir, `tepig/${A}-c2`);
});

test('the branch a done already resolved is found', async (t) => {
  const r = rig(t, { resolvedBranch: 'tepig/a-word-of-its-own' });
  const dir = r.worktree('pc-a', 'tepig/a-word-of-its-own');
  bound(r, await r.finish(), dir, 'tepig/a-word-of-its-own');
});

test('no worktree for the card is refused with a git command that makes one', async (t) => {
  const r = rig(t);
  git(r.repo, 'branch', `tepig/${A}`);
  const text = refused(r, await r.finish());
  assert.match(text, /names no branch.*detached/);
  const dir = path.join(r.own, `pc-${A}`);
  assert.ok(text.includes(`git -C '${r.repo}' worktree prune && git -C '${r.repo}' worktree add '${dir}' '<branch>'`), text);
  git(r.repo, 'worktree', 'add', '-q', dir, `tepig/${A}`);
  bound(r, await r.finish(), dir, `tepig/${A}`);
});

test('two worktrees for the card are refused, and detaching the one named clears it', async (t) => {
  const r = rig(t);
  const first = r.worktree('pc-a', `tepig/${A}`);
  const second = r.worktree('pc-a-rescue', `rescue/${A}/old`);
  const text = refused(r, await r.finish());
  for (const part of [first, second, `tepig/${A}`, `rescue/${A}/old`, 'checkout --detach']) assert.ok(text.includes(part), `${part} in ${text}`);
  git(second, 'checkout', '-q', '--detach');
  bound(r, await r.finish(), first, `tepig/${A}`);
});

test('another agent\'s worktree on a branch of the card is never finished from', async (t) => {
  const r = rig(t);
  const theirs = path.join(r.root, 'scratch', 'grookey-test', 'pc-a');
  r.worktree('theirs', `grookey/${A}`, theirs);
  refused(r, await r.finish());
  const mine = r.worktree('pc-a', `tepig/${A}`);
  bound(r, await r.finish(), mine, `tepig/${A}`);
});

test('a session in the scratch folder itself, which is no repo, gets the same answer', async (t) => {
  const r = rig(t);
  assert.match(refused(r, await r.finish({}, r.own)), /is not a git worktree.*worktree add/);
  const dir = r.worktree('pc-a', `tepig/${A}`);
  bound(r, await r.finish({}, r.own), dir, `tepig/${A}`);
});

/** The two commands a refusal suggests (make the folder, or reuse the one there), with the branch filled in. */
function suggested(text, branch) {
  const m = /call mcp__camp__finish_card again: (.*?), or (?:if that folder is already there, )?(git .*?)(?: if that folder is already there)?(?:; |\. Nothing)/.exec(text);
  assert.ok(m, text);
  const [add, reuse] = [m[1], m[2]].map((c) => c.replaceAll('<branch>', branch));
  return { add, reuse };
}
const shell = (cmd) => {
  const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
};

test('the suggested commands run when the repo and scratch paths hold a space and a quote', async (t) => {
  const branch = `tepig/${A}`;
  for (const card of [{}, { branch }]) {
    const r = rig(t, card, "fc ub's-");
    git(r.repo, 'branch', branch);
    const dir = path.join(r.own, `pc-${A}`);
    shell(suggested(refused(r, await r.finish()), branch).add);
    bound(r, await r.finish(), dir, branch);
    git(dir, 'checkout', '-q', '--detach');
    r.seen.length = 0;
    shell(suggested(refused(r, await r.finish()), branch).reuse);
    bound(r, await r.finish(), dir, branch);
  }
});

// The folder was deleted with no prune, so git still holds the branch for it.
test('the suggested command runs when the branch\'s deleted folder is still registered', async (t) => {
  const branch = `tepig/${A}`;
  for (const [card, name] of [[{}, `pc-${A}`], [{}, 'pc-gone'], [{ branch }, 'pc-gone']]) {
    const r = rig(t, card);
    rmTree(r.worktree(name, branch));
    shell(suggested(refused(r, await r.finish()), branch).add);
    bound(r, await r.finish(), path.join(r.own, `pc-${A}`), branch);
  }
});

test('the suggested checkout in a folder already there runs when a deleted folder holds the branch', async (t) => {
  const branch = `tepig/${A}`;
  const r = rig(t);
  rmTree(r.worktree('pc-gone', branch));
  const dir = path.join(r.own, `pc-${A}`);
  git(r.repo, 'worktree', 'add', '-q', '--detach', dir);
  shell(suggested(refused(r, await r.finish()), branch).reuse);
  bound(r, await r.finish(), dir, branch);
});
