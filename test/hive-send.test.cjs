'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-send-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'sender', name: 'Sender', provider: 'codex', cwd: home });
  await hive.ensureAgent({ id: 'receiver', name: 'Receiver', provider: 'codex', cwd: home });
  const root = path.join(home, 'hive');
  const agentDir = path.join(root, 'agents', 'sender');
  return { hive, root, agentDir, send: path.join(root, 'bin', 'runtime', 'hive-send') };
}

async function invoke(send, agentDir, args, onStart) {
  const child = spawn(send, args, { env: { ...process.env, AGENT_DIR: agentDir, HIVE_ROOT: path.dirname(path.dirname(agentDir)) } });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
  const closed = new Promise((resolve) => {
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.on('error', (error) => resolve({ status: 127, stdout, stderr: `${stderr}${error.message}` }));
  });
  if (onStart) await onStart(child);
  return closed;
}

test('bootstrap installs an executable hive-send companion', async (t) => {
  const f = await fixture(t);
  assert.ok(fs.existsSync(f.send), 'bin/runtime/hive-send exists');
  assert.ok(fs.statSync(f.send).mode & 0o111, 'hive-send is executable');
});

test('hive-send returns one correlated delivery after the router consumed its outbox file', async (t) => {
  const f = await fixture(t);
  let outboxFile;
  const result = await invoke(f.send, f.agentDir, ['receiver', 'inform', 'hello', 'body', '--timeout-ms', '2000'], async () => {
    outboxFile = path.join(f.agentDir, 'outbox');
    for (let i = 0; i < 100 && !fs.readdirSync(outboxFile).some((name) => name.endsWith('.json')); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    f.hive.routeOnce();
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^delivered [^\s]+ to receiver\n$/);
  assert.equal(fs.readdirSync(outboxFile).filter((name) => name.endsWith('.json')).length, 0, 'the outbox file was already consumed');
  const id = result.stdout.split(' ')[1];
  const receipt = path.join(outboxFile, '.receipts', `${id}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), { id, outcome: 'delivered', to: 'receiver' });
  f.hive.routeOnce();
  assert.equal(fs.readFileSync(receipt, 'utf8').includes('delivered'), true, 'a second drain does not redeliver');
});

test('hive-send reports a correlated no-inbox refusal instead of an ambiguous missing file', async (t) => {
  const f = await fixture(t);
  const result = await invoke(f.send, f.agentDir, ['not-on-floor', 'inform', 'hello', 'body', '--timeout-ms', '2000'], async () => {
    const outbox = path.join(f.agentDir, 'outbox');
    for (let i = 0; i < 100 && !fs.readdirSync(outbox).some((name) => name.endsWith('.json')); i++) await new Promise((r) => setTimeout(r, 5));
    f.hive.routeOnce();
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^refused [^\s]+: no agent "not-on-floor"\n$/);
});

test('hive-ack records an action before filing an action-required notice', async (t) => {
  const f = await fixture(t);
  const ack = path.join(f.root, 'bin', 'runtime', 'hive-ack');
  const inbox = path.join(f.agentDir, 'inbox');
  fs.writeFileSync(path.join(inbox, 'mcp-missing.json'), JSON.stringify({ id: 'mcp-missing', action_required: true }));
  const result = require('node:child_process').spawnSync(ack, ['mcp-missing', '--action', 'tracked recovery: retry Boss MCP attachment'], {
    encoding: 'utf8', env: { ...process.env, AGENT_DIR: f.agentDir }
  });
  assert.equal(result.status, 0, result.stderr);
  const action = path.join(inbox, '.done', 'mcp-missing.action.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(action, 'utf8')), {
    id: 'mcp-missing', action: 'tracked recovery: retry Boss MCP attachment'
  });
  assert.ok(fs.existsSync(path.join(inbox, '.done', 'mcp-missing.json')));
});

test('hive-ack refuses to file an action-required notice without a recorded disposition', async (t) => {
  const f = await fixture(t);
  const ack = path.join(f.root, 'bin', 'runtime', 'hive-ack');
  const inbox = path.join(f.agentDir, 'inbox');
  fs.writeFileSync(path.join(inbox, 'required.json'), JSON.stringify({ id: 'required', action_required: true }));
  const result = require('node:child_process').spawnSync(ack, ['required'], { encoding: 'utf8', env: { ...process.env, AGENT_DIR: f.agentDir } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires --action/);
  assert.ok(fs.existsSync(path.join(inbox, 'required.json')));
});

test('routine inform notices remain ackable without action text', async (t) => {
  const f = await fixture(t);
  const ack = path.join(f.root, 'bin', 'runtime', 'hive-ack');
  fs.writeFileSync(path.join(f.agentDir, 'inbox', 'routine.json'), JSON.stringify({ id: 'routine', act: 'inform' }));
  const result = require('node:child_process').spawnSync(ack, ['routine'], { encoding: 'utf8', env: { ...process.env, AGENT_DIR: f.agentDir } });
  assert.equal(result.status, 0, result.stderr);
});
