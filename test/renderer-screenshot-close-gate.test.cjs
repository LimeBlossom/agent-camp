'use strict';

/** Close gate (card 1868): a Boss close of a PokeCamp card whose branch diff touches src/renderer/** needs a screenshot. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-06T09:00:00.000Z';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'boss', reason: 'gate only' };

function card(over = {}) {
  return {
    id: 'task-1', title: 'Renderer tweak', description: 'd', assignee: 'charmander-mv1d931e', project: 'PokeCamp',
    status: 'blocked', kind: 'code', dependsOn: [], priority: 'high', tokens: TOKENS,
    testsReady: { branch: 'charmander/x', worktree: '/wt', head: 'abc1234', uncovered: [], then: 'handoff' }, ...over
  };
}

function close(c, body, files = ['src/renderer/App.tsx']) {
  return planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [c], now: NOW,
    branchFiles: () => files, body: { id: c.id, status: 'done', ...body } });
}

test('a renderer diff closed with no screenshot is refused, naming the rule and the ways out', () => {
  const plan = close(card(), { result: 'ok' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /screenshot/);
  assert.match(plan.reason, /src\/renderer/);
  assert.match(plan.reason, /\.png/);
  assert.match(plan.reason, /No screenshot:/);
  assert.match(plan.reason, /merge: false/);
});

test('a .png path in result or notesAppend, or an image attachment, passes', () => {
  assert.equal(close(card(), { result: 'shot /tmp/a/after.png' }).ok, true);
  assert.equal(close(card(), { notesAppend: 'see /tmp/a/after.png' }).ok, true);
  assert.equal(close(card({ attachments: [{ kind: 'image', path: '/x/y.png' }] }), {}).ok, true);
});

test('"No screenshot:" with a reason, or merge: false, is the exemption', () => {
  assert.equal(close(card(), { result: 'No screenshot: logic-only renderer change' }).ok, true);
  assert.equal(close(card(), { merge: false }).ok, true);
});

test('a main-only diff is unaffected', () => {
  assert.equal(close(card(), { result: 'ok' }, ['src/main/taskPatch.ts']).ok, true);
});

test('no recorded branch allows the close', () => {
  assert.equal(close(card({ testsReady: undefined }), { result: 'ok' }).ok, true);
});

test('a non-PokeCamp card is unaffected', () => {
  assert.equal(close(card({ project: 'WWR', kind: 'code' }), { result: 'ok' }).ok, true);
});

test('the close reads the approved-merge branch (the final work head) before the tests-first testsReady head', () => {
  const seen = [];
  const c = card({ approveAction: { repo: '/repo', target: 'lime/local', branch: 'charmander/final', worktree: '/wt-final', head: 'fff9999' } });
  const plan = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [c], now: NOW,
    branchFiles: (worktree, branch, head) => { seen.push([worktree, branch, head]); return ['src/main/x.ts']; },
    body: { id: c.id, status: 'done', result: 'ok' } });
  assert.equal(plan.ok, true, plan.reason);
  assert.deepEqual(seen, [['/wt-final', 'charmander/final', 'fff9999']]);
});

test('a branch read that throws does not break the close: it is allowed unchecked, with a warning', () => {
  const warn = console.warn; const warned = [];
  console.warn = (m) => warned.push(String(m));
  try {
    const plan = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [card()], now: NOW,
      branchFiles: () => { throw new Error('worktree is gone'); },
      body: { id: 'task-1', status: 'done', result: 'ok' } });
    assert.equal(plan.ok, true, plan.reason);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /task-1/);
  } finally { console.warn = warn; }
});
