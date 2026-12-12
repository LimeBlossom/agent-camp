'use strict';

require('../test-support/fixture-identity.cjs');

// A tests-first handoff whose branch tip is its testsReady head (red tests and fix in one commit) is merged by the
// merge tool's cherry-pick when the target moved. The cherry-pick lands a new sha, so the branch tip is never on
// the target. The close must find the handoff on the target by patch id plus the recorded landed sha, with no hand
// mergesAppend. Card 2015.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { mergeBranch } = loadTs('src/main/campTools.ts');

const CARD = 'camp-cherry-handoff';
const BRANCH = 'squirtle/autobuild-cherry';
const IMPLEMENTER = 'squirtle-cherry';
const roster = [{ id: IMPLEMENTER, name: 'Squirtle' }];

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}
function commit(dir, rel, text) {
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', rel);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Camp repo on lime/local with a worktree on BRANCH holding one red-tests commit (the testsReady head and tip). */
function makeHandoff(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-cherry-handoff-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  commit(repo, 'base.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  const head = commit(wt, 'red.test.cjs', 'red\n');
  return { root, repo, wt, head };
}

const closeDone = (f) => ({ act: 'done', to: 'boss', subject: `${CARD} closed by Boss`, body: `Closed ${BRANCH} @ ${f.head}\n# fail 0` });
const handoffCard = (f, merges) => ({
  id: CARD, title: 'Camp: cherry handoff', assignee: IMPLEMENTER, status: 'blocked', project: 'PokeCamp',
  tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
  createdAt: '2026-12-05T01:48:00.000Z', brief: `Tests on ${BRANCH} @ ${f.head}\n# fail 0`,
  notes: 'awaiting boss merge',
  testsReady: { branch: BRANCH, worktree: f.wt, head: f.head, then: 'handoff', uncovered: [], declaredAt: '2026-12-05T01:00:00.000Z' },
  ...(merges ? { merges } : {})
});

/** Merge with the target moved (so the merge cherry-picks) and return the links the merge tool wrote to the outbox. */
function mergeWithCardId(f, outboxDir) {
  commit(f.repo, 'moved.txt', 'moved\n'); // the target moves, so the merge cherry-picks
  const res = mergeBranch({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', cardId: CARD, outboxDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.mode, 'cherry-pick');
  const links = fs.readdirSync(outboxDir).filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(outboxDir, n), 'utf8')).body)
    .filter((b) => b && b.mergesAppend)
    .map((b) => ({ ...b.mergesAppend }));
  return { res, links };
}

test('a cherry-picked tests-first handoff closes with the merge the merge tool recorded, no hand mergesAppend', (t) => {
  const f = makeHandoff(t);
  const outboxDir = path.join(f.root, 'outbox');
  fs.mkdirSync(outboxDir);
  const { res, links } = mergeWithCardId(f, outboxDir);
  assert.ok(links.some((l) => l.sha === res.newHead), 'the landed sha is recorded by the merge tool');
  const out = handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [handoffCard(f, links)], { repos: { Camp: f.repo } }, roster, true);
  assert.equal(out?.alreadyMerged, true, JSON.stringify(out));
  assert.doesNotMatch(out?.reason ?? '', /awaits Boss review/);
});

test('a cherry-picked handoff whose landed merge is not recorded asks for the merge, it does not say awaits Boss review', (t) => {
  const f = makeHandoff(t);
  const outboxDir = path.join(f.root, 'outbox');
  fs.mkdirSync(outboxDir);
  const { links } = mergeWithCardId(f, outboxDir);
  const sourceOnly = links.filter((l) => l.sha === f.head || l.sha.startsWith(f.head.slice(0, 9)));
  const out = handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [handoffCard(f, sourceOnly)], { repos: { Camp: f.repo } }, roster, true);
  assert.equal(out?.landedUnrecorded, true, JSON.stringify(out));
  assert.match(out?.reason ?? '', /mergesAppend/);
  assert.doesNotMatch(out?.reason ?? '', /awaits Boss review/);
});

test('a handoff whose commits are not on the target still awaits Boss review', (t) => {
  const f = makeHandoff(t);
  const out = handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [handoffCard(f, [{ sha: f.head, repo: f.repo, target: 'lime/local' }])], { repos: { Camp: f.repo } }, roster, true);
  assert.equal(out?.skipped, true, JSON.stringify(out));
  assert.match(out?.reason ?? '', /awaits Boss review/);
});
