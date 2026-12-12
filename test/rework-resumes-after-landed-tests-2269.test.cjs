'use strict';

// Card task-20261207171320-2269: a send-back on a card whose first round already landed code resumes at
// the step that had not finished. It does not reset the card to its tests step, so the worker is not
// refused a done for a missing testsReady.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { currentStep } = loadTs('src/shared/cardSteps.ts');
const { doneTestsReadyRefusal } = loadTs('src/main/doneTestsReady.ts');

const MERGE = { sha: 'a'.repeat(40), repo: '/r', target: 'master' };
const READY = { branch: 'w1/c', worktree: '/tmp/w', head: 'b'.repeat(40), then: 'implement', uncovered: [], declaredAt: '2026-12-07T10:00:00.000Z' };
const CARD = { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', kind: 'code', dependsOn: [], createdAt: '2026-12-07T00:00:00Z' };

async function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-step-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'codex', cwd: home });
  hive.writeTasks([{ ...CARD, ...card }]);
  const rework = () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', 'm.json'), JSON.stringify({ to: 'w1', act: 'request', subject: 'rebase and recapture the stills', body: 'No code changes.', rework: 'c', escalate: false }), 'utf8');
    hive.routeOnce();
    return hive.tasks().tasks.find((x) => x.id === 'c');
  };
  return { rework };
}

test('a rework of a card with a recorded merge and no testsReady resumes at the code step', async (t) => {
  const { rework } = await floor(t, { merges: [MERGE] });
  const c = rework();
  assert.equal(currentStep(c).title, 'code');
  assert.equal(doneTestsReadyRefusal('w1', { act: 'done', to: 'god-1', subject: 'c done', body: 'x' }, [{ ...c, status: 'doing' }], (to) => to === 'god-1', []), undefined, 'the worker may send done');
});

test('a rework of a card that never landed code stays at its tests step', async (t) => {
  const { rework } = await floor(t, {});
  assert.equal(currentStep(rework()).title, 'tests');
});

test('a rework of a card whose testsReady is recorded leaves its steps as they are', async (t) => {
  const { rework } = await floor(t, { merges: [MERGE], testsReady: READY });
  const c = rework();
  assert.equal(currentStep(c).title, 'code');
  assert.equal(c.stepsDone, undefined, 'nothing is marked done twice');
});

test('a rework clears the card\'s Boss review wait, so the pool counts the reworking worker busy', async (t) => {
  const { rework } = await floor(t, { status: 'doing', review: { requestedAt: '2026-12-07T10:00:00.000Z' } });
  assert.equal(rework().review, undefined);
});
