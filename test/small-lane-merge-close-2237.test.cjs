'use strict';
// Card 2237: the small lane after 2478. No batch state outlives a merge: a small card's close is decided at merge
// time from its merge record, git (a card with tests true: a commit red on the target tip before the merge) and the
// harness's own token measurement.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { renderableRepo, commitEdits, git, toolDescriptionGrows, toolDescriptionShrinks, wakeCallAdded } = require('../test-support/renderable-repo.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { wantsTests, cardSteps } = loadTs('src/shared/cardSteps.ts');
const { deriveRangeTokens } = loadTs('src/main/harnessFfMerge.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');
const smallLane = loadTs('src/shared/smallLane.ts');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');

const NOW = Date.parse('2026-12-09T08:00:00Z');
const TARGET = 'lime/local';
const small = (id, extra = {}) => ({ id, title: id, status: 'doing', assignee: 'ada', dependsOn: [], priority: 'high', createdAt: new Date(NOW - 60_000).toISOString(), project: 'PokeCamp', kind: 'code', lane: 'small', tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'small' }, ...extra });

function ledger(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-small2237-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  assert.equal(hive.writeTasks(cards), true);
  const file = path.join(home, 'hive', 'tasks.json');
  return { hive, home, read: () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks };
}

/** A repo whose target was fast-forwarded onto one card commit. kind: 'red' (test fails on base), 'green' (test passes on base), 'none' (no commit names the card), 'notest' (the card's commit carries no test file, so red-on-base cannot run). */
function mergedRepo(t, cardId, kind) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-small2237-repo-'));
  t.after(() => rmTree(repo));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  git('init', '-q', '-b', TARGET);
  put('a.js', 'module.exports = 1;\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  const before = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  if (kind === 'notest') put('NOTES.md', 'notes\n');
  else if (kind === 'green') put('test/a.test.cjs', "require('node:assert').equal(require('../a.js'), 1);\n");
  else { put('a.js', 'module.exports = 2;\n'); put('test/a.test.cjs', "require('node:assert').equal(require('../a.js'), 2);\n"); }
  git('add', '.'); git('commit', '-q', '-m', kind === 'none' ? 'unrelated change' : `${cardId}: fix a`);
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', TARGET); git('merge', '-q', '--ff-only', 'feature');
  return { repo, before, head, result: { repo, branch: 'feature', head, target: TARGET, before, cardId: cardId } };
}

/** The card as its merge route leaves it: the landed head is on its merge record. */
const landed = (m, extra = {}) => small('card-a', { merges: [{ sha: m.head, repo: m.repo, target: TARGET }], ...extra });

/** Two card commits: the first lands the fix with a test that is always green, the second adds the test that proves the fix. Against `${sha}^` the second test is green (the fix is already there); against the pre-merge tip it is red. */
function twoCommitRepo(t, cardId) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-small2237-repo-'));
  t.after(() => rmTree(repo));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  git('init', '-q', '-b', TARGET);
  put('a.js', 'module.exports = 1;\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  const before = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  put('a.js', 'module.exports = 2;\n'); put('test/smoke.test.cjs', "require('node:assert').ok(true);\n");
  git('add', '.'); git('commit', '-q', '-m', `${cardId}: the fix`);
  put('test/a.test.cjs', "require('node:assert').equal(require('../a.js'), 2);\n");
  git('add', '.'); git('commit', '-q', '-m', `${cardId}: the test`);
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', TARGET); git('merge', '-q', '--ff-only', 'feature');
  return { repo, before, head, result: { repo, branch: 'feature', head, target: TARGET, before, cardId } };
}

function wire(hive, net = 'same') {
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  // The harness's own price of the merged diff (deriveDoneTokens engine); null = unpriceable (wake, mail or nudge code).
  hive.measureMergeNet = () => net;
  return sent;
}

test('T1 wantsTests: an explicit tests boolean wins on a small card; unset stays off', () => {
  assert.equal(wantsTests({ kind: 'code', lane: 'small' }), false);
  assert.equal(wantsTests({ kind: 'code', lane: 'small', tests: true }), true);
  assert.equal(cardSteps({ kind: 'code', lane: 'small', tests: true })[0].title, 'tests');
  assert.equal(wantsTests({ kind: 'code', lane: 'small', tests: false }), false);
});

test('T3/T7 a merged small card whose commit is red on base closes from git alone (no remembered triage, as after a restart)', async (t) => {
  const m = mergedRepo(t, 'card-a', 'red');
  const { hive, read } = ledger(t, [landed(m, { tests: true })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'done');
  assert.equal(sent.length, 0, 'a green close sends the Boss nothing');
});

test('T4 a merged small card whose test is not red on base stays open and the Boss is told once', async (t) => {
  const m = mergedRepo(t, 'card-a', 'green');
  const { hive, read } = ledger(t, [landed(m, { tests: true })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'doing');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'god');
  assert.match(sent[0].body, /not red on base/);
});

test('red-on-base runs against the pre-merge tip, not each commit parent (fix commit, then its test commit)', async (t) => {
  const m = twoCommitRepo(t, 'card-a');
  const { hive, read } = ledger(t, [landed(m, { tests: true })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'done', 'the test is red on the pre-merge tip even though its parent already has the fix');
  assert.equal(sent.length, 0);
});

test('a null red-on-base verdict (the check cannot run) holds the card with one Boss inform and closes nothing (ported from 2195 lo6cat)', async (t) => {
  const m = mergedRepo(t, 'card-a', 'notest');
  const { hive, read } = ledger(t, [landed(m, { tests: true })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'doing', 'the card stays open');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /could not run/);
  assert.equal(execFileSync('git', ['-C', m.repo, 'rev-parse', TARGET], { encoding: 'utf8' }).trim(), m.head, 'the merged commit is kept');
});

test('T5 the card\'s commits come from its merge record: a message that does not name the card still closes it', async (t) => {
  for (const tests of [false, true]) {
    const m = mergedRepo(t, 'card-a', 'none');
    const { hive, read } = ledger(t, [landed(m, { tests })]);
    const sent = wire(hive);
    await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
    assert.equal(read()[0].status, 'done', `tests ${tests}: ${JSON.stringify(sent)}`);
    assert.equal(sent.length, 0);
  }
});

test('T5c a merge the card has no record of is held, whatever its commit messages say', async (t) => {
  const m = mergedRepo(t, 'card-a', 'red');
  for (const merges of [[], [{ sha: m.before, repo: m.repo, target: TARGET }]]) {
    const { hive, read } = ledger(t, [small('card-a', { merges })]);
    const sent = wire(hive);
    await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
    assert.equal(read()[0].status, 'doing');
    assert.match(sent[0].body, /no merge record/);
  }
});

test('a small card with no tests step closes at its merge without the red-on-base check', async (t) => {
  for (const [kind, extra] of [['notest', {}], ['green', {}], ['notest', { tests: false }]]) {
    const m = mergedRepo(t, 'card-a', kind);
    const { hive, read } = ledger(t, [landed(m, extra)]);
    const sent = wire(hive);
    await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
    assert.equal(read()[0].status, 'done', `${kind}: ${JSON.stringify(sent)}`);
    assert.doesNotMatch(read()[0].result, /red on base/, 'the note claims no check that did not run');
    assert.equal(sent.length, 0);
  }
});

test('a small card with a tests step in its own list keeps the red-on-base check', async (t) => {
  const m = mergedRepo(t, 'card-a', 'green');
  const { hive, read } = ledger(t, [landed(m, { steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }] })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'doing');
  assert.match(sent[0].body, /not red on base/);
});

// The holds that stay, each on a card that skips the red-on-base check.
test("a no-tests small card still waits for Lime's approval", async (t) => {
  const m = mergedRepo(t, 'card-a', 'notest');
  const { hive, read } = ledger(t, [landed(m, { approvalRequired: true })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'doing');
  assert.match(sent[0].body, /needs Lime's approval/);
});

test('a no-tests small card with a net-higher cost is still held', async (t) => {
  const m = mergedRepo(t, 'card-a', 'notest');
  const { hive, read } = ledger(t, [landed(m)]);
  const sent = wire(hive, 'higher');
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'doing');
  assert.match(sent[0].body, /token net is higher/);
});

test('a no-tests small card sent back meanwhile is not closed', async (t) => {
  const m = mergedRepo(t, 'card-a', 'notest');
  const { hive, read } = ledger(t, [landed(m, { status: 'todo', sentBackHead: { head: m.head, at: new Date(NOW).toISOString(), by: 'god', known: [] } })]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'todo');
  assert.equal(read()[0].notes, undefined);
  assert.deepEqual(sent, []);
});

test('T5b a merge with no known target tip before it is held, not guessed', async (t) => {
  const m = mergedRepo(t, 'card-a', 'red');
  const { hive, read } = ledger(t, [landed(m)]);
  const sent = wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], { ...m.result, before: undefined });
  assert.equal(read()[0].status, 'doing');
  assert.match(sent[0].body, /merge base unknown/);
});

test('T6 token trust: the harness measurement decides; a worker claim can only hold the card back', async (t) => {
  const cases = [
    { worker: 'lower', measured: 'higher', closes: false, why: /token net is higher/ },
    { worker: 'lower', measured: null, closes: false, why: /could not price/ },
    { worker: 'higher', measured: 'same', closes: false, why: /token net is higher/ },
    { worker: undefined, measured: 'same', closes: true },
    { worker: 'same', measured: 'lower', closes: true },
  ];
  for (const c of cases) {
    const m = mergedRepo(t, 'card-a', 'red');
    const tokens = c.worker ? { net: c.worker, adds: 'a', removes: 'r', payer: 'worker', reason: 'x' } : undefined;
    const { hive, read } = ledger(t, [landed(m, { tokens })]);
    const sent = wire(hive, c.measured);
    await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
    const label = `worker ${c.worker} measured ${c.measured}`;
    assert.equal(read()[0].status, c.closes ? 'done' : 'doing', label);
    if (c.closes) assert.equal(sent.length, 0, label);
    else assert.match(sent[0].body, c.why, label);
  }
});

test('T8 no small state outlives a merge: the batch maps and the pre-merge triage are gone; the close leaves the assignee alone', async (t) => {
  const m = mergedRepo(t, 'card-a', 'green');
  const { hive, read } = ledger(t, [landed(m)]);
  for (const k of ['smallBatchGreen', 'smallBatchHead', 'smallTriage', 'smallTriageBlocked', 'smallTriageWait', 'triageSmallDone', 'holdSmallUntriaged', 'smallBatchOf']) {
    assert.equal(hive[k], undefined, `${k} is removed`);
  }
  wire(hive);
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].assignee, 'ada');
});


/** A repo (lime/local = this checkout's source, so prompts render) whose target was fast-forwarded onto one commit
 *  naming cardId: a red-on-base test, its fix and `edits` (renderable-repo edits). */
function rangeRepo(t, cardId, edits) {
  const r = renderableRepo(t, {});
  const before = git('-C', r.repo, 'rev-parse', TARGET);
  const head = commitEdits(r.wt, { ...edits, 'a.js': 'module.exports = 2;\n', 'test/a.test.cjs': "require('node:assert').equal(require('../a.js'), 2);\n" }, { message: `${cardId}: fix a` });
  git('-C', r.repo, 'merge', '-q', '--ff-only', r.branch);
  return { repo: r.repo, before, head, result: { repo: r.repo, branch: r.branch, head, target: TARGET, before, cardId } };
}

test('T6 real: the harness prices before..head itself and that price decides over the worker claim; nothing is stubbed', async (t) => {
  const cases = [
    { files: toolDescriptionShrinks, worker: 'lower', closes: true, net: 'lower' },
    { files: toolDescriptionGrows, worker: 'lower', closes: false, net: 'higher', why: /token net is higher/ },
    { files: wakeCallAdded, worker: 'same', closes: false, net: undefined, why: /could not price/ },
  ];
  for (const c of cases) {
    const m = rangeRepo(t, 'card-a', c.files);
    assert.equal(deriveRangeTokens(m.repo, m.before, m.head)?.net, c.net);
    const { hive, read } = ledger(t, [landed(m, { tokens: { net: c.worker, adds: 'a', removes: 'r', payer: 'worker', reason: 'x' } })]);
    const sent = [];
    hive.send = (msg) => { sent.push(msg); };
    await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
    assert.equal(read()[0].status, c.closes ? 'done' : 'doing', JSON.stringify(c.files));
    if (c.closes) assert.equal(sent.length, 0);
    else { assert.equal(sent.length, 1); assert.match(sent[0].body, c.why); }
  }
});

test('a small card merged in a repo that is not Camp closes with net same, its diff unread', async (t) => {
  const m = rangeRepo(t, 'card-a', wakeCallAdded);
  assert.equal(deriveRangeTokens(m.repo, m.before, m.head), undefined, 'the diff alone cannot be priced');
  const { hive, read } = ledger(t, [landed(m, { project: 'WWR' })]);
  const sent = [];
  hive.send = (msg) => { sent.push(msg); };
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'done', JSON.stringify(sent));
  assert.equal(read()[0].tokens.net, 'same');
});

test('T9 route and replay: the merge record closes a small card; a replayed merge neither reopens nor re-mails', async (t) => {
  const m = mergedRepo(t, 'card-a', 'red');
  const { hive, read } = ledger(t, [landed(m)]);
  const sent = wire(hive);
  const merge = { ...m.result, testLine: 'ok' };
  hive.recordAutoMergeSuccess('ada', 'god', merge);
  await until(() => hive.smallCloseInFlight.size === 0);
  assert.equal(read()[0].status, 'done', 'the merge route reaches closeSmallAfterMerge');
  hive.recordAutoMergeSuccess('ada', 'god', merge);
  assert.equal(hive.smallCloseInFlight.size, 0, 'a replay of a closed card starts no close');
  assert.equal(read()[0].status, 'done');
  assert.equal(sent.filter((x) => x.to === 'god').length, 0, 'a replayed merge of a closed small card tells the Boss nothing');
});

test('T9 replay of a held merge: the Boss hears about one held head once, the card records why', async (t) => {
  const m = mergedRepo(t, 'card-a', 'green');
  const { hive, read } = ledger(t, [landed(m, { tests: true })]);
  const sent = wire(hive);
  const merge = { ...m.result, testLine: 'ok' };
  hive.recordAutoMergeSuccess('ada', 'god', merge);
  await until(() => hive.smallCloseInFlight.size === 0);
  hive.recordAutoMergeSuccess('ada', 'god', merge);
  assert.equal(hive.smallCloseInFlight.size, 0, 'a replay of a held merge starts no close');
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'doing');
  assert.equal(sent.filter((x) => x.to === 'god').length, 1, 'one inform per held head, replays included');
  assert.match(String(read()[0].notes), /not red on base/);
});

test('T10 a requeued pool card is unassigned the pool way: assignee "" clears it in a patch, and the pool reads it as queued', (t) => {
  const { hive, read } = ledger(t, [small('card-a', { assignment: 'pool', status: 'todo' })]);
  assert.equal(hive.requeuePoolCard('card-a', 'requeued'), true);
  const card = read()[0];
  assert.equal(card.assignee, '');
  assert.equal(queuedPoolCard(card), true, '"" and undefined both read as unassigned');
});

test('T11 no batching view or created-at ordering is left for the 2195 view/sort findings to apply to', () => {
  assert.deepEqual(Object.keys(smallLane).sort(), ['SMALL_LANE', 'isSmallCard', 'laneError', 'PIN_LANE', 'isPinCard', 'isPinLeftover', 'isPinTitle'].sort());
  const view = renderTaskView({ tasks: [small('card-a'), small('card-b', { createdAt: 'not a date' }), small('card-c', { createdAt: undefined })], agentId: 'ada', isBoss: true, tasksPath: '/x' });
  assert.doesNotMatch(view, /batch|held back|batching/i);
  for (const id of ['card-a', 'card-b', 'card-c']) assert.match(view, new RegExp(id));
});

test('a small card sent back while its close is being decided gets no close, note or Boss mail', async (t) => {
  const m = mergedRepo(t, 'card-a', 'red');
  const { hive, read } = ledger(t, [landed(m)]);
  const sent = wire(hive);
  hive.smallCloseVerdict = async () => {
    hive.patchTask('card-a', { status: 'todo', sentBackHead: { head: m.result.head, at: new Date(NOW).toISOString(), by: 'god', known: [] } });
    return { hold: 'the card was sent back' };
  };
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], m.result);
  assert.equal(read()[0].status, 'todo');
  assert.equal(read()[0].notes, undefined);
  assert.deepEqual(sent, []);
});
