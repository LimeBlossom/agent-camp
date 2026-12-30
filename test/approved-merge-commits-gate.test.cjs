'use strict';

// Card 537, while the project gate runs on the merge: the target or the card changes under it, the gate fails, or another
// job waits for the lane. The changes are made from inside the gate run, so each one is in flight by construction.

const assert = require('node:assert/strict');
const { test, BRANCH, TARGET, commit, floor, git } = require('../test-support/approved-merge-fixture.cjs');
const { GREEN, RED, branchWithMerge, moveTarget, gateOn, approve, retryHeld, resume, everyPass, rework, decline, approveAgain, assertLanded, assertKept, rows, tipOf, describe } = require('../test-support/approved-merge-commits-fixture.cjs');

/** An approved merge branch on a moved target of a gated repo, ready for Lime's yes. */
async function gated(t, verdict) {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos, { verdict });
  const start = moveTarget(repos);
  return { repos, f, gate, start };
}
const throws = () => { throw new Error('the gate host went away'); };

test('the gate gets the old target as its base and the commit that lands', async (t) => {
  const { repos, f, gate, start } = await gated(t);
  await approve(f);
  assert.deepEqual(gate.runs.map((r) => [r.base, r.candidate]), [[start, f.head()]]);
  assertLanded(f, repos, start);
});

test('Camp\'s own repo runs the Camp suite on the commit that lands, not the scoped tests', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos, { camp: true });
  const runs = [];
  f.hive.campSuiteRunner = async (plan) => { runs.push(plan); return { ok: true, line: '# tests 1\n# pass 1\n# fail 0' }; };
  const start = moveTarget(repos);
  await approve(f);
  assert.deepEqual(runs.map((r) => [r.base, r.candidate]), [[start, f.head()]]);
  assertLanded(f, repos, start);
});

test('a red gate leaves the target and goes to the worker with its reason', async (t) => {
  const { f, gate, start } = await gated(t, () => RED);
  await approve(f);
  assert.equal(gate.runs.length, 1);
  assert.equal(f.head(), start);
  assert.ok(f.get().approveAction?.pendingRebase);
  assert.match(rows(f, 'approved-merge-rebase').at(-1).why, /1 test failed/);
});

describe('moved target and throwing gate keep the approval, and the retry lands', () => {
  for (const [what, verdict] of [['throws', throws], ['names no failing test', () => ({ ok: false, reason: 'WWR gate could not verify', failing: [] })]]) {
    test(`a gate that ${what} keeps the approval, and the retry lands`, async (t) => {
      const { repos, f, gate, start } = await gated(t, verdict);
      await approve(f);
      assert.equal(gate.runs.length, 1);
      assert.equal(f.head(), start);
      assertKept(f, 'test-run');
      gate.verdict = () => GREEN;
      await retryHeld(f);
      assertLanded(f, repos, start);
    });
  }

  describe('target moves during the run, also to a commit the branch already holds', () => {
    for (const [what, move] of [
      ['another commit', (repos) => moveTarget(repos, 'third.txt')],
      ['a commit the branch already holds', (repos) => { git('-C', repos.repo, 'reset', '-q', '--hard', 'HEAD~1'); return git('-C', repos.repo, 'rev-parse', 'HEAD'); }]
    ]) {
      test(`the target moves to ${what} during the run: it stays there, and the retry lands on it`, async (t) => {
        let moved;
        const { repos, f, gate } = await gated(t, () => { moved ??= move(repos); return GREEN; });
        await approve(f);
        assert.equal(gate.runs.length, 1);
        assert.equal(f.head(), moved);
        assertKept(f, 'git-race');
        await retryHeld(f);
        assert.equal(f.get().status, 'done');
        assert.equal(git('-C', repos.repo, 'merge-base', '--is-ancestor', tipOf(repos), 'HEAD'), '', 'the approved tip landed');
      });
    }
  });
});

// ---- The card changes during the run ----

const CHANGES = {
  'a Boss rework': rework,
  'a close': (f) => f.hive.patchTask('c', { status: 'done' }),
  'a decline': decline,
  'a reassignment': (f) => f.hive.patchTask('c', { assignee: 'w2' })
};
describe('one test per case (rework, close, decline, reassign, new ask, hold) with a green gate: target unchanged', () => {
  for (const [what, change] of Object.entries(CHANGES)) {
    test(`${what} during a green run: nothing lands then or on a later pass`, async (t) => {
      const { f, gate, start } = await gated(t, () => { change(f); return GREEN; });
      await approve(f);
      assert.equal(gate.runs.length, 1, 'the change came during the run');
      assert.equal(f.head(), start);
      assert.equal(rows(f, 'approved-merge-superseded').length, 1);
      assert.equal(rows(f, 'approved-merge').length, 0);
      assert.equal(f.hive.approvedRuns.size, 0, 'the repo is free');
      await everyPass(f);
      assert.equal(gate.runs.length, 1, 'no later pass runs the gate again');
      assert.equal(f.head(), start);
    });
  }

  test('a Boss hold during a green run keeps the merge off the target until it is lifted', async (t) => {
    const { repos, f, gate, start } = await gated(t, () => { f.hive.patchTask('c', { bossTriage: { at: new Date().toISOString(), reason: 'the Boss rules on the scope' } }); return GREEN; });
    await approve(f);
    assert.equal(gate.runs.length, 1);
    assert.equal(f.head(), start);
    assert.ok(f.get().approveAction && f.get().limeApproval, 'the approval stays');
    gate.verdict = () => GREEN;
    f.hive.patchTask('c', { bossTriage: undefined });
    await everyPass(f);
    assertLanded(f, repos, start);
  });

  describe('new ask approved mid-run, old run green, red and throwing: the new approval is intact and lands on the next pass', () => {
    for (const [ending, verdict] of [['green', () => GREEN], ['red', () => RED], ['throwing', throws]]) {
      test(`a new head is asked about and approved during a run that ends ${ending}: the new approval is untouched and lands`, async (t) => {
        let renewed;
        let atSettle;
        const { repos, f, gate, start } = await gated(t, (plan) => {
          if (renewed) { atSettle = { action: f.get().approveAction, mail: f.hive.inbox('w1').length, head: f.head() }; return GREEN; }
          commit(repos.wt, 'src/fix.txt', 'fixed\n');
          renewed = approveAgain(f, repos);
          return verdict(plan);
        });
        await approve(f);
        assert.equal(gate.runs.length, 2, 'the old run settling started the new approval');
        assert.equal(atSettle.head, start, 'the old head did not land');
        assert.deepEqual(atSettle.action, renewed, 'the old run wrote nothing to the new approval');
        assert.equal(atSettle.mail, 0);
        assertLanded(f, repos, start, renewed.head);
      });
    }
  });
});

/** Whether the WWR lane would start its next job now: a promise that has settled answers within one turn. */
const laneFree = async (f) => {
  let free = false;
  void f.hive.gtSuiteLane.then(() => { free = true; });
  await new Promise((next) => setImmediate(next));
  return free;
};

test('a queued job starts after a green, red, superseded and throwing gate; a green, red, throwing and superseded run each free the repo', async (t) => {
  for (const [ending, verdict] of Object.entries({ green: () => GREEN, red: () => RED, throwing: throws, superseded: (f) => { rework(f); return GREEN; } })) {
    let queued;
    let freeDuringRun;
    const { repos, f, gate, start } = await gated(t, async () => {
      if (queued) return GREEN;
      freeDuringRun = await laneFree(f);
      queued = new Promise((resolve) => {
        f.hive.queueCampSuite({ repo: repos.repo, kind: 'GT', target: TARGET, branch: 'other/job', worktree: repos.wt, candidate: other, base: start }, () => true, resolve);
      });
      return verdict(f);
    });
    const other = git('-C', repos.repo, 'commit-tree', `${start}^{tree}`, '-p', start, '-m', 'other job');
    git('-C', repos.repo, 'branch', 'other/job', other);
    await approve(f);
    assert.ok(queued, `${ending}: the approved run reached the gate`);
    assert.equal(f.hive.approvedRuns.size, 0, `${ending}: the repo is free`);
    assert.equal(freeDuringRun, false, `${ending}: the run holds the lane`);
    await queued;
    assert.equal(gate.runs.length, 2, `${ending}: the queued job ran`);
    assert.equal(gate.runs[1].base, f.head(), `${ending}: it read the target the approved run left`);
    assert.equal(f.head() === start, ending !== 'green', ending);
  }
});
