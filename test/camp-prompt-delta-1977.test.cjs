'use strict';

// Card 1977: a card whose diff grows tool-description or prompt text cannot auto-merge as net lower/same.
// The harness measures the delta itself; card 2200 measures it on the rendered prompts (see derive-tokens-rendered-2200).

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { renderableRepo, commitEdits, toolDescriptionGrows, toolDescriptionShrinks } = require('../test-support/renderable-repo.cjs');

const { patchIds } = loadTs('src/main/approvedMerge.ts');
const { handleHarnessFfMerge, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');

const T = (net) => ({ net, adds: 'a', removes: 'r', payer: 'boss', reason: 'because' });
const doneMsg = { act: 'done', to: 'boss', subject: 'camp-1 done', body: 'camp-1 done. Branch worker/camp-1' };

function run(repo, tokens, extra = {}) {
  const card = { id: 'camp-1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', brief: 'b', branch: 'worker/camp-1', tokens, ...extra };
  return handleHarnessFfMerge('w1', doneMsg, [card], { repos: { GT: repo, HoHo: repo, Camp: repo } }, undefined, false, undefined, true);
}

test('net lower with a positive measured delta is held for approval and names the delta', (t) => {
  const { repo: mainRepo } = renderableRepo(t, toolDescriptionGrows);
  const out = run(mainRepo, T('lower'));
  assert.equal(out.skipped, true);
  assert.equal(out.reason, APPROVAL_PENDING);
  assert.ok(out.promptDelta > 0);
});

test('a positive delta already approved by Lime is not held again', (t) => {
  const { repo: mainRepo } = renderableRepo(t, toolDescriptionGrows);
  const out = run(mainRepo, T('lower'), { netHigherHeld: true, approvalRequired: false });
  assert.notEqual(out && out.reason, APPROVAL_PENDING);
});

/** A head Lime approved (one harmless commit), then a fix commit applying `edits`; the card records the send-back. */
function findingFix(t, edits) {
  const f = renderableRepo(t, { 'notes-1977.txt': 'approved\n' });
  const approved = { head: f.head, patchIds: patchIds(f.repo, 'lime/local..' + f.head), answeredAt: '2026-12-08T00:00:00Z', findingFixFrom: f.head };
  commitEdits(f.wt, edits);
  return { repo: f.repo, card: { approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval: approved } };
}

test('a finding-fix head that grows prompt text stays held despite Lime approval of the earlier head', (t) => {
  const f = findingFix(t, toolDescriptionGrows);
  const out = run(f.repo, T('lower'), f.card);
  assert.equal(out.skipped, true);
  assert.equal(out.reason, APPROVAL_PENDING);
  assert.ok(out.promptDelta > 0);
});

test('a finding-fix head that adds no prompt text is covered by Lime approval', (t) => {
  const f = findingFix(t, { 'fix-1977.txt': 'fix\n' });
  // approvalRequired makes the raw gate APPROVAL_PENDING, so only the approval cover can release it.
  const held = run(f.repo, T('lower'), { approvalRequired: true });
  assert.equal(held.reason, APPROVAL_PENDING);
  const out = run(f.repo, T('lower'), { ...f.card, approvalRequired: true });
  assert.ok(out, 'outcome returned');
  assert.notEqual(out.reason, APPROVAL_PENDING);
});

/** Lime approved a head that already grows a tool description; the merge review sent it back; `edits` is the fix. */
function grownApprovedFix(t, edits) {
  const f = renderableRepo(t, toolDescriptionGrows);
  const approved = { head: f.head, patchIds: patchIds(f.repo, 'lime/local..' + f.head), answeredAt: '2026-12-08T00:00:00Z', findingFixFrom: f.head };
  commitEdits(f.wt, edits);
  return { repo: f.repo, card: { approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval: approved } };
}

test('(a) an approved head that grew a tool description carries to an unrelated fix commit', (t) => {
  const f = grownApprovedFix(t, { 'fix-1977.txt': 'fix\n' });
  const held = run(f.repo, T('lower'));
  assert.equal(held.reason, APPROVAL_PENDING, 'without the approval the branch-wide growth holds');
  const out = run(f.repo, T('lower'), f.card);
  assert.ok(out, 'outcome returned');
  assert.notEqual(out.reason, APPROVAL_PENDING);
});

test('(b) a fix commit past the approved head that adds prompt text stays held', (t) => {
  const f = grownApprovedFix(t, toolDescriptionGrows);
  const out = run(f.repo, T('lower'), f.card);
  assert.equal(out.skipped, true);
  assert.equal(out.reason, APPROVAL_PENDING);
});

test('(c) a fix commit past the approved head that changes wake code stays held', (t) => {
  const f = grownApprovedFix(t, { 'src/main/wakeFix1977.ts': 'export const wakeFix1977 = 1;\n' });
  const out = run(f.repo, T('lower'), f.card);
  assert.equal(out.skipped, true);
  assert.equal(out.reason, APPROVAL_PENDING);
});

test('a negative measured delta is not held'
, (t) => {
  const { repo: mainRepo } = renderableRepo(t, toolDescriptionShrinks);
  const out = run(mainRepo, T('lower'));
  assert.notEqual(out && out.reason, APPROVAL_PENDING);
});
