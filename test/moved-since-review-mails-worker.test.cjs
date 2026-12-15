'use strict';

// A replayed done whose branch moved after review: the refusal names the commits added since review,
// and the mail goes to the card's worker, not the Boss (12-14: lor9jd, 3459, review-inform-not-refused).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { buildMovedSinceReviewMail } = loadTs('src/main/movedSinceReviewMail.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text, msg = rel) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', msg);
};

const BRANCH = 'w1/moved-card';
const GREEN = '# fail 0\n10/10 pass, tsc clean.';

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-moved-review-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'lime/local', repo);
  stageCampSuite(repo);
  commit(repo, 'base.txt', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  commit(wt, 'src/a.ts', 'a', 'first change');
  const reviewed = git('-C', wt, 'rev-parse', 'HEAD');
  const card = {
    id: 'moved-card', title: 'Moved', assignee: 'w1', status: 'doing', branch: BRANCH, project: 'PokeCamp',
    steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
    reviewPassed: { branch: BRANCH, head: reviewed, target: 'lime/local', repo },
    brief: 'Fix it. Branch ' + BRANCH + ', worktree ' + wt + '.'
  };
  return { repo, wt, reviewed, card, deps: { repos: { Camp: repo } } };
}
const replayDone = { act: 'done', to: 'boss', subject: 'moved-card: done', replay: true };
const run = (f) => handleHarnessFfMerge('w1', { ...replayDone, body: 'Done.\n' + GREEN }, [f.card], f.deps);

test('a branch that gained commits after review is refused with the new head and the added commits', (t) => {
  const f = setup(t);
  commit(f.wt, 'src/b.ts', 'b', 'second change');
  const now = git('-C', f.wt, 'rev-parse', 'HEAD');
  const out = run(f);
  assert.equal(out.refused, true);
  assert.match(out.reason, /moved since review/);
  assert.deepEqual(out.movedSinceReview, { reviewed: f.reviewed, head: now, added: ['second change'] });
  assert.equal(git('-C', f.repo, 'rev-parse', 'lime/local').length > 0, true);
});

test('a pure rebase (same patch ids) is not a moved-since-review refusal', (t) => {
  const f = setup(t);
  // Target advances; the worker rebases the reviewed commit onto it: new head, same patch.
  commit(f.repo, 'other.txt', 'other', 'target moves');
  git('-C', f.wt, 'rebase', '-q', 'lime/local');
  assert.notEqual(git('-C', f.wt, 'rev-parse', 'HEAD'), f.reviewed);
  const out = run(f);
  assert.ok(!(out && out.movedSinceReview), 'no moved-since-review refusal: ' + JSON.stringify(out));
});

const refusal = { branch: BRANCH, target: 'lime/local', cardId: 'moved-card', reason: BRANCH + ' moved since review: aaaaaaaa -> bbbbbbbb, so nothing merged',
  movedSinceReview: { reviewed: 'a'.repeat(40), head: 'b'.repeat(40), added: ['second change', 'third change'] } };

test('the mail goes to the card assignee, naming the new head and the added commits', () => {
  const m = buildMovedSinceReviewMail({ result: refusal, assignee: 'w1', godId: 'god', workerAvailable: true });
  assert.equal(m.to, 'w1');
  assert.match(m.subject, /moved-card/);
  assert.match(m.body, /bbbbbbbb/);
  assert.match(m.body, /second change/);
  assert.match(m.body, /third change/);
  assert.match(m.body, /fresh done/);
});

test('an off or archived assignee falls back to god', () => {
  const m = buildMovedSinceReviewMail({ result: refusal, assignee: 'w1', godId: 'god', workerAvailable: false });
  assert.equal(m.to, 'god');
  assert.match(m.body, /w1/);
});

test('a card with no assignee falls back to god', () => {
  const m = buildMovedSinceReviewMail({ result: refusal, assignee: undefined, godId: 'god', workerAvailable: true });
  assert.equal(m.to, 'god');
});
