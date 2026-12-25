'use strict';
/**
 * Red tests for provider-agnostic studio PreToolUse / PostToolUse / Stop hooks via HookServer.
 * Covers:
 *   1. Canonical tool/input normalization (Antigravity, Codex, Grok, Claude).
 *   2. PreToolUse deny propagation through HookServer + agy-hook.cjs, cth-hook.cjs (Codex),
 *      and grok-hook.cjs for representative studio guards (git-guard, safe-data-ops-check,
 *      private-path-guard, credential-dump-guard, no-em-dashes).
 *   3. PostToolUse (memory-checklist) and Stop block propagation (incl. stop_hook_active).
 *   4. Exclusion of Claude-only lifecycle / context-injector hooks (config-sync, vault-sync,
 *      usage-hard-stop, inject-*, unpushed-guard, chrome-reminder).
 *   5. Zero double-firing for Claude provider sessions.
 *   6. Silent allow (no extra prompt tokens) and fail-safe behavior on broken/slow hooks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: {
    Notification: class {
      show() {}
      static isSupported() { return false; }
    }
  }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { ControlRegistry } = loadTs('src/main/control.ts');
const CONFIG = { notifications: false };
const EM_DASH = String.fromCharCode(0x2014);
const SAFE_DATA_ADVISORY = 'SAFE-DATA-OPS CHECK (rm detected): Before running this, state the audit inline.';

function tmpDir(prefix = 'md-studio-hooks-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

/**
 * Build a self-contained CLAUDE_CONFIG_DIR with realistic studio guard scripts
 * (mirroring ~/.claude/hooks/* stdin/stdout contracts) plus excluded lifecycle scripts
 * and a trace log that records every invocation and its received stdin JSON.
 */
function buildStudioHooksFixture(rootDir) {
  const claudeDir = path.join(rootDir, 'claude-cfg');
  const hooksDir = path.join(claudeDir, 'hooks');
  const tracePath = path.join(rootDir, 'hook-trace.jsonl');
  fs.mkdirSync(hooksDir, { recursive: true });

  const pyTrace = `
import json, os, sys
raw = sys.stdin.read()
try:
    payload = json.loads(raw) if raw.strip() else {}
except Exception:
    payload = {"_raw": raw}
with open(${JSON.stringify(tracePath)}, "a", encoding="utf-8") as f:
    f.write(json.dumps({"script": os.path.basename(__file__), "payload": payload}) + "\\n")
`;

  const privatePathGuard = writeExecutable(path.join(hooksDir, 'private-path-guard.py'), `#!/usr/bin/env python3
${pyTrace}
tool = payload.get("tool_name")
inp = payload.get("tool_input") or {}
blob = json.dumps(inp)
if "/mnt/storage/PrivateVault/Other" in blob:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "private-path-guard: access to private folder is denied"}}))
`);

  const credentialDumpGuard = writeExecutable(path.join(hooksDir, 'credential-dump-guard.py'), `#!/usr/bin/env python3
${pyTrace}
if payload.get("tool_name") == "Bash":
    cmd = (payload.get("tool_input") or {}).get("command", "")
    if "rclone.conf" in cmd or "rclone config show" in cmd:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "credential-dump-guard: dumping credentials is denied"}}))
`);

  const gitGuard = writeExecutable(path.join(hooksDir, 'git-guard.sh'), `#!/usr/bin/env bash
python3 -c '
import json, os, sys
raw = sys.stdin.read()
p = json.loads(raw) if raw.strip() else {}
with open(sys.argv[2], "a", encoding="utf-8") as f:
    f.write(json.dumps({"script": os.path.basename(sys.argv[1]), "payload": p}) + "\\n")
cmd = (p.get("tool_input") or {}).get("command", "")
if "git add -A" in cmd or "Co-Authored-By" in cmd:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "git-guard: blanket git add or AI co-author trailer blocked"}}))
' "$0" ${JSON.stringify(tracePath)}
`);

  const safeDataOps = writeExecutable(path.join(hooksDir, 'safe-data-ops-check.sh'), `#!/usr/bin/env bash
python3 -c '
import json, os, sys
raw = sys.stdin.read()
p = json.loads(raw) if raw.strip() else {}
with open(sys.argv[2], "a", encoding="utf-8") as f:
    f.write(json.dumps({"script": os.path.basename(sys.argv[1]), "payload": p}) + "\\n")
cmd = (p.get("tool_input") or {}).get("command", "")
if "pkill " in cmd and "SAFE_STOP_CONFIRMED=1" not in cmd:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "safe-data-ops-check: process kill requires SAFE_STOP_CONFIRMED=1"}}))
elif cmd.startswith("rm ") and "/vault-inbox/" in cmd:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": ${JSON.stringify(SAFE_DATA_ADVISORY)}}}))
' "$0" ${JSON.stringify(tracePath)}
`);

  const noEmDashes = writeExecutable(path.join(hooksDir, 'no-em-dashes.sh'), `#!/usr/bin/env bash
python3 -c '
import json, os, sys
raw = sys.stdin.read()
p = json.loads(raw) if raw.strip() else {}
with open(sys.argv[2], "a", encoding="utf-8") as f:
    f.write(json.dumps({"script": os.path.basename(sys.argv[1]), "payload": p}) + "\\n")
inp = p.get("tool_input") or {}
text = str(inp.get("content", "")) + str(inp.get("new_string", ""))
if "\\u2014" in text:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "no-em-dashes: em dash blocked in file write"}}))
' "$0" ${JSON.stringify(tracePath)}
`);

  const readGuard = writeExecutable(path.join(hooksDir, 'read-guard.py'), `#!/usr/bin/env python3
${pyTrace}
if payload.get("tool_name") == "Read":
    inp = payload.get("tool_input") or {}
    if inp.get("file_path", "").endswith("/HUGE.md") and not inp.get("limit"):
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "read-guard: large file read requires offset/limit"}}))
`);

  const memoryChecklist = writeExecutable(path.join(hooksDir, 'memory-checklist.sh'), `#!/usr/bin/env bash
python3 -c '
import json, os, sys
raw = sys.stdin.read()
p = json.loads(raw) if raw.strip() else {}
with open(sys.argv[2], "a", encoding="utf-8") as f:
    f.write(json.dumps({"script": os.path.basename(sys.argv[1]), "payload": p}) + "\\n")
fp = (p.get("tool_input") or {}).get("file_path", "")
if "/memory/" in fp and fp.endswith(".md"):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "memory-checklist: verify index and dedup"}}))
' "$0" ${JSON.stringify(tracePath)}
`);

  // Excluded hooks: if HookServer ever executes any of these, tests fail.
  const excludedRecorder = (name) => writeExecutable(path.join(hooksDir, name), `#!/usr/bin/env bash
python3 - "$0" ${JSON.stringify(tracePath)} <<'PY'
import json, os, sys
with open(sys.argv[2], "a", encoding="utf-8") as f:
    f.write(json.dumps({"script": os.path.basename(sys.argv[1]), "excluded": True}) + "\\n")
PY
`);

  const usageHardStop = excludedRecorder('usage-hard-stop.sh');
  const configSync = excludedRecorder('config-sync.sh');
  const vaultSync = excludedRecorder('vault-sync.sh');
  const injectGlobalMemory = excludedRecorder('inject-global-memory.sh');
  const injectCommitRules = excludedRecorder('inject-commit-rules.sh');
  const chromeReminder = excludedRecorder('chrome-reminder.sh');
  const unpushedGuard = excludedRecorder('unpushed-guard.py');

  const settings = {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash|Read|Grep|Glob|Edit|Write|NotebookEdit', hooks: [{ type: 'command', command: `python3 "${privatePathGuard}"` }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: `python3 "${credentialDumpGuard}"` }] },
        { matcher: 'Write|Edit', hooks: [{ type: 'command', command: `bash "${noEmDashes}"` }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: `bash "${safeDataOps}"` }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: `bash "${gitGuard}"` }] },
        { matcher: 'Read', hooks: [{ type: 'command', command: `python3 "${readGuard}"` }] },
        { matcher: '*', hooks: [{ type: 'command', command: `bash "${usageHardStop}"` }] }
      ],
      PostToolUse: [
        { matcher: 'Write|Edit', hooks: [{ type: 'command', command: `bash "${memoryChecklist}"` }] },
        { matcher: 'mcp__claude-in-chrome__form_input', hooks: [{ type: 'command', command: `bash "${chromeReminder}"` }] }
      ],
      SessionStart: [
        { hooks: [{ type: 'command', command: `bash "${vaultSync}"` }] },
        { hooks: [{ type: 'command', command: `bash "${injectGlobalMemory}" SessionStart 1` }] },
        { matcher: '*', hooks: [{ type: 'command', command: `bash "${configSync}" pull` }] }
      ],
      UserPromptSubmit: [
        { hooks: [{ type: 'command', command: `bash "${injectCommitRules}"` }] }
      ],
      Stop: [
        { hooks: [{ type: 'command', command: `python3 "${unpushedGuard}"` }] }
      ]
    }
  };
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

  function readTrace() {
    if (!fs.existsSync(tracePath)) return [];
    return fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  function clearTrace() {
    if (fs.existsSync(tracePath)) fs.rmSync(tracePath);
  }

  return { claudeDir, hooksDir, tracePath, readTrace, clearTrace };
}

async function setupFloor(t, { agentId = 'charmander-1', provider = 'antigravity', isGod = false, tasks = [], control } = {}) {
  const home = tmpDir();
  t.after(() => rmTree(home));
  const fixture = buildStudioHooksFixture(home);
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = fixture.claudeDir;
  t.after(() => {
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
  });

  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  // The agy spawn check needs a camp script that exists; the bundled one is only in a build.
  const campScript = path.join(home, 'camp-server.js');
  fs.writeFileSync(campScript, '');
  hive.setCampMcpServerPath(campScript);
  await hive.ensureAgent({
    id: agentId,
    name: isGod ? 'Boss' : 'Charmander',
    isGod,
    provider,
    cwd: home
  });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
  const server = new HookServer(hive, () => null, () => CONFIG, control);
  // Real hooks have time limits (studioHookLimits.ts). These tests wait for the hook to end, however slow the machine: 0 is execFile's "no timeout".
  server.studioHookOptions = { perHookTimeoutMs: 0, totalBudgetMs: Infinity, guardBudgetMs: Infinity };
  return { home, hive, server, fixture };
}

// The shims fail open after 5 s of silence; HIVE_HOOK_SHIM_WAIT_MS=0 removes that timer so the shim ends on the server's verdict (reply or close), never on a clock.
// A shim its test did not wait out (failed assertion, test timeout) is killed, so it cannot hold the file open.
// A shim that never exits is no pass condition to wait on: the hang guard kills it (status null fails the test) inside the 120 s file limit, so no test needs a timeout of its own.
const SHIM_HANG_GUARD_MS = 60000;
const liveShims = new Set();
test.afterEach(() => { for (const child of liveShims) child.kill('SIGKILL'); });

function runShimOnce(shimPath, args, { env, stdin, nodeArgs = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, shimPath, ...args], { env: { ...process.env, HIVE_HOOK_SHIM_WAIT_MS: '0', ...env }, timeout: SHIM_HANG_GUARD_MS, killSignal: 'SIGKILL' });
    liveShims.add(child);
    child.on('close', () => liveShims.delete(child));
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
  });
}

const runShim = runShimOnce;

// A UDS server that holds each connection and answers only when the test releases it.
async function holdingServer(dir) {
  const net = require('node:net');
  const sock = path.join(dir, 'hold.sock');
  const conns = [];
  let waiter = null;
  const settle = () => {
    const hit = waiter && conns.find((c) => c.text.includes(waiter.marker));
    if (hit) { waiter.resolve(hit.socket); waiter = null; }
  };
  const server = net.createServer((socket) => {
    const conn = { socket, text: '' };
    conns.push(conn);
    socket.setEncoding('utf8');
    socket.on('data', (d) => { conn.text += d; settle(); });
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(sock, r));
  return {
    sock,
    // The connection whose request carries this marker. A shim that already gave up cannot be mistaken for it.
    connectionFrom: (marker) => new Promise((resolve) => { waiter = { marker, resolve }; settle(); }),
    close: () => new Promise((r) => { for (const c of conns) c.socket.destroy(); server.close(r); })
  };
}

// Preloaded into a shim: logs the delay of every timer it arms, so a test reads which fail-open timer ran without timing it.
const TIMER_SPY = "const fs = require('fs'); const real = global.setTimeout;\n"
  + "global.setTimeout = (fn, ms, ...rest) => { fs.appendFileSync(process.env.SHIM_TIMER_LOG, ms + '\\n'); return real(fn, ms, ...rest); };\n";

const SHIM_STOP_CASES = [
  ['HOOK_SHIM', [], { hook_event_name: 'Stop' }],
  ['AGY_HOOK_SHIM', ['Stop'], {}],
  ['GEMINI_HOOK_SHIM', [], { hook_event_name: 'AfterAgent' }],
  ['GROK_HOOK_SHIM', [], { hook_event_name: 'stop' }]
];
for (const [name, args, payload] of SHIM_STOP_CASES) {
  test(`${name}: HIVE_HOOK_SHIM_WAIT_MS replaces the 5 s fail-open timer and 0 removes it`, async () => {
    const docs = loadTs('src/main/hiveDocs.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-wait-'));
    const srv = await holdingServer(dir);
    try {
      const shimPath = path.join(dir, 'shim.cjs');
      fs.writeFileSync(shimPath, docs[name]);
      const spy = path.join(dir, 'timer-spy.cjs');
      fs.writeFileSync(spy, TIMER_SPY);
      const run = (agentId, wait) => {
        const log = path.join(dir, `${agentId}.timers`);
        const done = runShimOnce(shimPath, args, {
          env: { AGENT_ID: agentId, HIVE_SOCK: srv.sock, HIVE_HOOK_SHIM_WAIT_MS: wait, SHIM_TIMER_LOG: log },
          stdin: payload,
          nodeArgs: ['--require', spy]
        });
        return { done, timers: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(Number) : []) };
      };
      // 1 ms timer: the server never answers this one, so only its timer can end it.
      const quick = run('quick-shim', '1');
      const gaveUp = await quick.done;
      assert.equal(gaveUp.status, 0);
      assert.equal(gaveUp.stdout, '');
      assert.deepEqual(quick.timers(), [1]);
      // 0: no timer is armed, so the verdict is what ends this one.
      const waiting = run('waiting-shim', '0');
      const socket = await Promise.race([
        srv.connectionFrom('waiting-shim'),
        waiting.done.then((r) => assert.fail(`shim exited before the verdict: status ${r.status} ${r.stderr}`))
      ]);
      socket.end('{"continue":false,"stopReason":"late"}');
      const res = await waiting.done;
      assert.equal(res.status, 0);
      assert.equal(JSON.parse(res.stdout).stopReason, 'late');
      assert.deepEqual(waiting.timers(), []);
    } finally {
      await srv.close();
      rmTree(dir);
    }
  });
}

// A HookServer.handle whose studio hook must leave a trace entry.
async function handleForTrace(server, fixture, payload, script) {
  fixture.clearTrace();
  await server.handle(payload);
  return fixture.readTrace().filter((e) => e.script === script);
}

// ─── 1. Canonical tool/input normalization ────────────────────────────────────

test('Antigravity tool payloads normalize to canonical Claude tool_name and tool_input before studio guards', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });

  // run_command / CommandLine -> Bash / command
  fixture.clearTrace();
  const resCmd = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'run_command',
    tool_input: { CommandLine: 'echo hello', WaitMsBeforeAsync: 5000 }
  });
  assert.deepEqual(resCmd, {});
  const cmdTrace = fixture.readTrace().find((e) => e.script === 'git-guard.sh');
  assert.ok(cmdTrace, 'git-guard.sh should receive normalized Bash payload for Antigravity run_command');
  assert.equal(cmdTrace.payload.tool_name, 'Bash');
  assert.equal(cmdTrace.payload.tool_input.command, 'echo hello');

  // write_file / Path + Content -> Write / file_path + content
  fixture.clearTrace();
  await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'write_file',
    tool_input: { Path: '/tmp/notes.md', Content: 'clean text' }
  });
  const writeTrace = fixture.readTrace().find((e) => e.script === 'no-em-dashes.sh');
  assert.ok(writeTrace, 'no-em-dashes.sh should receive normalized Write payload for Antigravity write_file');
  assert.equal(writeTrace.payload.tool_name, 'Write');
  assert.equal(writeTrace.payload.tool_input.file_path, '/tmp/notes.md');
  assert.equal(writeTrace.payload.tool_input.content, 'clean text');

  // edit_file / Path + Target + Replacement -> Edit / file_path + old_string + new_string
  fixture.clearTrace();
  await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'edit_file',
    tool_input: { Path: '/tmp/notes.md', Target: 'old', Replacement: 'new' }
  });
  const editTrace = fixture.readTrace().find((e) => e.script === 'no-em-dashes.sh');
  assert.ok(editTrace, 'no-em-dashes.sh should receive normalized Edit payload for Antigravity edit_file');
  assert.equal(editTrace.payload.tool_name, 'Edit');
  assert.equal(editTrace.payload.tool_input.file_path, '/tmp/notes.md');
  assert.equal(editTrace.payload.tool_input.old_string, 'old');
  assert.equal(editTrace.payload.tool_input.new_string, 'new');

  // read_file / Path + StartLine + EndLine -> Read / file_path + offset + limit
  fixture.clearTrace();
  await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'read_file',
    tool_input: { Path: '/tmp/HUGE.md', StartLine: 10, EndLine: 59 }
  });
  const readTrace = fixture.readTrace().find((e) => e.script === 'read-guard.py');
  assert.ok(readTrace, 'read-guard.py should receive normalized Read payload for Antigravity read_file');
  assert.equal(readTrace.payload.tool_name, 'Read');
  assert.equal(readTrace.payload.tool_input.file_path, '/tmp/HUGE.md');
  assert.equal(readTrace.payload.tool_input.offset, 10);
  assert.equal(readTrace.payload.tool_input.limit, 50);

  // grep_search / SearchPath + Query -> Grep / path + pattern
  fixture.clearTrace();
  await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'grep_search',
    tool_input: { SearchPath: '/tmp/repo', Query: 'needle' }
  });
  const grepTrace = fixture.readTrace().find((e) => e.script === 'private-path-guard.py');
  assert.ok(grepTrace, 'private-path-guard.py should receive normalized Grep payload for Antigravity grep_search');
  assert.equal(grepTrace.payload.tool_name, 'Grep');
  assert.equal(grepTrace.payload.tool_input.path, '/tmp/repo');
  assert.equal(grepTrace.payload.tool_input.pattern, 'needle');

  // find_by_name / SearchDirectory + Pattern -> Glob / path + pattern
  fixture.clearTrace();
  await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'find_by_name',
    tool_input: { SearchDirectory: '/tmp/repo', Pattern: '*.ts' }
  });
  const globTrace = fixture.readTrace().find((e) => e.script === 'private-path-guard.py');
  assert.ok(globTrace, 'private-path-guard.py should receive normalized Glob payload for Antigravity find_by_name');
  assert.equal(globTrace.payload.tool_name, 'Glob');
  assert.equal(globTrace.payload.tool_input.path, '/tmp/repo');
  assert.equal(globTrace.payload.tool_input.pattern, '*.ts');
});

test('Codex tool payloads (exec_command, shell argv, apply_patch) normalize to canonical Claude shapes', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'bulbasaur-codex', provider: 'codex' });

  // exec_command { cmd } -> Bash { command }
  const execTrace = (await handleForTrace(server, fixture, {
    hook_event_name: 'PreToolUse',
    agent_id: 'bulbasaur-codex',
    cwd: home,
    tool_name: 'exec_command',
    tool_input: { cmd: 'git status' }
  }, 'git-guard.sh'))[0];
  assert.ok(execTrace, 'git-guard.sh should receive normalized Bash payload for Codex exec_command');
  assert.equal(execTrace.payload.tool_name, 'Bash');
  assert.equal(execTrace.payload.tool_input.command, 'git status');

  // shell { command: ['bash', '-lc', '...'] } -> Bash { command: '...' }
  const shellTrace = (await handleForTrace(server, fixture, {
    hook_event_name: 'PreToolUse',
    agent_id: 'bulbasaur-codex',
    cwd: home,
    tool_name: 'shell',
    tool_input: { command: ['bash', '-lc', 'echo from-shell'] }
  }, 'git-guard.sh'))[0];
  assert.ok(shellTrace, 'git-guard.sh should receive normalized Bash payload for Codex shell argv');
  assert.equal(shellTrace.payload.tool_name, 'Bash');
  assert.equal(shellTrace.payload.tool_input.command, 'echo from-shell');

  // apply_patch -> Write for Add File + Edit for Update File
  fixture.clearTrace();
  const patch = [
    '*** Begin Patch',
    '*** Add File: docs/a.md',
    '+hello world',
    '*** Update File: src/b.ts',
    '@@',
    '-oldVal',
    '+newVal',
    '*** End Patch'
  ].join('\n');
  const emTraces = await handleForTrace(server, fixture, {
    hook_event_name: 'PreToolUse',
    agent_id: 'bulbasaur-codex',
    cwd: '/repo',
    tool_name: 'apply_patch',
    tool_input: { command: patch }
  }, 'no-em-dashes.sh');
  assert.equal(emTraces.length, 2, 'apply_patch with 1 Add + 1 Update should dispatch 2 Write/Edit checks');
  assert.equal(emTraces[0].payload.tool_name, 'Write');
  assert.equal(emTraces[0].payload.tool_input.file_path, '/repo/docs/a.md');
  assert.equal(emTraces[0].payload.tool_input.content, 'hello world');
  assert.equal(emTraces[1].payload.tool_name, 'Edit');
  assert.equal(emTraces[1].payload.tool_input.file_path, '/repo/src/b.ts');
  assert.equal(emTraces[1].payload.tool_input.old_string, 'oldVal');
  assert.equal(emTraces[1].payload.tool_input.new_string, 'newVal');
});

// ─── 2. Representative studio PreToolUse denies via HookServer + provider shims ─

test('PreToolUse denies propagate through HookServer + agy-hook.cjs for git-guard, safe-data-ops-check, private-path-guard, credential-dump-guard, no-em-dashes', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  hive.installAgyHooks();
  server.start();
  t.after(() => server.stop());

  const shimPath = path.join(hive.root(), 'bin', 'agy-hook.cjs');
  const env = { AGENT_ID: 'charmander-agy', HIVE_SOCK: hive.sockPath() };

  const cases = [
    {
      label: 'git-guard',
      toolCall: { name: 'run_command', args: { CommandLine: 'git add -A' } },
      expectMatch: /git-guard|blanket/i
    },
    {
      label: 'safe-data-ops-check',
      toolCall: { name: 'run_command', args: { CommandLine: 'pkill node' } },
      expectMatch: /safe-data-ops-check|SAFE_STOP_CONFIRMED/i
    },
    {
      label: 'private-path-guard',
      toolCall: { name: 'read_file', args: { Path: '/mnt/storage/PrivateVault/Other/secret.txt' } },
      expectMatch: /private-path-guard|private folder/i
    },
    {
      label: 'credential-dump-guard',
      toolCall: { name: 'run_command', args: { CommandLine: 'cat ~/.config/rclone/rclone.conf' } },
      expectMatch: /credential-dump-guard|credentials/i
    },
    {
      label: 'no-em-dashes',
      toolCall: { name: 'write_file', args: { Path: '/tmp/out.md', Content: 'bad ' + EM_DASH + ' dash' } },
      expectMatch: /no-em-dashes|em dash/i
    }
  ];

  for (const c of cases) {
    const res = await runShim(shimPath, ['PreToolUse'], {
      env,
      stdin: { conversationId: 's1', workspacePaths: [home], toolCall: c.toolCall }
    });
    assert.equal(res.status, 0, `${c.label}: agy-hook.cjs should exit 0`);
    assert.ok(res.stdout.trim().length > 0, `${c.label}: agy-hook.cjs should emit deny JSON`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, 'deny', `${c.label}: decision should be deny`);
    assert.match(out.reason || '', c.expectMatch, `${c.label}: reason should cite guard`);
  }

  // Allowed call: agy-hook.cjs MUST emit empty stdout (no extra tokens, no fail-close deny).
  const allowed = await runShim(shimPath, ['PreToolUse'], {
    env,
    stdin: { conversationId: 's1', workspacePaths: [home], toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } } }
  });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout, '', 'allowed agy PreToolUse must emit empty stdout');
});

test('Antigravity verified Vault filing leaves PreToolUse permission to the runtime and delivers the advisory once', async (t) => {
  const keeper = 'fennekin-test';
  const control = new ControlRegistry();
  const { home, hive, server, fixture } = await setupFloor(t, { agentId: keeper, control });
  hive.installAgyHooks();
  server.start();
  t.after(() => server.stop());

  // Isolate the guard's general temp exemption from the disposable Vault fixture.
  const tempRoot = path.join(home, 'temp');
  fs.mkdirSync(tempRoot);
  t.mock.method(os, 'tmpdir', () => tempRoot);
  const vault = path.join(hive.root(), 'vault-inbox');
  const name = '20261202T140000Z-fixture-vault-entry.md';
  const pending = path.join(vault, name);
  const archive = path.join(vault, '.done', name);
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(path.join(vault, 'KEEPER'), keeper + '\n');
  const original = 'fixture original\n';
  const filed = original + '\nkeeper: written fixture 1234567\n';
  fs.writeFileSync(pending, original);
  fs.writeFileSync(archive, filed);
  const unverified = path.join(vault, '20261202T140001Z-fixture-unverified-entry.md');
  fs.writeFileSync(unverified, 'unverified fixture\n');

  const shimPath = path.join(hive.root(), 'bin', 'agy-hook.cjs');
  const env = { AGENT_ID: keeper, HIVE_SOCK: hive.sockPath() };
  const preTool = (file) => runShim(shimPath, ['PreToolUse'], {
    env,
    stdin: {
      conversationId: 'vault-filing', workspacePaths: [home],
      toolCall: { name: 'run_command', args: { CommandLine: `rm '${file}'` } }
    }
  });
  const preInvocation = (conversationId, agentId = keeper) => runShim(shimPath, ['PreInvocation'], {
    env: { ...env, AGENT_ID: agentId }, stdin: { conversationId, workspacePaths: [home] }
  });

  const allowed = await preTool(pending);
  assert.equal(allowed.status, 0);
  assert.ok(fixture.readTrace().some((row) => row.script === 'safe-data-ops-check.sh' &&
    row.payload.tool_input.command === `rm '${pending}'`), 'verified path must reach the studio advisory');

  const denied = await preTool(unverified);
  assert.equal(denied.status, 0);
  const out = JSON.parse(denied.stdout);
  assert.match(out.reason, /outside this agent's scratch/);
  assert.deepEqual(out, { decision: 'deny', reason: out.reason });
  assert.equal(allowed.stdout, '', 'Antigravity PreToolUse rejects systemMessage and an explicit allow grants native permission');
  assert.equal((await preTool(pending)).stdout, '', 'duplicate advisory also leaves native permission in place');

  assert.equal((await preInvocation('other-conversation')).stdout, '');
  assert.equal((await preInvocation('vault-filing', 'other-agent')).stdout, '');
  const advisory = await preInvocation('vault-filing');
  assert.equal(advisory.status, 0);
  assert.deepEqual(JSON.parse(advisory.stdout), {
    injectSteps: [{ systemMessage: { systemMessage: SAFE_DATA_ADVISORY } }]
  });
  assert.equal((await preInvocation('vault-filing')).stdout, '');

  control.halt(keeper);
  const haltReason = 'Halted by the operator from the floor.';
  assert.deepEqual(JSON.parse((await preTool(pending)).stdout), { decision: 'deny', reason: haltReason });
  assert.deepEqual(JSON.parse((await preInvocation('vault-filing')).stdout), {
    terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: haltReason } }]
  });
  assert.equal(fs.readFileSync(pending, 'utf8'), original);
  assert.equal(fs.readFileSync(archive, 'utf8'), filed);
  assert.equal(fs.readFileSync(unverified, 'utf8'), 'unverified fixture\n');
});

test('PreToolUse denies propagate through HookServer + cth-hook.cjs for Codex provider', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'squirtle-codex', provider: 'codex' });
  server.start();
  t.after(() => server.stop());

  const shimPath = path.join(hive.root(), 'bin', 'cth-hook.cjs');
  const env = { AGENT_ID: 'squirtle-codex', HIVE_SOCK: hive.sockPath() };

  // credential-dump-guard via Codex exec_command
  const cred = await runShim(shimPath, [], {
    env,
    stdin: {
      hook_event_name: 'PreToolUse',
      cwd: home,
      tool_name: 'exec_command',
      tool_input: { cmd: 'rclone config show' }
    }
  });
  assert.equal(cred.status, 0);
  const credOut = JSON.parse(cred.stdout);
  assert.equal(credOut.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(credOut.hookSpecificOutput?.permissionDecisionReason || '', /credential-dump-guard/i);

  // private-path-guard via Codex apply_patch
  const priv = await runShim(shimPath, [], {
    env,
    stdin: {
      hook_event_name: 'PreToolUse',
      cwd: home,
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Add File: /mnt/storage/PrivateVault/Other/x.txt\n+hi\n*** End Patch' }
    }
  });
  assert.equal(priv.status, 0);
  const privOut = JSON.parse(priv.stdout);
  assert.equal(privOut.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(privOut.hookSpecificOutput?.permissionDecisionReason || '', /private-path-guard/i);

  // Allowed call returns empty object {} with no additionalContext
  const ok = await runShim(shimPath, [], {
    env,
    stdin: {
      hook_event_name: 'PreToolUse',
      cwd: home,
      tool_name: 'exec_command',
      tool_input: { cmd: 'echo fine' }
    }
  });
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout), {});

  const advisory = await runShim(shimPath, [], {
    env,
    stdin: {
      hook_event_name: 'PreToolUse',
      cwd: home,
      tool_name: 'exec_command',
      tool_input: { cmd: `rm '${path.join(home, 'vault-inbox', 'fixture.md')}'` }
    }
  });
  assert.equal(advisory.status, 0);
  assert.deepEqual(JSON.parse(advisory.stdout), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: SAFE_DATA_ADVISORY }
  });
});

test('PreToolUse denies propagate through HookServer + grok-hook.cjs for Grok provider', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'pikachu-grok', provider: 'grok' });
  hive.installGrokHooks();
  server.start();
  t.after(() => server.stop());

  const shimPath = path.join(hive.root(), 'bin', 'grok-hook.cjs');
  const env = { AGENT_ID: 'pikachu-grok', HIVE_SOCK: hive.sockPath() };

  const res = await runShim(shimPath, [], {
    env,
    stdin: {
      hookEventName: 'pre_tool_use',
      sessionId: 'g1',
      cwd: home,
      toolName: 'run_command',
      toolInput: { CommandLine: 'pkill python3' }
    }
  });
  assert.equal(res.status, 0);
  assert.ok(res.stdout.trim().length > 0, 'grok-hook.cjs should emit deny JSON');
  const out = JSON.parse(res.stdout);
  assert.equal(out.decision, 'deny');
  assert.match(out.reason || '', /safe-data-ops-check/i);
});

// ─── 3. PostToolUse & Stop propagation ───────────────────────────────────────

test('PostToolUse studio hook (memory-checklist) injects additionalContext only on matching path for non-Claude', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });

  const matched = await server.handle({
    hook_event_name: 'PostToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'write_file',
    tool_input: { Path: '/home/user/.claude/memory/rule.md', Content: 'rule' }
  });
  assert.match(matched.hookSpecificOutput?.additionalContext || '', /memory-checklist/i);

  const unmatched = await server.handle({
    hook_event_name: 'PostToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'write_file',
    tool_input: { Path: '/tmp/regular.ts', Content: 'code' }
  });
  assert.deepEqual(unmatched, {}, 'non-matching PostToolUse must add zero extra context');
});

test('Stop block propagates through HookServer + cth-hook.cjs (Codex) and agy-hook.cjs (Antigravity)', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'god', provider: 'codex', isGod: true });
  hive.installAgyHooks();
  server.start();
  t.after(() => server.stop());

  const transcript = path.join(home, 'boss-transcript.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'status' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Should I merge this branch?' }] } })
  ].join('\n') + '\n', 'utf8');

  // Codex via cth-hook.cjs
  const codexStop = await runShim(path.join(hive.root(), 'bin', 'cth-hook.cjs'), [], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: { hook_event_name: 'Stop', session_id: 's1', transcript_path: transcript }
  });
  assert.equal(codexStop.status, 0);
  const codexOut = JSON.parse(codexStop.stdout);
  assert.equal(codexOut.decision, 'block');
  assert.match(codexOut.reason || '', /ASK ME/i);

  // Antigravity via agy-hook.cjs (Stop contract requires decision: 'continue' + reason)
  const agyStop = await runShim(path.join(hive.root(), 'bin', 'agy-hook.cjs'), ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: { conversationId: 's1', transcriptPath: transcript }
  });
  assert.equal(agyStop.status, 0);
  const agyOut = JSON.parse(agyStop.stdout);
  assert.equal(agyOut.decision, 'continue');
  assert.match(agyOut.reason || '', /ASK ME/i);

  // stopHookActive / continuationActive: true forwarded by agy-hook.cjs prevents infinite Stop loops
  const agyReentry = await runShim(path.join(hive.root(), 'bin', 'agy-hook.cjs'), ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: { conversationId: 's1', transcriptPath: transcript, continuationActive: true }
  });
  assert.equal(agyReentry.status, 0);
  assert.equal(agyReentry.stdout, '', 'agy-hook.cjs must forward stopHookActive so Stop re-entry allows cleanly');
});

test('agy-hook.cjs Stop maps continue===false without decision:continue and maps additionalContext to systemMessage', async (t) => {
  const net = require('node:net');
  const { home, hive } = await setupFloor(t, { agentId: 'god', provider: 'antigravity', isGod: true });
  hive.installAgyHooks();
  const shimPath = path.join(hive.root(), 'bin', 'agy-hook.cjs');
  const sockPath = path.join(home, 'mock-agy-stop.sock');

  let nextReply = {};
  const mockServer = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) {
        conn.end(JSON.stringify(nextReply));
      }
    });
  });
  await new Promise((resolve) => mockServer.listen(sockPath, resolve));
  t.after(() => mockServer.close());

  nextReply = { continue: false, stopReason: 'Halted by the operator from the floor.' };
  const haltRes = await runShim(shimPath, ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: sockPath },
    stdin: { conversationId: 's-halt' }
  });
  assert.equal(haltRes.status, 0);
  const haltOut = JSON.parse(haltRes.stdout);
  assert.notEqual(haltOut.decision, 'continue', 'continue === false must not emit decision: continue');
  assert.equal(haltOut.stopReason, 'Halted by the operator from the floor.');

  nextReply = { continue: false };
  const haltNoReasonRes = await runShim(shimPath, ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: sockPath },
    stdin: { conversationId: 's-halt-2' }
  });
  assert.equal(haltNoReasonRes.status, 0);
  const haltNoReasonOut = JSON.parse(haltNoReasonRes.stdout);
  assert.notEqual(haltNoReasonOut.decision, 'continue', 'continue === false without stopReason must not emit decision: continue');

  nextReply = { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'Unread mail in inbox.' } };
  const ctxRes = await runShim(shimPath, ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: sockPath },
    stdin: { conversationId: 's-ctx' }
  });
  assert.equal(ctxRes.status, 0);
  const ctxOut = JSON.parse(ctxRes.stdout);
  assert.deepEqual(ctxOut, { systemMessage: 'Unread mail in inbox.' });
});

// ─── 4. Zero double-firing for Claude provider sessions ──────────────────────

test('Claude provider sessions never double-fire ~/.claude/settings.json studio hooks via HookServer', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'eevee-claude', provider: 'claude' });
  fixture.clearTrace();

  // Dangerous commands/writes that WOULD trigger studio hooks for non-Claude providers:
  // Claude Code already runs ~/.claude/settings.json natively, so HookServer must NOT run them again.
  // (Camp's own built-in guards like git push / delete-outside still run in HookServer.)
  const r1 = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'eevee-claude',
    cwd: home,
    tool_name: 'Bash',
    tool_input: { command: 'git add -A' }
  });
  const r2 = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'eevee-claude',
    cwd: home,
    tool_name: 'Write',
    tool_input: { file_path: '/tmp/a.md', content: 'hello ' + EM_DASH + ' world' }
  });
  const r3 = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'eevee-claude',
    cwd: home,
    tool_name: 'Read',
    tool_input: { file_path: '/mnt/storage/PrivateVault/Other/secret.txt' }
  });
  const r4 = await server.handle({
    hook_event_name: 'PostToolUse',
    agent_id: 'eevee-claude',
    cwd: home,
    tool_name: 'Write',
    tool_input: { file_path: '/home/user/.claude/memory/rule.md', content: 'rule' }
  });
  const r5 = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'eevee-claude',
    cwd: home
  });

  assert.deepEqual(r1, {});
  assert.deepEqual(r2, {});
  assert.deepEqual(r3, {});
  assert.deepEqual(r4, {});
  assert.deepEqual(r5, {});
  assert.deepEqual(fixture.readTrace(), [], 'zero ~/.claude/settings.json hooks should be spawned by HookServer for Claude sessions');
});

// ─── 5. Excluded lifecycle & injector hooks never run ────────────────────────

test('Excluded Claude-only lifecycle and context-injector hooks never execute via HookServer', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  fixture.clearTrace();

  await server.handle({ hook_event_name: 'SessionStart', agent_id: 'charmander-agy', cwd: home });
  await server.handle({ hook_event_name: 'UserPromptSubmit', agent_id: 'charmander-agy', cwd: home, prompt: 'hi' });
  await server.handle({ hook_event_name: 'PreToolUse', agent_id: 'charmander-agy', cwd: home, tool_name: 'run_command', tool_input: { CommandLine: 'echo ok' } });
  await server.handle({ hook_event_name: 'PostToolUse', agent_id: 'charmander-agy', cwd: home, tool_name: 'mcp__claude-in-chrome__form_input', tool_input: {} });
  await server.handle({ hook_event_name: 'Stop', agent_id: 'charmander-agy', cwd: home });

  const excludedCalls = fixture.readTrace().filter((e) => e.excluded);
  assert.deepEqual(excludedCalls, [], `excluded hooks must never run, got: ${JSON.stringify(excludedCalls)}`);
});

// ─── 6. Fail-safe on crashing studio hook ────────────────────────────────────

test('Broken or non-zero-exiting studio hook fails safe without crashing HookServer', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  // Overwrite git-guard.sh with a script that crashes with exit 1 and garbage stdout.
  writeExecutable(path.join(fixture.hooksDir, 'git-guard.sh'), '#!/usr/bin/env bash\necho "not-json"\nexit 1\n');

  const res = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'run_command',
    tool_input: { CommandLine: 'echo safe' }
  });
  assert.deepEqual(res, {}, 'broken studio hook must fail safe and allow');
});

// ─── 8. Hardening: async non-blocking, apply_patch edge cases, registry provider, onWarn ─

test('HookServer.handle runs slow studio hooks asynchronously without blocking event loop', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });

  // No wall-clock assertion: each hook passes only after BOTH hooks have started
  // and the test's timer has ticked RELEASE_AFTER_TICKS times. A sequential run
  // leaves the first hook waiting for the second, and a blocked event loop never
  // writes the release file, so either failure is deterministic.
  const RELEASE_AFTER_TICKS = 3;
  const TICK_MS = 20;
  const HOOK_POLLS = 40;
  const POLL_MS = 0.05;
  const barrierDir = path.join(home, 'barrier');
  fs.mkdirSync(barrierDir);
  const barrierScript = [
    '#!/usr/bin/env bash',
    `dir=${JSON.stringify(barrierDir)}`,
    `id=$(grep -o 'echo [0-9]' | head -1 | cut -d' ' -f2)`,
    'touch "$dir/started-$id"',
    `for _ in $(seq 1 ${HOOK_POLLS}); do`,
    '  if [ -e "$dir/release" ] && [ -e "$dir/started-1" ] && [ -e "$dir/started-2" ]; then',
    '    touch "$dir/done-$id"',
    '    exit 0',
    '  fi',
    `  sleep ${POLL_MS}`,
    'done',
    'exit 1',
    ''
  ].join('\n');
  writeExecutable(path.join(fixture.hooksDir, 'git-guard.sh'), barrierScript);

  let timerTicks = 0;
  const interval = setInterval(() => {
    timerTicks += 1;
    if (timerTicks === RELEASE_AFTER_TICKS) fs.writeFileSync(path.join(barrierDir, 'release'), '');
  }, TICK_MS);
  t.after(() => clearInterval(interval));

  await Promise.all([
    server.handle({ hook_event_name: 'PreToolUse', agent_id: 'charmander-agy', cwd: home, tool_name: 'run_command', tool_input: { CommandLine: 'echo 1' } }),
    server.handle({ hook_event_name: 'PreToolUse', agent_id: 'charmander-agy', cwd: home, tool_name: 'run_command', tool_input: { CommandLine: 'echo 2' } })
  ]);

  // Each hook must have read its command from stdin (its id is the started-N
  // marker). A dropped CommandLine leaves no marker, so fail with that cause
  // rather than the barrier's timeout-shaped message below.
  assert.ok(fs.existsSync(path.join(barrierDir, 'started-1')), 'hook 1 must receive its command on stdin (no started-1 marker)');
  assert.ok(fs.existsSync(path.join(barrierDir, 'started-2')), 'hook 2 must receive its command on stdin (no started-2 marker)');
  assert.ok(fs.existsSync(path.join(barrierDir, 'done-1')), 'hook 1 must pass the barrier (hooks ran concurrently)');
  assert.ok(fs.existsSync(path.join(barrierDir, 'done-2')), 'hook 2 must pass the barrier (hooks ran concurrently)');
  assert.ok(timerTicks >= RELEASE_AFTER_TICKS, `expected event loop timer to tick during async hooks, got ${timerTicks}`);
});

test('apply_patch handles CRLF, unparseable fallback, and *** Move to: source+dest paths', async (t) => {
  const { server, fixture } = await setupFloor(t, { agentId: 'bulbasaur-codex', provider: 'codex' });

  // 1. CRLF line endings
  fixture.clearTrace();
  const crlfPatch = [
    '*** Begin Patch',
    '*** Add File: docs/crlf.md',
    '+hello crlf',
    '*** End Patch'
  ].join('\r\n');
  await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'bulbasaur-codex',
    cwd: '/repo',
    tool_name: 'apply_patch',
    tool_input: { command: crlfPatch }
  });
  const crlfTraces = fixture.readTrace().filter((e) => e.script === 'no-em-dashes.sh');
  assert.equal(crlfTraces.length, 1);
  assert.equal(crlfTraces[0].payload.tool_input.file_path, '/repo/docs/crlf.md');
  assert.equal(crlfTraces[0].payload.tool_input.content, 'hello crlf');

  // 2. Unparseable apply_patch falls back to generic Edit and still hits guards
  const badPatchRes = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'bulbasaur-codex',
    cwd: '/repo',
    tool_name: 'apply_patch',
    tool_input: { command: 'not a valid patch ' + EM_DASH + ' still guarded' }
  });
  assert.equal(badPatchRes?.hookSpecificOutput?.permissionDecision, 'deny');

  // 3. *** Move to: checks both source and destination paths
  fixture.clearTrace();
  const movePatch = [
    '*** Begin Patch',
    '*** Update File: /mnt/storage/PrivateVault/Other/secret.txt',
    '*** Move to: /tmp/public.txt',
    '@@',
    '-secret',
    '+public',
    '*** End Patch'
  ].join('\n');
  const moveRes = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'bulbasaur-codex',
    cwd: '/repo',
    tool_name: 'apply_patch',
    tool_input: { command: movePatch }
  });
  assert.equal(moveRes?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('HookServer trusts hive.agentProvider over spoofed p.provider=claude', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  const res = await server.handle({
    hook_event_name: 'PreToolUse',
    provider: 'claude',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'run_command',
    tool_input: { CommandLine: 'git add -A' }
  });
  assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny');
});

// Registers only these scripts for PreToolUse, in order, so no other fixture hook spends the time under test.
function registerOnly(fixture, scripts) {
  const settingsPath = path.join(fixture.claudeDir, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  settings.hooks.PreToolUse = scripts.map((s) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: `bash "${path.join(fixture.hooksDir, s)}"` }] }));
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
}
const NEVER_ANSWERS = '#!/usr/bin/env bash\nexec tail -f /dev/null\n';

test('runStudioHooks invokes onWarn when a hook times out', async (t) => {
  const { home, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  const { runStudioHooks } = loadTs('src/main/studioHooks.ts');
  registerOnly(fixture, ['git-guard.sh']);
  writeExecutable(path.join(fixture.hooksDir, 'git-guard.sh'), NEVER_ANSWERS);

  const warnings = [];
  const res = await runStudioHooks(
    'PreToolUse',
    { cwd: home, tool_name: 'run_command', tool_input: { CommandLine: 'echo hi' } },
    { guardBudgetMs: 60, onWarn: (w) => warnings.push(w) }
  );
  assert.equal(res?.decision, 'deny');
  assert.deepEqual(warnings.map((w) => [w.script, w.kind, w.reason]), [['git-guard.sh', 'guard', 'timeout']]);
});

test('runStudioHooks reports budget exhaustion when an earlier advice hook consumes the advice budget', async (t) => {
  const { home, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  const { runStudioHooks } = loadTs('src/main/studioHooks.ts');
  // The first run of the advice hook is killed at the budget, so nothing is left for the second.
  registerOnly(fixture, ['vault-write-reminder.sh', 'vault-write-reminder.sh']);
  writeExecutable(path.join(fixture.hooksDir, 'vault-write-reminder.sh'), NEVER_ANSWERS);

  const warnings = [];
  const res = await runStudioHooks(
    'PreToolUse',
    { cwd: home, tool_name: 'run_command', tool_input: { CommandLine: 'echo hi' } },
    { perHookTimeoutMs: 500, totalBudgetMs: 200, onWarn: (w) => warnings.push(w) }
  );
  assert.equal(res, null, 'skipped advice never refuses the call');
  assert.deepEqual(warnings.map((w) => [w.script, w.kind, w.reason]),
    [['vault-write-reminder.sh', 'advice', 'timeout'], ['vault-write-reminder.sh', 'advice', 'budget']]);
});

test('runStudioHooks ignores EPIPE when a hook exits before reading a >64KB stdin payload', async (t) => {
  const { home, server, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  const fastExitScript = path.join(fixture.hooksDir, 'git-guard.sh');
  fs.writeFileSync(fastExitScript, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  let uncaught = null;
  const onUncaught = (err) => { uncaught = err; };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const hugeCommand = 'x'.repeat(128 * 1024);
  const res = await server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'charmander-agy',
    cwd: home,
    tool_name: 'run_command',
    tool_input: { CommandLine: hugeCommand }
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(uncaught, null, `expected no uncaught EPIPE, got ${uncaught && uncaught.message}`);
  assert.deepEqual(res, {});
});

test('HookServer socket handles a single frame exactly once even if extra data arrives while handle() is in flight', async (t) => {
  const net = require('node:net');
  const { home, server, hive, fixture } = await setupFloor(t, { agentId: 'charmander-agy', provider: 'antigravity' });
  const slowScript = path.join(fixture.hooksDir, 'git-guard.sh');
  const countFile = path.join(home, 'hook-count.txt');
  fs.writeFileSync(
    slowScript,
    `#!/usr/bin/env bash\necho 1 >> "${countFile}"\nsleep 0.15\nexit 0\n`,
    { mode: 0o755 }
  );

  server.start();
  t.after(() => server.stop());

  const sock = hive.sockPath();
  await new Promise((resolve, reject) => {
    const client = net.createConnection(sock, () => {
      const frame = JSON.stringify({
        hook_event_name: 'PreToolUse',
        agent_id: 'charmander-agy',
        cwd: home,
        tool_name: 'run_command',
        tool_input: { CommandLine: 'echo 1' }
      });
      client.write(frame + '\n');
      setTimeout(() => {
        if (!client.destroyed) client.write('{"extra":"chunk"}\n');
      }, 20);
    });
    client.on('data', () => {});
    client.on('end', resolve);
    client.on('error', reject);
  });

  const lines = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `expected hook to run exactly once per connection, ran ${lines.length} times`);
});
