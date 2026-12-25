'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { answerAsk } = loadTs('src/shared/answerAsk.ts');

function fake(ok = true) {
  const calls = [];
  return {
    calls,
    api: {
      patchTask: async (id, patch) => { calls.push(['patch', id, patch]); return { ok }; },
      humanAnswer: async (id, q, a) => { calls.push(['answer', id, q, a]); }
    }
  };
}

test('answering writes the humanQA answer, then fires the harness answer, in that order', async () => {
  const { api, calls } = fake();
  const open = { q: 'Merge?', a: undefined };
  const card = { id: 'c', humanQA: [{ q: 'old', a: 'x' }, open] };
  const qa = await answerAsk(api, card, open, '  good  ', '2026-11-30T00:00:00Z');
  assert.deepEqual(qa[1], { q: 'Merge?', a: 'good', answeredAt: '2026-11-30T00:00:00Z' });
  assert.deepEqual(calls.map((c) => c[0]), ['patch', 'answer']);
  assert.deepEqual(calls[1], ['answer', 'c', 'Merge?', 'good']);
});

test('with two open asks only the chosen one is answered', async () => {
  const { api } = fake();
  const a = { q: 'one' }, b = { q: 'two' };
  const qa = await answerAsk(api, { id: 'c', humanQA: [a, b] }, a, 'yes');
  assert.equal(qa[0].a, 'yes');
  assert.equal(qa[1].a, undefined);
});

test('a refused patch sends no harness answer and keeps the draft', async () => {
  const { api, calls } = fake(false);
  const open = { q: 'q' };
  assert.equal(await answerAsk(api, { id: 'c', humanQA: [open] }, open, 'a'), null);
  assert.deepEqual(calls.map((c) => c[0]), ['patch']);
});

test('an empty answer does nothing', async () => {
  const { api, calls } = fake();
  const open = { q: 'q' };
  assert.equal(await answerAsk(api, { id: 'c', humanQA: [open] }, open, '   '), null);
  assert.equal(calls.length, 0);
});

test('both surfaces use the shared path and the card no longer says to use the ASK ME tab', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components', f), 'utf8');
  assert.match(src('AskMeTab.tsx'), /OpenAskAnswer/);
  assert.match(src('OpenAskAnswer.tsx'), /window\.cth\.hiveAnswerAsk\(/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/main/answerAskIpc.ts'), 'utf8'), /await answerAsk\(/, 'the handler records through the shared path');
  assert.match(src('TasksKanban.tsx'), /OpenAskAnswer/);
  assert.doesNotMatch(src('TasksKanban.tsx'), /kanban\.awaitingAnswer/);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales/en.json'), 'utf8'));
  assert.equal(en.kanban.awaitingAnswer, undefined);
});
