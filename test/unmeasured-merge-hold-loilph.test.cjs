'use strict';

// Card loilph: the merge holds a head the harness cannot price (unrenderable, or wake code) when the card's net was
// harness-derived (card 2200), through both merge paths, and hive.ts writes the re-derived tokens onto the held card.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { renderableRepo, git, commitEdits, bossPromptGrows } = require('../test-support/renderable-repo.cjs');

const { deriveDiffTokens, handleHarnessFfMerge, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');
const { mergeBranch } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const GREEN = '# fail 0\n2667/2667 pass, tsc clean.';
const CARD = 'camp-1';
const BRANCH = 'worker/camp-1';
const RED = { 'test/red-loilph.test.cjs': "require('node:assert').ok(false);\n" };
const WORKER_TOKENS = { net: 'same', adds: 'one startFresh call', removes: 'nothing', payer: 'worker', reason: 'replaces an existing wake' };
const card = (tokens, over = {}) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', brief: 'b', branch: BRANCH, tokens, ...over });
const derive = (r) => deriveDiffTokens(r.repo, 'lime/local', r.branch);

function mergeFixture(t, tasks) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-loilph-'));
  t.after(() => rmTree(tmp));
  const hiveRoot = path.join(tmp, 'hive');
  const outboxDir = path.join(hiveRoot, 'agents', 'god', 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }));
  return { hiveRoot, outboxDir };
}
const mergeIt = (r, f) => mergeBranch({ repo: r.repo, worktree: r.wt, branch: BRANCH, target: 'lime/local', cardId: CARD, ...f });

// An unrenderable repo: the renderers find nothing to run, so nothing can be priced (card 2200).
function unrenderable(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-loilph-none-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', 'lime/local', repo);
  fs.mkdirSync(path.join(repo, 'src', 'main'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'main', 'messageTemplates.ts'), "export const A = 'hello';\n");
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-qm', 'base');
  git('-C', repo, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(repo, 'src', 'main', 'hive.ts'), "export const x = 'a prompt nobody can render here';\n");
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-qm', 'tip');
  git('-C', repo, 'checkout', '-q', 'lime/local');
  return { repo, deps: { repos: { GT: repo, HoHo: repo, Camp: repo } } };
}

const doneMsg = { act: 'done', to: 'boss', subject: 'camp-1 done', body: `camp-1 done. Branch ${BRANCH}` };
const ffMerge = (r, c) => handleHarnessFfMerge('w1', doneMsg, [c], r.deps, undefined, false, undefined, true);

test('handleHarnessFfMerge holds an unrenderable head under harness-derived tokens, not under worker-typed ones', (t) => {
  const r = unrenderable(t);
  const probe = renderableRepo(t, RED);
  const harnessTokens = derive(probe);
  assert.ok(harnessTokens, 'a renderable head derives tokens');
  assert.equal(ffMerge(r, card(harnessTokens)).reason, APPROVAL_PENDING, 'held');
  assert.notEqual(ffMerge(r, card(WORKER_TOKENS))?.reason, APPROVAL_PENDING, 'worker-typed tokens are not held');
});

test('netHigherMergeHold holds an unrenderable head under harness-derived tokens', (t) => {
  const probe = renderableRepo(t, RED);
  const r = unrenderable(t);
  const f = mergeFixture(t, [card(derive(probe))]);
  const before = git('-C', r.repo, 'rev-parse', 'lime/local');
  const out = mergeIt({ repo: r.repo, wt: r.repo }, f);
  assert.equal(out.ok, false);
  assert.match(out.error, /unverified/);
  assert.equal(git('-C', r.repo, 'rev-parse', 'lime/local'), before, 'nothing merged');
});

test('netHigherMergeHold does not hold an unrenderable head under worker-typed tokens', (t) => {
  const r = unrenderable(t);
  const f = mergeFixture(t, [card(WORKER_TOKENS)]);
  assert.doesNotMatch(mergeIt({ repo: r.repo, wt: r.repo }, f).error ?? '', /unverified/);
});

test('hive writes the tokens the held merge re-derived onto the card and sets the approval hold', async (t) => {
  // A green changed test, so the done precheck passes and the merge hold is reached (a red one is refused before it).
  const r = renderableRepo(t, { 'test/green-loilph.test.cjs': "require('node:assert').ok(true);\n" });
  const atDone = derive(r);
  assert.equal(atDone.net, 'same');
  commitEdits(r.wt, bossPromptGrows, { amend: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-loilph-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  stageCampSuite(r.repo);
  hive.setFfMergeDeps(r.deps);
  hive.writeTasks([card(atDone, { status: 'doing', steps: [{ title: 'work', kind: 'code' }] })]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json'), JSON.stringify({ ...doneMsg, body: `${doneMsg.body} (worktree ${r.wt}).\n${GREEN}` }));
  // A render not yet cached runs in a child and leaves the done in the outbox: route again until the hold lands.
  // No wall-clock budget or timer: each round awaits the hive's own in-flight work (the render child is an ffEvals entry routeSettled waits on), then yields one event-loop turn; a hold that never lands ends at the runner's timeout.
  // The old loop gave the render child a fixed 10s wall budget and awaited only campSuiteQueue, so under CPU load (48 busy loops on 32 cores) it failed 2 of 8 runs where this loop passes 8 of 8.
  const held = () => hive.tasks().tasks.find((c) => c.id === CARD).tokens.net === 'higher';
  while (!held()) {
    hive.routeOnce();
    await hive.routeSettled();
    await hive.approvedRunsIdle();
    await hive.campSuiteQueue;
    if (!held()) await new Promise((res) => setImmediate(res));
  }
  const after = hive.tasks().tasks.find((c) => c.id === CARD);
  assert.equal(after.tokens.net, 'higher', 'the card carries what the held head costs');
  assert.equal(after.approvalRequired, true);
  assert.equal(after.netHigherHeld, true);
});

// Card lopl96: a head that renders but changes wake code cannot be priced either, so the merge tool holds it as the done path does.
const WAKE_EDIT = { 'src/main/wakeLopl96.ts': 'export const WAKE_LOPL96 = 1;\n' };

test('netHigherMergeHold holds a renderable wake-code head under harness-derived tokens', (t) => {
  const r = renderableRepo(t, WAKE_EDIT);
  assert.equal(derive(r), undefined, 'wake code is not priced from the diff');
  const probe = renderableRepo(t, RED);
  const f = mergeFixture(t, [card(derive(probe))]);
  const before = git('-C', r.repo, 'rev-parse', 'lime/local');
  const out = mergeIt(r, f);
  assert.equal(out.ok, false);
  assert.match(out.error, /wake, mail or nudge code/);
  assert.equal(git('-C', r.repo, 'rev-parse', 'lime/local'), before, 'nothing merged');
  assert.equal(ffMerge(r, card(derive(probe))).reason, APPROVAL_PENDING, 'the done path holds the same head');
});

test('netHigherMergeHold does not hold a renderable wake-code head under worker-typed tokens', (t) => {
  const r = renderableRepo(t, WAKE_EDIT);
  const f = mergeFixture(t, [card(WORKER_TOKENS)]);
  assert.doesNotMatch(mergeIt(r, f).error ?? '', /wake, mail or nudge code|unverified/);
});
