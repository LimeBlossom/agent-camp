'use strict';

// Card task-20261205214717-1985: a done for card A merged the branch of card B, because the worker's
// worktree sat on B's branch. A done merges only typed branches of its own card; a card with none merges nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge, typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');
const { resolveDoneCard } = loadTs('src/main/doneCard.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const B_BRANCH = 'grookey/wwr-boss-health-over-dragon-head';

/** Master plus a worker worktree that sits on card B's unreviewed branch, which has a commit master lacks. */
function makeRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wrong-branch-'));
  t.after(() => rmTree(tmp));
  const mainRepo = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'master', mainRepo);
  commit(mainRepo, 'base.txt', 'base');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', B_BRANCH, wt, 'master');
  commit(wt, 'boss-health.txt', 'unreviewed wip');
  return { mainRepo, wt, bHead: git('-C', wt, 'rev-parse', 'HEAD'), deps: { repos: { GT: mainRepo, HoHo: mainRepo } } };
}

const cardA = (over) => ({ id: 'task-20261205181949-1949', title: 'Publish itch build', assignee: 'grookey-muh33iy6', status: 'doing', project: 'WWR', brief: 'b', steps: [{ title: 'push', kind: 'code' }], ...over });
const cardB = (over) => ({ id: 'wwr-boss-health-over-dragon-head', title: 'Boss health', assignee: 'grookey-muh33iy6', status: 'doing', project: 'WWR', brief: 'b', steps: [{ title: 'work', kind: 'code' }], ...over });
const doneFor = (id, wt, bHead) => ({
  act: 'done', to: 'boss', subject: `${id} done`,
  body: `${id} done: pushed the build to itch. worktree ${wt} branch ${B_BRANCH} @ ${bHead}\n${GREEN}`
});

// Card 2398: a done naming card A whose branch is card B's is refused at binding (resolveDoneCard), so the merge
// path never sees a card for it; the worker is told, naming both cards.
test('a done for a card with no branch of its own merges nothing, whatever branch the worker tree is on', (t) => {
  const { mainRepo, wt, bHead, deps } = makeRepo(t);
  const before = git('-C', mainRepo, 'rev-parse', 'master');
  const roster = [{ id: 'grookey-muh33iy6', name: 'Grookey' }];
  const done = doneFor('task-20261205181949-1949', wt, bHead);
  const bound = resolveDoneCard('grookey-muh33iy6', done, [cardA(), cardB()], []);
  assert.equal(bound.card, null, 'the branch is card B\'s conventional branch, so the done is not bound to A');
  assert.ok(bound.reason.includes('task-20261205181949-1949') && bound.reason.includes('wwr-boss-health-over-dragon-head'), bound.reason);
  const out = handleHarnessFfMerge('grookey-muh33iy6', done, [cardA(), cardB()], deps, roster);
  assert.equal(out, null, JSON.stringify(out));
  assert.equal(git('-C', mainRepo, 'rev-parse', 'master'), before, 'master did not move');
  assert.equal(typedMergeBranch(mainRepo, cardA(), 'grookey-muh33iy6', roster), null);
});

test('a done for card A does not merge card B\'s branch when it is typed on card B', (t) => {
  const { mainRepo, wt, bHead, deps } = makeRepo(t);
  const before = git('-C', mainRepo, 'rev-parse', 'master');
  const done = doneFor('task-20261205181949-1949', wt, bHead);
  const bound = resolveDoneCard('grookey-muh33iy6', done, [cardA(), cardB({ branch: B_BRANCH })], []);
  assert.equal(bound.card, null, 'the branch is typed on card B, so the done is not bound to A');
  assert.ok(bound.reason.includes(B_BRANCH), bound.reason);
  const out = handleHarnessFfMerge('grookey-muh33iy6', done, [cardA(), cardB({ branch: B_BRANCH })], deps);
  assert.equal(out, null, JSON.stringify(out));
  assert.equal(git('-C', mainRepo, 'rev-parse', 'master'), before);
});

test('card B\'s own done still merges its branch', (t) => {
  const { mainRepo, wt, bHead, deps } = makeRepo(t);
  const out = handleHarnessFfMerge('grookey-muh33iy6', doneFor('wwr-boss-health-over-dragon-head', wt, bHead), [cardA(), cardB({ branch: B_BRANCH })], deps, undefined, false,
    // Card 3987: a WWR merge lands only on Camp's own suite evidence for this exact pair.
    { repo: mainRepo, base: git('-C', mainRepo, 'rev-parse', 'master'), candidate: bHead, result: { ok: true, line: 'wwr gate green' } });
  assert.ok(out && out.ok, JSON.stringify(out));
  assert.equal(out.cardId, 'wwr-boss-health-over-dragon-head');
  assert.equal(git('-C', mainRepo, 'rev-parse', 'master'), bHead);
});
