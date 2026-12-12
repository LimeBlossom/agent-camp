'use strict';

// Card task-20261211014931-3987: Camp runs the WWR (GT) Core fast suite, a Unity compile check and an EditMode run on
// the merged candidate itself, compares them with a cached baseline for the base head, and bisects a red batch.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { runGtMergeSuite, clearGtBaselineRuns, parseNUnitResults, parseTrxResults, bisectGtBatch, GT_CORE_FILTER } = loadTs('src/main/gtMergeSuite.ts');

const fail = (lane, name) => ({ key: JSON.stringify([lane, name]), label: `${lane}: ${name}`, comparable: true, mustPass: false });
const lane = (tests, failures = []) => ({ tests, failed: failures.length, failures });
const snap = ({ compileErrors = [], core = lane(10), editMode = lane(20) } = {}) => ({ compileErrors, core, editMode });

const GEAR = 'GravityTactics.Tests.EditMode.BattleUnitPanelTooltipTests.GearHover_ShowsName';
const OLD_RED = 'GravityTactics.Tests.EditMode.MapPictureHdrTests.Renders';

/** A fake snapshot runner: heads map to runs; each call is counted per head. */
function runner(byHead) {
  const calls = [];
  const runSnapshot = async (repo, head) => {
    calls.push(head);
    const run = byHead[head];
    if (run instanceof Error) throw run;
    if (!run) throw new Error(`no fake run for ${head}`);
    return run;
  };
  return { calls, runSnapshot };
}

test.beforeEach(() => clearGtBaselineRuns());

test('the Core fast filter excludes Slow tests', () => {
  assert.equal(GT_CORE_FILTER, 'Category!=Slow');
});

test('a green candidate passes with a line naming both lanes', async () => {
  const r = runner({ cand: snap(), base: snap() });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(out.line, /Core/);
  assert.match(out.line, /EditMode/);
  assert.match(out.line, /10/);
  assert.match(out.line, /20/);
});

test('a new EditMode failure declines with the failing name verbatim', async () => {
  const r = runner({ cand: snap({ editMode: lane(20, [fail('EditMode', GEAR)]) }), base: snap() });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.deepEqual(out.failing, [`EditMode: ${GEAR}`]);
  assert.ok(out.reason.includes(GEAR), out.reason);
});

test('a new Core failure declines with the failing name verbatim', async () => {
  const r = runner({ cand: snap({ core: lane(10, [fail('Core', 'Core.Tests.ActionTallyTests.CountsSwap')]) }), base: snap() });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false);
  assert.deepEqual(out.failing, ['Core: Core.Tests.ActionTallyTests.CountsSwap']);
});

test('a failure the base already has does not decline (baseline compare)', async () => {
  const r = runner({
    cand: snap({ editMode: lane(20, [fail('EditMode', OLD_RED)]) }),
    base: snap({ editMode: lane(20, [fail('EditMode', OLD_RED)]) })
  });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.match(out.line, /also failing on target/);
});

test('only the new failure is named when the base is already red elsewhere', async () => {
  const r = runner({
    cand: snap({ editMode: lane(20, [fail('EditMode', OLD_RED), fail('EditMode', GEAR)]) }),
    base: snap({ editMode: lane(20, [fail('EditMode', OLD_RED)]) })
  });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false);
  assert.deepEqual(out.failing, [`EditMode: ${GEAR}`]);
});

test('the same test name in another lane is not excused by the base', async () => {
  const r = runner({
    cand: snap({ core: lane(10, [fail('Core', 'Shared.Name')]) }),
    base: snap({ editMode: lane(20, [fail('EditMode', 'Shared.Name')]) })
  });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false);
  assert.deepEqual(out.failing, ['Core: Shared.Name']);
});

test('compile errors on the candidate decline with the error lines verbatim', async () => {
  const err = 'Assets/Scripts/UI/BattleUnitPanel.cs(42,13): error CS0103: The name \'gear\' does not exist in the current context';
  const r = runner({ cand: snap({ compileErrors: [err], editMode: lane(0) }), base: snap() });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false);
  assert.ok(out.failing.some((f) => f.includes(err)), JSON.stringify(out.failing));
});

test('a known compile error does not attest EditMode when the candidate ran zero tests', async () => {
  const blocked = snap({ compileErrors: ['Assets/Board.cs(2,1): error CS0103: Unknown name'], editMode: lane(0) });
  const r = runner({ cand: blocked, base: blocked });
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false);
  assert.match(out.reason, /EditMode ran no tests/);
});

test('the baseline for one base head is cached across candidates', async () => {
  const red = snap({ editMode: lane(20, [fail('EditMode', OLD_RED)]) });
  const r = runner({ c1: red, c2: red, base: red });
  const a = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'c1' }, { runSnapshot: r.runSnapshot });
  const b = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'c2' }, { runSnapshot: r.runSnapshot });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(r.calls.filter((h) => h === 'base').length, 1, `baseline ran ${JSON.stringify(r.calls)}`);
});

test('a missing baseline (its run failed) cannot verify a red candidate and is retried next time', async () => {
  const red = snap({ editMode: lane(20, [fail('EditMode', GEAR)]) });
  const byHead = { cand: red, base: new Error('Unity broker refused: project busy') };
  const r = runner(byHead);
  const out = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.equal(out.ok, false);
  assert.deepEqual(out.failing, [], 'an unverified run names no failing tests');
  assert.match(out.reason, /could not verify/);
  byHead.base = snap();
  const again = await runGtMergeSuite({ repo: '/wwr', base: 'base', candidate: 'cand' }, { runSnapshot: r.runSnapshot });
  assert.deepEqual(again.failing, [`EditMode: ${GEAR}`]);
  assert.equal(r.calls.filter((h) => h === 'base').length, 2, 'the failed baseline is not cached');
});

test('parseNUnitResults reads a Unity EditMode results.xml', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<test-run id="2" testcasecount="3" result="Failed" total="3" passed="2" failed="1" skipped="0">
  <test-suite type="TestFixture" fullname="GravityTactics.Tests.EditMode.BattleUnitPanelTooltipTests" result="Failed">
    <test-case id="1" name="GearHover_ShowsName" fullname="${GEAR}" result="Failed">
      <failure><message><![CDATA[Expected: "Helmet" But was: null]]></message></failure>
    </test-case>
    <test-case id="2" name="Ok" fullname="GravityTactics.Tests.EditMode.BattleUnitPanelTooltipTests.Ok" result="Passed" />
    <test-case id="3" name="Ok2" fullname="GravityTactics.Tests.EditMode.Other.Ok2" result="Passed" />
  </test-suite>
</test-run>`;
  const run = parseNUnitResults(xml);
  assert.equal(run.tests, 3);
  assert.equal(run.failed, 1);
  assert.equal(run.failures.length, 1);
  assert.equal(run.failures[0].label, `EditMode: ${GEAR}`);
  assert.equal(run.failures[0].comparable, true);
  assert.match(run.failures[0].message ?? '', /Helmet/);
});

test('parseNUnitResults refuses a file with no test-run totals', () => {
  assert.throws(() => parseNUnitResults('<html>not a result</html>'));
});

test('the gate cannot treat an empty Core or EditMode report as a passing suite', () => {
  assert.throws(() => parseNUnitResults('<test-run total="0" failed="0"/>'), /EditMode ran no tests/);
  assert.throws(() => parseTrxResults('<Counters total="0" failed="0"/>'), /Core ran no tests/);
});

test('parseTrxResults reads a dotnet test TRX for the Core lane', () => {
  const trx = `<?xml version="1.0" encoding="utf-8"?>
<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>
    <UnitTestResult testName="Core.Tests.ActionTallyTests.CountsSwap" outcome="Failed"><Output><ErrorInfo><Message>Assert.Equal() Failure</Message></ErrorInfo></Output></UnitTestResult>
    <UnitTestResult testName="Core.Tests.ActionTallyTests.CountsMove" outcome="Passed" />
  </Results>
  <ResultSummary outcome="Failed"><Counters total="2" executed="2" passed="1" failed="1" /></ResultSummary>
</TestRun>`;
  const run = parseTrxResults(trx);
  assert.equal(run.tests, 2);
  assert.equal(run.failed, 1);
  assert.deepEqual(run.failures.map((f) => f.label), ['Core: Core.Tests.ActionTallyTests.CountsSwap']);
});

// Batch: several queued GT dones run one gate on the combined candidate; only a red gate bisects.
const gateOver = (bad, pairs = []) => {
  const runs = [];
  const gate = async (items) => {
    runs.push(items.slice());
    const failing = items.filter((i) => bad.includes(i)).map((i) => `EditMode: broken.by.${i}`);
    for (const [a, b] of pairs) if (items.includes(a) && items.includes(b)) failing.push(`EditMode: ${a}+${b}`);
    return failing.length ? { ok: false, reason: failing.join('\n'), failing } : { ok: true, line: `${items.length} green` };
  };
  return { runs, gate };
};

test('a green batch runs one gate for every queued done', async () => {
  const g = gateOver([]);
  const out = await bisectGtBatch(['a', 'b', 'c', 'd'], g.gate);
  assert.deepEqual(out.accepted, ['a', 'b', 'c', 'd']);
  assert.deepEqual(out.declined, []);
  assert.equal(g.runs.length, 1);
});

test('a red batch bisects to the done that broke it and keeps the rest', async () => {
  const g = gateOver(['c']);
  const out = await bisectGtBatch(['a', 'b', 'c', 'd'], g.gate);
  assert.deepEqual(out.accepted, ['a', 'b', 'd']);
  assert.deepEqual(out.declined.map((d) => d.item), ['c']);
  assert.deepEqual(out.declined[0].result.failing, ['EditMode: broken.by.c']);
  assert.ok(g.runs.length <= 5, `bisect ran ${g.runs.length} gates`);
});

test('each bisect step tests its half on top of the dones already accepted', async () => {
  const g = gateOver(['c']);
  await bisectGtBatch(['a', 'b', 'c', 'd'], g.gate);
  for (const run of g.runs.slice(1)) {
    if (run.includes('c') || run.includes('d')) assert.ok(run.includes('a') && run.includes('b'), `later half tested alone: ${JSON.stringify(run)}`);
  }
});

test('two dones green alone but red together: the later one is declined', async () => {
  const g = gateOver([], [['a', 'b']]);
  const out = await bisectGtBatch(['a', 'b'], g.gate);
  assert.deepEqual(out.accepted, ['a']);
  assert.deepEqual(out.declined.map((d) => d.item), ['b']);
  assert.deepEqual(out.declined[0].result.failing, ['EditMode: a+b']);
});

test('a single queued done runs the gate once and is declined on red', async () => {
  const g = gateOver(['a']);
  const out = await bisectGtBatch(['a'], g.gate);
  assert.deepEqual(out.accepted, []);
  assert.deepEqual(out.declined.map((d) => d.item), ['a']);
  assert.equal(g.runs.length, 1);
});

// Review send-back 1, item 3: the gate keeps one worktree per repo, so the Library is copied once and every later
// snapshot reuses what Unity imported there. A fake dotnet on PATH stands in for the Core lane.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const { runGtSnapshot } = loadTs('src/main/gtMergeSuite.ts');

const GREEN_TRX = '<TestRun><Results><UnitTestResult testName="Core.Tests.Ok" outcome="Passed" /></Results><ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0" /></ResultSummary></TestRun>';
const GREEN_NUNIT = '<test-run id="2" testcasecount="1" result="Passed" total="1" passed="1" failed="0" skipped="0"></test-run>';

function snapshotFloor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-snapshot-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nfor a in "$@"; do case "$a" in "trx;LogFileName="*) printf '%s' '${GREEN_TRX}' > "${'$'}{a#trx;LogFileName=}";; esac; done\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  const commit = (name, text) => { fs.writeFileSync(path.join(repo, name), text); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'master');
  const first = commit('.gitignore', 'Library/\n');
  const second = commit('b.txt', 'b\n');
  fs.mkdirSync(path.join(repo, 'Library'));
  fs.writeFileSync(path.join(repo, 'Library', 'from-repo'), 'seed\n');
  const runs = [];
  let active = 0;
  const deps = { scratchRoot: path.join(home, 'scratch'), runEditMode: async (project, resultsXml) => {
    active++;
    runs.push({ project, overlapped: active > 1, seeded: fs.existsSync(path.join(project, 'Library', 'from-repo')), imported: fs.existsSync(path.join(project, 'Library', 'imported')), hasB: fs.existsSync(path.join(project, 'b.txt')) });
    fs.writeFileSync(path.join(project, 'Library', 'imported'), 'imported\n'); // what a Unity import leaves behind
    fs.writeFileSync(path.join(project, 'stray.txt'), 'left by the run\n');
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(resultsXml, GREEN_NUNIT);
    active--;
    return { log: '' };
  } };
  fs.mkdirSync(deps.scratchRoot);
  return { repo, git, first, second, deps, runs };
}

test('snapshots of one repo share one gate worktree: the Library is copied once and reused', async (t) => {
  const f = snapshotFloor(t);
  const one = await runGtSnapshot(f.repo, f.first, f.deps);
  assert.equal(one.core.tests, 1);
  assert.equal(one.editMode.tests, 1);
  fs.writeFileSync(path.join(f.repo, 'Library', 'from-repo'), 'changed after the first copy\n');
  await runGtSnapshot(f.repo, f.second, f.deps);
  await runGtSnapshot(f.repo, f.first, f.deps);
  assert.equal(new Set(f.runs.map((r) => r.project)).size, 1, 'one gate worktree');
  assert.deepEqual(f.runs.map((r) => r.seeded), [true, true, true]);
  assert.deepEqual(f.runs.map((r) => r.imported), [false, true, true], 'later runs reuse the imported Library');
  assert.deepEqual(f.runs.map((r) => r.hasB), [false, true, false], 'each run sees its own head');
  assert.equal(fs.readFileSync(path.join(f.runs[0].project, 'Library', 'from-repo'), 'utf8'), 'seed\n', 'the Library was not copied again');
  assert.equal(fs.existsSync(path.join(f.runs[0].project, 'stray.txt')), true, 'this run just wrote it');
  assert.equal(f.git('worktree', 'list').split('\n').length, 2, 'the repo and its one gate worktree');
  assert.equal(f.git('status', '--porcelain', '--untracked-files=no'), '', 'the live checkout is untouched');
});

test('snapshots of one repo run one at a time in the shared worktree', async (t) => {
  const f = snapshotFloor(t);
  await Promise.all([runGtSnapshot(f.repo, f.first, f.deps), runGtSnapshot(f.repo, f.second, f.deps)]);
  assert.deepEqual(f.runs.map((r) => r.overlapped), [false, false]);
  assert.deepEqual(f.runs.map((r) => r.hasB), [false, true], 'the second head had a clean checkout of its own');
});

test('a failed snapshot does not block the next one on the same repo', async (t) => {
  const f = snapshotFloor(t);
  await assert.rejects(runGtSnapshot(f.repo, 'f'.repeat(40), f.deps));
  const next = await runGtSnapshot(f.repo, f.second, f.deps);
  assert.equal(next.editMode.tests, 1);
});
