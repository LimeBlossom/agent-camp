'use strict';

require('../test-support/fixture-identity.cjs');

// Card 2049: a recorded merge only counts for a close when it lands THIS handoff. An unrelated earlier merge
// on card.merges (reachable from the target, different patch) must not make an unrecorded cherry-pick report
// alreadyMerged; the close must say landedUnrecorded and ask for the mergesAppend.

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

const CARD = 'camp-unrelated-merge';
const BRANCH = 'squirtle/autobuild-unrelated';
const IMPLEMENTER = 'squirtle-unrelated';
const TARGET = 'lime/local';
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

/** Camp repo on lime/local; a worktree on BRANCH holds one red-tests commit (the testsReady head and tip). */
function makeHandoff(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-unrelated-merge-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', TARGET);
  stageCampSuite(repo);
  commit(repo, 'base.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  const head = commit(wt, 'red.test.cjs', 'red\n');
  return { root, repo, wt, head };
}

const closeDone = (f) => ({ act: 'done', to: 'boss', subject: `${CARD} closed by Boss`, body: `Closed ${BRANCH} @ ${f.head}\n# fail 0` });
const handoffCard = (f, merges) => ({
  id: CARD, title: 'Camp: handoff beside an unrelated merge', assignee: IMPLEMENTER, status: 'blocked', project: 'PokeCamp',
  tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
  createdAt: '2026-12-06T01:00:00.000Z', brief: `Tests on ${BRANCH} @ ${f.head}\n# fail 0`,
  notes: 'awaiting boss merge',
  testsReady: { branch: BRANCH, worktree: f.wt, head: f.head, then: 'handoff', uncovered: [], declaredAt: '2026-12-06T01:00:00.000Z' },
  merges
});

test('an unrecorded cherry-pick does not borrow an unrelated earlier recorded merge: it is landedUnrecorded, not alreadyMerged', (t) => {
  const f = makeHandoff(t);
  // An earlier, unrelated merge the Boss recorded: reachable from the target, a different patch than the handoff.
  const unrelated = commit(f.repo, 'unrelated.txt', 'unrelated\n');
  // The handoff lands on the target by cherry-pick, under a new sha that nothing records.
  git(f.repo, 'cherry-pick', f.head);
  const out = handleHarnessFfMerge(IMPLEMENTER, closeDone(f), [handoffCard(f, [{ sha: unrelated, repo: f.repo, target: TARGET }])], { repos: { Camp: f.repo } }, roster, true);
  assert.equal(out?.landedUnrecorded, true, JSON.stringify(out));
  assert.notEqual(out?.alreadyMerged, true, JSON.stringify(out));
  assert.match(out?.reason ?? '', /mergesAppend/);
});
