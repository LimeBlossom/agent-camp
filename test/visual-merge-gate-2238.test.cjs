'use strict';

// Card task-20261207144828-2238, paths 2 and 3: the Boss's merge tool honours the same Lime-approval gate as the
// auto-merge and close paths, and a cherry-picked branch with a recorded merge counts as integrated.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');
const { cardBranchIntegrated, needsLimeApproval } = loadTs('src/main/harnessFfMerge.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'hoho-visual-card';
const BRANCH = 'w1/' + CARD;
const TARGET = 'lime/local';

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

// A repo whose target moved after the branch forked, so a merge of the branch must cherry-pick.
function fixture(t, card) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-merge-gate-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const hive = path.join(root, 'hive');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(hive, { recursive: true });
  git(repo, 'init', '-q', '-b', TARGET);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'branch', BRANCH);
  fs.writeFileSync(path.join(repo, 'moved.txt'), 'moved\n');
  git(repo, 'add', 'moved.txt');
  git(repo, 'commit', '-qm', 'target moved');
  git(repo, 'checkout', '-q', BRANCH);
  fs.writeFileSync(path.join(repo, 'work.txt'), 'work\n');
  git(repo, 'add', 'work.txt');
  git(repo, 'commit', '-qm', 'work');
  git(repo, 'checkout', '-q', TARGET);
  fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, project: 'PokeCamp', status: 'doing', assignee: 'w1', branch: BRANCH, ...card }] }));
  return { repo, hive };
}

const merge = ({ repo, hive }) => mergeBranch({ repo, branch: BRANCH, target: TARGET, cardId: CARD, hiveRoot: hive });
const visualAsk = (a) => ({ q: 'Which HUD?\n\n![a](/x/a.png)', a, answeredAt: '2026-12-07T13:25:00Z' });

test('the merge tool refuses a visual-judgment card with no approval', (t) => {
  const fx = fixture(t, { kind: 'visual-judgment' });
  const res = merge(fx);
  assert.equal(res.ok, false);
  assert.match(res.error, /approval pending/);
  assert.equal(git(fx.repo, 'log', '--format=%s', '-1'), 'target moved', 'nothing was cherry-picked');
});

test('the merge tool refuses a card whose last visual ask was answered with a rework', (t) => {
  const fx = fixture(t, { humanQA: [visualAsk('neither, buttons broken')] });
  assert.match(merge(fx).error ?? '', /approval pending/);
});

test('the merge tool refuses a card with an open ask', (t) => {
  const fx = fixture(t, { humanQA: [{ q: 'Merge it?', askedAt: 't0' }] });
  assert.match(merge(fx).error ?? '', /approval pending/);
});

test('the merge tool merges a card with no approval need', (t) => {
  const fx = fixture(t, { humanQA: [visualAsk('good')] });
  const res = merge(fx);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.mode, 'cherry-pick');
});

test('the merge tool merges a held card once Lime\'s approval covers the branch head', (t) => {
  const fx = fixture(t, { kind: 'visual-judgment' });
  const head = git(fx.repo, 'rev-parse', BRANCH);
  const tasks = JSON.parse(fs.readFileSync(path.join(fx.hive, 'tasks.json'), 'utf8'));
  tasks.tasks[0].approvalHeldAt = '2026-12-07T00:00:00Z';
  tasks.tasks[0].limeApproval = { head, patchIds: [], answeredAt: '2026-12-07T00:24:08Z' };
  fs.writeFileSync(path.join(fx.hive, 'tasks.json'), JSON.stringify(tasks));
  const res = merge(fx);
  assert.equal(res.ok, true, res.error);
});

test('a cherry-picked branch with its landed merge recorded counts as integrated', (t) => {
  const fx = fixture(t, {});
  const res = merge(fx);
  assert.equal(res.ok, true, res.error);
  const landed = git(fx.repo, 'rev-parse', TARGET);
  const card = { id: CARD, project: 'PokeCamp', branch: BRANCH, merges: [{ sha: landed, repo: fx.repo, target: TARGET }] };
  const deps = { repos: { Camp: fx.repo } };
  assert.equal(needsLimeApproval({ ...card, kind: 'visual-judgment' }), true);
  assert.equal(cardBranchIntegrated(card, deps), true);
});

test('a cherry-picked branch with no recorded merge is not integrated', (t) => {
  const fx = fixture(t, {});
  assert.equal(merge(fx).ok, true);
  const card = { id: CARD, project: 'PokeCamp', branch: BRANCH };
  const deps = { repos: { Camp: fx.repo } };
  assert.equal(cardBranchIntegrated(card, deps), false);
});
