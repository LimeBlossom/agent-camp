'use strict';

// Card camp-good-button-does-not-merge: a Boss ask with option buttons sent Lime's "Good" back to the Boss, so no approval of an
// image or video ask (which must carry answers and approve_answers) ever reached the merge.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-28T14:14:00Z';
const Q = '**Good to merge?**';
// The three real asks of 2026-12-28: branch, head, offered answers.
const REAL = [
  ['bulbasaur/wwr-vfx-r2-blunt-look', '7fd39df6', ['Good', 'Change it']],
  ['grookey/wwr-playmode-suite-green', '857af97f', ['Good', 'No']],
  ['charmander/wwr-demo-strip-covers-open-cell', '11280b14', ['Good', 'Change it']]
];

async function setup(t, [branch, head, answers] = REAL[0], { action = true, entry = {}, card = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'option-ask-good-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const merged = [];
  hive.mergeApprovedCard = (task, a, answer) => { merged.push({ branch: a.branch, answer }); return { assignee: null, boss: false }; };
  const approveAction = { q: Q, branch, head, worktree: home, repo: home, target: 'main' };
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'WWR', dependsOn: [], createdAt: NOW,
    ...(action ? { approveAction } : {}), humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god-1', answers, approves: ['Good'], ...entry }], ...card }]);
  const answer = (a) => {
    hive.writeTasks(hive.tasks().tasks.map((x) => ({ ...x, humanQA: x.humanQA.map((e) => (e.q === Q && !e.a ? { ...e, a, answeredAt: new Date().toISOString() } : e)) })));
    return hive.routeHumanAnswer('c', Q, a);
  };
  return { hive, merged, answer };
}

for (const real of REAL) {
  for (const word of ['Good', 'good']) {
    test(`"${word}" on the option ask of ${real[0]} starts the merge`, async (t) => {
      const f = await setup(t, real);
      f.answer(word);
      assert.deepEqual(f.merged, [{ branch: real[0], answer: word }]);
    });
  }
}

for (const word of ['No', 'Change it', "You didn't provide a video", 'good, but make it wider', 'Why is it so narrow?']) {
  test(`"${word}" starts no merge and reaches the Boss`, async (t) => {
    const f = await setup(t, REAL[0]);
    const r = f.answer(word);
    assert.equal(f.merged.length, 0);
    assert.equal(r.boss, true);
  });
}

for (const [name, opts] of [
  ['without approveAction', { action: false }],
  ['without approves', { entry: { approves: undefined } }]
]) {
  test(`an option ask ${name} stays with the Boss`, async (t) => {
    const f = await setup(t, REAL[0], opts);
    const r = f.answer('good');
    assert.equal(f.merged.length, 0);
    assert.deepEqual(r, { assignee: null, boss: true });
  });
}

test('an approved option ask that did not merge at once is retried by the resume sweep', async (t) => {
  const f = await setup(t, REAL[1], {
    entry: { a: 'Good', answeredAt: NOW },
    card: { limeApproval: { q: Q, answer: 'Good', answeredAt: NOW } }
  });
  f.hive.infraRetryGate = (_task, a) => ({ action: a, answer: 'Good' });
  f.hive.resumeApprovedMerges();
  assert.deepEqual(f.merged, [{ branch: REAL[1][0], answer: 'Good' }]);
});
