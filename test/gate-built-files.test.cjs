'use strict';

require('../test-support/fixture-identity.cjs');

// WWR commits its Core DLLs. The gate builds them again from the merged source on real git, with a small build script
// whose "DLL" is the Core source joined together, so a test can read which source a DLL was made from.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { TARGET, BRANCH, SHARED_LINES, git, plainGit, floor, camp } = require('../test-support/wwr-gate-floor.cjs');

const { GATE_BUILT_FILES_DEFAULT, compileErrors, gateBuiltFiles } = loadTs('src/main/gateBuiltFiles.ts');
const { asyncGit, carryGateResolution } = loadTs('src/main/gateConflict.ts');
const { campTempPrefix, parseCampTempName, thisOwner } = loadTs('src/main/campTempDir.ts');
const { sweepTmpWorktrees } = loadTs('src/main/tmpWorktreeSweep.ts');

const [DLL, DEV_DLL] = GATE_BUILT_FILES_DEFAULT.GT.files;
const SCRIPT = 'scripts/build-core.sh';
/** A NUL first, so git treats the outputs as binary. Feature.cs using OLD_NAME after Rules.cs says RENAMED does not compile. */
const buildScript = (salt) => `#!/usr/bin/env bash
set -euo pipefail
if grep -qs OLD_NAME Core/Feature.cs && grep -qs RENAMED Core/Rules.cs; then
  for i in 1 2; do echo "$PWD/Core/Feature.cs(1,1): error CS0103: The name 'OLD_NAME' does not exist [$PWD/Core/Core.csproj]"; done
  exit 1
fi
mkdir -p Assets/Plugins Assets/_Project/Plugins/Editor
{ printf '\\0'; cat Core/*.cs; ${salt ? 'echo "salt $RANDOM$RANDOM$RANDOM"; ' : ''}} > ${DLL}
{ printf '\\0dev\\n'; cat Core/*.cs $(ls Core.Dev/*.cs 2>/dev/null); } > ${DEV_DLL}
`;

const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
/** Writes the files, builds the DLLs unless told not to, and commits it all. */
const change = (dir, files, { build = true } = {}) => {
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  if (build) {
    const r = spawnSync('bash', [SCRIPT], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  }
  git('-C', dir, 'add', '-A');
  git('-C', dir, 'commit', '-qm', Object.keys(files).join(' '));
};
const show = (repo, commit, file) => plainGit(repo, ['show', `${commit}:${file}`]).stdout;
/** The Core source of a commit, or another folder's, joined as the build script joins it. */
const source = (repo, commit, folder = 'Core/') => plainGit(repo, ['ls-tree', '--name-only', commit, folder]).stdout.split('\n').filter((f) => f.endsWith('.cs')).map((f) => show(repo, commit, f)).join('');
const tip = (repo, ref) => git('-C', repo, 'rev-parse', ref);
/** Core/Shared.cs with another first line, so two such edits conflict. */
const shared = (first) => [first, ...SHARED_LINES.slice(1)].join('\n') + '\n';
const assertBuilt = (repo, commit) => {
  assert.equal(show(repo, commit, DLL), `\0${source(repo, commit)}`, 'the DLL is built from this commit\'s source');
  assert.equal(show(repo, commit, DEV_DLL), `\0dev\n${source(repo, commit)}${source(repo, commit, 'Core.Dev/')}`, 'and so is the Dev DLL');
};

/** The WWR floor with a build script and DLLs built from it on the target, and the worker's branch reset to there. */
function wwr(t, { salt = false } = {}) {
  const f = floor(t);
  change(f.repo, { [SCRIPT]: buildScript(salt) });
  git('-C', f.wt, 'reset', '-q', '--hard', TARGET);
  return f;
}
/** A Camp process whose conflict agents are `agent`, or fail the run when none is given. */
async function gate(f, { agent, deps } = {}) {
  const c = await camp(f, undefined, deps ? { deps } : {});
  c.agents = [];
  c.hive.gateConflictAgent = async (request) => {
    c.agents.push(request);
    return agent ? agent(request) : { ok: false, reason: 'no agent expected' };
  };
  return c;
}

/** The card the gate keeps its records on, and its newest record. */
const addCard = (c) => c.hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'GravityTactics', branch: BRANCH, dependsOn: [], createdAt: '2026-12-22T09:00:00Z', brief: 'x', notes: '', result: '' }]);
const newest = (c) => c.hive.cardRecord('c').gateResolutions.at(-1);
const suiteOn = (c) => c.suite({ cardId: 'c' });
/** The WWR setting with some of its entry changed, as merge deps. */
const setting = (entry) => ({ deps: { gateBuiltFiles: () => ({ GT: { ...GATE_BUILT_FILES_DEFAULT.GT, ...entry } }) } });
const BOTH = [DLL, DEV_DLL].sort();
const tookOf = (record) => [...(record?.took ?? [])].sort();
const CANNOT_RUN = ['bash', '-c', 'exit 3'];
const NO_COMPILE = ['bash', '-c', 'echo "$PWD/Core/Shared.cs(1,1): error CS0103: no such name"; exit 1'];
/** Agents that merge Core/Shared.cs, and the Dev DLL too when it is handed to them as a file to merge. */
const mergesShared = (request) => {
  if (request.role === 'reviewer') return { ok: true, text: 'VERDICT: {"ok": true, "why": "keeps both"}' };
  write(request.cwd, 'Core/Shared.cs', shared('worker and target one'));
  if (request.prompt.includes(DEV_DLL)) write(request.cwd, DEV_DLL, 'dev from both\n');
  return { ok: true, text: 'kept both' };
};
/** Core/Shared.cs changed on both sides, and the DLLs with it on the sides named. */
const conflictInShared = (f, { branchDlls = true, targetDlls = true } = {}) => {
  change(f.wt, { 'Core/Shared.cs': shared('worker one') }, { build: branchDlls });
  change(f.repo, { 'Core/Shared.cs': shared('target one') }, { build: targetDlls });
};
/** The newest DLL row says a build ran: no stored head and no earlier build's DLLs were taken. */
const assertRanBuild = (c, why) => {
  const row = c.rows('gate-built-files-rebuilt').at(-1);
  assert.deepEqual([row?.reused, row?.builtFrom], [undefined, undefined], why);
};
const assertResolvedAgain = (c, why) => {
  assert.deepEqual(c.agents.map((a) => a.role), ['resolver', 'reviewer'], why);
};

test('two branches that both change Core: only the DLLs conflict, and the gate builds them from the merged source with no agent', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  change(f.repo, { 'Core/Rules.cs': 'rules two\n' });
  const original = tip(f.repo, BRANCH);
  const base = tip(f.repo, TARGET);
  const c = await gate(f);
  const e = await c.suite();
  assert.equal(e.result?.ok, true, JSON.stringify(e));
  assert.deepEqual(c.agents, [], 'no resolver or reviewer ran');
  assert.deepEqual(c.runs.map((r) => r.candidate), [e.candidate], 'the suite ran once, on the rebuilt commit');
  assert.equal(e.base, base);
  assert.equal(e.rebasedFrom, original);
  assert.match(source(f.repo, e.candidate), /feature two\nrules two/);
  assertBuilt(f.repo, e.candidate);
  assert.deepEqual(git('-C', f.repo, 'diff', '--name-only', `${e.candidate}~1`, e.candidate).split('\n').sort(), [DLL, DEV_DLL].sort(), 'the gate commit holds only the DLLs');
  assert.equal(tip(f.repo, BRANCH), original, 'the worker ref is untouched');
  assert.equal(tip(f.repo, TARGET), base);
  assert.equal(git('-C', f.repo, 'status', '--porcelain'), '', 'nothing was built in the main tree');
  assert.equal(git('-C', f.repo, 'worktree', 'list').split('\n').length, 2, 'the scratch worktrees are gone');
  const rows = c.rows('gate-built-files-rebuilt');
  assert.deepEqual(rows.map((r) => [r.rebuilt, r.changed]), [[e.candidate, true]]);
});

test('a source file that conflicts beside the DLLs still goes to the resolver and reviewer, which never see a DLL', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Shared.cs': shared('worker one') });
  change(f.repo, { 'Core/Shared.cs': shared('target one') });
  const c = await gate(f, {
    agent: (request) => {
      if (request.role === 'reviewer') return { ok: true, text: 'VERDICT: {"ok": true, "why": "keeps both"}' };
      write(request.cwd, 'Core/Shared.cs', shared('worker and target one'));
      return { ok: true, text: 'kept both' };
    }
  });
  const e = await c.suite();
  assert.equal(e.result?.ok, true, JSON.stringify(e));
  assert.deepEqual(c.agents.map((a) => a.role), ['resolver', 'reviewer']);
  for (const a of c.agents) {
    assert.match(a.prompt, /Core\/Shared\.cs/);
    assert.doesNotMatch(a.prompt, /\.dll/);
  }
  assert.match(source(f.repo, e.candidate), /worker and target one/);
  assertBuilt(f.repo, e.candidate);
  assert.equal(e.resolution.verdict.why, 'keeps both');
});

test('a branch that rebases cleanly with DLLs from older source gets them rebuilt', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  change(f.repo, { 'Core/Rules.cs': 'rules two\n' }, { build: false });
  const c = await gate(f);
  const e = await c.suite();
  assert.equal(e.result?.ok, true, JSON.stringify(e));
  assert.equal(e.rebasedFrom, tip(f.repo, BRANCH), 'the evidence stands for the worker ref as it is now');
  assert.equal(tip(f.repo, `${e.candidate}~1`), tip(f.repo, BRANCH));
  assert.match(source(f.repo, e.candidate), /feature two\nrules two/);
  assertBuilt(f.repo, e.candidate);
});

test('a Core change committed without its DLLs gets them built', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' }, { build: false });
  const e = await (await gate(f)).suite();
  assert.notEqual(e.candidate, tip(f.repo, BRANCH));
  assertBuilt(f.repo, e.candidate);
});

test('DLLs that already match the source add no commit, and a branch that leaves Core alone starts no build', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  const c = await gate(f);
  const e = await c.suite();
  assert.equal(e.candidate, tip(f.repo, BRANCH));
  assert.equal(e.rebasedFrom, undefined);
  assert.deepEqual(c.rows('gate-built-files-rebuilt').map((r) => r.changed), [false]);

  const g = wwr(t);
  change(g.wt, { 'Assets/_Project/Scripts/View.cs': 'view two\n' }, { build: false });
  change(g.repo, { 'Core/Rules.cs': 'rules two\n' });
  const d = await gate(g);
  assert.equal((await d.suite()).candidate, tip(g.repo, BRANCH));
  assert.equal(d.rows('gate-built-files-rebuilt').length, 0);
});

test('merged source that does not compile declines the merge with the compiler lines, and no suite runs', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'uses OLD_NAME\n' });
  change(f.repo, { 'Core/Rules.cs': 'RENAMED\n' });
  const base = tip(f.repo, TARGET);
  const c = await gate(f);
  const e = await c.suite();
  assert.match(e.rebaseFailure, /does not compile.*: Core\/Feature\.cs\(1,1\): error CS0103: The name 'OLD_NAME' does not exist$/);
  assert.equal(c.runs.length, 0);
  assert.equal(tip(f.repo, TARGET), base);
  assert.equal(c.rows('gate-built-files-failed')[0].errors.length, 1, 'a line the compiler prints twice is shown once');
  assert.equal(git('-C', f.repo, 'worktree', 'list').split('\n').length, 2);
});

test('a stacked branch whose build declines or cannot run leaves the stack, so the next one resolves onto the target', async (t) => {
  const NEXT = 'w2/next';
  const cases = [
    { why: 'does not compile', files: { 'Core/Feature.cs': 'uses OLD_NAME\n' }, fails: async (run) => assert.match((await run).rebaseFailure, /does not compile/) },
    { why: 'cannot run', files: { [SCRIPT]: 'exit 3\n' }, fails: (run) => assert.rejects(run, /did not finish/) }
  ];
  for (const { why, files, fails } of cases) {
    const f = wwr(t);
    const nextWt = path.join(f.scratch, 'w2', 'wwr-worker');
    git('-C', f.repo, 'worktree', 'add', '-q', '-b', NEXT, nextWt, TARGET);
    change(f.wt, { 'Core/Shared.cs': shared('worker one') });
    change(f.wt, files, { build: false });
    change(nextWt, { 'Core/Shared.cs': shared('next one') });
    change(f.repo, { 'Core/Shared.cs': shared('target one'), 'Core/Rules.cs': 'RENAMED\n' });
    const base = tip(f.repo, TARGET);
    const c = await gate(f, {
      agent: (request) => {
        if (request.role === 'reviewer') return { ok: true, text: 'VERDICT: {"ok": true, "why": "keeps both"}' };
        write(request.cwd, 'Core/Shared.cs', shared('both kept'));
        return { ok: true, text: 'kept both' };
      }
    });
    const conflict = { files: ['Core/Shared.cs', DLL, DEV_DLL] };
    const stack = { repo: f.repo, target: TARGET, files: new Set(conflict.files), chain: Promise.resolve(), pending: 2, members: [], notes: [] };
    const resolve = (branch, worktree) => c.hive.resolveConflictAtGate({ repo: f.repo, kind: 'GT', target: TARGET, branch, worktree, candidate: tip(f.repo, branch), base }, { rebaseFailure: 'conflict', conflict }, undefined, undefined, stack);

    await fails(resolve(BRANCH, f.wt));
    assert.deepEqual(c.agents.map((a) => a.role), ['resolver', 'reviewer'], `${why}: its conflict was resolved before the build`);
    assert.deepEqual([stack.tip, stack.members, stack.notes], [undefined, [], []], why);

    const next = await resolve(NEXT, nextWt);
    assert.equal(next.rebaseFailure, undefined, why);
    assert.equal(next.base, base, `${why}: it stands on the target, not on the branch that failed`);
    assertBuilt(f.repo, next.candidate);
    assert.equal(stack.tip, next.candidate);
    assert.deepEqual(stack.members, [NEXT]);
    assert.deepEqual(stack.notes, [`${NEXT}: kept both`]);
    await c.hive.flushWrites();
  }
});

test('a build that fails without a compiler error, or writes no DLL, is a gate failure and never lands the old DLL', async (t) => {
  for (const [script, why] of [['exit 3\n', /did not finish/], ['true\n', /ended without writing Assets\/Plugins\/GravityTactics\.Core\.dll/]]) {
    const f = wwr(t);
    change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
    change(f.wt, { [SCRIPT]: script }, { build: false });
    const c = await gate(f);
    const e = await c.suite();
    assert.match(e.rebaseFailure, /Camp suite preparation failed/);
    assert.match(e.rebaseFailure, why);
    assert.equal(c.runs.length, 0);
    assert.equal(c.rows('gate-built-files-failed').length, 0, 'it is not blamed on the source');
  }
});

test('a rebuilt head is kept on the card and used again after a restart, also when each build gives other bytes', async (t) => {
  const f = wwr(t, { salt: true });
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  change(f.repo, { 'Core/Rules.cs': 'rules two\n' }, { build: false });
  const first = await gate(f);
  addCard(first);
  const a = await first.suite({ cardId: 'c' });
  const [record] = first.hive.cardRecord('c').gateResolutions;
  assert.equal(record.resolved, a.candidate);
  assert.equal(record.original, tip(f.repo, BRANCH));
  assert.deepEqual(record.builtFiles, [DLL, DEV_DLL]);

  const next = await gate(f);
  const b = await next.suite({ cardId: 'c' });
  assert.equal(b.candidate, a.candidate);
  assert.equal(b.result?.ok, true);
  assert.equal(next.runs.length, 0, 'the green of the first run still answers');
  assert.deepEqual(next.rows('gate-built-files-rebuilt').map((r) => r.reused === true), [false, true]);
});

test('a green survives a target move that leaves Core alone: the DLLs built from the same source are taken, not built again', async (t) => {
  const f = wwr(t, { salt: true });
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  const first = await gate(f);
  addCard(first);
  const a = await first.suite({ cardId: 'c' });
  change(f.repo, { 'Assets/_Project/Scripts/View.cs': 'view two\n' }, { build: false });

  const next = await gate(f);
  const b = await next.suite({ cardId: 'c' });
  assert.equal(b.base, tip(f.repo, TARGET));
  assert.equal(show(f.repo, b.candidate, DLL), show(f.repo, a.candidate, DLL), 'the bytes the green run tested');
  assert.equal(b.result?.ok, true);
  assert.equal(next.runs.length, 0, 'the gate did not run again');
  assert.deepEqual(next.rows('gt-green-dropped'), []);
  assert.equal(next.rows('gt-green-carried').length, 1);
  assert.deepEqual(next.rows('gate-built-files-rebuilt').map((r) => r.builtFrom), [undefined, a.candidate]);

  change(f.repo, { 'Core/Rules.cs': 'rules two\n' }, { build: false });
  const c = await (await gate(f)).suite({ cardId: 'c' });
  assert.notEqual(show(f.repo, c.candidate, DLL), show(f.repo, a.candidate, DLL), 'other source is built again');
  assert.match(show(f.repo, c.candidate, DLL), /rules two/);
});

test('a queued branch whose DLLs its own job will build joins no batch', async (t) => {
  const f = wwr(t);
  const branches = { 'w2/other': { 'Assets/_Project/Scripts/Other.cs': 'other\n' }, 'w3/core': { 'Core/Feature.cs': 'feature two\n' } };
  const plans = [];
  for (const [branch, files] of Object.entries(branches)) {
    const wt = path.join(f.scratch, branch.replace('/', '-'));
    git('-C', f.repo, 'worktree', 'add', '-q', '-b', branch, wt, TARGET);
    change(wt, files, { build: 'Core/Feature.cs' in files });
    plans.push({ branch, worktree: wt });
  }
  change(f.wt, { 'Assets/_Project/Scripts/View.cs': 'view two\n' }, { build: false });
  plans.unshift({ branch: BRANCH, worktree: f.wt });
  const c = await gate(f);
  const base = tip(f.repo, TARGET);
  await Promise.all(plans.map((p) => new Promise((resolve) => {
    c.hive.queueCampSuite({ repo: f.repo, kind: 'GT', target: TARGET, ...p, candidate: tip(f.repo, p.branch), base }, () => true, resolve);
  })));
  await c.hive.campSuiteQueue;
  await c.hive.flushWrites();
  assert.deepEqual(c.rows('gt-batch-gate-skip-unbuilt').map((r) => r.branches), [['w3/core']]);
  const batch = c.runs[0].candidate;
  assert.equal(show(f.repo, batch, 'Assets/_Project/Scripts/Other.cs'), 'other\n', 'a branch that leaves Core alone is batched as before');
  assert.equal(show(f.repo, batch, 'Core/Feature.cs'), '', 'the Core branch is not in it');
  const own = c.runs.map((r) => r.candidate).find((sha) => show(f.repo, sha, 'Core/Feature.cs') === 'feature two\n');
  assertBuilt(f.repo, own);
});

test('a change to Core.Dev alone builds the DLLs', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core.Dev/Scene.cs': 'scene\n' }, { build: false });
  const c = await gate(f);
  await c.suite();
  assert.equal(c.rows('gate-built-files-rebuilt').length, 1);
});

test('a resolution is carried over a conflict in the built files alone, and drops the mark that they are built', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  change(f.repo, { 'Core/Rules.cs': 'rules two\n' });
  const e = await (await gate(f)).suite();
  assert.deepEqual(e.resolution.builtFiles, [DLL, DEV_DLL]);
  assert.equal(typeof e.resolution.builtWith, 'string', 'the record says which setting built them');
  change(f.repo, { 'Core/Rules.cs': 'rules three\n' });
  const moved = tip(f.repo, TARGET);
  const deps = { git: asyncGit, now: Date.now };
  assert.equal(await carryGateResolution(f.repo, moved, e.resolution, deps), null, 'any other conflict still goes back to the resolver');
  const carried = await carryGateResolution(f.repo, moved, e.resolution, deps, [DLL, DEV_DLL]);
  assert.equal(carried?.base, moved);
  assert.equal('builtFiles' in carried, false);
  assert.equal('builtWith' in carried, false);
  assert.deepEqual(tookOf(carried), BOTH, 'they were never merged, and the record still says so');
  assert.match(source(f.repo, carried.resolved), /feature two\nrules three/);
});

test("a stored build is refused when the target moves inside Core or Core.Dev alone: the DLLs are built again and hold the target's change", async (t) => {
  for (const rel of ['Core/Rules.cs', 'Core.Dev/Scene.cs']) {
    for (const build of [true, false]) {
      const why = `${rel}, ${build ? 'the DLLs conflict' : 'a clean rebase'}`;
      const f = wwr(t);
      change(f.wt, { 'Core/Feature.cs': 'feature two\n' }, { build });
      change(f.repo, { 'Core/Rules.cs': 'rules two\n' }, { build });
      const first = await gate(f);
      addCard(first);
      const a = await suiteOn(first);
      assert.equal(newest(first).resolved, a.candidate, `${why}: the build is stored`);
      change(f.repo, { [rel]: 'target moved\n' }, { build });
      const next = await gate(f);
      const b = await suiteOn(next);
      assert.equal(b.result?.ok, true, JSON.stringify(b));
      assertRanBuild(next, why);
      assert.match(show(f.repo, b.candidate, DEV_DLL), /target moved/, why);
      assertBuilt(f.repo, b.candidate);
    }
  }
});

test('a target move in the build script alone builds the DLLs again', async (t) => {
  const f = wwr(t);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' }, { build: false });
  const first = await gate(f);
  addCard(first);
  await suiteOn(first);
  change(f.repo, { [SCRIPT]: `${buildScript(false)}echo 'new script' >> ${DLL}\n` }, { build: false });
  const next = await gate(f);
  const b = await suiteOn(next);
  assertRanBuild(next);
  assert.match(show(f.repo, b.candidate, DLL), /new script\n$/);
});

test("a stored build made with another command or source list is not used: the DLLs are built again and the reviewer's verdict stays", async (t) => {
  const { sources } = GATE_BUILT_FILES_DEFAULT.GT;
  const cases = [
    { why: 'command', was: {}, now: { command: ['bash', '-c', `bash ${SCRIPT} && echo corrected >> ${DLL}`] } },
    { why: 'source list', was: { sources: sources.filter((s) => s !== 'Core.Dev/') }, now: {} },
    { why: 'a record that does not say what built it', was: {}, now: {}, unmarked: true }
  ];
  for (const { why, was, now, unmarked } of cases) {
    const f = wwr(t, { salt: true });
    conflictInShared(f);
    const first = await gate(f, { agent: mergesShared, ...setting(was) });
    addCard(first);
    const a = await suiteOn(first);
    assert.equal(a.result?.ok, true, JSON.stringify(a));
    const stored = newest(first);
    if (unmarked) first.hive.patchTask('c', { gateResolutions: first.hive.cardRecord('c').gateResolutions.map(({ builtWith: _dropped, ...r }) => r) });
    await first.hive.flushWrites();

    const next = await gate(f, setting(now));
    const b = await suiteOn(next);
    assert.equal(b.result?.ok, true, JSON.stringify(b));
    assert.deepEqual(next.agents, [], `${why}: the resolution of the source files stands`);
    assert.equal(b.resolution.verdict.why, 'keeps both', why);
    assertRanBuild(next, why);
    assert.notEqual(show(f.repo, b.candidate, DLL), show(f.repo, a.candidate, DLL), why);
    assert.equal(next.runs.length, 1, `${why}: the suite runs on the new DLLs`);
    if (!unmarked) assert.notEqual(newest(next).builtWith, stored.builtWith, why);
  }
});

test('without a card, a changed command builds the same source again', async (t) => {
  const f = wwr(t, { salt: true });
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  let entry = GATE_BUILT_FILES_DEFAULT.GT;
  const deps = { gateBuiltFiles: () => ({ GT: entry }) };
  const c = await gate(f, { deps });
  const a = await c.suite();
  assert.equal((await c.suite()).candidate, a.candidate);
  assert.equal(c.rows('gate-built-files-rebuilt').at(-1).reused, true, 'the same setting takes the head built before');
  entry = { ...entry, command: ['bash', '-c', `bash ${SCRIPT} && echo corrected >> ${DLL}`] };
  const b = await c.suite();
  assertRanBuild(c, 'command');
  assert.match(show(f.repo, b.candidate, DLL), /corrected\n$/);
  entry = { ...entry, sources: [...entry.sources, 'Core.Extra/'] };
  await c.suite();
  assertRanBuild(c, 'source list');
  const next = await gate(f, { deps });
  await next.suite();
  assertRanBuild(next, 'the list is empty after a restart');
});

test('a reviewed resolution outlives a build that fails: the retry builds on it and starts no agent', async (t) => {
  for (const [command, why] of [[CANNOT_RUN, /did not finish/], [NO_COMPILE, /does not compile/]]) {
    const f = wwr(t);
    conflictInShared(f);
    const first = await gate(f, { agent: mergesShared, ...setting({ command }) });
    addCard(first);
    assert.match((await suiteOn(first)).rebaseFailure, why);
    assertResolvedAgain(first);
    assert.equal(newest(first).builtFiles, undefined, 'nothing was built');

    const next = await gate(f);
    const b = await suiteOn(next);
    assert.equal(b.result?.ok, true, JSON.stringify(b));
    assert.deepEqual(next.agents, [], String(why));
    assert.equal(b.resolution.verdict.why, 'keeps both');
    assert.match(source(f.repo, b.candidate), /worker and target one/);
    assertBuilt(f.repo, b.candidate);
  }
});

test('a resolution that took the branch copy of a file no longer listed as built is resolved again', async (t) => {
  const f = wwr(t);
  conflictInShared(f);
  const first = await gate(f, { agent: mergesShared });
  addCard(first);
  await suiteOn(first);
  assert.deepEqual(tookOf(newest(first)), BOTH);

  const next = await gate(f, { agent: mergesShared, ...setting({ files: [DLL] }) });
  const b = await suiteOn(next);
  assertResolvedAgain(next);
  assert.equal(show(f.repo, b.candidate, DEV_DLL), 'dev from both\n', 'neither side\'s copy nor the old build');
  assert.equal(show(f.repo, b.candidate, DLL), `\0${source(f.repo, b.candidate)}`);
});

test('the resolver records the branch copies it took before any build adds to them', async (t) => {
  const f = wwr(t);
  conflictInShared(f);
  const first = await gate(f, { agent: mergesShared, ...setting({ command: CANNOT_RUN }) });
  addCard(first);
  assert.match((await suiteOn(first)).rebaseFailure, /did not finish/);
  assert.deepEqual(tookOf(newest(first)), BOTH);

  const next = await gate(f, { agent: mergesShared, ...setting({ files: [DLL] }) });
  const b = await suiteOn(next);
  assertResolvedAgain(next);
  assert.equal(show(f.repo, b.candidate, DEV_DLL), 'dev from both\n');
});

test('a resolution that took a file no longer listed as built is not replayed on a moved target, whether or not the target changed that file', async (t) => {
  const moves = [
    ['the target changed it', { 'Core/Rules.cs': 'rules three\n' }, true],
    ['the target left it alone', { 'Assets/_Project/Scripts/View.cs': 'view two\n' }, false]
  ];
  for (const [why, files, build] of moves) {
    const f = wwr(t);
    conflictInShared(f);
    const first = await gate(f, { agent: mergesShared });
    addCard(first);
    await suiteOn(first);
    change(f.repo, files, { build });

    const next = await gate(f, { agent: mergesShared, ...setting({ files: [DLL] }) });
    const b = await suiteOn(next);
    assertResolvedAgain(next, why);
    assert.equal(b.base, tip(f.repo, TARGET), why);
    assert.equal(show(f.repo, b.candidate, DEV_DLL), 'dev from both\n', why);
  }
});

test('a replay that takes the branch copy of a built file records it: when the build fails and the file leaves the setting, the next try resolves it again', async (t) => {
  const f = wwr(t);
  conflictInShared(f, { targetDlls: false });
  const fails = setting({ command: CANNOT_RUN });
  const first = await gate(f, { agent: mergesShared, ...fails });
  addCard(first);
  await suiteOn(first);
  assert.deepEqual(tookOf(newest(first)), [], 'only the source file conflicted');

  change(f.repo, { 'Core/Rules.cs': 'rules two\n' });
  const moved = await gate(f, fails);
  assert.match((await suiteOn(moved)).rebaseFailure, /did not finish/);
  assert.deepEqual(moved.agents, [], 'the resolution was replayed');
  assert.equal(newest(moved).base, tip(f.repo, TARGET));
  assert.deepEqual(tookOf(newest(moved)), BOTH);

  const next = await gate(f, { agent: mergesShared, ...setting({ files: [DLL] }) });
  const b = await suiteOn(next);
  assertResolvedAgain(next);
  assert.equal(show(f.repo, b.candidate, DEV_DLL), 'dev from both\n', 'the target\'s change to it is not lost');
});

test('files the gate built stay in took when their record is replayed, so one that leaves the setting is resolved again', async (t) => {
  for (const older of [false, true]) {
    const f = wwr(t);
    conflictInShared(f, { branchDlls: false, targetDlls: false });
    const first = await gate(f, { agent: mergesShared });
    addCard(first);
    await suiteOn(first);
    assert.deepEqual(tookOf(newest(first)), BOTH, 'no copy was taken, both were built');

    change(f.repo, { 'Assets/_Project/Scripts/View.cs': 'view two\n' }, { build: false });
    const moved = await gate(f, setting({ command: CANNOT_RUN }));
    assert.match((await suiteOn(moved)).rebaseFailure, /did not finish/);
    assert.deepEqual(moved.agents, [], 'the resolution was replayed');
    const replayed = newest(moved);
    assert.equal(replayed.builtFiles, undefined);
    assert.deepEqual(tookOf(replayed), BOTH);
    // The card keeps a few records. The one from before the build took nothing, so while it is there it still stands.
    if (!older) moved.hive.patchTask('c', { gateResolutions: [replayed] });
    await moved.hive.flushWrites();

    const next = await gate(f, { agent: mergesShared, ...setting({ files: [DLL] }) });
    const b = await suiteOn(next);
    if (older) assert.deepEqual(next.agents, [], 'the resolution from before the build is replayed instead');
    else assertResolvedAgain(next);
    assert.equal(b.base, tip(f.repo, TARGET));
    assert.equal(show(f.repo, b.candidate, DEV_DLL), show(f.repo, TARGET, DEV_DLL), 'the target\'s copy, not the one the gate built');
  }
});

test('DLLs taken from an earlier build of the same source are in took like DLLs the gate built', async (t) => {
  const f = wwr(t, { salt: true });
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' });
  const first = await gate(f);
  addCard(first);
  const a = await suiteOn(first);
  assert.deepEqual(tookOf(newest(first)), BOTH);
  change(f.repo, { 'Assets/_Project/Scripts/View.cs': 'view two\n' }, { build: false });
  const next = await gate(f);
  const b = await suiteOn(next);
  assert.equal(next.rows('gate-built-files-rebuilt').at(-1).builtFrom, a.candidate);
  assert.equal(newest(next).resolved, b.candidate);
  assert.deepEqual(tookOf(newest(next)), BOTH);
});

/** A temp folder of this test's own, so what a build leaves in it is this test's. */
function ownTmp(t, f) {
  const tmp = path.join(f.scratch, '..', 'tmp');
  fs.mkdirSync(tmp);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  return tmp;
}
/** No OS hands out this pid (Linux caps pids at 2^22). */
const DEAD_PID = 2 ** 31 - 2;
const buildFolders = (tmp) => fs.readdirSync(tmp).filter((name) => parseCampTempName(name)?.kind === 'gate-build');

test('no build leaves its scratch worktree behind, whether it worked, did not compile or could not run', async (t) => {
  const f = wwr(t);
  const tmp = ownTmp(t, f);
  const ran = path.join(tmp, 'ran');
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' }, { build: false });
  for (const [command, why] of [[NO_COMPILE, /does not compile/], [CANNOT_RUN, /did not finish/], [['bash', SCRIPT]]]) {
    const c = await gate(f, setting({ command: ['bash', '-c', 'pwd > "$0"; exec "$@"', ran, ...command] }));
    const e = await c.suite();
    if (why) assert.match(e.rebaseFailure, why);
    else assertBuilt(f.repo, e.candidate);
    const tree = fs.readFileSync(ran, 'utf8').trim();
    assert.equal(parseCampTempName(path.basename(path.dirname(tree)))?.kind, 'gate-build', 'the build ran in its own folder');
    assert.deepEqual(buildFolders(tmp), [], command.join(' '));
    assert.equal(git('-C', f.repo, 'worktree', 'list').split('\n').length, 2, command.join(' '));
    fs.rmSync(ran);
  }
});

test('a build tree left by a killed Camp does not stop the next build, and the temp sweep removes it and its git entry', async (t) => {
  const f = wwr(t);
  const tmp = ownTmp(t, f);
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' }, { build: false });
  // Two pipes hold the build open: it names its tree on one and waits for the other.
  const [started, go] = ['started', 'go'].map((name) => path.join(f.scratch, name));
  assert.equal(spawnSync('mkfifo', [started, go]).status, 0);
  const c = await gate(f, setting({ command: ['bash', '-c', `pwd > "$0"; cat "$1"; exec bash ${SCRIPT}`, started, go] }));
  const reader = spawn('cat', [started], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => reader.kill());
  let named = '';
  reader.stdout.on('data', (chunk) => { named += chunk; });
  const building = c.suite();
  const ended = building.then((e) => { throw new Error(`the build never ran: ${JSON.stringify(e)}`); });
  ended.catch(() => {});
  await Promise.race([new Promise((resolve) => reader.on('close', resolve)), ended]);
  const live = path.dirname(named.trim());
  const { kind } = parseCampTempName(path.basename(live));
  const events = [];
  let left;
  try {
    // The same folder as a Camp that is gone would leave it: half built, its worktree still known to git.
    left = fs.mkdtempSync(path.join(tmp, campTempPrefix(kind, { pid: DEAD_PID, start: '1', pidns: null })));
    git('-C', f.repo, 'worktree', 'add', '-q', '--detach', path.join(left, 'tree'), BRANCH);
    fs.rmSync(path.join(left, 'tree', DLL));
  } finally {
    assert.equal(spawnSync('bash', ['-c', 'echo go > "$0"', go]).status, 0);
  }
  const e = await building;
  assertBuilt(f.repo, e.candidate);
  assert.deepEqual(buildFolders(tmp), [path.basename(left)], 'the build beside it cleaned up its own folder only');

  const owned = fs.mkdtempSync(path.join(tmp, campTempPrefix(kind, thisOwner())));
  git('-C', f.repo, 'worktree', 'add', '-q', '--detach', path.join(owned, 'tree'), BRANCH);
  sweepTmpWorktrees({ tmp, log: (row) => events.push(row) });
  assert.deepEqual(buildFolders(tmp), [path.basename(owned)], 'a live owner\'s tree is spared');
  assert.deepEqual(events.map((r) => [r.kind, r.path]), [['tmp-worktree-removed', path.join(left, 'tree')]]);
  const listed = git('-C', f.repo, 'worktree', 'list');
  assert.equal(listed.includes(left), false);
  assert.equal(listed.includes(owned), true);
});

test('gateBuiltFiles: unset means the WWR default, an entry replaces it, and a bad one is refused', () => {
  assert.deepEqual(gateBuiltFiles(undefined), { builds: { ...GATE_BUILT_FILES_DEFAULT }, refused: [] });
  assert.deepEqual(GATE_BUILT_FILES_DEFAULT.GT.files, ['Assets/Plugins/GravityTactics.Core.dll', 'Assets/_Project/Plugins/Editor/GravityTactics.Core.Dev.dll']);
  assert.deepEqual(gateBuiltFiles({ GT: GATE_BUILT_FILES_DEFAULT.GT }).refused, [], 'the default passes its own check');
  const good = { files: ['out/a.bin'], sources: ['src/'], command: ['make', 'a'] };
  assert.deepEqual(gateBuiltFiles({ GT: good, Camp: good }), { builds: { GT: good, Camp: good }, refused: [] });
  assert.deepEqual(gateBuiltFiles(['x']), { builds: { ...GATE_BUILT_FILES_DEFAULT }, refused: ['(not an object)'] });
  for (const bad of [
    null, 'make', {}, { ...good, files: [] }, { ...good, files: ['/etc/a'] }, { ...good, files: ['../a'] }, { ...good, files: ['out/'] }, { ...good, files: ['*.dll'] }, { ...good, files: [7] },
    { ...good, sources: undefined }, { ...good, sources: ['./src'] }, { ...good, sources: ['-r'] }, { ...good, sources: ['out/'] },
    { ...good, command: 'make a' }, { ...good, command: [] }, { ...good, command: [''] }
  ]) {
    const { builds, refused } = gateBuiltFiles({ GT: bad });
    assert.deepEqual(builds.GT, GATE_BUILT_FILES_DEFAULT.GT, JSON.stringify(bad));
    assert.equal(refused.length, 1, JSON.stringify(bad));
  }
  assert.match(gateBuiltFiles({ HoHo: good }).refused[0], /^HoHo: no gated repo/);
});

test('the setting is read at each job: a new command is used without a restart, and a refused value is logged once', async (t) => {
  const f = wwr(t);
  const setting = { value: 'nonsense' };
  const c = await gate(f, { deps: { gateBuiltFiles: () => setting.value } });
  change(f.wt, { 'Core/Feature.cs': 'feature two\n' }, { build: false });
  assertBuilt(f.repo, (await c.suite()).candidate);
  assert.equal(c.rows('gate-built-files-refused').length, 1);
  setting.value = { GT: { ...GATE_BUILT_FILES_DEFAULT.GT, command: ['bash', '-c', `echo other > ${DLL}; echo other > ${DEV_DLL}`] } };
  assert.equal(show(f.repo, (await c.suite()).candidate, DLL), 'other\n');
});

test('compileErrors keeps each compiler line once, without the scratch path or the project', () => {
  const line = '/tmp/x/tree/Core/A.cs(3,4): error CS1002: ; expected [/tmp/x/tree/Core/Core.csproj]';
  assert.deepEqual(compileErrors(`Restored\n${line}\n  ${line}\nBuild FAILED.\n`, '/tmp/x/tree'), ['Core/A.cs(3,4): error CS1002: ; expected']);
  assert.deepEqual(compileErrors('error NU1301: no network', '/tmp/x/tree'), []);
});
