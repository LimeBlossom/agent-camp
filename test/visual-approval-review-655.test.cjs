'use strict';

// Card 655: a visual change Lime approved from an embedded review image needs no red-on-parent unit test.
// The approval counts only for the head he saw: any commit, amend, squash or rebase after the answer drops it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { reviewCardBrief } = loadTs('src/main/mergeReview.ts');
const { visualApprovalCovers, defaultGit } = loadTs('src/main/harnessFfMerge.ts');

const APPROVAL_LINE = /Lime approved the visual change from an embedded review image/;
const ANSWERED_AT = '2026-12-10T12:00:00Z';
const BEFORE = '2026-12-09T12:00:00Z';
const AFTER = '2026-12-11T12:00:00Z';
const IMAGE_ASK = 'Goblin portrait framing: ![review](/tmp/review.png) ok?';

function git(repo, args, date) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  if (date) { env.GIT_COMMITTER_DATE = date; env.GIT_AUTHOR_DATE = date; }
  return execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
}
function commit(repo, file, date, extra = []) {
  fs.writeFileSync(path.join(repo, file), file + date);
  git(repo, ['add', file]);
  git(repo, ['commit', '-q', '-m', file, ...extra], date);
  return git(repo, ['rev-parse', 'HEAD']);
}
/** main holds one base commit; feature starts from it with one commit dated before the answer. */
function fixture() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-approval-655-'));
  git(repo, ['init', '-q', '-b', 'main']);
  commit(repo, 'base.txt', '2026-12-01T12:00:00Z');
  git(repo, ['checkout', '-q', '-b', 'feature']);
  commit(repo, 'portrait.txt', BEFORE);
  return repo;
}
const cardOf = (over = {}) => ({ id: 'c1', humanQA: [{ q: IMAGE_ASK, a: 'looks good', answeredAt: ANSWERED_AT, ...over }] });
const covers = (card, repo, gitCmd = defaultGit) => visualApprovalCovers(card, repo, 'main', 'feature', gitCmd);

test('visualApprovalCovers present: approved image, all commits dated at or before answeredAt: an approved image ask whose commits are all dated at or before the answer covers the head', () => {
  const repo = fixture();
  assert.equal(covers(cardOf(), repo), true);
});

test('visualApprovalCovers present: approved image, all commits dated at or before answeredAt. absent: (a) an ordinary commit after the answer', () => {
  const repo = fixture();
  const card = cardOf();
  assert.equal(covers(card, repo), true);
  commit(repo, 'logic.txt', AFTER);
  assert.equal(covers(card, repo), false);
});

test('visualApprovalCovers reads the custom option label the ask flagged as approving; the other label does not approve', () => {
  const repo = fixture();
  const labels = { answers: ['Take A', 'Take B'], approves: ['Take A'] };
  assert.equal(covers(cardOf({ ...labels, a: 'Take A' }), repo), true);
  assert.equal(covers(cardOf({ ...labels, a: 'Take B' }), repo), false);
});

test('visualApprovalCovers absent (a) an ordinary commit after the answer', () => {
  const repo = fixture();
  commit(repo, 'logic.txt', AFTER);
  assert.equal(covers(cardOf(), repo), false);
});

test('visualApprovalCovers absent (b) a finding-fix commit on top of the approved head', () => {
  const repo = fixture();
  commit(repo, 'fix.txt', AFTER, ['-m', 'Fix review finding']);
  assert.equal(covers(cardOf(), repo), false);
});

test('visualApprovalCovers absent: (c) an amend or squash of a pre-answer commit after the answer (committer date bumped)', () => {
  const repo = fixture();
  fs.writeFileSync(path.join(repo, 'portrait.txt'), 'new untested logic');
  git(repo, ['add', 'portrait.txt']);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_COMMITTER_DATE: AFTER, GIT_AUTHOR_DATE: BEFORE };
  execFileSync('git', ['-C', repo, 'commit', '-q', '--amend', '--no-edit', '--date', BEFORE], { env });
  assert.equal(git(repo, ['log', '-1', '--format=%aI']).startsWith('2026-12-09'), true);
  assert.equal(covers(cardOf(), repo), false);
});

test('visualApprovalCovers absent (d) a rebase after the answer (coverage is lost on purpose)', () => {
  const repo = fixture();
  git(repo, ['checkout', '-q', 'main']);
  commit(repo, 'other.txt', '2026-12-05T12:00:00Z');
  git(repo, ['checkout', '-q', 'feature']);
  git(repo, ['rebase', '-q', 'main'], AFTER);
  assert.equal(covers(cardOf(), repo), false);
});

test('visualApprovalCovers absent (e) answeredAt missing or invalid', () => {
  const repo = fixture();
  assert.equal(covers(cardOf({ answeredAt: undefined }), repo), false);
  assert.equal(covers(cardOf({ answeredAt: 'not a date' }), repo), false);
});

test('visualApprovalCovers absent (f) gitCmd returns status 1 (stub git failure) (stubbed status 1), so nothing is proven', () => {
  const repo = fixture();
  const failing = () => ({ status: 1, stdout: '', stderr: 'fatal: bad revision' });
  assert.equal(covers(cardOf(), repo, failing), false);
});

test('visualApprovalCovers absent (g) empty range', () => {
  const repo = fixture();
  const empty = () => ({ status: 0, stdout: '', stderr: '' });
  assert.equal(covers(cardOf(), repo, empty), false);
  assert.equal(visualApprovalCovers(cardOf(), repo, 'feature', 'feature', defaultGit), false);
});

test('visualApprovalCovers absent: (h) answer not approve, no image, dismissed, unanswered, no humanQA', () => {
  const repo = fixture();
  assert.equal(covers(cardOf({ a: 'No, the lighting is too dark' }), repo), false);
  assert.equal(covers(cardOf({ q: 'Goblin portrait framing ok?' }), repo), false);
  assert.equal(covers(cardOf({ dismissedAt: AFTER }), repo), false);
  assert.equal(covers(cardOf({ a: '' }), repo), false);
  assert.equal(covers({ id: 'c1' }, repo), false);
});

test('reviewCardBrief adds the approval line only when the caller says the head is covered', () => {
  const card = { id: 'c1', title: 'Goblin portrait', description: 'Framing.' };
  assert.match(reviewCardBrief(card, true), APPROVAL_LINE);
  assert.doesNotMatch(reviewCardBrief(card, false), APPROVAL_LINE);
  assert.doesNotMatch(reviewCardBrief(card), APPROVAL_LINE);
});

test('every reviewCardBrief caller passes visualApprovalCovers(card, repo, target, head, gitCmd)', () => {
  const root = path.join(__dirname, '..');
  for (const f of ['src/main/hiveAutoMerge.ts', 'src/main/hiveMerge.ts']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    const calls = (src.match(/reviewCardBrief\(/g) || []).length;
    const passing = (src.match(/reviewCardBrief\(\w+,\s*visualApprovalCovers\(/g) || []).length;
    assert.ok(calls > 0, f);
    assert.equal(passing, calls, f + ': a reviewCardBrief call does not pass visualApprovalCovers');
  }
});

test('regex over both prompt sources: line-keyed downgrade rule, real-defect list present, old bar sentence still present for cards without the line', () => {
  const root = path.join(__dirname, '..');
  for (const f of ['resources/merge-review.mjs', 'src/main/reviewRoute.ts']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(src, /when CARD\.md says "Lime approved the visual change from an embedded review image"/, f);
    assert.match(src, /only says no check shows the symptom on the parent[^']*"non-blocking" at most/, f);
    assert.match(src, /Still "blocking": broken code, a compile error, a wrong file, or a regression outside the approved look/, f);
  }
  assert.match(fs.readFileSync(path.join(root, 'src/main/reviewRoute.ts'), 'utf8'), /unless a check shows the symptom on the parent and not on the branch/);
});

test('reviewCardBrief of a code card has no line; existing card-brief test still passes; a code card without the approval line keeps the red-on-parent bar', () => {
  const brief = reviewCardBrief({ id: 'c2', title: 'Fix the queue', description: 'Bug fix.', humanQA: [{ q: IMAGE_ASK, a: 'Approved', answeredAt: ANSWERED_AT }] });
  assert.doesNotMatch(brief, APPROVAL_LINE);
});

// Behavioural step 3: the real MergeReviewer with a stubbed review engine, fed a CARD.md from reviewCardBrief.
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { answerAsk } = loadTs('src/shared/answerAsk.ts');

function reviewerReturning(findings) {
  const stdout = 'REVIEW_BEGIN\nprose\nREVIEW_END\nCREDITS_USAGE ' + JSON.stringify({ route: 'agent-sdk-review', cost_usd: 0.1, num_turns: 3 }) + '\n'
    + 'REVIEW_FINDINGS ' + JSON.stringify({ findings }) + '\n';
  return new MergeReviewer({
    repos: () => ['/repo/camp'], enabled: () => true, now: () => Date.parse('2026-12-11T12:00:00Z'),
    git: (cwd, args) => (args[0] === 'diff' && args.includes('--name-only') ? 'src/a.ts\0' : args[0] === 'rev-parse' ? 'aaa111' : 'diff of ' + args.join(' ')),
    runReview: async () => ({ ok: true, stdout }),
    creditRefusal: () => null, notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {},
    log: () => {}, loadState: () => ({}), saveState: () => {},
  });
}
const review = (findings, card) => reviewerReturning(findings).reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'main', card });
const COVERAGE = { severity: 'blocking', text: 'src/main/portrait.ts:12 no check showing the symptom on the parent; no test fails on the parent' };
const DEFECT = { severity: 'blocking', text: 'src/main/portrait.ts:12 compile error: the framing constant is undefined' };
const approvedCard = () => reviewCardBrief({ id: 'c1', title: 'Goblin portrait', description: 'framing', humanQA: [] }, true);
const codeCard = () => reviewCardBrief({ id: 'c2', title: 'Fix the queue', description: 'Bug fix.', humanQA: [] });

test('step 3: visual-approved head, coverage-only finding: not blocking, merges', async () => {
  const rev = await review([COVERAGE], approvedCard());
  assert.equal(rev.blocking.length, 0);
  assert.equal(rev.nonBlocking.length, 1);
});

test('step 3: visual-approved head, real defect finding: still blocks', async () => {
  const rev = await review([COVERAGE, DEFECT], approvedCard());
  assert.equal(rev.blocking.length, 1);
  assert.match(rev.blocking[0].text, /compile error/);
});

test('step 3: a finding that mixes coverage and a real defect stays blocking on an approved head', async () => {
  const rev = await review([{ severity: 'blocking', text: 'no test fails on the parent and the code is broken' }], approvedCard());
  assert.equal(rev.blocking.length, 1);
});

test('step 3: code card without an approved image keeps the red-on-parent bar', async () => {
  const rev = await review([COVERAGE], codeCard());
  assert.equal(rev.blocking.length, 1);
  const noCard = await review([COVERAGE], undefined);
  assert.equal(noCard.blocking.length, 1);
});

test('answeredAt is written by the real in-app answer path and makes visualApprovalCovers true', async () => {
  const repo = fixture();
  const open = { q: IMAGE_ASK };
  const answered = await answerAsk({ patchTask: async () => ({ ok: true }), humanAnswer: async () => ({}) }, { id: 'c1', humanQA: [open] }, open, 'looks good', ANSWERED_AT);
  assert.equal(answered[0].answeredAt, ANSWERED_AT);
  assert.equal(covers({ id: 'c1', humanQA: answered }, repo), true);
});
