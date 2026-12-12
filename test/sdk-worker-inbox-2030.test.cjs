'use strict';
/** Card 2030: an Agent SDK worker's detail pane lists its pending inbox messages (the PTY ThreadsPanel rendering),
 *  not only a "+N queued" count. The SDK block is the headless notice in DormantAgentPanel, which has no tabs. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const panel = read('src/renderer/src/components/AgentDetailPanel.tsx');

test('the SDK headless block renders the pending inbox through ThreadsPanel', () => {
  const start = panel.indexOf('{sdk.isSdk && (');
  const end = panel.indexOf('{!sdk.isSdk && <div>', start);
  assert.ok(start > 0 && end > start, 'SDK block and the dormant block are both present');
  const block = panel.slice(start, end);
  assert.match(block, /<ThreadsPanel agentId=\{agent\.id\} \/>/,
    'SDK workers see their pending messages (from, subject, time), not only the +N queued count');
});

test('the queued count stays in the headless notice', () => {
  assert.match(panel, /sdk\.queued > 0 \? ` \(\+\$\{sdk\.queued\} queued\)` : ''/);
});
