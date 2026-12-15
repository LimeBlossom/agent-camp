'use strict';
// Card snip-20261214-140632: the wrap-up dialog must never be a dead end.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { ClosingTimeController } = loadTs('src/main/closingTime.ts');
const MODAL = path.join(__dirname, '..', 'src/renderer/src/components/QuitWarningModal.tsx');

async function rig(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-14T14:00:00.000Z') });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'closing-escape-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: dir, isGod: true });
  const live = new Set(['boss']);
  let concluded = 0;
  const events = [];
  const ct = new ClosingTimeController(hive, () => [...live],
    () => ({ send: (c, d) => { if (c === 'app:closingTime') events.push(d); } }), () => { concluded++; });
  hive.setClosingTimeSource(() => ct.isActive());
  t.after(() => ct.cancel(true));
  return { ct, live, events, concluded: () => concluded };
}

test('an orchestrator that loses its process mid-wrap-up concludes the wrap-up', async (t) => {
  const { ct, live, events, concluded } = await rig(t);
  assert.equal(ct.start().ok, true);
  live.delete('boss');
  t.mock.timers.tick(10_000);
  assert.equal(concluded(), 1, 'no live orchestrator is excused: wrap-up concludes instead of waiting');
  assert.equal(events.at(-1).phase, 'complete');
});

test('cancel works after the wrap-up concluded (dialog Cancel in the closing phase)', async (t) => {
  const { ct, live } = await rig(t);
  assert.equal(ct.start().ok, true);
  live.delete('boss');
  t.mock.timers.tick(10_000);
  assert.equal(ct.isConcluded(), true);
  assert.equal(ct.cancel(), true);
  assert.equal(ct.isConcluded(), false);
  assert.equal(ct.isActive(), false);
});

test('main skips the delayed teardown when the human cancelled after conclude', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainStall.ts'), 'utf8');
  assert.match(src, /closingTime\.isConcluded\(\)/, 'teardown timer must re-check the controller before quitting');
});

test('modal keeps Cancel and Force quit visible in every phase, including complete', () => {
  const src = fs.readFileSync(MODAL, 'utf8');
  assert.doesNotMatch(src, /phase !== 'complete' && \(/, 'buttons must not be hidden in the complete phase');
  assert.match(src, /force quit now/);
  assert.match(src, /cancel \u2014 back to work/);
});
