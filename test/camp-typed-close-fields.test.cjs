'use strict';

// Lime 2026-12-05: Token cost and Coverage are typed fields on the close patch, not lines parsed
// out of result/notesAppend. The gate reads only the fields.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { tokensError, coverageError } = loadTs('src/shared/closeFields.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const NOW = '2026-12-05T10:00:00Z';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no new turns or mails' };
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });
const close = (body, cards = [card()]) => planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: cards, now: NOW, body: { id: 'c1', status: 'done', ...body } });

test('a PokeCamp close without a tokens field is refused', () => {
  const p = close({ result: 'shipped' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /tokens/);
});

test('a close with the typed tokens field is accepted', () => {
  assert.equal(close({ result: 'shipped', tokens: TOKENS }).ok, true);
});

test('a Tokens: line in result or notesAppend no longer counts, mid-string or not', () => {
  assert.equal(close({ result: 'Tokens: net same.' }).ok, false);
  assert.equal(close({ result: 'shipped. Tokens: net same.' }).ok, false);
  assert.equal(close({ notesAppend: 'Tokens: no change; net: same' }).ok, false);
});

test('net higher is refused even with a self-written limeApproval; a card the harness approved closes', () => {
  const higher = { ...TOKENS, net: 'higher' };
  const p = close({ tokens: higher });
  assert.equal(p.ok, false);
  assert.match(p.reason, /limeApproval/);
  assert.equal(close({ tokens: { ...higher, limeApproval: 'self-written' } }).ok, false);
  const approved = card({ tokens: { ...higher, limeApproval: 'Lime approved the merge ask' } });
  assert.equal(close({ tokens: higher }, [approved]).ok, true);
});

test('tokensError names every missing or wrong member', () => {
  assert.equal(tokensError(TOKENS), undefined);
  assert.match(tokensError({ ...TOKENS, net: 'lots' }), /net/);
  assert.match(tokensError({ ...TOKENS, reason: '' }), /reason/);
  assert.match(tokensError({ ...TOKENS, payer: undefined }), /payer/);
  assert.match(tokensError('Tokens: net same'), /object/);
});

test('coverage is one {step, evidence} per numbered step; a missing step is named', () => {
  assert.equal(coverageError([{ step: 1, evidence: 'abc test' }, { step: 2, evidence: 'def' }], 2), undefined);
  assert.match(coverageError([{ step: 1, evidence: 'abc' }], 2), /step 2/);
  assert.match(coverageError([{ step: 1, evidence: '' }, { step: 2, evidence: 'x' }], 2), /evidence/);
});

test('coverage accepts numeric-string step keys but not loose strings', () => {
  assert.equal(coverageError([{ step: '1', evidence: 'a' }, { step: 2, evidence: 'b' }], 2), undefined);
  assert.equal(coverageError([{ step: '1', evidence: 'a' }, { step: 1, evidence: 'b' }], 1), undefined);
  assert.match(coverageError([{ step: '1', evidence: 'a' }], 2), /step 2/);
  for (const bad of ['1.5', '', ' 2 ', '0x1', '0', '-1']) assert.match(coverageError([{ step: bad, evidence: 'a' }], 0), /integer step/);
});

test('a tests-first close with uncovered steps needs the typed coverage covering every step', () => {
  const ready = { branch: 'b', worktree: '/w', head: 'a'.repeat(40), then: 'handoff', uncovered: 'Step 2: the rest', declaredAt: NOW };
  const c = card({ testsReady: ready });
  assert.equal(close({ tokens: TOKENS, coverage: [{ step: 1, evidence: 'x' }] }, [c]).ok, false);
  assert.equal(close({ tokens: TOKENS, notesAppend: 'Coverage: 1 abc, 2 def' }, [c]).ok, false);
  assert.equal(close({ tokens: TOKENS, coverage: [{ step: 1, evidence: 'x' }, { step: 2, evidence: 'y' }] }, [c]).ok, true);
});

test('patch_card rejects a PokeCamp close with no tokens field at call time', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-close-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card()] }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  const r = patchCard({ hiveRoot: root, id: 'c1', status: 'done', outboxDir: out });
  assert.equal(r.ok, false);
  assert.match(r.error, /tokens/);
  assert.deepEqual(fs.readdirSync(out), []);
});
