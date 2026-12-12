'use strict';
/** Boss Stop guard: a reply to Lime must give times in CST/CDT, not UTC (card task-20261207-times-in-cst). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
const { HiveManager } = loadTs('src/main/hive.ts');
const { checkBossStopGuard, replyUsesUtcTime } = loadTs('src/main/bossStopGuard.ts');

function run(t, reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-utc-guard-'));
  t.after(() => rmTree(dir));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, [
    { type: 'user', message: { content: 'when did it land?' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  return checkBossStopGuard({ hiveRoot: dir, transcriptPath: transcript, lastAssistantMessage: reply });
}

test('a UTC clock time in the reply is blocked and CST is asked for', (t) => {
  for (const reply of ['It landed at 15:43Z.', 'Merged 9:05:12Z today', 'It landed at 15:43 UTC.', 'Times are in UTC.']) {
    const block = run(t, reply);
    assert.equal(block?.decision, 'block', reply);
    assert.match(block.reason, /CST/);
  }
});

test('the Boss system prompt names CST and forbids UTC', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-utc-prompt-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', isGod: true, provider: 'claude', cwd: home });
  const prompt = hive.bossSystemPrompt('god');
  assert.match(prompt, /TIMES:.*America\/Chicago.*CST.*never UTC/);
});

test('CST text, ISO fields in code and plain prose pass', (t) => {
  for (const reply of ['It landed at 09:43 CST.', 'Dec 7 09:43 CDT, after the restart.', 'The `created_at` is `2026-12-07T15:43:00Z`.', 'Done. Nothing to report.']) {
    assert.equal(run(t, reply), null, reply);
  }
  assert.equal(replyUsesUtcTime('Zulu is not a clock, 15:43 is.'), false);
});
