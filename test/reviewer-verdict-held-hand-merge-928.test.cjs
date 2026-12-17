'use strict';

// Card 928: a held card the Boss merged by hand has no review card. The reviewer's review_verdict
// (no review card, no target card id) lands on the owning card via its merges, and the refusal the
// Boss sees names that tool so the reviewer can be pointed at it.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { applyReviewVerdictsMessage } = loadTs('src/main/hiveTaskMessages.ts');
const { reviewVerdictsCloseError } = loadTs('src/main/taskPatch.ts');
const { memoryHiveStore } = loadTs('src/main/hiveSeams.ts');

const REVIEWED = 'b710da13d8b01369cd33ba2cb7fca69841ee899b';
const HAND = '076a691691a3d817a849790685ad33b9c6ff820a';
function fixture() {
  const root = '/nonexistent-rv928';
  const store = memoryHiveStore();
  store.writeText(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([
    { id: 'b710da13d#1', head: REVIEWED, repo: 'r' }, { id: 'b710da13d#2', head: REVIEWED, repo: 'r' }]));
  const card = { id: 'H', status: 'todo', merges: [{ repo: 'r', sha: REVIEWED, target: 'master' }, { repo: 'r', sha: HAND, target: 'master' }] };
  const self = {
    store, root: () => root,
    registry: () => ({ agents: { spr: { id: 'spr', role: 'Code Reviewer' } }, godId: 'boss' }),
    readLedger: () => [], tasks: () => ({ tasks: [card] }),
    patchTask: (id, p) => { Object.assign(card, p); return true; },
    writeEditReceipt() {}, appendLog() {}, deliver() {}, normalize: (m) => m
  };
  return { self, card };
}

test('928: Boss close of a hand-merged held card is refused, and the refusal names review_verdict', () => {
  const { card } = fixture();
  const e = reviewVerdictsCloseError(card, { reviewVerdicts: { 'b710da13d#1': 'false' } }, [card], ['b710da13d#1', 'b710da13d#2'], ['spr']);
  assert.match(e ?? '', /cannot be closed/);
  assert.match(e ?? '', /review_verdict/);
  assert.match(e ?? '', /no review card/);
});

test('928: the reviewer false verdicts let the Boss close the held card', () => {
  const { self, card } = fixture();
  applyReviewVerdictsMessage.call(self, 'spr', { verdicts: { 'b710da13d#1': { verdict: 'false' }, 'b710da13d#2': { verdict: 'false' } } });
  assert.equal(card.reviewVerdictsBy, 'spr');
  assert.equal(reviewVerdictsCloseError(card, {}, [card], ['b710da13d#1', 'b710da13d#2'], ['spr']), undefined);
});
