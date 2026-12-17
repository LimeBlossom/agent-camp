'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { completeCampMerge } = require('../test-support/camp-merge-suite.cjs');

const { handleHarnessFfMerge, resolveRepoKind } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const run = (...args) =>
  spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
const git = (...args) => {
  const r = run(...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const head = (repo) => git('-C', repo, 'rev-parse', 'HEAD');
const hasObject = (repo, sha) => run('-C', repo, 'cat-file', '-e', `${sha}^{commit}`).status === 0;

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';

/** A GT-like repo on master plus a Camp-like repo on lime/local with a worker worktree. */
function makeFloor(t, { campBase = 'lime/local' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-target-'));
  t.after(() => rmTree(tmp));
  const gtRepo = path.join(tmp, 'gt');
  const campRepo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'camp-wt');
  git('init', '-q', '-b', 'master', gtRepo);
  commit(gtRepo, 'gt.txt', 'gt');
  git('init', '-q', '-b', campBase, campRepo);
  commit(campRepo, 'camp.txt', 'camp');
  commit(campRepo, 'test/subset.test.cjs', `require('node:test')('reported subset', () => {});\n`);
  git('-C', campRepo, 'worktree', 'add', '-q', '-b', 'charmander/camp-fix', wt, campBase);
  commit(wt, 'src/fix.txt', 'fix');
  return { tmp, gtRepo, campRepo, wt, tip: head(wt) };
}

const campCard = (over) => ({
  id: 'camp-fix',
  title: 'Camp: fix',
  assignee: 'charmander-abc',
  status: 'blocked',
  project: 'PokeCamp', tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, 
  brief: 'b',
  branch: 'charmander/camp-fix',
  steps: [{ title: 'work', kind: 'code' }],
  ...over
});
// The 2026-11-13 report mentioned GT words (a GT lock, wwr- cards) beside a Camp branch.
const campDone = (wt, extra = '') => ({
  act: 'done',
  to: 'boss',
  subject: 'camp-fix done',
  body: `Branch charmander/camp-fix (worktree ${wt}). Not touching the GT lock or wwr-gear cards.\n${GREEN}${extra}`
});

// ─── (1) the target comes from the repo or project, never a hard-coded master ──

test('a PokeCamp card is a Camp handoff even when its text mentions GT', () => {
  assert.equal(resolveRepoKind({ project: 'PokeCamp' }, 'GT lock, wwr-gear-3c'), 'Camp');
  assert.equal(resolveRepoKind({ project: 'munder-difflin' }, ''), 'Camp');
});

test('a card of another named project never falls back to text heuristics', () => {
  assert.equal(resolveRepoKind({ project: 'ChillSeekers' }, 'Fixed enemy in GT Whenever We Rise'), null);
});

test('a PokeCamp handoff with no Camp repo configured is ignored and never touches the GT repo', (t) => {
  const { gtRepo, wt, tip } = makeFloor(t);
  const before = head(gtRepo);
  const out = handleHarnessFfMerge('charmander-abc', campDone(wt), [campCard()], { repos: { GT: gtRepo, HoHo: gtRepo } });
  assert.equal(out, null);
  assert.equal(head(gtRepo), before);
  assert.equal(hasObject(gtRepo, tip), false, 'the Camp branch must not be fetched into the GT repo');
});

test('a PokeCamp handoff merges into lime/local of the Camp repo', async (t) => {
  const { gtRepo, campRepo, wt, tip } = makeFloor(t);
  const out = await completeCampMerge((evidence) => handleHarnessFfMerge('charmander-abc', campDone(wt), [campCard()], {
    repos: { GT: gtRepo, HoHo: gtRepo, Camp: campRepo }
  }, undefined, false, evidence));
  assert.equal(out?.ok, true, JSON.stringify(out));
  assert.equal(out.target, 'lime/local');
  assert.equal(out.repo, campRepo);
  assert.equal(git('-C', campRepo, 'rev-parse', 'lime/local'), tip);
  assert.equal(hasObject(gtRepo, tip), false);
});

test('the Camp target stays lime/local while another branch is checked out in the Camp repo', async (t) => {
  const { gtRepo, campRepo, wt } = makeFloor(t);
  git('-C', campRepo, 'switch', '-q', '-c', 'scratch');
  const out = await completeCampMerge((evidence) => handleHarnessFfMerge('charmander-abc', campDone(wt), [campCard()], {
    repos: { GT: gtRepo, HoHo: gtRepo, Camp: campRepo }
  }, undefined, false, evidence));
  assert.equal(out?.ok, true, JSON.stringify(out));
  assert.equal(out?.target, 'lime/local', JSON.stringify(out));
});

// ─── (2) a missing target ref is a logged skip, not a rebase request ──────────

test('a missing target ref is skipped, not declined', (t) => {
  const { gtRepo, campRepo, wt } = makeFloor(t, { campBase: 'main' });
  const before = head(campRepo);
  const out = handleHarnessFfMerge('charmander-abc', campDone(wt), [campCard()], {
    repos: { GT: gtRepo, HoHo: gtRepo, Camp: campRepo }
  });
  assert.equal(out?.skipped, true, JSON.stringify(out));
  assert.match(out.reason, /lime\/local/);
  assert.equal(head(campRepo), before);
});

async function hiveWith(t, deps, tasks, agents) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-target-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  for (const a of agents) await hive.ensureAgent({ ...a, provider: 'claude', cwd: home });
  hive.setFfMergeDeps(deps);
  hive.writeTasks(tasks);
  const post = (sender, msg) =>
    fs.writeFileSync(path.join(home, 'hive', 'agents', sender, 'outbox', 'done.json'), JSON.stringify(msg));
  return { hive, post };
}

async function campSuiteFloor(t, { regressions }) {
  const floor = makeFloor(t);
  const { campRepo, wt } = floor;
  commit(campRepo, 'test/rest.test.cjs', `
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('known target failure', () => assert.fail('already red on target'));
test('runner keeps its configuration', () => assert.ok(!fs.existsSync('removed-config')));
test('runner keeps its output', () => assert.ok(!fs.existsSync('broken-output')));
`);
  git('-C', wt, 'rebase', 'lime/local');
  if (regressions) {
    commit(wt, 'removed-config', 'regression one');
    commit(wt, 'broken-output', 'regression two');
  }
  const base = head(campRepo);
  const tip = head(wt);
  const { hive, post } = await hiveWith(t, { repos: { Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  return { campRepo, wt, base, tip, hive, post };
}

test('Camp full-suite regressions block a passing subset and reach the Boss in one mail', async (t) => {
  const { campRepo, wt, base, hive, post } = await campSuiteFloor(t, { regressions: true });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const subset = spawnSync(process.execPath, ['--test', 'test/subset.test.cjs'], { cwd: wt, env, encoding: 'utf8' });
  assert.equal(subset.status, 0, subset.stdout || subset.stderr);
  assert.match(subset.stdout, /^# fail 0$/m);
  post('charmander-abc', {
    ...campDone(wt),
    body: `Branch charmander/camp-fix (worktree ${wt}).\n${subset.stdout}`
  });
  await hive.routeSettled();
  await settleCampSuite(hive, () => hive.inbox('god').length === 1);

  assert.equal(head(campRepo), base, 'the green subset must not advance lime/local');
  const mail = hive.inbox('god');
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /runner keeps its configuration/);
  assert.match(mail[0].body, /runner keeps its output/);
  assert.doesNotMatch(mail[0].body, /known target failure/);
  assert.equal(hive.logTail(100).filter((event) => event.kind === 'auto-merge-decline' && event.id === 'camp-fix').length, 1);
});

test('Camp can merge with only target failures and without a worker test summary', async (t) => {
  const { campRepo, wt, tip, hive, post } = await campSuiteFloor(t, { regressions: false });
  post('charmander-abc', {
    ...campDone(wt),
    body: `Branch charmander/camp-fix (worktree ${wt}).`
  });
  await hive.routeSettled();
  await settleCampSuite(hive, () => head(campRepo) === tip);

  assert.equal(head(campRepo), tip, 'the target failure must not hold the worker branch');
});

test('Camp discards a passing suite if the worker commit moves, and the rerun on the new commit fails', async (t) => {
  const { campRepo, wt, base, hive, post } = await campSuiteFloor(t, { regressions: false });
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  assert.equal(hive.inbox('god').length, 0, 'the done waits on verification');
  commit(wt, 'broken-output', 'an untested regression');
  await settleCampSuite(hive, () => hive.inbox('god').length === 1);

  assert.equal(head(campRepo), base);
  const mail = hive.inbox('god');
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /runner keeps its output/);
});

test('Camp rechecks queued worker branches before paying for a suite after lime/local advances', async (t) => {
  const { campRepo, wt } = makeFloor(t);
  const secondWt = path.join(path.dirname(wt), 'camp-wt-second');
  git('-C', campRepo, 'worktree', 'add', '-q', '-b', 'bulbasaur/camp-fix-two', secondWt, 'lime/local');
  commit(secondWt, 'src/second-fix.txt', 'second fix');
  const suiteRuns = path.join(path.dirname(wt), 'suite-runs.txt');
  commit(campRepo, 'test/count-suite.test.cjs', `
const test = require('node:test');
const fs = require('node:fs');
test('record suite base', () => fs.appendFileSync(${JSON.stringify(suiteRuns)},
  (fs.existsSync('src/fix.txt') ? 'first' : 'empty') + (fs.existsSync('src/second-fix.txt') ? '+second\\n' : '\\n')));
`);
  git('-C', wt, 'rebase', 'lime/local');
  git('-C', secondWt, 'rebase', 'lime/local');
  const tasks = [
    campCard(),
    campCard({ id: 'camp-fix-two', title: 'Camp: fix two', assignee: 'bulbasaur-abc', branch: 'bulbasaur/camp-fix-two' })
  ];
  const { hive, post } = await hiveWith(t, { repos: { Camp: campRepo } }, tasks, [
    { id: 'charmander-abc', name: 'Charmander' },
    { id: 'bulbasaur-abc', name: 'Bulbasaur' }
  ]);
  post('charmander-abc', { ...campDone(wt), subject: 'camp-fix done' });
  await hive.routeSettled();
  post('bulbasaur-abc', {
    ...campDone(secondWt), subject: 'camp-fix-two done',
    body: `Branch bulbasaur/camp-fix-two (worktree ${secondWt}).`
  });
  await settleCampSuite(hive, () => git('-C', campRepo, 'rev-parse', 'lime/local') === head(secondWt));

  // The base snapshot now runs beside each candidate and records its own rows ('empty', then 'first'), so check the
  // candidate rows by content: the second suite saw the first merge, and none saw the second fix without it.
  const rows = [...new Set(fs.readFileSync(suiteRuns, 'utf8').trim().split('\n'))].sort();
  assert.deepEqual(rows.filter((row) => row !== 'empty'), ['first', 'first+second'],
    `the second suite must start from the branch rebased onto the first merge: ${JSON.stringify(hive.logTail(100).filter((event) => event.kind.startsWith('auto-merge')))}`);
  assert.equal(git('-C', campRepo, 'rev-parse', 'lime/local'), head(secondWt));
  assert.equal(hive.inbox('charmander-abc').length, 0, 'first worker should not be woken with a decline');
  assert.equal(hive.inbox('bulbasaur-abc').length, 0, 'second worker should not be woken with a decline');
  assert.equal(hive.inbox('god').filter((m) => m.from === 'harness' && /REFUSED/.test(m.subject ?? '')).length, 0, 'no harness refusal mail to Boss');
  assert.equal(hive.logTail(100).filter((event) => event.kind === 'auto-merge').length, 2, 'both serialized, freshly based changes should merge');
  // Card 1847: each merge tells the Boss once, so two serialized merges are exactly two notices.
  const notices = hive.inbox('god').filter((m) => m.from === 'harness' && /auto-merged/i.test(m.subject ?? ''));
  assert.equal(notices.length, 2, `two merges, two notices: ${JSON.stringify(hive.inbox('god').map((m) => m.subject))}`);
});

test('a stale non-conflicting Camp branch auto-rebases onto lime/local before running the suite', async (t) => {
  const { campRepo, wt } = makeFloor(t);
  commit(campRepo, 'moved.txt', 'lime/local moved');
  const { hive, post } = await hiveWith(t, { repos: { Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  await settleCampSuite(hive, () => git('-C', campRepo, 'rev-parse', 'lime/local') === head(wt));

  assert.equal(git('-C', campRepo, 'rev-parse', 'lime/local'), head(wt));
  assert.equal(hive.inbox('charmander-abc').length, 0, 'clean auto-rebase should not wake the worker');
  assert.equal(hive.logTail(100).filter((event) => event.kind === 'auto-merge').length, 1);
});

test('through outbox: a missing target logs auto-merge-skip and mails no rebase request', async (t) => {
  const { gtRepo, campRepo, wt } = makeFloor(t, { campBase: 'main' });
  const { hive, post } = await hiveWith(t, { repos: { GT: gtRepo, HoHo: gtRepo, Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  const logs = hive.logTail(100);
  assert.ok(logs.some((e) => e.kind === 'auto-merge-skip' && e.id === 'camp-fix'), 'skip must be logged');
  assert.ok(!logs.some((e) => e.kind === 'auto-merge-decline'));
  assert.equal(hive.inbox('charmander-abc').length, 0);
});

test('through outbox: a Camp decline asks for a rebase onto lime/local, not master', async (t) => {
  const { gtRepo, campRepo, wt } = makeFloor(t);
  commit(campRepo, 'src/fix.txt', 'conflicting lime/local change');
  const { hive, post } = await hiveWith(t, { repos: { GT: gtRepo, HoHo: gtRepo, Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  await settleCampSuite(hive, () => hive.tasks().tasks.find((c) => c.id === 'camp-fix').status === 'todo');
  // Card 2478: the decline goes back on the card, not into the worker's inbox.
  assert.equal(hive.inbox('charmander-abc').length, 0);
  const card = hive.tasks().tasks.find((c) => c.id === 'camp-fix');
  assert.equal(card.status, 'todo');
  assert.match(String(card.notes), /lime\/local/);
  assert.doesNotMatch(String(card.notes), /master/);
});

// ─── (3) only the card's own assignee handoff runs the merge gates ────────────

/** GT repo where pikachu's real, unmerged branch exists alongside the critic's own. */
function makeGtWithForeignBranch(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-foreign-'));
  t.after(() => rmTree(tmp));
  const gtRepo = path.join(tmp, 'gt');
  const wt = path.join(tmp, 'pika-wt');
  git('init', '-q', '-b', 'master', gtRepo);
  commit(gtRepo, 'gt.txt', 'gt');
  git('-C', gtRepo, 'worktree', 'add', '-q', '-b', 'pikachu/wwr-gear-3c', wt, 'master');
  commit(wt, 'src/gear.txt', 'gear');
  return { gtRepo, wt };
}

const critiqueCard = { id: 'wwr-gear-3c-critic', title: 'Critique gear 3c', assignee: 'charmander-abc', status: 'doing', project: 'WWR', brief: 'b', steps: [{ title: 'work', kind: 'code' }] };
const critique = (wt) => ({
  act: 'done',
  to: 'boss',
  subject: 'wwr-gear-3c-critic done',
  body: `Reviewed branch pikachu/wwr-gear-3c (worktree ${wt}). Its suite: ${GREEN}`
});
const roster = [
  { id: 'charmander-abc', name: 'Charmander' },
  { id: 'pikachu-xyz', name: 'Pikachu' }
];

test("a critique naming another worker's real unmerged branch does not merge it", (t) => {
  const { gtRepo, wt } = makeGtWithForeignBranch(t);
  const before = head(gtRepo);
  const out = handleHarnessFfMerge('charmander-abc', critique(wt), [critiqueCard], { repos: { GT: gtRepo, HoHo: gtRepo } }, roster);
  assert.ok(out === null || out.skipped === true || out.refused === true, JSON.stringify(out));
  assert.equal(head(gtRepo), before);
});

test('through outbox: a critique of another worker branch merges nothing and mails nothing', async (t) => {
  const { gtRepo, wt } = makeGtWithForeignBranch(t);
  const before = head(gtRepo);
  const { hive, post } = await hiveWith(t, { repos: { GT: gtRepo, HoHo: gtRepo } }, [critiqueCard], roster);
  post('charmander-abc', critique(wt));
  await hive.routeSettled();
  assert.equal(head(gtRepo), before);
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'auto-merge' || e.kind === 'auto-merge-decline'));
  assert.equal(hive.inbox('charmander-abc').length, 0);
});

test('a done report that resolves to no card of the sender runs no merge gates', (t) => {
  const { gtRepo, wt } = makeGtWithForeignBranch(t);
  const before = head(gtRepo);
  const two = [
    { ...critiqueCard, id: 'wwr-a', status: 'blocked' },
    { ...critiqueCard, id: 'wwr-b', status: 'blocked' }
  ];
  const msg = { act: 'done', to: 'boss', subject: 'GT work done', body: `Branch pikachu/wwr-gear-3c (worktree ${wt})\n${GREEN}` };
  assert.equal(handleHarnessFfMerge('pikachu-xyz', msg, two.map((c) => ({ ...c, assignee: 'pikachu-xyz' })), { repos: { GT: gtRepo, HoHo: gtRepo } }), null);
  assert.equal(head(gtRepo), before);
});

test("the assignee's own branch still merges when the roster is known", (t) => {
  const { gtRepo, wt } = makeGtWithForeignBranch(t);
  const own = { ...critiqueCard, id: 'wwr-gear-3c', assignee: 'pikachu-xyz', status: 'blocked' };
  const msg = { act: 'done', to: 'boss', subject: 'wwr-gear-3c done', body: `Branch pikachu/wwr-gear-3c (worktree ${wt})\n${GREEN}` };
  const out = handleHarnessFfMerge('pikachu-xyz', msg, [own], { repos: { GT: gtRepo, HoHo: gtRepo } }, roster, false,
    // Card 3987: a WWR merge lands only on Camp's own suite evidence for this exact pair.
    { repo: gtRepo, base: git('-C', gtRepo, 'rev-parse', 'master'), candidate: git('-C', gtRepo, 'rev-parse', 'pikachu/wwr-gear-3c'), result: { ok: true, line: 'wwr gate green' } });
  assert.equal(out?.ok, true, JSON.stringify(out));
});

// The suite the harness runs executes these generated tests while the harness itself runs git in the same repos (its preflight,
// the scratch rebase). A concurrent git can hold .git/index.lock or a ref lock for a moment, which fails the test's own git call
// and turns the suite red: the harness then (correctly) declines. The generated tests therefore retry their git calls (card 4160).
const RETRYING_GIT = `
const { execFileSync: rawExec } = require('node:child_process');
function execFileSync(cmd, args, opts) {
  for (let attempt = 0; ; attempt++) {
    try { return rawExec(cmd, args, opts); } catch (e) {
      if (attempt >= 100 || !/\\.lock|Unable to create|cannot lock ref/i.test(String(e.stderr || e.message))) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
`;

/** Drives the queued Camp suite to its end. The queue promise alone is not enough under load: the rerun after a rebase is queued by
 *  a later routing pass (the done waits for its render/prepare step), so "the queue stopped changing" can be a pause, not the end.
 *  `isDone` names the outcome the test waits for; routing and the queue are driven until it holds (card 4160). */
async function settleCampSuite(hive, isDone) {
  const deadline = Date.now() + (Number(process.env.SETTLE_CAP_MS) || 120_000);
  for (;;) {
    let last;
    do {
      last = hive.campSuiteQueue;
      await last;
      await hive.routeSettled();
    } while (last !== hive.campSuiteQueue);
    if (!isDone || isDone()) return;
    if (Date.now() > deadline) {
      // Say what the harness did instead of leaving a bare missing-file assertion (card 4215).
      const trail = hive.logTail(120).filter((e) => /suite|merge|decline|rebase|requeue|card-move|held|refused/.test(e.kind))
        .map((e) => `${e.kind}${e.reason ? ': ' + String(e.reason).slice(0, 160) : ''}${e.outcome ? ' [' + e.outcome + ']' : ''}`);
      throw new Error(`the Camp suite did not reach the expected outcome in time; harness trail: ${JSON.stringify(trail)}`);
    }
    await new Promise((r) => setTimeout(r, 50)); // a poll interval between routing passes, not a wait for a race
    hive.routeOnce();
  }
}

test('Camp auto-rebases and reruns the suite when lime/local advances while the suite runs on a clean non-conflicting branch', async (t) => {
  const { tmp, campRepo, wt } = makeFloor(t);
  const marker = path.join(tmp, 'advanced.flag');
  const otherWt = path.join(tmp, 'other-wt');
  commit(campRepo, 'test/advance-once.test.cjs', `
const test = require('node:test');
const fs = require('node:fs');
${RETRYING_GIT}
test('advance target once while suite runs', () => {
  if (!fs.existsSync("src/fix.txt") || fs.existsSync(${JSON.stringify(marker)})) return;
  fs.writeFileSync(${JSON.stringify(marker)}, '1');
  fs.mkdirSync(${JSON.stringify(path.join(otherWt, 'src'))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(path.join(otherWt, 'src/other-merge.txt'))}, 'concurrent merge');
  execFileSync('git', ['-C', ${JSON.stringify(otherWt)}, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'src/other-merge.txt']);
  execFileSync('git', ['-C', ${JSON.stringify(otherWt)}, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'other merge']);
  const sha = execFileSync('git', ['-C', ${JSON.stringify(otherWt)}, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', ${JSON.stringify(campRepo)}, 'merge', '--ff-only', sha]);
});
`);
  git('-C', campRepo, 'worktree', 'add', '-q', '-b', 'other/merge', otherWt, 'lime/local');
  git('-C', wt, 'rebase', 'lime/local');
  const { hive, post } = await hiveWith(t, { repos: { Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  await settleCampSuite(hive, () => hive.inbox('god').some((m) => m.act === 'done'));

  assert.equal(hive.inbox('charmander-abc').length, 0, `worker should not be mailed: ${JSON.stringify(hive.inbox('charmander-abc'))}`);
  assert.equal(git('-C', campRepo, 'show', 'lime/local:src/other-merge.txt'), 'concurrent merge');
  assert.equal(git('-C', campRepo, 'show', 'lime/local:src/fix.txt'), 'fix');
  assert.equal(hive.inbox('god').filter((m) => m.act === 'done').length, 1);
});

test('Camp mails the worker when lime/local advances while the suite runs and rebasing hits a real conflict', async (t) => {
  const { tmp, campRepo, wt } = makeFloor(t);
  const marker = path.join(tmp, 'advanced-conflict.flag');
  const otherWt = path.join(tmp, 'other-conflict-wt');
  commit(campRepo, 'test/advance-conflict.test.cjs', `
const test = require('node:test');
const fs = require('node:fs');
${RETRYING_GIT}
test('advance target with conflicting edit once', () => {
  if (!fs.existsSync("src/fix.txt") || fs.existsSync(${JSON.stringify(marker)})) return;
  fs.writeFileSync(${JSON.stringify(marker)}, '1');
  fs.mkdirSync(${JSON.stringify(path.join(otherWt, 'src'))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(path.join(otherWt, 'src/fix.txt'))}, 'conflicting main edit');
  execFileSync('git', ['-C', ${JSON.stringify(otherWt)}, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'src/fix.txt']);
  execFileSync('git', ['-C', ${JSON.stringify(otherWt)}, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'conflicting merge']);
  const sha = execFileSync('git', ['-C', ${JSON.stringify(otherWt)}, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', ${JSON.stringify(campRepo)}, 'merge', '--ff-only', sha]);
});
`);
  git('-C', campRepo, 'worktree', 'add', '-q', '-b', 'other/conflict', otherWt, 'lime/local');
  git('-C', wt, 'rebase', 'lime/local');
  const { hive, post } = await hiveWith(t, { repos: { Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  await settleCampSuite(hive, () => /Could not rebase/.test(String(hive.tasks().tasks.find((c) => c.id === 'camp-fix').notes)));

  assert.equal(git('-C', campRepo, 'show', 'lime/local:src/fix.txt'), 'conflicting main edit');
  assert.equal(hive.inbox('charmander-abc').length, 0, 'card 2478: no mail, the card carries it');
  assert.match(String(hive.tasks().tasks.find((c) => c.id === 'camp-fix').notes), /Could not rebase/);
});

test('Camp reruns on the new worker tip when the worker commit moves while the suite runs', async (t) => {
  const { tmp, campRepo, wt } = makeFloor(t);
  const marker = path.join(tmp, 'worker-moved.flag');
  commit(campRepo, 'test/worker-move-once.test.cjs', `
const test = require('node:test');
const fs = require('node:fs');
${RETRYING_GIT}
test('worker commits a follow-up while suite runs', () => {
  if (!fs.existsSync("src/fix.txt") || fs.existsSync(${JSON.stringify(marker)})) return;
  fs.writeFileSync(${JSON.stringify(marker)}, '1');
  fs.writeFileSync(${JSON.stringify(path.join(wt, 'src/followup.txt'))}, 'followup');
  execFileSync('git', ['-C', ${JSON.stringify(wt)}, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'src/followup.txt']);
  execFileSync('git', ['-C', ${JSON.stringify(wt)}, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'followup']);
});
`);
  git('-C', wt, 'rebase', 'lime/local');
  const { hive, post } = await hiveWith(t, { repos: { Camp: campRepo } }, [campCard()], [
    { id: 'charmander-abc', name: 'Charmander' }
  ]);
  post('charmander-abc', campDone(wt));
  await hive.routeSettled();
  const onTarget = (file) => { try { git('-C', campRepo, 'cat-file', '-e', `lime/local:${file}`); return true; } catch { return false; } };
  await settleCampSuite(hive, () => onTarget('src/followup.txt'));

  assert.equal(hive.inbox('charmander-abc').length, 0, `worker should not be mailed: ${JSON.stringify(hive.inbox('charmander-abc'))}`);
  assert.equal(git('-C', campRepo, 'show', 'lime/local:src/followup.txt'), 'followup');
  assert.equal(git('-C', campRepo, 'show', 'lime/local:src/fix.txt'), 'fix');
});
