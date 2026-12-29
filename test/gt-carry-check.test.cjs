'use strict';

require('../test-support/fixture-identity.cjs');

// Lime 2026-12-22: a carried WWR green lands a commit no gate run covered, so Core compiles on that commit first,
// without Unity, when either side touched Core source. A rename in one file and a new call to the old name in
// another merge cleanly and pass every other refusal in gtGreenCarry.ts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { TARGET, BRANCH, GREEN, git, plainGit, commit, runsAfterMove } = require('../test-support/wwr-gate-floor.cjs');

const { touchesCoreSource } = loadTs('src/main/gtCarryCheck.ts');
const { runGtCoreCheck, setGtEditModeRunner } = loadTs('src/main/gtMergeSuite.ts');

const PASS = [];
const VIEW = 'Assets/_Project/Scripts/View.cs';
const moveCore = (f) => commit(f.repo, 'Core/Rules.cs', 'rules two\n');
const moveView = (f) => commit(f.repo, VIEW, 'view two\n');
/** Replaces the floor's Core change on the branch with one only Unity reads. */
const assetsOnlyBranch = (f) => {
  git('-C', f.wt, 'reset', '-q', '--hard', TARGET);
  commit(f.wt, 'Assets/_Project/Scripts/Panel.cs', 'panel\n');
};
const compileError = (line) => `/gate/tree/Core/${line}`;

/** Core as a compiler reads it: Core/Caller.cs may only call the name Core/Rules.cs defines. */
const compileCore = (repo, at) => {
  const read = (file) => plainGit(repo, ['show', `${at}:${file}`]);
  const caller = read('Core/Caller.cs');
  const defined = read('Core/Rules.cs').stdout.trim();
  if (caller.status === 0 && caller.stdout.trim() !== `calls ${defined}`) return [compileError("Caller.cs(1,1): error CS0103: The name 'rules' does not exist in the current context")];
  return PASS;
};

test('gt-carry-check: Core rename plus old-name call on the target never lands on the carried green', async (t) => {
  const { f, next, evidence } = await runsAfterMove(t, (f) => commit(f.repo, 'Core/Caller.cs', 'calls rules\n'), undefined, {
    before: (f) => commit(f.wt, 'Core/Rules.cs', 'laws\n'),
    coreCheck: async (repo, at) => compileCore(repo, at),
    arm: (c) => { c.hive.gtSuiteRunner = async (plan) => { c.runs.push(plan); return { ok: false, reason: 'WWR gate: Core does not compile', failing: ['Core: build'] }; }; }
  });
  assert.equal(git('-C', f.repo, 'show', `${evidence.candidate}:Core/Rules.cs`), 'laws', 'the merge is clean and holds the rename');
  assert.equal(git('-C', f.repo, 'show', `${evidence.candidate}:Core/Caller.cs`), 'calls rules', 'and the call to the old name');
  assert.equal(evidence.result.ok, false, 'the gate\'s own verdict answers, not the older green');
  assert.equal(next.runs.length, 1);
  assert.equal(next.rows('gt-green-carried').length, 0);
  assert.deepEqual(next.rows('gt-green-dropped').map((e) => e.reason), ['core-check-failed']);
});

/** A quit or restart drain waits on these: a check that has ended must hold neither. */
const assertNoLaneRun = (hive) => {
  assert.equal(hive.suiteLaneRuns.size, 0);
  assert.equal(hive.batchGateRun, null);
};

/** A green run, a move, and the next job: `c.dropped` names why the full gate runs, else the green is carried. */
const carryCase = (c) => async (t) => {
  const { next, evidence } = await runsAfterMove(t, c.move, undefined, { before: c.before, coreCheck: c.coreCheck });
  assertNoLaneRun(next.hive);
  assert.deepEqual(next.coreChecks, c.checks ? [evidence.candidate] : [], 'on the commit about to land');
  const carried = next.rows('gt-green-carried');
  const dropped = next.rows('gt-green-dropped');
  assert.equal(evidence.result.ok, true);
  if (!c.dropped) {
    assert.equal(next.runs.length, 0);
    assert.equal(dropped.length, 0, JSON.stringify(dropped));
    assert.deepEqual(carried.map((e) => e.coreCheck), [c.checks ? 'passed' : undefined]);
    return;
  }
  assert.deepEqual(next.runs.map((r) => r.candidate), [evidence.candidate]);
  assert.equal(evidence.result.line, GREEN, 'the line is the full gate\'s own');
  assert.equal(carried.length, 0);
  assert.deepEqual(dropped.map((e) => [e.reason, e.candidate, typeof e.coreCheckMs]), [[c.dropped, evidence.candidate, 'number']]);
  for (const [key, value] of Object.entries(c.row ?? {})) assert.deepEqual(dropped[0][key], value, key);
  assert.equal(next.rows('gt-lane-output').length, c.outputs ?? 0);
};

const BUILD_ERROR = [compileError('A.cs(1,1): error CS0103: no')];
const SPAWN_ERROR = 'the Core build failed with no compile error (spawn dotnet ENOENT)';

test('gt-carry-check: neither side touched Core: no check, and the green is carried', carryCase({ before: assetsOnlyBranch, move: moveView, checks: 0 }));
test('gt-carry-check: the target touched Core: the check runs, and the green is carried', carryCase({ before: assetsOnlyBranch, move: moveCore, checks: 1 }));
test('gt-carry-check: the tested change touched Core: the check runs, and the green is carried', carryCase({ move: moveView, checks: 1 }));
test('gt-carry-check: Core does not compile: the full gate runs (core-check-failed)', carryCase({ move: moveCore, checks: 1, coreCheck: async () => BUILD_ERROR, dropped: 'core-check-failed', row: { failing: BUILD_ERROR } }));
test('gt-carry-check: the check cannot run: the full gate runs (core-check-not-run)', carryCase({ move: moveCore, checks: 1, coreCheck: async () => { throw new Error(`${SPAWN_ERROR}\n--- dotnet stderr (last 1 lines)\nnone`); }, dropped: 'core-check-not-run', row: { error: SPAWN_ERROR }, outputs: 1 }));
test('gt-carry-check: dotnet ends at its own limit: the full gate runs (core-check-timed-out)', carryCase({ move: moveCore, checks: 1, coreCheck: async () => { throw Object.assign(new Error('dotnet timed out'), { killed: true }); }, dropped: 'core-check-timed-out' }));

test('a check past its time limit is stopped and the full gate runs', async (t) => {
  let signal;
  const { next } = await runsAfterMove(t, moveCore, undefined, {
    arm: (c) => { c.hive.gtCoreCheckTimeoutMs = 1; },
    coreCheck: (_repo, _at, stop) => { signal = stop; return new Promise(() => {}); }
  });
  assertNoLaneRun(next.hive);
  assert.equal(signal.reason.deadline, true, 'the build was told to stop');
  assert.deepEqual(next.rows('gt-green-dropped').map((e) => e.reason), ['core-check-timed-out']);
  assert.equal(next.runs.length, 1);
});

test('gt-carry-check: a quit drain sees the check as a WWR lane run', async (t) => {
  let hive;
  let seen;
  const { f, evidence } = await runsAfterMove(t, moveCore, undefined, {
    arm: (c) => { hive = c.hive; },
    coreCheck: async () => {
      seen = { waitedFor: hive.batchGateRun !== null, runs: [...hive.suiteLaneRuns].map((r) => [r.lane, r.repo, r.candidate]) };
      return PASS;
    }
  });
  assert.deepEqual(seen, { waitedFor: true, runs: [['gt', f.repo, evidence.candidate]] });
  assert.equal(hive.suiteLaneRuns.size, 0);
  assert.equal(hive.batchGateRun, null);
});

/** A stand-in dotnet that runs the given shell script in the gate worktree, on a repo with the Core projects. */
const fakeDotnet = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-carry-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, 'bin');
  const repo = path.join(home, 'wwr');
  for (const dir of [bin, path.join(repo, 'Core.Tests')]) fs.mkdirSync(dir, { recursive: true });
  const oldPath = process.env.PATH;
  const oldOff = process.env.MD_NO_AGENT_SCOPE;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  process.env.MD_NO_AGENT_SCOPE = '1';
  // The gate worktree outlives its run, so it goes in this test's home or the suite leaks it.
  setGtEditModeRunner(null, home);
  t.after(() => {
    setGtEditModeRunner(null);
    process.env.PATH = oldPath;
    if (oldOff === undefined) delete process.env.MD_NO_AGENT_SCOPE; else process.env.MD_NO_AGENT_SCOPE = oldOff;
  });
  const run = (...args) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]).status, 0);
  run('init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'Core.Tests', 'Core.Tests.csproj'), '<Project />');
  run('add', '.');
  run('commit', '-q', '-m', 'first');
  return { repo, dotnet: (script) => fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\n${script}\n`, { mode: 0o755 }) };
};

test('gt-carry-check: the check builds the Core tests project (exit 0 and 1), with no tests run and no Unity', { skip: process.platform !== 'linux', timeout: 30_000 }, async (t) => {
  const f = fakeDotnet(t);
  f.dotnet('[ "$1" = build ] && case "$2" in */Core.Tests/Core.Tests.csproj) exit 0;; esac; echo "wrong: $*"; exit 1');
  assert.deepEqual(await runGtCoreCheck(f.repo, 'master'), []);
  f.dotnet('echo "/x/Core/A.cs(1,1): error CS0103: no"; exit 1');
  assert.deepEqual(await runGtCoreCheck(f.repo, 'master'), ['/x/Core/A.cs(1,1): error CS0103: no']);
  f.dotnet('echo "error NU1301: no source"; exit 1');
  await assert.rejects(runGtCoreCheck(f.repo, 'master'), /failed with no compile error .*NU1301/);
});

const CARD = 'c';
const card = (over = {}) => ({
  id: CARD, title: 'Card', assignee: 'w1', status: 'doing', project: 'WWR', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
  dependsOn: [], createdAt: '2026-12-11T09:00:00Z', brief: '', notes: '', result: '', ...over
});
const withCard = { seed: (hive) => hive.writeTasks([card()]), meta: { cardId: CARD } };
/** The saved greens whose base is the target as it stands: what a later replay would read as exact. */
const savedOnTarget = (hive, repo) => {
  const base = git('-C', repo, 'rev-parse', TARGET);
  return Object.keys(hive.loadSavedGreenSuites()).filter((key) => key.split('\0')[1] === base);
};

test('a passing check on unchanged inputs carries the green of a card', async (t) => {
  const { next } = await runsAfterMove(t, moveCore, undefined, { ...withCard });
  assert.deepEqual(next.rows('gt-green-carried').map((e) => e.coreCheck), ['passed']);
  assert.equal(next.runs.length, 0);
});

/** What may change under a green while Core builds: every refusal made before the build has to be asked again. */
const during = {
  'the branch got a commit': ({ f }) => commit(f.wt, 'Core/Later.cs', 'later\n'),
  'the target moved': ({ f }) => commit(f.repo, 'Core/Later.cs', 'later\n'),
  'the card was closed': ({ hive }) => hive.writeTasks([card({ status: 'done' })]),
  'the card was reassigned': ({ hive }) => hive.writeTasks([card({ assignee: 'w2' })]),
  'the tip was declined': ({ hive, f, at }) => hive.batchDeclinedTips.add(`${f.repo}\0${at}`),
  'a batch judged the tree': ({ hive, f, at }) => hive.gtBatchVerdicts.set(`${f.repo}\0${git('-C', f.repo, 'rev-parse', `${at}^{tree}`)}`, { ok: false, reason: 'batch red', failing: ['Core: batch'] })
};
for (const [name, change] of Object.entries(during)) {
  test(`${name} during the check: the green is neither carried nor saved`, async (t) => {
    let hive;
    let floorOf;
    let base;
    const { next } = await runsAfterMove(t, (f) => { moveCore(f); floorOf = f; base = git('-C', f.repo, 'rev-parse', TARGET); }, undefined, {
      ...withCard,
      arm: (c) => { hive = c.hive; },
      coreCheck: async (_repo, at) => { change({ hive, f: floorOf, at }); return PASS; }
    });
    assert.equal(next.rows('gt-green-carried').length, 0);
    assert.deepEqual(next.rows('gt-green-dropped').map((e) => e.reason), ['stale-after-check']);
    if (next.runs.length === 0) assert.deepEqual(Object.keys(hive.loadSavedGreenSuites()).filter((key) => key.split('\0')[1] === base), []);
  });
}

test('nothing is saved for the moved target until the build has passed', async (t) => {
  let hive;
  let repo;
  let during;
  await runsAfterMove(t, (f) => { repo = f.repo; moveCore(f); }, undefined, {
    arm: (c) => { hive = c.hive; },
    coreCheck: async () => { during = savedOnTarget(hive, repo); return PASS; }
  });
  assert.deepEqual(during, []);
  assert.equal(savedOnTarget(hive, repo).length > 0, true, 'and it is saved after');
});

test('a failed build leaves nothing saved for the moved target when the full gate starts', async (t) => {
  let repo;
  let atGate;
  await runsAfterMove(t, (f) => { repo = f.repo; moveCore(f); }, undefined, {
    coreCheck: async () => [compileError('A.cs(1,1): error CS0103: no')],
    arm: (c) => { c.hive.gtSuiteRunner = async () => { atGate = savedOnTarget(c.hive, repo); return { ok: true, line: GREEN }; }; }
  });
  assert.deepEqual(atGate, []);
});

test('a check whose limit ends while it waits for the gate worktree never builds', { skip: process.platform !== 'linux', timeout: 30_000 }, async (t) => {
  const f = fakeDotnet(t);
  const builds = path.join(path.dirname(f.repo), 'builds');
  const release = path.join(path.dirname(f.repo), 'release');
  assert.equal(spawnSync('mkfifo', [release]).status, 0);
  f.dotnet(`echo build >> '${builds}'; cat '${release}' >/dev/null`);
  const first = runGtCoreCheck(f.repo, 'master');
  const limit = new AbortController();
  const queued = assert.rejects(runGtCoreCheck(f.repo, 'master', limit.signal), /cancelled/);
  limit.abort(new Error('past its limit'));
  await fs.promises.writeFile(release, '');
  assert.deepEqual(await first, []);
  await queued;
  assert.equal(fs.readFileSync(builds, 'utf8'), 'build\n');
});

test('touchesCoreSource: Core projects and what a .NET build reads, never what Unity reads', () => {
  for (const yes of ['Core/Rules.cs', 'Core/Data/table.json', 'Core.Tests/Core.Tests.csproj', 'Core.Learn/X.cs', 'Directory.Build.props', 'global.json', 'NuGet.config', 'Tools/Shared/Linked.cs']) assert.equal(touchesCoreSource([yes]), true, yes);
  for (const no of [VIEW, 'Assets/Plugins/GravityTactics.Core.dll', 'Packages/manifest.json', 'ProjectSettings/ProjectSettings.asset', 'docs/a.md', '.claude/hooks/guard.sh']) assert.equal(touchesCoreSource([no]), false, no);
  assert.equal(touchesCoreSource([]), false);
  assert.equal(touchesCoreSource([VIEW, 'Core/Rules.cs']), true);
});
