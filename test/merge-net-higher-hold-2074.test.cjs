'use strict';

// Card 2074: the Boss's merge tool runs the same prompt-text / net-higher hold the close runs,
// and a close the hold refuses leaves the card exactly as it was.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { renderableRepo, toolDescriptionGrows } = require('../test-support/renderable-repo.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const CARD = 'camp-2074';
const BRANCH = 'worker/camp-2074';
const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change' };
const T_APPROVED = { ...T_SAME, limeApproval: 'Lime approved in chat' };

// A renderable repo on lime/local (card 2200); the worker branch grows a camp MCP tool description.
function fixture(t, { merged = false } = {}) {
  const { repo, wt } = renderableRepo(t, toolDescriptionGrows, { branch: BRANCH });
  const tmp = path.dirname(repo);
  if (merged) {
    // The target moved first, so the merge was a cherry-pick: the branch tip is not an ancestor of the target.
    fs.writeFileSync(path.join(repo, 'other.txt'), 'other');
    git('-C', repo, 'add', 'other.txt');
    git('-C', repo, 'commit', '-qm', 'target moved');
    git('-C', repo, 'cherry-pick', BRANCH);
  }
  const hiveRoot = path.join(tmp, 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'agents', 'god', 'outbox'), { recursive: true });
  return { tmp, repo, wt, hiveRoot, outboxDir: path.join(hiveRoot, 'agents', 'god', 'outbox') };
}

const card = (over) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', branch: BRANCH, brief: 'b', tokens: T_SAME, ...over });
const mergeIt = (f, cardId = CARD) => mergeBranch({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', cardId, hiveRoot: f.hiveRoot, outboxDir: f.outboxDir });

test('merge with cardId refuses a PokeCamp branch that adds prompt text, naming the approval path', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card()] }));
  const before = git('-C', f.repo, 'rev-parse', 'lime/local');
  const r = mergeIt(f);
  assert.equal(r.ok, false);
  assert.match(r.error, /needs Lime's approval \(ask_lime on_approve\)/);
  assert.equal(git('-C', f.repo, 'rev-parse', 'lime/local'), before, 'nothing merged');
});

test('merge with cardId goes through when the card carries the approval', (t) => {
  for (const over of [{ approvalRequired: false, netHigherHeld: true }, { tokens: T_APPROVED }]) {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card(over)] }));
    assert.equal(mergeIt(f).ok, true);
  }
});

test('merge without a PokeCamp card, or on a non-PokeCamp card, is not held', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card({ project: 'WWR' })] }));
  assert.equal(mergeIt(f).ok, true);
});

test('a Boss close the net-higher hold refuses leaves tasks.json exactly as it was', async (t) => {
  const f = fixture(t, { merged: true });
  const home = path.join(f.tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: f.repo } });
  hive.writeTasks([card({ worktree: f.wt, brief: ['Work:', '1. do it'].join(String.fromCharCode(10)) })]);
  const snapshot = JSON.stringify(hive.tasks().tasks[0]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'god', 'outbox', 'close.json'), JSON.stringify({
    to: 'harness', act: 'task-patch', body: { id: CARD, status: 'done', result: 'merged', coverage: [{ step: 1, evidence: 'test/x.test.cjs' }, { step: 2, evidence: 'commit abc' }] }
  }));
  hive.routeOnce();
  hive.routeOnce();
  const after = hive.tasks().tasks[0];
  assert.notEqual(after.status, 'done', 'a refused close is not applied');
  assert.equal(after.result, undefined, 'no close field survives the refusal');
  assert.equal(after.coverage, undefined);
  const { approvalRequired, netHigherHeld, ...rest } = after;
  const { approvalRequired: a0, netHigherHeld: n0, ...rest0 } = JSON.parse(snapshot);
  assert.deepEqual(rest, rest0);
});
