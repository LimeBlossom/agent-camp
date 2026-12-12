'use strict';

require('../test-support/fixture-identity.cjs');
// Card task-20261207-art-keyword-false-hit: art is decided by card/step kind, not by words in the title or
// description (Lime 2026-12-05: art WORK runs hard; code-only cards that mention felt stay easy/normal).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { currentStep } = loadTs('src/shared/cardSteps.ts');
const { isArtCard, artDifficultyError } = loadTs('src/shared/workKind.ts');

const create = (body) => planTaskMessage({ act: 'task-create', body: { project: 'WWR', ...body }, sender: 'god', isBoss: true, tasks: [], now: '2026-12-07T21:07:00Z' });
const CODE_STEPS = [{ title: 'design', kind: 'code' }, { title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];

test('a WWR card whose every step is kind code and that names a sprite is created at normal', () => {
  const r = create({ title: 'Scrap currency', description: 'reuse an existing junk/scrap sprite for the coin', steps: CODE_STEPS, difficulty: 'normal' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.card.difficulty, 'normal');
  assert.equal(isArtCard(r.card), false);
  assert.equal(currentStep(r.card).difficulty, 'normal');
});

test('the same all-code card with kind code on the card too is created at normal, no kindReason needed', () => {
  const r = create({ title: 'Scrap currency', description: 'reuse an existing junk/scrap sprite', kind: 'code', steps: CODE_STEPS, difficulty: 'normal' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.card.difficulty, 'normal');
});

test('a stored kind-code tests card titled "felt brick" runs at its own difficulty, not hard', () => {
  const card = { project: 'WWR', title: 'Thrown felt brick: tests for ThrownBrick phases and the null-sprite fallback', kind: 'code', difficulty: 'easy' };
  assert.equal(isArtCard(card), false);
  assert.equal(artDifficultyError(card), undefined);
  assert.equal(currentStep(card).difficulty, 'easy');
});

test('a card with an art-kind step still runs that step hard, whatever its words', () => {
  const r = create({ title: 'Scrap coin', description: 'plain words, no art nouns', steps: [{ title: 'tests', kind: 'code' }, { title: 'coin icon', kind: 'splat' }] });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.card.difficulty, 'hard');
  const low = create({ title: 'Scrap coin', steps: [{ title: 'tests', kind: 'code' }, { title: 'coin icon', kind: 'splat', difficulty: 'normal' }] });
  assert.equal(low.ok, false);
  assert.match(low.reason, /felt requires hard/);
});

test('a WWR card with no kind anywhere that names art work is asked for a kind, not forced hard', () => {
  const r = create({ title: 'Draw a new sprite for the boss', difficulty: 'normal' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /kind/);
  assert.doesNotMatch(r.reason, /refused: an art card/, 'the refusal asks for a kind; it is not the hard-difficulty refusal');
  assert.equal(create({ title: 'Draw a new sprite for the boss', kind: 'splat' }).card.difficulty, 'hard', 'an art kind answers it: hard');
  assert.equal(create({ title: 'Draw a new sprite for the boss', kind: 'code', kindReason: 'sprite loader code only', difficulty: 'normal' }).ok, true, 'code with a reason answers it');
  assert.equal(create({ title: 'Fix the build', difficulty: 'normal' }).ok, true, 'no art words: no question');
});
