'use strict';

// A card held for Lime's approval whose branch is already on its merge target has nothing
// left to approve, but only when the harness recorded that merge on the card (card.merges).
// A branch that is merely an ancestor of its target (no commits, or work lost) is still held,
// and so is a card with an open humanQA question. An unmerged approvalRequired card is refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge, cardBranchIntegrated, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');

const CARD = 'backlog-td1v-surfaces';
const BRANCH = `charmander/${CARD}`;
const WORKER = 'charmander';

function git(repo, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args],
    { encoding: 'utf8' }
  ).trim();
}

// A Camp repo on lime/local with a worker worktree. `merged` fast-forwards lime/local onto the
// worker's commit, the way the already-merged repro (c376fd908) landed.
function fixture(t, { merged }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-gate-approval-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'surfaces.txt'), 'surfaces\n');
  git(wt, 'add', 'surfaces.txt');
  git(wt, 'commit', '-qm', 'surfaces');
  const tip = git(wt, 'rev-parse', 'HEAD');
  if (merged) git(repo, 'merge', '-q', '--ff-only', BRANCH);
  return { repo, wt, tip };
}

// The typed merge link the harness writes onto a card when it lands a merge (card.merges).
const recorded = (sha) => [{ sha, repo: 'camp-repo', target: 'lime/local' }];

const card = (extra = {}) => ({
  id: CARD,
  status: 'blocked',
  assignee: WORKER,
  project: 'PokeCamp',
  branch: BRANCH,
  approvalRequired: true,
  ...extra
});

const done = (tip) => ({
  act: 'done',
  to: 'boss',
  subject: `${CARD} ready for merge`,
  body: `Implemented ${CARD} on branch ${BRANCH} at ${tip}.`
});

test('cardBranchIntegrated needs the branch on its target and a recorded merge of it', (t) => {
  const merged = fixture(t, { merged: true });
  const deps = { repos: { GT: '', HoHo: '', Camp: merged.repo } };
  assert.equal(cardBranchIntegrated(card({ merges: recorded(merged.tip) }), deps), true);
  // On the target but no merge recorded on the card: nothing was shipped through the harness.
  assert.equal(cardBranchIntegrated(card(), deps), false);

  const open = fixture(t, { merged: false });
  const openDeps = { repos: { GT: '', HoHo: '', Camp: open.repo } };
  assert.equal(cardBranchIntegrated(card({ merges: recorded(open.tip) }), openDeps), false);
  assert.equal(cardBranchIntegrated(card({ branch: undefined, merges: recorded(open.tip) }), openDeps), false);
});

test('an open humanQA question still refuses a branch that is already merged', (t) => {
  const merged = fixture(t, { merged: true });
  const deps = { repos: { GT: '', HoHo: '', Camp: merged.repo } };
  const asked = card({ merges: recorded(merged.tip), humanQA: [{ q: 'Ship the surfaces?' }] });
  assert.equal(cardBranchIntegrated(asked, deps), false);
  const result = handleHarnessFfMerge(WORKER, done(merged.tip), [asked], { repos: { GT: '', HoHo: '', Camp: merged.repo } });
  assert.equal(result?.reviewGate, true);
  assert.equal(result?.reason, APPROVAL_PENDING);
});

test('an approvalRequired card on an already-merged branch passes the approval gate', (t) => {
  const { repo, tip } = fixture(t, { merged: true });
  const result = handleHarnessFfMerge(WORKER, done(tip), [card({ merges: recorded(tip) })], { repos: { GT: '', HoHo: '', Camp: repo } });
  assert.notEqual(result?.reason, APPROVAL_PENDING);
  assert.notEqual(result?.reviewGate, true);
  assert.equal(result?.alreadyMerged, true);
  assert.match(result?.reason ?? '', /already integrated into lime\/local/);
});

test('a branch on its target with no recorded merge is still refused for approval', (t) => {
  const { repo, tip } = fixture(t, { merged: true });
  const result = handleHarnessFfMerge(WORKER, done(tip), [card()], { repos: { GT: '', HoHo: '', Camp: repo } });
  assert.equal(result?.reviewGate, true);
  assert.equal(result?.reason, APPROVAL_PENDING);
  assert.equal(result?.alreadyMerged, undefined);
});

test('an unmerged approvalRequired card is still refused for approval', (t) => {
  const { repo, tip } = fixture(t, { merged: false });
  const result = handleHarnessFfMerge(WORKER, done(tip), [card()], { repos: { GT: '', HoHo: '', Camp: repo } });
  assert.equal(result?.reviewGate, true);
  assert.equal(result?.reason, APPROVAL_PENDING);
  assert.equal(result?.alreadyMerged, undefined);
});

// The Boss writes short (9-char) shas into card.merges, so a recorded merge matches its tip by prefix.
// A recorded sha shorter than 7 hex characters, or empty, must never match any tip.
test('a short recorded sha (9 chars) of the merged tip still passes the approval gate', (t) => {
  const { repo, tip } = fixture(t, { merged: true });
  const deps = { repos: { GT: '', HoHo: '', Camp: repo } };
  assert.equal(cardBranchIntegrated(card({ merges: recorded(tip.slice(0, 9)) }), deps), true);
  const result = handleHarnessFfMerge(WORKER, done(tip), [card({ merges: recorded(tip.slice(0, 9)) })], deps);
  assert.notEqual(result?.reason, APPROVAL_PENDING);
  assert.equal(result?.alreadyMerged, true);
});

test('a recorded sha of 3 chars or empty does not match the merged tip', (t) => {
  const { repo, tip } = fixture(t, { merged: true });
  const deps = { repos: { GT: '', HoHo: '', Camp: repo } };
  for (const sha of [tip.slice(0, 3), tip.slice(0, 6), '']) {
    assert.equal(cardBranchIntegrated(card({ merges: recorded(sha) }), deps), false, `sha "${sha}"`);
    const result = handleHarnessFfMerge(WORKER, done(tip), [card({ merges: recorded(sha) })], deps);
    assert.equal(result?.reason, APPROVAL_PENDING, `sha "${sha}"`);
    assert.equal(result?.alreadyMerged, undefined, `sha "${sha}"`);
  }
});
