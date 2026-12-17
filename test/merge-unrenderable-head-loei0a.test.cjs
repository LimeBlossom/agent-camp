'use strict';

// Card loei0a: the merge tool holds a PokeCamp head whose prompts cannot render, whoever typed the card's tokens.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { renderableRepo } = require('../test-support/renderable-repo.cjs');
const { mergeBranch } = loadTs('src/main/campTools.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const CARD = 'camp-loei0a';
const BRANCH = 'worker/camp-loei0a';
const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change' };

// A renderable repo (card 2200) whose branch breaks src/main/messageTemplates.ts, so the head's prompts cannot render.
function fixture(t) {
  const { repo, wt } = renderableRepo(t, { 'src/main/messageTemplates.ts': (s) => s + '\nexport const = ;\n' }, { branch: BRANCH });
  const hiveRoot = path.join(path.dirname(repo), 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'agents', 'god', 'outbox'), { recursive: true });
  return { repo, wt, hiveRoot, outboxDir: path.join(hiveRoot, 'agents', 'god', 'outbox') };
}

const run = (f, card) => {
  fs.writeFileSync(path.join(f.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  return mergeBranch({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', cardId: CARD, hiveRoot: f.hiveRoot, outboxDir: f.outboxDir });
};
const card = (over) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', branch: BRANCH, brief: 'b', tokens: T_SAME, ...over });

test('worker-typed net same cannot carry an unrenderable PokeCamp head through the merge tool', (t) => {
  const f = fixture(t);
  const before = git('-C', f.repo, 'rev-parse', 'lime/local');
  const r = run(f, card());
  assert.equal(r.ok, false);
  assert.match(r.error, /needs Lime's approval \(ask_lime on_approve\).*cannot be rendered/);
  assert.equal(git('-C', f.repo, 'rev-parse', 'lime/local'), before, 'nothing merged');
});

test('a card that carries the approval still merges an unrenderable head', (t) => {
  const f = fixture(t);
  const r = run(f, card({ tokens: { ...T_SAME, limeApproval: 'Lime approved in chat' } }));
  assert.equal(r.ok, true, r.error);
});

test('a non-PokeCamp card is not held', (t) => {
  const f = fixture(t);
  const r = run(f, card({ project: 'Other' }));
  assert.equal(r.ok, true, r.error);
});

// A setup that cannot render at all (no src or test-support in the repo, as in most merge fixtures) is environmental: the
// base cannot render either, so the head is not the one that broke the prompts and nothing is held.
test('a repo that cannot render prompts at all does not hold the head', (t) => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'loei0a-plain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git('-C', repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-q', '-m', 'base');
  const wt = path.join(root, 'wt');
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
  fs.mkdirSync(path.join(wt, 'src', 'main'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'main', 'messageTemplates.ts'), 'export const = ;\n');
  git('-C', wt, 'add', '.');
  git('-C', wt, 'commit', '-q', '-m', 'work');
  const hiveRoot = path.join(root, 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'agents', 'god', 'outbox'), { recursive: true });
  const f = { repo, wt, hiveRoot, outboxDir: path.join(hiveRoot, 'agents', 'god', 'outbox') };
  const r = run(f, card());
  assert.equal(r.ok, true, r.error);
});
