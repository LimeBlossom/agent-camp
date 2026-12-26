'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const HELD_CLOCK = path.join(__dirname, '..', 'test-support', 'held-clock.cjs');
// Below the suite's --test-timeout, which ends the whole file without naming the test or aborting its t.signal.
const HELD_TEST_TIMEOUT_MS = Number(process.env.HIVE_SEND_HELD_TIMEOUT_MS) || 20_000;

const { HiveManager } = loadTs('src/main/hive.ts');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-send-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'sender', name: 'Sender', provider: 'codex', cwd: home });
  await hive.ensureAgent({ id: 'receiver', name: 'Receiver', provider: 'codex', cwd: home });
  const root = path.join(home, 'hive');
  const agentDir = path.join(root, 'agents', 'sender');
  return { hive, root, agentDir, send: path.join(root, 'bin', 'runtime', 'hive-send'), signal: t.signal };
}

async function invoke(send, agentDir, args, onStart, { env = {}, stdio, signal } = {}) {
  const child = spawn(send, args, { env: { ...process.env, AGENT_DIR: agentDir, HIVE_ROOT: path.dirname(path.dirname(agentDir)), ...env }, stdio, signal });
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

const hasRequest = (outbox) => fs.readdirSync(outbox).some((name) => name.endsWith('.json'));

/**
 * Runs hive-send with its clock held and calls route() once the child has made its request and `ready` polls for the
 * receipt, or has exited without them. The clock is released afterwards, so a child left without a receipt times out.
 * A heldTest that times out aborts f.signal, which kills the child and so ends the wait.
 */
function invokeRouted(f, args, route, ready = 0) {
  const outbox = path.join(f.agentDir, 'outbox');
  const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(HELD_CLOCK)}` };
  return invoke(f.send, f.agentDir, args, async (child) => {
    let polls = 0;
    let exited = false;
    child.on('message', (m) => { polls = m.poll; });
    child.on('close', () => { exited = true; });
    child.on('error', () => { exited = true; });
    try {
      await until(() => exited || (polls >= ready && hasRequest(outbox)));
      route(outbox);
    } finally { if (child.connected) child.send({ release: true }); }
  }, { env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], signal: f.signal });
}

/** A test that runs a held child: it needs its own timeout, see HELD_TEST_TIMEOUT_MS. */
const heldTest = (name, body) => test(name, { timeout: HELD_TEST_TIMEOUT_MS }, body);

test('bootstrap installs an executable hive-send companion', async (t) => {
  const f = await fixture(t);
  assert.ok(fs.existsSync(f.send), 'bin/runtime/hive-send exists');
  assert.ok(fs.statSync(f.send).mode & 0o111, 'hive-send is executable');
});

heldTest('hive-send returns one correlated delivery after the router consumed its outbox file', async (t) => {
  const f = await fixture(t);
  const outboxFile = path.join(f.agentDir, 'outbox');
  const result = await invokeRouted(f, ['receiver', 'inform', 'hello', 'body', '--timeout-ms', '2000'], () => f.hive.routeOnce());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^delivered [^\s]+ to receiver\n$/);
  assert.equal(fs.readdirSync(outboxFile).filter((name) => name.endsWith('.json')).length, 0, 'the outbox file was already consumed');
  const id = result.stdout.split(' ')[1];
  const receipt = path.join(outboxFile, '.receipts', `${id}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), { id, outcome: 'delivered', to: 'receiver' });
  f.hive.routeOnce();
  assert.equal(fs.readFileSync(receipt, 'utf8').includes('delivered'), true, 'a second drain does not redeliver');
});

heldTest('hive-send reports a correlated no-inbox refusal instead of an ambiguous missing file', async (t) => {
  const f = await fixture(t);
  const result = await invokeRouted(f, ['not-on-floor', 'inform', 'hello', 'body', '--timeout-ms', '2000'], () => f.hive.routeOnce());
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^refused [^\s]+: no agent "not-on-floor"\n$/);
});

heldTest('hive-send accepts a receipt routed after its own deadline has passed', async (t) => {
  const f = await fixture(t);
  // A second receipt poll is at least 50 ms after the first, so a 1 ms deadline is behind the child by then.
  const result = await invokeRouted(f, ['receiver', 'inform', 'hello', 'body', '--timeout-ms', '1'], () => f.hive.routeOnce(), 2);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^delivered [^\s]+ to receiver\n$/);
});

heldTest('hive-send times out rather than hangs on a receipt it cannot read', async (t) => {
  const f = await fixture(t);
  const result = await invokeRouted(f, ['receiver', 'inform', 'hello', 'body', '--timeout-ms', '1'], (outbox) => {
    const [request] = fs.readdirSync(outbox).filter((name) => name.endsWith('.json'));
    fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
    fs.writeFileSync(path.join(outbox, '.receipts', request), '{');
  });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /^timeout [^\s]+: no correlated receipt/);
});

// Only the nested run below sets the variable: this test can end no other way than by its own timeout.
if (process.env.HIVE_SEND_HELD_TIMEOUT_MS) heldTest('never-ready probe', async (t) => {
  const f = await fixture(t);
  await invokeRouted(f, ['receiver', 'inform', 'hello', 'body'], () => process.stdout.write('held wait ended\n'), Infinity);
});

test('a held wait that never comes true is ended by its own test timeout, with its child', () => {
  const env = { ...process.env, HIVE_SEND_HELD_TIMEOUT_MS: '5000' };
  delete env.NODE_TEST_CONTEXT;
  // Run without --test-timeout and as one process, so only heldTest's timeout can end it and the kill leaves no runner.
  const run = spawnSync(process.execPath, ['--test-name-pattern=never-ready probe', __filename], { env, encoding: 'utf8', timeout: 40_000 });
  assert.equal(run.status, 1, `${run.signal}\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /held wait ended/);
  assert.match(run.stdout, /test timed out after 5000ms/);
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
