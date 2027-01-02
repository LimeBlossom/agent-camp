'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * A testsReady head that already held the fix restarted its worker for implement when its tests were shell scripts or
 * Unity C#: only test/*.test.cjs files were run, so the head run came back null and read as "no fix". Shell tests now run
 * at the head. Tests with no runner here are 'unrun': the worker's symptomCheck at that head can show the fix, and a
 * refusal says Camp could not tell instead of telling the worker to implement.
 * Merge review of ad19778d2: only 'unrun' was recorded as "could not tell", so after a restart on a C#-only tests head
 * the done was refused with "implement, commit" and a re-sent nothingToImplement was never read. Every restart without
 * a failing run at the head is now 'unknown', and the done gate reads the claim from the card.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const checkpoint = loadTs('src/main/testsCheckpoint.ts');
const { redAtHead, tipPast } = loadTs('src/main/redOnBase.ts');
const { redOnBaseReopen } = loadTs('src/main/taskPatchPool.ts');
const { branchChangedFiles } = loadTs('src/main/approvedMerge.ts');
const { withAppends } = loadTs('src/main/taskPatchAppends.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'unrun-head';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/unrun-head';
const BASE = '1111111111111111111111111111111111111111';
const HEAD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
/** A symptom check whose parent run shows the defect and whose branch run, at `branchSha`, does not. */
const proof = (parentSha, branchSha) => ({
  command: 'bash scripts/test-art.sh', parentSha, branchSha, parentOutput: 'art missing', branchOutput: 'art present', branchExit: 0,
  symptom: 'missing', fixed: 'present'
});

// ---- The run at the head, on a real repo.

/** main holds the defect; `files` land on a work branch as one commit. */
function repo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-unrun-head-'));
  t.after(() => rmTree(root));
  const dir = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', dir);
  put(dir, 'scripts/art.sh', 'echo bad\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-q', '-b', 'work');
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'work');
  return { dir, head: git(dir, 'rev-parse', 'HEAD') };
}
const SHELL_TEST = '[ "$(bash scripts/art.sh)" = good ] || { echo "fail 1"; exit 1; }\necho "1 of 1 ok"\n';
const FIX = { 'scripts/art.sh': 'echo good\n' };

test('redAtHead runs a changed shell test: green when the head holds the fix', async (t) => {
  const r = repo(t, { ...FIX, 'scripts/test-art.sh': SHELL_TEST });
  const run = await redAtHead(r.dir, r.head);
  assert.ok(run, 'the shell test must run');
  assert.equal(run.red, false, run.output);
  assert.deepEqual(run.files, ['scripts/test-art.sh']);
});

test('redAtHead runs a changed shell test: red when source changed but the fix is not in', async (t) => {
  const r = repo(t, { 'scripts/other.sh': 'echo carried\n', 'scripts/test-art.sh': SHELL_TEST });
  const run = await redAtHead(r.dir, r.head);
  assert.ok(run, 'the shell test must run');
  assert.equal(run.red, true, run.output);
});

test('redAtHead: a red shell test beside a green node test is red', async (t) => {
  const r = repo(t, { 'test/ok.test.cjs': "require('node:test')('ok', () => {});\n", 'scripts/test-art.sh': SHELL_TEST });
  const run = await redAtHead(r.dir, r.head);
  assert.ok(run);
  assert.equal(run.red, true, run.output);
});

test('redAtHead has no verdict for a shell test whose command is missing', async (t) => {
  const r = repo(t, { ...FIX, 'scripts/test-art.sh': 'no-such-command-in-this-tree\n' });
  assert.equal(await redAtHead(r.dir, r.head), null);
});

test('redAtHead is red when a script fails after one that could not run', async (t) => {
  const r = repo(t, { ...FIX, 'scripts/test-a.sh': 'no-such-command-in-this-tree\n', 'scripts/test-b.sh': 'echo "1 failed"\nexit 1\n' });
  const run = await redAtHead(r.dir, r.head);
  assert.ok(run, 'a missing command in one script must not hide a failing one');
  assert.equal(run.red, true, run.output);
  assert.match(run.output, /1 failed/);
});

test('redAtHead has no verdict when green tests sit beside changed C# tests it cannot run', async (t) => {
  const r = repo(t, { ...FIX, 'scripts/test-art.sh': SHELL_TEST, 'Assets/Tests/ArtTests.cs': 'class ArtTests {}\n' });
  assert.equal(await redAtHead(r.dir, r.head), null);
});

// Every changed test the run did not start leaves the verdict open, whatever its language or name.
const UNRUN_TESTS = [
  'src/art.test.js', '__tests__/art.js', 'test/art.spec.js', 'test/art.test.ts', 'tests/art.sh', 'test/ArtCheck.java', 'test/ArtCheck.kt',
  'Tests/ArtCheck.swift', 'Assets/Tests/ArtCheck.cs', 'art_test.go', 'test_art.py'
];
for (const rel of UNRUN_TESTS) {
  test(`redAtHead has no verdict when green tests sit beside a changed test it does not run: ${rel}`, async (t) => {
    const r = repo(t, { ...FIX, 'scripts/test-art.sh': SHELL_TEST, [rel]: 'a test with no runner\n' });
    assert.equal(await redAtHead(r.dir, r.head), null);
  });
}

test('redAtHead stays green beside changed helpers and test data', async (t) => {
  const r = repo(t, {
    ...FIX, 'scripts/test-art.sh': SHELL_TEST, 'test-support/art-helper.cjs': 'module.exports = 1;\n', 'test-support/fake-art.sh': 'echo art\n',
    'test/fixtures/art.js': 'module.exports = 1;\n', 'test/art.json': '{}\n', 'Assets/Tests/Art.asmdef': '{}\n', 'Assets/Tests/ArtCheck.cs.meta': 'guid: 1\n'
  });
  const run = await redAtHead(r.dir, r.head);
  assert.ok(run, 'helpers and data hold no test of their own');
  assert.equal(run.red, false, run.output);
});

// Send-back 5: a script that tests load is not a test, so its exit code says nothing about the head.
const LOADED_SCRIPTS = [
  'test/fixtures/test-fail.sh', 'test-support/test-fail.sh', 'test/test_helper.bash', 'scripts/test-helpers.sh', 'scripts/test_common.sh'
];
for (const rel of LOADED_SCRIPTS) {
  test(`redAtHead does not run a script that tests load: ${rel}`, async (t) => {
    const failing = repo(t, { ...FIX, 'scripts/test-art.sh': SHELL_TEST, [rel]: 'exit 1\n' });
    assert.notEqual((await redAtHead(failing.dir, failing.head))?.red, true, 'a loaded script must not turn a fixed head red');
    const passing = repo(t, { ...FIX, 'test/art.bats': '@test "art" { false; }\n', [rel]: 'true\n' });
    assert.equal(await redAtHead(passing.dir, passing.head), null, 'a loaded script that passes is not a green test run');
  });
}

test('redAtHead stays green beside a failing shell or node fixture', async (t) => {
  const r = repo(t, {
    ...FIX, 'scripts/test-art.sh': SHELL_TEST, 'test/fixtures/test-fail.sh': 'exit 1\n', 'test/fixtures/fail.test.cjs': 'process.exit(1);\n'
  });
  const run = await redAtHead(r.dir, r.head);
  assert.equal(run?.red, false, run?.output);
  assert.deepEqual(run.files, ['scripts/test-art.sh']);
});

test('a test-only head whose node test already passes is judged tests-pass', async (t) => {
  const r = repo(t, { 'test/art.test.cjs': "require('node:test')('ok', () => {});\n" });
  const seen = await checkpoint.judgeHead({ branch: 'work', worktree: r.dir, head: r.head }, {
    changedFiles: (x) => branchChangedFiles(x.worktree, x.branch, x.head), redAtHead: (x) => redAtHead(x.worktree, x.head)
  });
  assert.equal(seen, 'tests-pass');
});

test('a fix committed on top of the testsReady head is judged at the branch tip', async (t) => {
  const r = repo(t, { 'scripts/test-art.sh': SHELL_TEST });
  put(r.dir, 'scripts/art.sh', 'echo good\n');
  git(r.dir, 'commit', '-qam', 'fix');
  const tip = git(r.dir, 'rev-parse', 'HEAD');
  assert.equal(await tipPast(r.dir, 'work', r.head), tip);
  assert.equal((await redAtHead(r.dir, tip)).red, false);
  // A branch that does not hold the testsReady head (rewritten, or unknown) leaves it as declared.
  assert.equal(await tipPast(r.dir, 'main', r.head), r.head);
  assert.equal(await tipPast(r.dir, 'gone', r.head), r.head);
});

test('the base check does not ask to split tests from the fix when the worker says nothing is left', () => {
  const run = { red: true, testsOnly: false, files: ['test/a.test.cjs'], output: '', greenAtHead: { redCommit: null } };
  const card = (extra) => ({ id: CARD, status: 'doing', testsReady: { head: HEAD, ...extra } });
  assert.match(redOnBaseReopen(card({}), HEAD, run).reason, /already pass at this head/);
  assert.equal(redOnBaseReopen(card({ nothingToImplement: true }), HEAD, run), null);
});

// ---- Reading the head and the worker's evidence.

test('judgeHead names what the head showed', async () => {
  const judge = (files, run) => checkpoint.judgeHead({ head: HEAD }, { changedFiles: () => files, redAtHead: async () => { if (run instanceof Error) throw run; return run; } });
  const both = ['scripts/art.sh', 'scripts/test-art.sh'];
  assert.equal(await judge(both, { red: false }), 'green');
  assert.equal(await judge(both, { red: true }), 'red');
  assert.equal(await judge(both, null), 'unrun');
  assert.equal(await judge(both, new Error('git down')), 'unrun');
  assert.equal(await judge(['scripts/test-art.sh'], { red: false }), 'tests-pass');
  assert.equal(await judge(['scripts/test-art.sh'], { red: true }), 'red');
  assert.equal(await judge(['Assets/Tests/ArtTests.cs'], null), 'tests-only');
  const noFiles = { changedFiles: () => { throw new Error('git down'); }, redAtHead: async () => null };
  assert.equal(await checkpoint.judgeHead({ head: HEAD }, noFiles), 'tests-only', 'no known source change');
});

test('shell test scripts count as test files, other scripts do not', () => {
  assert.equal(checkpoint.onlyTestFiles(['scripts/test-unity-art.sh', 'tools/art.test.sh']), true);
  assert.equal(checkpoint.onlyTestFiles(['scripts/unity-art.sh']), false);
  assert.equal(checkpoint.onlyTestFiles(['scripts/latest-art.sh']), false);
});

test('declaredRun reads "18 of 18 ok" as green and a short count as red', () => {
  assert.equal(checkpoint.declaredRun('scripts/test-unity-art.sh: 18 of 18 ok'), 'green');
  assert.equal(checkpoint.declaredRun('17 of 18 ok'), 'red');
  assert.equal(checkpoint.declaredRun('a: 5 of 5 ok; b: 3 of 18 ok'), 'red', 'one short run beside a full one');
  assert.equal(checkpoint.declaredRun('18 of 18 ok'), 'green');
  assert.equal(checkpoint.declaredRun('3/18 ok'), 'red');
});

// ---- The rule.

/** Head run -> whether it settles, for a declared run that is [green, none, red], by what the worker sent. A symptomCheck counts as nothingToImplement does. */
const RULE = [
  // head run      nothing sent             nothingToImplement or a symptomCheck
  ['red',         [false, false, false],   [false, false, false]],
  ['green',       [true, true, false],     [true, true, false]],
  ['tests-pass',  [false, false, false],   [true, true, false]],
  ['tests-only',  [false, false, false],   [true, true, false]],
  ['unrun',       [true, false, false],    [true, true, false]],
  [true,          [true, false, false],    [true, true, false]], // source changed, tests not judged
  [false,         [false, false, false],   [true, true, false]] // the head shows nothing
];
test('fixIsIn settles only with nothing red known and something positive', () => {
  for (const [seen, bare, backed] of RULE) {
    for (const [claimed, proven] of [[false, false], [true, false], [false, true], [true, true]]) {
      ['green', null, 'red'].forEach((declared, i) => {
        const at = { seen, claimed, declared, proven };
        assert.equal(checkpoint.fixIsIn(at), (claimed || proven ? backed : bare)[i], JSON.stringify(at));
      });
    }
  }
});

// ---- The checkpoint.

function rig(seen, card = {}, ready = {}) {
  const s = { settled: [], fresh: [], ledger: [] };
  const cp = checkpoint.createTestsCheckpoint({
    agent: () => ({ id: WORKER, name: 'Bulbasaur', isGod: false, role: 'worker', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => ({ id: CARD, assignee: WORKER, ...card }),
    writeHandoff: async () => {},
    settle: (cardId, note, outcome, head, fixInHead) => { s.settled.push({ outcome, head, fixInHead }); },
    unsettle: () => {}, holdMail: () => {}, releaseMail: () => {}, tell: () => {},
    switcher: { freshRestart: async (id) => { s.fresh.push(id); return { ok: true, state: 'switching' }; } },
    ledger: (ev) => s.ledger.push(ev),
    turnsHeld: () => false,
    holdsFix: async () => seen
  });
  return { s, signal: () => cp.onSignal(WORKER, CARD, { branch: BRANCH, worktree: '/tmp/wt', head: HEAD, then: 'implement', ...ready }) };
}
const RED_QUOTE = 'With the fix reverted: Failed 7, Passed 0';

const SETTLES = [
  ['tests green at the head, no result', 'green', {}],
  ['tests not run, a symptomCheck at the head', 'unrun', { symptomCheck: proof(BASE, HEAD) }],
  ['tests not run, a green declared run', 'unrun', { result: '18 of 18 ok' }],
  ['only test files changed and they pass, the worker says nothing is left to implement', 'tests-pass', {}, { nothingToImplement: true }],
  ['only test files changed, a symptomCheck at the head', 'tests-only', { symptomCheck: proof(BASE, HEAD) }],
  ['tests not run, the worker says nothing is left to implement', 'unrun', {}, { nothingToImplement: true }],
  ['only test files that cannot run, the worker says nothing is left to implement', 'tests-only', {}, { nothingToImplement: true }]
];
for (const [name, seen, card, ready] of SETTLES) {
  test(`checkpoint settles with no restart: ${name}`, async () => {
    const { s, signal } = rig(seen, card, ready);
    assert.equal((await signal()).fired, false);
    assert.equal(s.fresh.length, 0);
    assert.deepEqual(s.settled, [{ outcome: 'no-restart', head: HEAD, fixInHead: 'yes' }]);
  });
}

const RESTARTS = [
  ['tests red at the head, whatever the worker sends', 'red', { result: '18 of 18 ok', symptomCheck: proof(BASE, HEAD) }, undefined],
  ['tests green at the head, a red declared run', 'green', { result: RED_QUOTE }, 'unknown'],
  ['only test files changed', 'tests-only', { result: '18 of 18 ok' }, 'unknown'],
  ['tests red at the head, though the worker says nothing is left', 'red', {}, undefined, { nothingToImplement: true }],
  ['only test files changed and they pass', 'tests-pass', { result: '18 of 18 ok' }, 'unknown', { uncovered: [] }],
  ['tests not run, no evidence', 'unrun', {}, 'unknown'],
  ['tests not run, a red declared run, whatever the worker sends', 'unrun', { result: RED_QUOTE, symptomCheck: proof(BASE, HEAD) }, 'unknown', { nothingToImplement: true }],
  ['tests not run, a symptomCheck from another head', 'unrun', { symptomCheck: proof(BASE, '2222222222') }, 'unknown'],
  ['tests not run, a symptomCheck with both sides at the head', 'unrun', { symptomCheck: proof(HEAD, HEAD) }, 'unknown']
];
for (const [name, seen, card, fixInHead, ready] of RESTARTS) {
  test(`checkpoint restarts for implement: ${name}`, async () => {
    const { s, signal } = rig(seen, card, ready);
    assert.equal((await signal()).fired, true);
    assert.equal(s.fresh.length, 1);
    assert.deepEqual(s.settled, [{ outcome: 'restart', head: HEAD, fixInHead }]);
    assert.equal(s.ledger.find((e) => e.phase === 'restarted').headRun, seen, 'the log row says what the head run showed');
  });
}

test('a restart records that Camp could not tell unless it saw the tests fail, also when the head read showed nothing', async () => {
  for (const [seen, fixInHead] of [[false, 'unknown'], [true, 'unknown'], ['red', undefined]]) {
    const { s, signal } = rig(seen);
    await signal();
    assert.deepEqual(s.settled, [{ outcome: 'restart', head: HEAD, fixInHead }], String(seen));
  }
});

/** How the checkpoint settles a real head, judged as mainEngine wires it. */
async function settleOf(t, files, result) {
  const r = repo(t, files);
  const seen = await checkpoint.judgeHead({ branch: 'work', worktree: r.dir, head: r.head }, {
    changedFiles: (x) => branchChangedFiles(x.worktree, x.branch, x.head), redAtHead: (x) => redAtHead(x.worktree, x.head)
  });
  const { s, signal } = rig(seen, { result }, { uncovered: [] });
  await signal();
  return s.settled[0];
}
const verdict = async (t, files, result) => (await settleOf(t, files, result)).outcome;

test('card 576: passing shell tests beside the fix settle with no restart', async (t) => {
  assert.equal(await verdict(t, { ...FIX, 'scripts/test-art.sh': SHELL_TEST }, 'scripts/test-art.sh: 18 of 18 ok'), 'no-restart');
});

test('a head with only a passing shell test restarts', async (t) => {
  assert.equal(await verdict(t, { 'scripts/test-art.sh': 'echo "1 of 1 ok"\n' }, '1 of 1 ok'), 'restart');
});

test('failing inline tests Camp cannot see restart on the declared red run', async (t) => {
  const files = { 'src/lib.rs': '#[cfg(test)]\nmod tests { #[test] fn t() { assert!(false); } }\n', 'scripts/test-build.sh': 'echo "1 of 1 ok"\n' };
  assert.equal(await verdict(t, files, 'cargo test: Failed 3, Passed 0'), 'restart');
});

// ---- The done gate, at the testsReady head.

function readAll(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { recursive: true }).map((f) => {
    const p = path.join(dir, String(f));
    return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
  }).join('\n');
}

/** Unity tests Camp has no runner for: the whole work of a tests-only card. */
const CS_ONLY = { 'Assets/Tests/ArtTests.cs': 'public class ArtTests { [NUnit.Framework.Test] public void Art() {} }\n' };

/** A card settled at a head with `files` (a shell test and a source change unless given); `card(base, head)` adds fields. */
async function floor(t, settle, card = () => ({}), files = { 'scripts/art.sh': 'echo good\n', 'scripts/test-art.sh': SHELL_TEST }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-unrun-done-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const main = path.join(root, 'repo');
  const wt = path.join(root, 'bulbasaur-wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main', main);
  put(main, 'scripts/art.sh', 'echo bad\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  const base = git(main, 'rev-parse', 'HEAD');
  git(main, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  for (const [rel, text] of Object.entries(files)) put(wt, rel, text);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'tests and fix');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Art script', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-22T10:00:00.000Z', branch: BRANCH,
    testsReady: { branch: BRANCH, worktree: wt, head, then: 'implement', uncovered: 'none', declaredAt: '2026-12-22T10:20:00.000Z' },
    ...card(base, head)
  }]);
  hive.settleTestsCheckpoint(CARD, 'Checkpoint settled.', settle.outcome, head, settle.fixInHead);
  const sendDone = async () => {
    put(path.join(home, 'hive', 'agents', WORKER, 'outbox'), 'done.json', JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: 'ready.', cardId: CARD }));
    await hive.routeSettled();
    // A testsReady sent again starts a base check that holds the done and replays it when it settles.
    await hive.redOnBaseSettled();
    await hive.routeSettled();
  };
  const logged = (...kinds) => hive.logTail(500).some((r) => kinds.includes(r.kind));
  /** The worker's finish_card patch, sent again from the fresh session at the same head. */
  const sendPatch = async (extra = {}) => {
    const body = { id: CARD, testsReady: { branch: BRANCH, worktree: wt, head, uncovered: [], nothingToImplement: true }, ...extra };
    put(path.join(home, 'hive', 'agents', WORKER, 'outbox'), 'patch.json', JSON.stringify({ to: 'harness', act: 'task-patch', body }));
    await hive.routeSettled();
  };
  return {
    hive, head, sendDone, sendPatch, logged,
    wt, main, base, home,
    reviewOpened: () => logged('review-open', 'done-to-reviewer'),
    workerMail: () => readAll(path.join(home, 'hive', 'agents', WORKER, 'inbox')),
    tail: () => JSON.stringify(hive.logTail(30))
  };
}

test('a head that holds the fix opens a review though the result quotes a red run', async (t) => {
  const f = await floor(t, { outcome: 'no-restart', fixInHead: 'yes' }, () => ({ result: RED_QUOTE }));
  await f.sendDone();
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('Camp could not run the tests: the refusal says so and names the way out, not "implement"', async (t) => {
  const f = await floor(t, { outcome: 'restart', fixInHead: 'unknown' }, undefined, CS_ONLY);
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
  assert.equal(f.logged('done-refused-tests-step'), true, f.tail());
  const mail = f.workerMail();
  assert.match(mail, /Camp saw no test fail/);
  assert.match(mail, /nothingToImplement/);
  assert.match(mail, /add no commit/);
  assert.doesNotMatch(mail, /restarted you for the implement step/);
});

test('Camp could not run the tests: a symptomCheck at the head sends the done to review with no new commit', async (t) => {
  const f = await floor(t, { outcome: 'restart', fixInHead: 'unknown' }, (base, head) => ({ symptomCheck: proof(base, head) }), CS_ONLY);
  await f.sendDone();
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('master merged on top of a tests head that holds the fix: a symptomCheck at the merge sends the done to review', async (t) => {
  const f = await floor(t, { outcome: 'restart', fixInHead: 'unknown' });
  put(f.main, 'other.txt', 'from main\n');
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'main moves');
  git(f.wt, 'merge', '-q', '--no-edit', 'main');
  f.hive.patchTask(CARD, { symptomCheck: proof(f.base, git(f.wt, 'rev-parse', 'HEAD')) });
  await f.sendDone();
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

/** Master moves and is merged on top of the tests head. */
function mergeOnTop(f) {
  put(f.main, 'other.txt', 'from main\n');
  git(f.main, 'add', '.');
  git(f.main, 'commit', '-qm', 'main moves');
  git(f.wt, 'merge', '-q', '--no-edit', 'main');
}

test('master merged on top of a tests head with source: the done after the restart goes to review', async (t) => {
  const f = await floor(t, { outcome: 'restart', fixInHead: 'unknown' });
  mergeOnTop(f);
  await f.sendDone();
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('master merged on top of a tests-only head with nothing shown is still refused', async (t) => {
  const f = await floor(t, { outcome: 'restart' }, undefined, CS_ONLY);
  mergeOnTop(f);
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
});

test('master merged on top of a red tests head with stub source is still refused', async (t) => {
  const f = await floor(t, { outcome: 'restart' }, undefined, {
    'src/stub.ts': 'export const stub = 0;\n',
    'test/red.test.cjs': "const test = require('node:test');\ntest('red', () => { throw new Error('red'); });\n"
  });
  mergeOnTop(f);
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
  assert.equal(f.logged('done-refused-tests-step'), true, f.tail());
});

test('a head judged red is still refused, symptomCheck or not', async (t) => {
  const f = await floor(t, { outcome: 'restart' }, (base, head) => ({ symptomCheck: proof(base, head) }), CS_ONLY);
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
  assert.match(f.workerMail(), /restarted you for the implement step/);
});

test('the harness accepts nothingToImplement on a worker testsReady and keeps it on the card', async (t) => {
  const f = await floor(t, { outcome: 'restart' });
  await f.sendPatch();
  const card = f.hive.readLedger().find((c) => c.id === CARD);
  assert.equal(card.testsReady.nothingToImplement, true, f.tail());
});

test('the fresh session gets one mail, asking it to check for the fix when Camp could not tell', async (t) => {
  const f = await floor(t, { outcome: 'restart', fixInHead: 'unknown' });
  f.hive.sendCheckpointMail(CARD, WORKER);
  const mail = f.hive.inbox(WORKER).filter((m) => /CHECKPOINT/.test(m.subject));
  assert.equal(mail.length, 1);
  assert.match(mail[0].subject, /implement, unless nothing is left/);
  assert.match(mail[0].body, /nothingToImplement/);
});

// ---- Merge review of ad19778d2: the tests are the whole work and Camp cannot run them (Unity C#).

test('a C#-only tests head restarts, and the refusal of its done names nothingToImplement, not "implement, commit"', async (t) => {
  const settle = await settleOf(t, CS_ONLY, undefined);
  assert.deepEqual({ outcome: settle.outcome, fixInHead: settle.fixInHead }, { outcome: 'restart', fixInHead: 'unknown' });
  const f = await floor(t, settle, undefined, CS_ONLY);
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
  const mail = f.workerMail();
  assert.match(mail, /finish_card again with uncovered and nothingToImplement:true/);
  assert.doesNotMatch(mail, /restarted you for the implement step/);
});

test('a C#-only tests head: nothingToImplement sent again from the fresh session sends the done to review with no new commit', async (t) => {
  const f = await floor(t, await settleOf(t, CS_ONLY, undefined), undefined, CS_ONLY);
  await f.sendPatch();
  await f.sendDone();
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), f.head, 'no filler commit');
});

test('a C#-only tests head: a symptomCheck at the head sends the done to review', async (t) => {
  const f = await floor(t, await settleOf(t, CS_ONLY, undefined), (base, head) => ({ symptomCheck: proof(base, head) }), CS_ONLY);
  await f.sendDone();
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('nothingToImplement sent again does not pass a red declared run', async (t) => {
  const f = await floor(t, await settleOf(t, CS_ONLY, undefined), undefined, CS_ONLY);
  await f.sendPatch({ result: RED_QUOTE });
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
  assert.equal(f.logged('done-refused-tests-step'), true, f.tail());
});

test('nothingToImplement sent again does not pass a head Camp saw fail', async (t) => {
  const f = await floor(t, { outcome: 'restart' }, undefined, CS_ONLY);
  await f.sendPatch();
  await f.sendDone();
  assert.equal(f.reviewOpened(), false, f.tail());
  assert.match(f.workerMail(), /restarted you for the implement step/);
});

// ---- Merge review of 8b700b474: tests that pass on the base were accepted on their evidence; the re-sent testsReady must keep it.

/** A test Camp runs, green with and without the change: the whole work of a tests-only card. */
const NODE_ONLY = { 'test/art.test.cjs': "require('node:test')('art', () => {});\n" };
const EVIDENCE = 'With the guard removed: not ok 1 - art';

/** The floor after a tests-only node head restarted, its first testsReady carrying `extra` (evidence, kind). */
async function nodeOnlyFloor(t, extra) {
  const settle = await settleOf(t, NODE_ONLY, undefined);
  assert.deepEqual({ outcome: settle.outcome, fixInHead: settle.fixInHead }, { outcome: 'restart', fixInHead: 'unknown' });
  const f = await floor(t, settle, undefined, NODE_ONLY);
  f.hive.patchTask(CARD, { testsReady: { ...ledgerCard(f).testsReady, ...extra } });
  return f;
}
const ledgerCard = (f) => f.hive.readLedger().find((c) => c.id === CARD);

test('a passing node tests-only head: nothingToImplement sent again without its evidence sends the done to review', async (t) => {
  const f = await nodeOnlyFloor(t, { evidence: EVIDENCE });
  await f.sendPatch();
  await f.sendDone();
  assert.doesNotMatch(f.workerMail(), /do not catch the bug/);
  assert.equal(ledgerCard(f).testsReady?.evidence, EVIDENCE, f.tail());
  assert.equal(f.logged('done-refused-tests-step'), false, f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('a passing node tests-only head that never had evidence is still refused by the base check', async (t) => {
  const f = await nodeOnlyFloor(t, {});
  await f.sendPatch();
  await f.sendDone();
  assert.match(f.workerMail(), /do not catch the bug/);
  assert.equal(f.reviewOpened(), false, f.tail());
});

test('a testsReady sent again keeps evidence and kind at the same head only, and new evidence wins', () => {
  const first = { head: HEAD, evidence: EVIDENCE, kind: 'test-fix' };
  const again = (over, fullHead = HEAD) => withAppends({ testsReady: first }, { id: CARD, testsReady: { head: HEAD, uncovered: [], ...over } }, 'now', WORKER, fullHead).testsReady;
  assert.deepEqual([again({}).evidence, again({}).kind], [EVIDENCE, 'test-fix']);
  assert.equal(again({ evidence: 'not ok 2' }).evidence, 'not ok 2');
  assert.deepEqual([again({}, BASE).evidence, again({}, BASE).kind], [undefined, undefined]);
});

test('nothingToImplement for another head does not pass the done', () => {
  const card = { testsCheckpoint: { outcome: 'restart', fixInHead: 'unknown' }, testsReady: { head: HEAD, nothingToImplement: true } };
  assert.equal(checkpoint.fixShownAt(card, HEAD), true);
  assert.equal(checkpoint.fixShownAt(card, BASE), false);
  assert.equal(checkpoint.fixShownAt({ ...card, testsReady: { head: HEAD } }, HEAD), false);
});
