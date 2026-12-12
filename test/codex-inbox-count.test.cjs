'use strict';

// camp-codex-inbox-ack-one-call step 1: count the model calls a Codex worker spends on its
// hive inbox, per rollout. Every call resends the context, so the call count is the cost.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const counter = () => loadTs('src/main/codexInboxCount.ts');

const exec = (cmd) => JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: `text(await tools.exec_command({cmd:\`${cmd}\`}))` } });
const fn = (name, args) => JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name, arguments: JSON.stringify(args) } });
const output = JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'cat inbox/x.json' } });

const ROLLOUT = [
  exec('tail -3 "$AGENT_DIR/memory.md"\nfor f in "$AGENT_DIR"/inbox/*.json; do cat "$f"; done'),
  exec('set -eu\nm=a.json\ncp -n "$AGENT_DIR/inbox/$m" "$AGENT_DIR/inbox/.done/$m"\ncmp "$AGENT_DIR/inbox/$m" "$AGENT_DIR/inbox/.done/$m"'),
  exec('unlink /h/agents/b/inbox/a.json'),
  exec('git -C /w status -sb'),
  output,
  fn('exec_command', { cmd: 'mv inbox/b.json inbox/.done/' }),
  fn('exec_command', { cmd: 'hive-ack b' }),
  'not json',
  ''
].join('\n');

test('counts every call that touches the inbox, and the ack calls among them', () => {
  const c = counter().codexInboxCalls(ROLLOUT);
  assert.equal(c.total, 6, 'tool calls, outputs excluded');
  assert.equal(c.inbox, 5, 'reads plus acks; the git call and the output line do not count');
  assert.equal(c.ack, 4, 'cp/cmp into .done, unlink, mv and hive-ack each count as an ack call');
});

test('an empty or unrelated rollout counts zero', () => {
  assert.deepEqual(counter().codexInboxCalls(''), { total: 0, inbox: 0, ack: 0 });
  assert.deepEqual(counter().codexInboxCalls(exec('ls /tmp')), { total: 1, inbox: 0, ack: 0 });
});

test('tools/codex-inbox-count.cjs prints one line per rollout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-count-'));
  const f = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(f, ROLLOUT);
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'codex-inbox-count.cjs'), f], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${f}\ttotal=6 inbox=5 ack=4\n`);
});
