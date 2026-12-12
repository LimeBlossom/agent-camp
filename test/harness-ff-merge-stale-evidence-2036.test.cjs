'use strict';

// Card task-20261206053046-2045 (review of 2130e0e7a, card 2036): one direct unit test per staleEvidence branch in
// evaluateAndExecuteFfMerge. A Camp suite result counts only for the exact base and candidate it tested.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const head = (dir) => git('-C', dir, 'rev-parse', 'HEAD');

const GREEN = { ok: true, line: 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31' };
const RED = { ok: false, reason: 'runner keeps its output', failing: ['runner keeps its output'] };

/** A Camp-like repo on lime/local with one worker branch; the suite evidence is handed in by each test. */
function campFloor(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-stale-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'camp-wt');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'camp.txt', 'camp');
  const base = head(repo);
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'charmander/camp-fix', wt, 'lime/local');
  commit(wt, 'src/fix.txt', 'fix');
  return { repo, wt, base, tip: head(wt) };
}

const merge = (f, campSuite, extra = {}) => evaluateAndExecuteFfMerge({
  repo: f.repo, kind: 'Camp', branch: 'charmander/camp-fix', worktree: f.wt, text: '', cardId: 'camp-fix', campSuite, ...extra
});
/** The evidence a suite run for the floor's base and candidate would hand back. */
const evidence = (f, result = GREEN) => ({ repo: f.repo, base: f.base, candidate: f.tip, result });

test('staleEvidence: a pinned expectedHead never reruns when the target moved', (t) => {
  const f = campFloor(t);
  commit(f.repo, 'moved.txt', 'target moved after the suite');
  const movedBase = head(f.repo);
  const out = merge(f, evidence(f), { expectedHead: f.tip });
  assert.equal(out.pendingSuite, undefined, `a pinned head must not queue a rerun: ${JSON.stringify(out)}`);
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(head(f.repo), movedBase, 'nothing merged');
});

test('staleEvidence: a moved target with a green suite reruns on the new base', (t) => {
  const f = campFloor(t);
  commit(f.repo, 'moved.txt', 'target moved after the suite');
  const movedBase = head(f.repo);
  const out = merge(f, evidence(f));
  assert.ok(out.pendingSuite, `expected a rerun: ${JSON.stringify(out)}`);
  assert.equal(out.pendingSuite.base, movedBase, 'the rerun tests the moved target');
  assert.equal(out.pendingSuite.candidate, f.tip);
  assert.equal(head(f.repo), movedBase, 'nothing merged before the rerun');
});

test('staleEvidence: a moved target with a red suite declines without a rerun', (t) => {
  const f = campFloor(t);
  commit(f.repo, 'moved.txt', 'target moved after the suite');
  const movedBase = head(f.repo);
  const out = merge(f, evidence(f, RED));
  assert.equal(out.pendingSuite, undefined, `a red result must not queue a rerun: ${JSON.stringify(out)}`);
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(head(f.repo), movedBase, 'nothing merged');
});

test('staleEvidence: a moved candidate reruns on the new commit, whether the suite was green or red', (t) => {
  const f = campFloor(t);
  commit(f.wt, 'src/more.txt', 'worker commit after the suite');
  const newTip = head(f.wt);
  for (const result of [GREEN, RED]) {
    const out = merge(f, evidence(f, result));
    assert.ok(out.pendingSuite, `expected a rerun for ${result.ok ? 'green' : 'red'}: ${JSON.stringify(out)}`);
    assert.equal(out.pendingSuite.candidate, newTip, 'the rerun tests the moved worker commit');
    assert.equal(out.pendingSuite.base, f.base);
  }
  assert.equal(head(f.repo), f.base, 'nothing merged');
});

test('staleEvidence: an unmoved pair keeps a green suite and merges without a rerun', (t) => {
  const f = campFloor(t);
  const out = merge(f, evidence(f));
  assert.equal(out.pendingSuite, undefined, JSON.stringify(out));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(head(f.repo), f.tip, 'the verified commit landed on lime/local');
});
