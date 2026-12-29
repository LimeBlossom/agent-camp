'use strict';

// Card camp-suite-unit-seam-hive-merge: two tests of harness-ff-merge-gt-suite-3987 converted to pure unit tests on the
// scripted git seam (fakeGitRunner through gitCmd): no repo, no worktree, no git process, no disk. The tests that need a
// real moved target or real commits stay in that file.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

// A scripted git for the unit tests below: no repo, no worktree, no git process. One repo whose target sits at FAKE_BASE and a
// worker branch one commit ahead at FAKE_TIP.
const FAKE_BASE = 'b'.repeat(40);
const FAKE_TIP = 't'.repeat(40);
function fakeFloor(target = 'master') {
  const git = fakeGitRunner([
    [`rev-parse --verify --quiet refs/heads/${target}`, FAKE_BASE + '\n'],
    ['worktree list --porcelain', `worktree /fake/wwr\nHEAD ${FAKE_BASE}\nbranch refs/heads/${target}\n\nworktree /fake/wt\nHEAD ${FAKE_TIP}\nbranch refs/heads/tepig/gear-tooltip\n`],
    ['fetch', ''],
    [/^rev-parse --verify -q refs\/camp-merge\//, FAKE_TIP + '\n'],
    [`merge-base --is-ancestor ${FAKE_TIP}`, { status: 1 }],
    [`merge-base --is-ancestor ${FAKE_BASE} ${FAKE_TIP}`, ''],
    ['log --format', `${FAKE_TIP}\x1fgear\n\x1e\n`]
  ]);
  const wrote = () => git.calls.filter((c) => /^(merge|update-ref|push|reset|checkout|rebase)\b/.test(c.args.join(' ')) && !/^merge-base|^update-ref -d refs\/camp-merge\//.test(c.args.join(' '))).map((c) => c.args.join(' '));
  return { repo: '/fake/wwr', wt: '/fake/wt', git, wrote };
}

test('a GT done with no evidence queues Camp\'s suite instead of reading a test line (unit: fake git, no disk)', () => {
  const f = fakeFloor();
  const out = evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'GT', branch: 'tepig/gear-tooltip', worktree: f.wt, text: '', cardId: 'gear-tooltip', gitCmd: f.git });
  assert.ok(out.pendingSuite, `expected a queued suite: ${JSON.stringify(out)}`);
  assert.equal(out.pendingSuite.base, FAKE_BASE);
  assert.equal(out.pendingSuite.candidate, FAKE_TIP);
  assert.equal(out.pendingSuite.target, 'master');
  assert.deepEqual(f.wrote(), [], 'nothing merged before the suite');
});

test('HoHo is unchanged: a done with no test line still declines on the test line (unit: fake git, no disk)', () => {
  const f = fakeFloor('main');
  const out = evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'HoHo', branch: 'tepig/gear-tooltip', worktree: f.wt, text: '', cardId: 'hoho', gitCmd: f.git });
  assert.equal(out.pendingSuite, undefined);
  assert.equal(out.gate, 3);
  assert.equal(out.cause, 'tests');
  assert.deepEqual(f.wrote(), []);
});
