'use strict';

// A worker's done merges only the branch its card declares in typed fields (branch, resolvedBranch,
// testsReady.branch) or the worker's own <worker>/<card id> branch. A branch the done's prose names
// is never the source: "branch lime/local" in a report refused the merge as the target branch
// (card task-20261205151957-1908, Grookey's dones on 1891 and 1833).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const CARD = 'wwr-typed-branch-1';
const WORKER = 'grookey-test';
const roster = [{ id: WORKER, name: 'Grookey' }];
const TESTS_LINE = 'SpiderTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31, Duration: 75 ms';

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

/** A GT repo on master with three worker branches, each one commit ahead of master. */
function makeGT(t, branches) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-typed-branch-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'gt');
  git('init', '-q', '-b', 'master', repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  git('-C', repo, 'add', 'base.txt');
  git('-C', repo, 'commit', '-qm', 'base');
  for (const b of branches) {
    const wt = path.join(tmp, b.replace(/\//g, '-'));
    git('-C', repo, 'worktree', 'add', '-q', '-b', b, wt, 'master');
    fs.writeFileSync(path.join(wt, `${b.replace(/\//g, '-')}.txt`), b);
    git('-C', wt, 'add', '.');
    git('-C', wt, 'commit', '-qm', b);
  }
  return repo;
}

const card = (over = {}) => ({
  id: CARD,
  title: 'WWR: typed branch',
  project: 'WWR',
  assignee: WORKER,
  status: 'doing',
  kind: 'code',
  brief: 'fix it',
  dependsOn: [],
  ...over
});
const done = (body) => ({ act: 'done', to: 'boss', subject: `${CARD} done`, body: `${body}\n${TESTS_LINE}` });

test('a worker done with no typed branch on its card merges the worker branch named by convention, not the branch its prose names', (t) => {
  const repo = makeGT(t, ['grookey/wwr-typed-branch-1', 'squirtle/other-branch']);
  const out = handleHarnessFfMerge(WORKER, done('Done. Branch lime/local is the target, Rebased squirtle/other-branch onto master.'), [card()], { repos: { GT: repo, HoHo: '' } }, roster, false,
    // Card 3987: a WWR merge lands only on Camp's own suite evidence for this exact pair.
    { repo, base: git('-C', repo, 'rev-parse', 'master'), candidate: git('-C', repo, 'rev-parse', 'grookey/wwr-typed-branch-1'), result: { ok: true, line: 'wwr gate green' } });
  assert.ok(out, 'a merge handoff is recognised');
  assert.equal(out.branch, 'grookey/wwr-typed-branch-1', JSON.stringify(out));
  assert.equal(out.ok, true, JSON.stringify(out));
});

test('a card that declares its branch keeps it when the done names another existing branch', (t) => {
  const repo = makeGT(t, ['grookey/wwr-typed-branch-1', 'squirtle/other-branch']);
  const out = handleHarnessFfMerge(WORKER, done('Done. Branch squirtle/other-branch @ abc1234.'), [card({ branch: 'grookey/wwr-typed-branch-1' })], { repos: { GT: repo, HoHo: '' } }, roster);
  assert.ok(out, 'a merge handoff is recognised');
  assert.equal(out.branch, 'grookey/wwr-typed-branch-1', JSON.stringify(out));
});

test('a done whose only branch is named in prose is refused back to the worker, naming the missing typed branch', (t) => {
  const repo = makeGT(t, ['squirtle/other-branch']);
  const out = handleHarnessFfMerge(WORKER, done('Done. Branch squirtle/other-branch @ abc1234.'), [card()], { repos: { GT: repo, HoHo: '' } }, roster);
  assert.ok(out, 'a non-close done with no typed branch is never dropped silently');
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.refused, true, JSON.stringify(out));
  assert.equal(out.cardId, CARD);
  assert.match(out.reason, /no typed branch/);
  assert.match(out.reason, /grookey\/wwr-typed-branch-1/);
  assertNamesNoUnwritableField(out.reason);
});

// A worker writes no card branch field (WORKER_PATCH_FIELDS): a refusal may only name git steps and testsReady.
const assertNamesNoUnwritableField = (reason) =>
  assert.doesNotMatch(reason, /\bfield\b|card's branch|set (its|the card)|resolvedBranch|approveAction|reviewPassed/, reason);

const CONVENTION = `grookey/${CARD}`;
const CONTINUATION = `${CONVENTION}-c2`;
const worktreeOf = (repo, branch) => path.join(path.dirname(repo), branch.replace(/\//g, '-'));
const run = (repo, d) => handleHarnessFfMerge(WORKER, d, [card()], { repos: { GT: repo, HoHo: '' } }, roster);

test('a continuation branch refused for no typed branch merges once the refusal\'s own git step is run', (t) => {
  const repo = makeGT(t, [CONTINUATION]);
  const refused = run(repo, done(`Branch ${CONTINUATION} @ abc1234`));
  assert.equal(refused.refused, true, JSON.stringify(refused));
  assertNamesNoUnwritableField(refused.reason);
  const step = /\(git (checkout -b [^\s,)]+)/.exec(refused.reason);
  assert.ok(step, refused.reason);
  git('-C', worktreeOf(repo, CONTINUATION), ...step[1].split(' '));
  const again = run(repo, done(`Branch ${CONVENTION} @ abc1234`));
  assert.equal(again.branch, CONVENTION, JSON.stringify(again));
  assert.doesNotMatch(again.reason ?? '', /no typed branch|as its branch/);
});

test('a done on a continuation while the card merges its convention branch is refused with a step the worker can take', (t) => {
  const repo = makeGT(t, [CONVENTION, CONTINUATION]);
  const refused = run(repo, done(`Branch ${CONTINUATION} @ abc1234`));
  assert.equal(refused.refused, true, JSON.stringify(refused));
  assert.match(refused.reason, /as its branch/);
  assert.match(refused.reason, /merge/);
  assertNamesNoUnwritableField(refused.reason);
  git('-C', worktreeOf(repo, CONVENTION), 'merge', '-q', '--no-edit', CONTINUATION);
  const again = run(repo, done(`Branch ${CONVENTION} @ abc1234`));
  assert.equal(again.branch, CONVENTION, JSON.stringify(again));
  assert.doesNotMatch(again.reason ?? '', /no typed branch|as its branch/);
});

test('a declared branch that does not exist is refused with the git step that makes it', (t) => {
  const repo = makeGT(t, [CONTINUATION]);
  const declared = card({ branch: CONVENTION });
  const out = handleHarnessFfMerge(WORKER, done(`Branch ${CONTINUATION} @ abc1234`), [declared], { repos: { GT: repo, HoHo: '' } }, roster);
  assert.equal(out.refused, true, JSON.stringify(out));
  assertNamesNoUnwritableField(out.reason);
  assert.ok(out.reason.includes(`git checkout -b ${CONVENTION}`), out.reason);
});
