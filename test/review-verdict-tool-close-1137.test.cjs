'use strict';

// Card 1137: a reviewer's review_verdict message also lands on the card that owns the finding, so the Boss close passes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { applyReviewVerdictsMessage } = loadTs('src/main/hiveTaskMessages.ts');
const { reviewVerdictsCloseError } = loadTs('src/main/taskPatch.ts');

const SHA = 'a'.repeat(40);
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv1137-'));
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ id: 'f1', head: SHA, repo: 'r' }]));
  const card = { id: 'X', status: 'doing', merges: [{ repo: 'r', sha: SHA, branch: 'b', target: 't' }] };
  const patches = [];
  const self = {
    root: () => root,
    registry: () => ({ agents: { rowlet: { id: 'rowlet', role: 'Code Reviewer' }, other: { id: 'other', role: 'Worker' } }, godId: 'boss' }),
    readLedger: () => [],
    tasks: () => ({ tasks: [card] }),
    patchTask: (id, p) => { patches.push([id, p]); Object.assign(card, p); return true; },
    writeEditReceipt() {}, appendLog() {}, deliver() {}, normalize: (m) => m
  };
  return { self, card, patches, root };
}

test('1137: a reviewer-seat review_verdict records on the owning card and the close passes', (t) => {
  const { self, card, patches, root } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyReviewVerdictsMessage.call(self, 'rowlet', { verdicts: { f1: { verdict: 'fixed' } } });
  if (!patches.length) return assert.fail('no card patch; check fixture seats/merges');
  assert.equal(card.reviewVerdictsBy, 'rowlet');
  assert.equal(reviewVerdictsCloseError(card, {}, [card], ['f1'], ['rowlet']), undefined);
});

test('1137: a non-reviewer verdict does not count', (t) => {
  const { self, card, patches, root } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyReviewVerdictsMessage.call(self, 'other', { verdicts: { f1: { verdict: 'fixed' } } });
  assert.equal(patches.length, 0);
  assert.match(reviewVerdictsCloseError(card, {}, [card], ['f1'], ['rowlet']) ?? '', /cannot be closed/);
});
