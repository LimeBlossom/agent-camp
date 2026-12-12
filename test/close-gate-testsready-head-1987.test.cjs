'use strict';

// Tests-first handoff (wwr-vi024, 11-25): Fuecoco commits red tests on fuecoco/<card>,
// declares testsReady, the Boss reassigns the card to an implementer, who commits the fix
// on that same branch. The implementer's done and the Boss's close must merge it, and a
// close whose merge is skipped must reach the Boss instead of leaving the card silently done.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite, completeCampMerge } = require('../test-support/camp-merge-suite.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const CARD = 'camp-handoff-fix';
const BRANCH = `fuecoco/${CARD}`;
const TESTER = 'fuecoco-mvnvoaig';
const IMPLEMENTER = 'grookey-muh33iy6';
const roster = [
  { id: TESTER, name: 'Fuecoco' },
  { id: IMPLEMENTER, name: 'Grookey' }
];

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}
function commit(dir, rel, text) {
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', rel);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Camp repo on lime/local; the tester's branch holds red tests, then the implementer's fix. */
function makeFloor(t, { fixed = true, branch = BRANCH } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-tests-first-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp');
  const wt = path.join(root, 'tester-wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  const base = commit(repo, 'base.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'lime/local');
  const testsHead = commit(wt, 'red.test.cjs', 'red\n');
  const tip = fixed ? commit(wt, 'fix.txt', 'fix\n') : testsHead;
  return { root, repo, wt, base, testsHead, tip };
}

const handoffCard = (f, over = {}) => ({
  id: CARD,
  title: 'Camp: handoff fix',
  assignee: IMPLEMENTER,
  status: 'blocked',
  project: 'PokeCamp', tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, 
  dependsOn: [],
  createdAt: '2026-11-25T03:00:00.000Z',
  brief: `Fix on ${BRANCH} @ ${f.tip} (worktree ${f.wt}).\n# fail 0`,
  notes: '11-25 grookey: fix committed; awaiting boss merge',
  testsReady: { branch: BRANCH, worktree: f.wt, head: f.testsHead, then: 'handoff', uncovered: [], declaredAt: '2026-11-25T02:00:00.000Z' },
  ...over
});
const implementerDone = (f) => ({
  act: 'done',
  to: 'boss',
  subject: `${CARD} done`,
  body: `Fix committed on ${BRANCH} @ ${f.tip} (worktree ${f.wt}).\n# fail 0`
});

async function hiveWith(t, f, card) {
  const home = path.join(f.root, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  for (const a of roster) await hive.ensureAgent({ ...a, provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: f.repo } });
  hive.writeTasks([card]);
  const close = () => {
    const res = patchCard({
      hiveRoot: path.join(home, 'hive'),
      id: CARD,
      status: 'done',
      tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
      outboxDir: path.join(home, 'hive', 'agents', 'god', 'outbox')
    });
    assert.equal(res.ok, true, res.error);
    hive.routeOnce();
  };
  const rows = () => hive.logTail(500).filter((r) => typeof r.kind === 'string' && r.kind.startsWith('auto-merge') && r.id === CARD);
  const bossMail = () => hive.inbox('god').filter((m) => m.from === 'harness' && /AUTO-MERGE/.test(m.subject || ''));
  return { hive, close, rows, bossMail };
}


// Card 1987: a tests-first handoff whose branch tip IS the testsReady head (the red test and the fix in one
// commit) must still close once its merge is recorded or its review passed; the refusal names the real state,
// a refused close applies nothing, and the Boss can clear testsReady.
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const closeDone = (f) => ({ act: 'done', to: 'boss', subject: `${CARD} closed by Boss`, body: `Closed ${BRANCH} @ ${f.tip}\n# fail 0` });
const deps = (f) => ({ repos: { Camp: f.repo } });
const oneCommit = (t) => {
  const f = makeFloor(t, { fixed: false });
  return f;
};
const recorded = (f) => [{ sha: f.tip, repo: 'camp', target: 'lime/local' }];

test('a close at the testsReady head already on the target with a recorded merge is a finished close', (t) => {
  const f = oneCommit(t);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);
  const card = handoffCard(f, { merges: recorded(f) });
  const out = handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [card], deps(f), roster, true);
  assert.equal(out?.alreadyMerged, true, JSON.stringify(out));
  assert.doesNotMatch(out?.reason ?? '', /awaits Boss review/);
});

test('a close at the testsReady head with reviewPassed recorded at that head merges it', async (t) => {
  const f = oneCommit(t);
  const reviewPassed = { repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', head: f.tip };
  const card = handoffCard(f, { reviewPassed });
  const out = await completeCampMerge((evidence) => handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [card], deps(f), roster, true, evidence));
  assert.equal(out?.ok, true, JSON.stringify(out));
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.tip);
});

test('a reviewPassed at another head does not release the testsReady handoff', (t) => {
  const f = oneCommit(t);
  const reviewPassed = { repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', head: f.base };
  const out = handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [handoffCard(f, { reviewPassed })], deps(f), roster, true);
  assert.equal(out?.skipped, true, JSON.stringify(out));
  assert.match(out?.reason ?? '', /awaits Boss review/);
});

test('a tip on the target with no recorded merge is refused with the real state, not "merge did not happen"', async (t) => {
  const f = oneCommit(t);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);
  const h = await hiveWith(t, f, handoffCard(f));
  h.close();
  const card = h.hive.tasks().tasks.find((c) => c.id === CARD);
  assert.notEqual(card.status, 'done');
  const refusal = h.hive.logTail(500).filter((r) => r.kind === 'auto-merge-skip' && r.id === CARD).map((r) => r.reason).join('\n');
  assert.match(refusal, /already on lime\/local/);
  assert.match(refusal, /mergesAppend/);
});

test('a refused close applies nothing from its patch, notes included', async (t) => {
  const f = oneCommit(t);
  const card = handoffCard(f);
  const h = await hiveWith(t, f, card);
  const before = JSON.stringify(h.hive.tasks().tasks.find((c) => c.id === CARD));
  const out = patchCard({
    hiveRoot: path.join(f.root, 'home', 'hive'),
    id: CARD,
    status: 'done',
    notesAppend: 'COVERAGE-LINE-1987',
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
    outboxDir: path.join(f.root, 'home', 'hive', 'agents', 'god', 'outbox')
  });
  assert.equal(out.ok, true, out.error);
  h.hive.routeOnce();
  const after = h.hive.tasks().tasks.find((c) => c.id === CARD);
  assert.equal(after.status, 'blocked');
  assert.doesNotMatch(JSON.stringify(after), /COVERAGE-LINE-1987|close refused/);
  assert.equal(JSON.stringify(after), before);
});

test('a refused close leaves a dependent card blocked (the done side effects are undone)', async (t) => {
  const f = oneCommit(t);
  const dependent = { id: 'camp-dependent-1987', title: 'Camp: dependent', assignee: IMPLEMENTER, status: 'blocked', project: 'PokeCamp', dependsOn: [CARD], createdAt: '2026-11-25T03:00:00.000Z', brief: 'waits' };
  const h = await hiveWith(t, f, handoffCard(f));
  h.hive.writeTasks([handoffCard(f), dependent]);
  const beforeB = JSON.stringify(h.hive.tasks().tasks.find((c) => c.id === dependent.id));
  h.close();
  const ledger = h.hive.tasks().tasks;
  assert.equal(ledger.find((c) => c.id === CARD).status, 'blocked');
  assert.equal(JSON.stringify(ledger.find((c) => c.id === dependent.id)), beforeB);
});

test('the Boss clears testsReady with null; a worker may not', () => {
  const card = { id: CARD, status: 'blocked', assignee: IMPLEMENTER, project: 'PokeCamp', testsReady: { branch: BRANCH, worktree: '/x', head: 'abcdef1234', then: 'handoff', uncovered: [] } };
  const plan = (sender, isBoss) => planTaskMessage({ act: 'task-patch', sender, isBoss, tasks: [card], now: '2026-12-05T00:00:00.000Z', body: { id: CARD, testsReady: null } });
  const boss = plan('god', true);
  assert.equal(boss.ok, true, JSON.stringify(boss));
  assert.ok('testsReady' in boss.patch && boss.patch.testsReady === undefined, JSON.stringify(boss.patch));
  const worker = plan(IMPLEMENTER, false);
  assert.equal(worker.ok, false);
});
