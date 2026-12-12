'use strict';

// Card 1977: a card whose diff grows tool-description or prompt text cannot auto-merge as net lower/same.
// The harness measures the delta itself; card 2200 measures it on the rendered prompts (see derive-tokens-rendered-2200).

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { renderableRepo, toolDescriptionGrows, toolDescriptionShrinks } = require('../test-support/renderable-repo.cjs');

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

test('a negative measured delta is not held', (t) => {
  const { repo: mainRepo } = renderableRepo(t, toolDescriptionShrinks);
  const out = run(mainRepo, T('lower'));
  assert.notEqual(out && out.reason, APPROVAL_PENDING);
});
