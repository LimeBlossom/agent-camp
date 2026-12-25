'use strict';

// camp-codex-inbox-ack-one-call step 2: filing a handled inbox message costs one call.
// Camp's agent guard refuses `unlink "$AGENT_DIR/inbox/..."`, so a Codex worker spent
// cp, cmp and unlink as separate calls. `hive-ack <id>...` (on every agent's PATH in
// <hive>/bin/runtime) moves the files into inbox/.done and checks the move in one call.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { WORKER_WAKE_NUDGE } = loadTs('src/main/workerWake.ts');
const { inboxNudgeText } = loadTs('src/shared/hiveNudge.ts');

async function hiveIn(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-ack-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'bulb-1', name: 'Bulb', provider: 'codex', cwd: home });
  const root = path.join(home, 'hive');
  const agentDir = path.join(root, 'agents', 'bulb-1');
  const ack = path.join(root, 'bin', 'runtime', 'hive-ack');
  const put = (id) => fs.writeFileSync(path.join(agentDir, 'inbox', `${id}.json`), JSON.stringify({ id, act: 'inform' }));
  const run = (...args) => spawnSync(ack, args, { encoding: 'utf8', env: { ...process.env, AGENT_DIR: agentDir } });
  const pending = () => fs.readdirSync(path.join(agentDir, 'inbox')).filter((f) => f.endsWith('.json')).sort();
  const done = () => (fs.existsSync(path.join(agentDir, 'inbox', '.done')) ? fs.readdirSync(path.join(agentDir, 'inbox', '.done')).sort() : []);
  return { home, hive, root, agentDir, ack, put, run, pending, done };
}

test('bootstrap writes an executable hive-ack on the agents\' PATH dir', async (t) => {
  const h = await hiveIn(t);
  assert.ok(fs.existsSync(h.ack), 'bin/runtime/hive-ack exists');
  assert.ok(fs.statSync(h.ack).mode & 0o111, 'hive-ack is executable');
});

test('one hive-ack call files several messages, by id or by file name', async (t) => {
  const h = await hiveIn(t);
  h.put('m1'); h.put('m2'); h.put('m3');
  const r = h.run('m1', 'm2.json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(h.pending(), ['m3.json']);
  assert.deepEqual(h.done(), ['m1.json', 'm2.json']);
  assert.match(r.stdout, /m1/);
  assert.match(r.stdout, /m2/);
});

test('acking an already-filed message succeeds and leaves it filed', async (t) => {
  const h = await hiveIn(t);
  h.put('m1');
  assert.equal(h.run('m1').status, 0);
  const again = h.run('m1');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(h.done(), ['m1.json']);
});

test('an unknown id fails loudly and still files the known ones', async (t) => {
  const h = await hiveIn(t);
  h.put('m1');
  const r = h.run('m1', 'nope');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nope/);
  assert.deepEqual(h.done(), ['m1.json']);
});

test('ids are names inside the inbox, never paths', async (t) => {
  const h = await hiveIn(t);
  fs.writeFileSync(path.join(h.agentDir, 'memory.md'), 'keep');
  for (const bad of ['../memory.md', '../memory', '/etc/passwd', 'a/b']) {
    const r = h.run(bad);
    assert.notEqual(r.status, 0, bad);
  }
  assert.equal(fs.readFileSync(path.join(h.agentDir, 'memory.md'), 'utf8'), 'keep');
});

test('no arguments or no AGENT_DIR is a usage error', async (t) => {
  const h = await hiveIn(t);
  assert.equal(h.run().status, 2);
  const env = { ...process.env }; delete env.AGENT_DIR;
  assert.equal(spawnSync(h.ack, ['m1'], { encoding: 'utf8', env }).status, 2);
});

test('Camp\'s agent guard lets hive-ack through', async (t) => {
  const h = await hiveIn(t);
  const server = new HookServer(h.hive, () => null, () => ({ notifications: false }));
  const r = await server.handle({
    hook_event_name: 'PreToolUse', agent_id: 'bulb-1', session_id: 's1', cwd: h.home,
    tool_name: 'Bash', tool_input: { command: 'hive-ack 2026-11-30T01-48-04-180Z-9c73ac' }
  });
  assert.notEqual(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision, 'deny');
});

test('the wake nudges tell workers to ack with hive-ack as the session prompt says', async (t) => {
  assert.match(WORKER_WAKE_NUDGE, /ack with hive-ack as your session prompt says/);
  assert.match(inboxNudgeText(['m1']), /ack with hive-ack as your session prompt says/);
  const h = await hiveIn(t);
  assert.match(fs.readFileSync(path.join(h.root, 'PROTOCOL.md'), 'utf8'), /hive-ack <id>/);
  const home = path.dirname(h.root);
  for (const isGod of [false, true]) {
    const prompt = new HiveManager(() => home).injectedPrompt({ id: 'bulb-1', name: 'Bulb', provider: 'codex', cwd: home, isGod }, path.join(h.root, 'agents', 'bulb-1'), h.root, false, false, undefined, '');
    const rule1 = prompt.split('\n').find((l) => l.includes('1. At the START of a task'));
    assert.match(rule1, /hive-ack <id>/, 'the start-of-task rule in every agent prompt names hive-ack');
  }
});
