'use strict';

// 11-27 01:21Z: the boss queue stalled again with no limit hold; 9 inbox messages sat
// undelivered for 17 min and nothing in log.jsonl said which drain gate held them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { QUEUE_HOLDS, queueHoldChanges, queueHoldLogEntry } = loadTs('src/shared/queueHold.ts');
const { terminalAutomationBlock } = loadTs('src/renderer/src/components/terminalAutomation.ts');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('every terminal automation block is its own queue hold, so a settling prompt is not reported as a draft', () => {
  const states = [
    { exited: true, pickerOpen: false, inputDirty: false, settleUntil: 0 },
    { exited: false, pickerOpen: true, inputDirty: false, settleUntil: 0 },
    { exited: false, pickerOpen: false, inputDirty: true, settleUntil: 0 },
    { exited: false, pickerOpen: false, inputDirty: false, settleUntil: Date.now() + 60_000 }
  ];
  for (const s of states) {
    const block = terminalAutomationBlock(s);
    assert.ok(QUEUE_HOLDS.includes(block), `${block} is not a queue hold`);
  }
});

test('hold transitions name each agent once: new hold, changed hold, released hold', () => {
  const changes = queueHoldChanges({ god: 'busy', a: 'draft', b: 'cooldown' }, { god: 'draft', a: 'draft', c: 'limit' });
  const byAgent = Object.fromEntries(changes.map((c) => [c.agentId, c.hold]));
  assert.deepEqual(byAgent, { god: 'draft', b: null, c: 'limit' });
});

test('a hold log entry records the gate, and busy carries the status and PTY quiet time', () => {
  assert.deepEqual(
    queueHoldLogEntry('god', 'busy', { status: 'working', quietMs: 61234, queued: 9 }),
    { kind: 'queue-hold', agentId: 'god', hold: 'busy', status: 'working', quietMs: 61234, queued: 9 }
  );
  assert.deepEqual(queueHoldLogEntry('god', null, { queued: 0 }), { kind: 'queue-hold', agentId: 'god', hold: null, queued: 0 });
  assert.equal(queueHoldLogEntry('god', 'nonsense', {}), null);
  assert.equal(queueHoldLogEntry(42, 'busy', {}), null);
  assert.deepEqual(queueHoldLogEntry('god', 'draft', { status: 7, evil: 'x' }), { kind: 'queue-hold', agentId: 'god', hold: 'draft' });
});

test('the drain reports the specific terminal block and main appends hold transitions to the hive log', () => {
  const hive = read('src/renderer/src/hooks/useHive.ts');
  assert.doesNotMatch(hive, /isTerminalAutomationSafe\(target\.ptyId, now\)\) return held\('draft'\)/);
  assert.match(hive, /terminalAutomationBlockFor\(target\.ptyId, now\)/);
  assert.match(hive, /queueHoldChanges\(/);
  assert.match(hive, /hiveQueueHold\(/);
  assert.match(read('src/preload/index.ts'), /hiveQueueHold:[^\n]*'hive:queueHold'/);
  const main = indexSource();
  assert.match(main, /ipcMain\.handle\('hive:queueHold'[\s\S]{0,300}queueHoldLogEntry\([\s\S]{0,200}hive\.appendLog/);
});
