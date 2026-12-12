'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { findConfirmedFailedSendClaims, memoryWriteConflict, HIVE_SEND_CJS } = loadTs('src/main/hiveSendReceipt.ts');

test('a failed-send claim is flagged when that exact id has a delivered log row', () => {
  const log = [{ kind: 'message', id: 'send-1', to: 'bulbasaur', delivered: ['bulbasaur'] }];
  assert.deepEqual(findConfirmedFailedSendClaims('send-1 failed to deliver to bulbasaur', log), ['send-1']);
});

test('a real refusal stays valid memory and vague delivery language is not flagged', () => {
  const log = [
    { kind: 'drop', id: 'send-2', reason: 'no-inbox', to: 'missing-agent' },
    { kind: 'message', id: 'send-3', to: 'bulbasaur', delivered: ['bulbasaur'] }
  ];
  assert.deepEqual(findConfirmedFailedSendClaims('send-2 was refused: no agent inbox. Previous sends sometimes failed.', log), []);
});

test('memory write guard blocks a contradicted exact-id claim and allows ordinary or ambiguous edits', () => {
  const agentDir = '/hive/agents/sender';
  const log = JSON.stringify({ kind: 'message', id: 'send-1', to: 'bulbasaur', delivered: ['bulbasaur'] });
  const write = (content) => `printf '%s' '${content}' >> "$AGENT_DIR/memory.md"`;
  assert.equal(memoryWriteConflict(write('send-1 failed to deliver to bulbasaur'), agentDir, log).id, 'send-1');
  assert.equal(memoryWriteConflict(write('Earlier delivery problems were intermittent; send-1 was delivered.'), agentDir, log), null);
  assert.equal(memoryWriteConflict(write('A prior send failed to reach missing-agent.'), agentDir, log), null);
  assert.equal(memoryWriteConflict(`*** Update File: ${agentDir}/memory.md\n+send-1 failed to deliver`, agentDir, log).id, 'send-1');
  assert.equal(memoryWriteConflict(`cat "$AGENT_DIR/memory.md"`, agentDir, log), null);
  assert.equal(memoryWriteConflict(write('send-1 failed to deliver'), agentDir, '' ).id, 'log-unavailable');
});

test('hive-send memory check prints the matching delivered log row and permits ambiguous prose', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-send-memory-'));
  t.after(() => rmTree(root));
  const memory = path.join(root, 'memory.md');
  const script = path.join(root, 'hive-send.cjs');
  const logRow = { kind: 'message', id: 'send-1', from: 'sender', to: 'bulbasaur', delivered: ['bulbasaur'] };
  fs.writeFileSync(path.join(root, 'log.jsonl'), JSON.stringify(logRow) + '\n');
  fs.writeFileSync(script, HIVE_SEND_CJS);
  const run = (text) => {
    fs.writeFileSync(memory, text);
    return spawnSync(process.execPath, [script, '--check-memory', memory], { encoding: 'utf8', env: { ...process.env, HIVE_ROOT: root } });
  };
  const realFailureClaim = run('send-1 failed to deliver to bulbasaur');
  assert.equal(realFailureClaim.status, 1);
  assert.match(realFailureClaim.stdout, /"id":"send-1".*"delivered":\["bulbasaur"\]/);
  const vague = run('Earlier delivery problems were intermittent; send-1 was delivered.');
  assert.equal(vague.status, 0, vague.stdout);
  fs.writeFileSync(path.join(root, 'log.jsonl'), '{bad json\n');
  const unreadableLog = spawnSync(process.execPath, [script, '--check-memory', memory], { encoding: 'utf8', env: { ...process.env, HIVE_ROOT: root } });
  assert.equal(unreadableLog.status, 2);
  assert.match(unreadableLog.stderr, /log.jsonl is missing or malformed/);
});
