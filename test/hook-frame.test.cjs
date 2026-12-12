'use strict';
/**
 * Card 2402: every hook shim builds its frame from HookPayload's declared fields (hookFrame.ts),
 * so a PostToolUse carrying a megabyte image still reaches handle(), a long Write still gets the
 * guard's decision, and a frame the server still rejects is logged with its sender and, for a
 * PreToolUse, denied instead of silently allowed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { Notification: class { static isSupported() { return false; } } }
};

const { HiveManager, HOOK_SHIM_SOURCES } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { HOOK_FRAME_JS, HOOK_PAYLOAD_FIELDS, MAX_HOOK_FRAME_BYTES } = loadTs('src/main/hookFrame.ts');

const { excerptToolOutput, TOOL_OUTPUT_DIR } = loadTs('src/main/contextSavers.ts');

const AGENT = 'w-1';
const IMAGE_BYTES = 1024 * 1024;
const WRITE_BYTES = 400 * 1024;
const SHIM_TIMEOUT_MS = 8000;
const STDIN_SHIMS = { cth: 'cth-hook.cjs', agy: 'agy-hook.cjs', gemini: 'gemini-hook.cjs', grok: 'grok-hook.cjs' };

/** HookPayload's field names, read from the interface in hooks.ts. */
function declaredFields() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'hooks.ts'), 'utf8');
  const start = src.indexOf('interface HookPayload {');
  assert.notEqual(start, -1, 'HookPayload interface not found');
  const body = src.slice(start, src.indexOf('\n}', start));
  return [...body.matchAll(/^ {2}([a-z_]+)\??:/gm)].map((m) => m[1]);
}
const DECLARED = new Set(declaredFields());

function base(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

/** A HookServer whose handle() only records what reached it. */
async function recordingServer(t) {
  const dir = base(t, 'md-hook-frame-');
  const sock = path.join(dir, 'hooks.sock');
  const routed = [];
  const logs = [];
  const server = new HookServer({ sockPath: () => sock, appendLog: (e) => logs.push(e) }, () => null, () => ({ notifications: false }));
  server.handle = (payload) => { routed.push(payload); return {}; };
  server.start();
  if (!server.server.listening) await once(server.server, 'listening');
  t.after(() => server.stop());
  return { dir, sock, routed, logs };
}

/** A real HookServer on a real floor, so PreToolUse runs the guard chain. */
async function floorServer(t) {
  const home = base(t, 'md-hook-frame-floor-');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: AGENT, name: 'W', provider: 'claude', cwd: home });
  const logs = [];
  const appendLog = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { logs.push(e); return appendLog(e); };
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  server.start();
  if (!server.server.listening) await once(server.server, 'listening');
  t.after(() => server.stop());
  return { dir: home, sock: hive.sockPath(), server, logs };
}

/** Runs one stdin shim as Claude (or the other CLI) would and returns what it printed. */
async function runShim(dir, sock, name, input, argv = []) {
  const file = path.join(dir, STDIN_SHIMS[name]);
  fs.writeFileSync(file, HOOK_SHIM_SOURCES[name]);
  const child = spawn(process.execPath, [file, ...argv], {
    // TMPDIR follows the suite's per-run folder: the shim saves an oversized output there, and the saver only adopts a save directly in its own tmpdir().
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HIVE_SOCK: sock, AGENT_ID: AGENT },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stdin.end(JSON.stringify(input));
  const timer = setTimeout(() => child.kill(), SHIM_TIMEOUT_MS);
  const [code] = await once(child, 'exit');
  clearTimeout(timer);
  return { code, stdout };
}

const pngBase64 = (bytes) => Buffer.alloc(bytes, 7).toString('base64');

function assertDeclaredOnly(frame, who) {
  const extra = Object.keys(frame).filter((k) => !DECLARED.has(k));
  assert.deepEqual(extra, [], who + ' forwarded fields HookPayload does not declare');
}

test('the shim allowlist is exactly the fields HookPayload declares', () => {
  assert.deepEqual([...HOOK_PAYLOAD_FIELDS].sort(), [...DECLARED].sort());
  assert.deepEqual(HOOK_PAYLOAD_FIELDS.slice(0, 2), ['hook_event_name', 'agent_id'], 'the sender must lead the frame');
});

test('every shim writes to the hook socket only through the frame builder', () => {
  assert.deepEqual(Object.keys(HOOK_SHIM_SOURCES).sort(), ['agy', 'cth', 'gemini', 'grok', 'opencode', 'pi', 'proxy']);
  for (const [name, src] of Object.entries(HOOK_SHIM_SOURCES)) {
    assert.ok(src.includes(HOOK_FRAME_JS), name + ' does not carry the frame builder');
    const own = src.replace(HOOK_FRAME_JS, '');
    const opens = [...own.matchAll(/createConnection\(/g)];
    for (const m of opens) {
      const line = own.slice(m.index, own.indexOf('\n', m.index));
      assert.match(line, /campFrame\(/, name + ' sends a frame without campFrame: ' + line);
    }
    assert.ok(opens.length > 0 || own.includes('campRequest('), name + ' never sends a frame');
  }
});

test('a PostToolUse with a 1 MB image reaches handle() with tool_name and tool_input intact', async (t) => {
  const { dir, sock, routed, logs } = await recordingServer(t);
  const tool_input = { file_path: '/work/shot.png' };
  const image = { type: 'image', file: { base64: pngBase64(IMAGE_BYTES), type: 'image/png' } };
  const claude = { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Glob', tool_input, tool_response: image, tool_use_id: 'toolu_1', permission_mode: 'default', not_declared: 'x' };
  const gemini = { hook_event_name: 'AfterTool', session_id: 's2', tool_name: 'Glob', tool_input, tool_response: image, timestamp: 'now' };
  const repl = { ...claude, tool_name: 'REPL', tool_input: { code: 'await Read({file_path})' }, tool_response: { result: '', images: [image] } };

  for (const [name, input] of [['cth', claude], ['gemini', gemini], ['cth', repl]]) {
    const before = routed.length;
    const { code } = await runShim(dir, sock, name, input);
    assert.equal(code, 0);
    assert.equal(routed.length, before + 1, name + ' frame did not reach handle()');
    const got = routed[before];
    assert.equal(got.hook_event_name, 'PostToolUse');
    assert.equal(got.agent_id, AGENT);
    assert.equal(got.tool_name, input.tool_name);
    assert.deepEqual(got.tool_input, input.tool_input);
    assert.equal(got.tool_response, undefined, 'the image response must not be forwarded');
    assertDeclaredOnly(got, name);
  }
  assert.deepEqual(routed[2].truncated, ['tool_response'], 'a REPL response dropped for size is named');
  assert.equal(routed[0].truncated, undefined, 'a Read response Camp never reads is dropped without a cut note');
  assert.deepEqual(logs.filter((l) => l.kind === 'hook-frame-rejected'), []);
});

test('a small Bash or REPL response still reaches the context savers; a Bash image does not', async (t) => {
  const { dir, sock, routed } = await recordingServer(t);
  const bash = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a\nb', stderr: '', interrupted: false } };
  await runShim(dir, sock, 'cth', bash);
  await runShim(dir, sock, 'cth', { ...bash, tool_response: { stdout: pngBase64(64), isImage: true } });
  assert.deepEqual(routed[0].tool_response, bash.tool_response);
  assert.equal(routed[1].tool_response, undefined);
});

test('the other CLIs\' shims forward only declared fields, with the sender first', async (t) => {
  const { dir, sock, routed } = await recordingServer(t);
  await runShim(dir, sock, 'agy', { conversationId: 'c1', toolCall: { name: 'write_file', args: { path: '/w/a.txt', content: 'x'.repeat(WRITE_BYTES) } } }, ['PreToolUse']);
  await runShim(dir, sock, 'grok', { hookEventName: 'post_tool_use', sessionId: 'g1', toolName: 'edit', toolInput: { path: '/w/b.txt', new: 'y'.repeat(WRITE_BYTES) } });
  assert.equal(routed.length, 2);
  for (const got of routed) {
    assertDeclaredOnly(got, got.provider);
    assert.deepEqual(Object.keys(got).slice(0, 2), ['hook_event_name', 'agent_id']);
    assert.ok(Buffer.byteLength(JSON.stringify(got)) <= MAX_HOOK_FRAME_BYTES);
  }
  assert.equal(routed[0].tool_input.path, '/w/a.txt');
  assert.deepEqual(routed[0].truncated, ['tool_input.content']);
  assert.equal(routed[1].tool_input.path, '/w/b.txt');
  assert.deepEqual(routed[1].truncated, ['tool_input.new']);
});

test('a PreToolUse Write with 400 KB content gets the guard decision', async (t) => {
  const { dir, sock, server, logs } = await floorServer(t);
  const file_path = path.join(dir, 'agents', AGENT, 'outbox', 'big.json');
  const seen = [];
  const reason = 'write guard saw it';
  server.bossTaskEditDecisionFor = (agentId, p) => {
    seen.push(p);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  };
  const { stdout } = await runShim(dir, sock, 'cth', { hook_event_name: 'PreToolUse', session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path, content: 'z'.repeat(WRITE_BYTES) } });
  assert.equal(seen.length, 1, 'the Write never reached the guard');
  assert.equal(seen[0].tool_input.file_path, file_path);
  assert.deepEqual(seen[0].truncated, ['tool_input.content']);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason, reason);
  assert.ok(logs.some((l) => l.kind === 'hook-frame-truncated' && l.agentId === AGENT && l.event === 'PreToolUse' && l.tool === 'Write'));
  assert.ok(!logs.some((l) => l.kind === 'hook-frame-rejected'));
});

test('a shell command cut to fit is denied, never allowed unchecked', async (t) => {
  const { dir, sock } = await floorServer(t);
  const { stdout } = await runShim(dir, sock, 'cth', { hook_event_name: 'PreToolUse', session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'echo ' + 'q'.repeat(WRITE_BYTES) } });
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /hook limit/);
});

test('a frame still over the limit is logged with its sender, and its PreToolUse is denied', async (t) => {
  const { dir, sock, routed, logs } = await recordingServer(t);
  const uncuttable = { values: Array.from({ length: 60000 }, (_, i) => 100000 + i) };
  const pre = await runShim(dir, sock, 'cth', { hook_event_name: 'PreToolUse', tool_name: 'mcp__big__call', tool_input: uncuttable });
  const post = await runShim(dir, sock, 'cth', { hook_event_name: 'PostToolUse', tool_name: 'mcp__big__call', tool_input: uncuttable });
  assert.deepEqual(routed, []);
  const rejected = logs.filter((l) => l.kind === 'hook-frame-rejected');
  assert.deepEqual(rejected.map((l) => [l.agentId, l.event]), [[AGENT, 'PreToolUse'], [AGENT, 'PostToolUse']]);
  const deny = JSON.parse(pre.stdout).hookSpecificOutput;
  assert.equal(deny.permissionDecision, 'deny');
  assert.match(deny.permissionDecisionReason, /over Camp's \d+-byte limit/);
  assert.equal(post.stdout, '', 'a PostToolUse has nothing to deny');
});

test('no Camp socket still exits quietly', async (t) => {
  const dir = base(t, 'md-hook-frame-nosock-');
  const { code, stdout } = await runShim(dir, path.join(dir, 'absent.sock'), 'cth', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(code, 0);
  assert.equal(stdout, '');
});

test('card 2458: a 300 KB Bash stdout reaches handle() cut, with its whole text saved and found by the saver', async (t) => {
  const { dir, sock, routed } = await recordingServer(t);
  const big = Array.from({ length: 30000 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(4)).join('\n');
  assert.ok(big.length > MAX_HOOK_FRAME_BYTES);
  const scratch = path.join(dir, 'scratch');
  const payload = { hook_event_name: 'PostToolUse', tool_use_id: 'toolu_big', scratchpad_dir: scratch, tool_name: 'Bash', tool_input: { command: 'seq' }, tool_response: { stdout: big, stderr: 'e', interrupted: false } };
  await runShim(dir, sock, 'cth', payload);
  assert.equal(routed.length, 1);
  const got = routed[0];
  assert.ok(got.tool_response, 'tool_response was dropped');
  assert.ok(got.tool_response.stdout.length < 10000);
  assert.equal(got.tool_response.stderr, 'e');
  assert.ok(got.saved_output.stdout.file);
  const shown = excerptToolOutput(got);
  const m = /whole output: (\S+)/.exec(shown.stdout);
  assert.ok(m, 'no saved path in the excerpt');
  assert.equal(m[1], path.join(scratch, TOOL_OUTPUT_DIR, 'toolu_big-stdout.txt'));
  assert.equal(fs.readFileSync(m[1], 'utf8'), big);
  assert.ok(shown.stdout.startsWith('line 0 '));
  assert.ok(shown.stdout.endsWith('line 29999 xxxx'));
  assert.equal(fs.existsSync(got.saved_output.stdout.file), false, 'temp save was not moved');
});

test('card 2458: a small Bash stdout reaches handle() unchanged, with no saved_output', async (t) => {
  const { dir, sock, routed } = await recordingServer(t);
  const payload = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'y'.repeat(20000), stderr: '' } };
  await runShim(dir, sock, 'cth', payload);
  assert.deepEqual(routed[0].tool_response, payload.tool_response);
  assert.equal(routed[0].saved_output, undefined);
});
