'use strict';

// Card 537, built files: a DLL that merges without a conflict can lack the other side's source, so the gate builds it from
// the merge. The "DLL" here is its source files joined, so a test reads which source and which command made it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { test, commit, floor, git, put } = require('../test-support/approved-merge-fixture.cjs');
const { cleanMerge } = require('../test-support/own-merge-fixture.cjs');
const { GREEN, RED, branchWithMerge, moveTarget, parentsOf, gateOn, approve, retryHeld, rebaseDone, actionFor, rows, tipOf, headOf, describe } = require('../test-support/approved-merge-commits-fixture.cjs');
const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');

const DLL = 'lib/core.dll';
const throws = () => { throw new Error('the gate host went away'); };
const joined = (dir) => ['a', 'b'].map((n) => fs.readFileSync(path.join(dir, `core/${n}.txt`), 'utf8')).join('');

/** The branch changed core/a.txt and rebuilt the DLL; the target then changed core/b.txt and did not, so git merges them clean. */
async function staleDll(t, verdict) {
  const repos = branchWithMerge(t, { before: (r) => {
    commit(r.repo, 'core/a.txt', 'a1\n');
    commit(r.repo, 'core/b.txt', 'b1\n');
    commit(r.repo, DLL, 'v1\na1\nb1\n');
  } });
  commit(repos.wt, 'core/a.txt', 'a2\n');
  commit(repos.wt, DLL, 'v1\na2\nb1\n');
  const f = await floor(t, repos);
  // Counts the builds that ran the command, outside every worktree.
  const builds = path.join(repos.tmp, 'builds');
  fs.writeFileSync(builds, '');
  const setting = { version: 'v1' };
  const gateBuiltFiles = () => ({ GT: { files: [DLL], sources: ['core/'], command: ['bash', '-c', `echo x >> '${builds}'; { echo ${setting.version}; cat core/a.txt core/b.txt; } > ${DLL}`] } });
  const gate = gateOn(f, repos, { verdict, deps: { gateBuiltFiles } });
  const start = moveTarget(repos, 'core/b.txt', 'b2\n');
  return { repos, f, gate, start, setting, built: () => fs.readFileSync(builds, 'utf8').split('\n').length - 1 };
}
const dllAt = (repos) => git('-C', repos.repo, 'show', `HEAD:${DLL}`);
/** The landed head is one commit of built files on the merge of `start` and the approved tip, and its DLL is current. */
function assertBuiltLanded({ repos, f, gate }, start, version = 'v1') {
  assert.equal(f.get().status, 'done');
  const [merge, ...more] = parentsOf(repos, f.head());
  assert.deepEqual(more, []);
  assert.deepEqual(parentsOf(repos, merge), [start, tipOf(repos)]);
  assert.equal(git('-C', repos.repo, 'diff', '--name-only', merge, 'HEAD'), DLL);
  assert.equal(gate.runs.at(-1).candidate, f.head(), 'the gate ran on the commit that landed');
  assert.equal(dllAt(repos), `${version}\n${joined(repos.repo)}`.trim());
}

test('rebuilt commit lands: a DLL that merged clean but lacks the new source is built again', async (t) => {
  const s = await staleDll(t);
  await approve(s.f);
  assertBuiltLanded(s, s.start);
  assert.match(dllAt(s.repos), /a2\nb2/);
  assert.equal(s.built(), 1);
});

test('merged source that does not compile goes to the worker with the compiler lines, before any gate run', async (t) => {
  const s = await staleDll(t);
  s.f.hive.setFfMergeDeps({ ...s.f.hive.ffMergeDeps, gateBuiltFiles: () => ({ GT: { files: [DLL], sources: ['core/'], command: ['bash', '-c', 'echo "$PWD/core/a.txt(1,1): error CS0103: no such name"; exit 1'] } }) });
  await approve(s.f);
  assert.equal(s.f.head(), s.start);
  assert.equal(s.gate.runs.length, 0);
  assert.match(rows(s.f, 'approved-merge-rebase').at(-1)?.why ?? '', /CS0103/);
});

test('red run, then target moves with new Core source: the retry builds again and the landed DLL is from the new source', async (t) => {
  const s = await staleDll(t, (_plan, n) => (n === 1 ? RED : GREEN));
  await approve(s.f);
  assert.equal(s.gate.runs.length, 1);
  const start = moveTarget(s.repos, 'core/b.txt', 'b3\n');
  await rebaseDone(s.f);
  assertBuiltLanded(s, start);
  assert.match(dllAt(s.repos), /a2\nb3/);
  assert.equal(s.built(), 2);
});

describe('moved target without source change reuses the build; the same moved target with the build command changed in the setting builds again, and the landed DLL is from the new command; same for an unmoved target', () => {
  for (const moved of [true, false]) for (const changed of [false, true]) {
    test(`a stored build, the target ${moved ? 'moved without a source change' : 'unmoved'}, the build command ${changed ? 'changed: built again' : 'the same: reused'}`, async (t) => {
      const s = await staleDll(t, throws);
      await approve(s.f);
      assert.equal(s.gate.runs.length, 1);
      assert.equal(s.built(), 1);
      const start = moved ? moveTarget(s.repos, 'notes.txt') : s.start;
      if (changed) s.setting.version = 'v2';
      s.gate.verdict = () => GREEN;
      await retryHeld(s.f);
      assertBuiltLanded(s, start, changed ? 'v2' : 'v1');
      assert.equal(s.built(), changed ? 2 : 1);
    });
  }
});

test('any other changed path is refused: the gate may add the built files only', async (t) => {
  const repos = branchWithMerge(t);
  const start = moveTarget(repos);
  /** A commit on the candidate that also writes `rel`. */
  const commitOn = (candidate, rel) => {
    const dir = path.join(repos.tmp, 'gate');
    git('-C', repos.repo, 'worktree', 'add', '-q', '--detach', dir, candidate);
    put(dir, DLL, 'built\n');
    git('-C', dir, 'add', '-A');
    if (rel) commit(dir, rel, 'slipped in\n');
    else git('-C', dir, 'commit', '-qm', 'built');
    const head = git('-C', dir, 'rev-parse', 'HEAD');
    git('-C', repos.repo, 'worktree', 'remove', '--force', dir);
    return head;
  };
  const attempt = async (rel) => {
    const gateFor = () => ({ builtFiles: [DLL], run: async ({ candidate }) => ({ ok: true, head: commitOn(candidate, rel) }) });
    const out = attemptApprovedMerge(actionFor(repos), undefined, undefined, [], undefined, { gateFor, stands: () => true });
    assert.equal(out.kind, 'tests-pending', out.reason);
    return out.done;
  };
  const refused = await attempt('src/slipped.txt');
  assert.equal(refused.kind, 'exception');
  assert.match(refused.reason, /src\/slipped\.txt/);
  assert.equal(headOf(repos), start);
  const landed = await attempt(null);
  assert.equal(landed.kind, 'merged', landed.reason);
  assert.equal(headOf(repos), landed.head);
});
