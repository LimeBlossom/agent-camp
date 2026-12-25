'use strict';

// A tool call a safety hook would refuse must not run because the hook (or Camp) was too slow to say so.
// Covers the studio hook runner behind HookServer (non-Claude engines), the four hook shims and the settings.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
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
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const studio = loadTs('src/main/studioHooks.ts');
const docs = loadTs('src/main/hiveDocs.ts');

const POSIX = process.platform !== 'win32';
const HANG_GUARD_MS = 60000;
// Never answers, and is replaced by the process the runner kills, so nothing outlives the test.
const SILENT = '#!/usr/bin/env bash\nexec tail -f /dev/null\n';
const DENY_ADD_ALL = '#!/usr/bin/env bash\nif grep -q "git add -A"; then echo \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"git-guard: blocked"}}\'; fi\n';
const ADVISE = '#!/usr/bin/env bash\necho \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"a reminder"}}\'\n';

async function floor(t, { provider, scripts, options, config = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-guard-no-answer-'));
  t.after(() => rmTree(home));
  const claudeDir = path.join(home, 'claude-cfg');
  fs.mkdirSync(path.join(claudeDir, 'hooks'), { recursive: true });
  const hooks = scripts.map(([name, body]) => {
    const file = path.join(claudeDir, 'hooks', name);
    fs.writeFileSync(file, body, { mode: 0o755 });
    return { matcher: 'Bash|Edit|Write', hooks: [{ type: 'command', command: 'bash "' + file + '"' }] };
  });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: hooks } }), 'utf8');
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });

  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', isGod: false, provider, cwd: home });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  const rows = [];
  const append = hive.appendLog.bind(hive);
  hive.appendLog = (row) => { rows.push(row); return append(row); };
  const server = new HookServer(hive, () => null, () => ({ notifications: false, ...config }));
  if (options) server.studioHookOptions = options;
  const call = (command) => server.handle({ hook_event_name: 'PreToolUse', agent_id: 'worker-1', cwd: home, tool_name: 'shell', tool_input: { command } });
  const settings = path.join(claudeDir, 'settings.json');
  return { call, unanswered: () => rows.filter((r) => r.kind === 'studio-hook-unanswered'), rows, hive, server, home, settings };
}

const decisionOf = (res) => res?.hookSpecificOutput?.permissionDecision;

for (const provider of ['codex', 'grok', 'gemini']) {
  test(provider + ': a guard that gives no answer in time refuses the call and says to try again', { skip: !POSIX }, async (t) => {
    const { call, unanswered } = await floor(t, {
      provider, scripts: [['git-guard.sh', SILENT]],
      options: { perHookTimeoutMs: 60, totalBudgetMs: 200, guardBudgetMs: 200 }
    });
    const res = await call('git add -A');
    assert.equal(decisionOf(res), 'deny');
    assert.match(res.hookSpecificOutput.permissionDecisionReason, /git-guard\.sh.*timed out.*try the same call again/is);
    const [row, ...rest] = unanswered();
    assert.deepEqual(rest, []);
    assert.equal(row.hook, 'git-guard.sh');
    assert.equal(row.hookKind, 'guard');
    assert.equal(row.engine, provider);
    assert.equal(row.agentId, 'worker-1');
    assert.equal(row.refused, true);
    assert.equal(typeof row.ms, 'number');
  });
}

test('a guard slower than the advice limits is waited for: its refusal stands and an ordinary call passes', { skip: !POSIX }, async (t) => {
  // No hook process can finish inside 1 ms, so only a guard that is not held to the advice limits can answer.
  const { call, unanswered } = await floor(t, {
    provider: 'codex', scripts: [['git-guard.sh', DENY_ADD_ALL]],
    options: { perHookTimeoutMs: 1, totalBudgetMs: 1, guardBudgetMs: Infinity }
  });
  const res = await call('git add -A');
  assert.equal(decisionOf(res), 'deny');
  assert.equal(res.hookSpecificOutput.permissionDecisionReason, 'git-guard: blocked');
  assert.deepEqual(await call('git status'), {});
  assert.deepEqual(unanswered(), []);
});

test('advice that is too slow is skipped, logged, and cannot use up a guard\'s time', { skip: !POSIX }, async (t) => {
  // Registered before the guard, as in the live settings.
  const { call, unanswered } = await floor(t, {
    provider: 'codex', scripts: [['vault-write-reminder.sh', SILENT], ['git-guard.sh', DENY_ADD_ALL]],
    options: { perHookTimeoutMs: 60, totalBudgetMs: 200, guardBudgetMs: Infinity }
  });
  assert.deepEqual(await call('git status'), {});
  const rows = unanswered();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hook, 'vault-write-reminder.sh');
  assert.equal(rows[0].hookKind, 'advice');
  assert.equal(rows[0].refused, false);
  assert.equal(decisionOf(await call('git add -A')), 'deny');
});

test('a guard killed by a signal before it answered refuses the call', { skip: !POSIX }, async (t) => {
  const { call } = await floor(t, {
    provider: 'codex', scripts: [['git-guard.sh', '#!/usr/bin/env bash\nkill -KILL $$\n']],
    options: { perHookTimeoutMs: 0, totalBudgetMs: Infinity, guardBudgetMs: Infinity }
  });
  assert.equal(decisionOf(await call('git status')), 'deny');
});

test('advice context still reaches the call', { skip: !POSIX }, async (t) => {
  const { call } = await floor(t, {
    provider: 'codex', scripts: [['vault-write-reminder.sh', ADVISE], ['git-guard.sh', DENY_ADD_ALL]],
    options: { perHookTimeoutMs: 0, totalBudgetMs: Infinity, guardBudgetMs: Infinity }
  });
  assert.equal((await call('git status')).hookSpecificOutput.additionalContext, 'a reminder');
});

test('every allowlisted hook is marked, and a hook with no mark is a guard', () => {
  const listed = Object.values(studio.STUDIO_HOOK_ALLOWLIST).flat();
  assert.deepEqual(listed.filter((s) => !Object.hasOwn(studio.STUDIO_HOOK_KINDS, s)), []);
  assert.equal(studio.studioHookKind('git-guard.sh'), 'guard');
  assert.equal(studio.studioHookKind('vault-write-reminder.sh'), 'advice');
  assert.equal(studio.studioHookKind('added-tomorrow.sh'), 'guard');
  assert.equal(studio.studioHookKind('constructor'), 'guard');
});

test('the time limits are settings: a set value is used, a bad one is refused and logged', { skip: !POSIX }, async (t) => {
  const { studioHookLimits, STUDIO_HOOK_LIMITS_DEFAULT: d } = loadTs('src/main/studioHookLimits.ts');
  assert.deepEqual(studioHookLimits(undefined), { limits: d });
  assert.deepEqual(studioHookLimits({ guardMs: 10000 }), { limits: { ...d, guardMs: 10000 } });
  for (const bad of [{ guardMs: 0 }, { guardMs: '9' }, { adviceMs: 1.5 }, { shimMs: 999999 }, { guardMs: d.shimMs }, { typo: 5 }, 7, []]) {
    const got = studioHookLimits(bad);
    assert.deepEqual(got.limits, d, JSON.stringify(bad));
    assert.ok(got.refused, JSON.stringify(bad));
  }
  const { call, unanswered } = await floor(t, {
    provider: 'codex', scripts: [['git-guard.sh', SILENT]], config: { studioHookLimits: { guardMs: 150 } }
  });
  assert.equal(decisionOf(await call('git status')), 'deny');
  assert.equal(unanswered()[0].limitMs, 150);
});

// ─── A check that errors, a broken settings file, a guard Camp does not know ──

const WIDE = { perHookTimeoutMs: 0, totalBudgetMs: Infinity, guardBudgetMs: Infinity };
const reasonOf = (res) => res?.hookSpecificOutput?.permissionDecisionReason;

test('an error inside Camp refuses a non-Claude worker\'s tool call and is logged; other events and Claude sessions pass', { skip: !POSIX }, async (t) => {
  const { hive, server, home, unanswered } = await floor(t, { provider: 'codex', scripts: [] });
  for (const provider of ['claude', 'pi']) await hive.ensureAgent({ id: 'w-' + provider, name: 'W', isGod: false, provider, cwd: home });
  server.handle = async () => { throw new Error('board is locked'); };
  server.start();
  t.after(() => server.stop());
  await new Promise((r) => server.server.listening ? r() : server.server.once('listening', r));
  const send = (hook_event_name, agent_id) => sendRaw(JSON.stringify({ hook_event_name, agent_id, tool_name: 'shell' }));
  const sendRaw = (frame) => new Promise((resolve, reject) => {
    let out = '';
    const c = net.createConnection(hive.sockPath(), () => c.write(frame + '\n'));
    c.on('data', (d) => { out += d; });
    c.on('error', reject);
    c.on('close', () => resolve(JSON.parse(out)));
  });
  assert.deepEqual(await sendRaw('null'), {}, 'a frame that is not an object');
  for (const [event, id] of [['PostToolUse', 'worker-1'], ['Stop', 'worker-1'], ['PreToolUse', 'w-claude'], ['PreToolUse', 'w-pi'], ['PreToolUse', undefined]]) {
    assert.deepEqual(await send(event, id), {}, event + ' ' + id);
  }
  assert.deepEqual(unanswered(), []);
  const res = await send('PreToolUse', 'worker-1');
  assert.equal(decisionOf(res), 'deny');
  assert.match(reasonOf(res), /board is locked.*not checked and did not run/s);
  const [row, ...rest] = unanswered();
  assert.deepEqual(rest, []);
  assert.deepEqual([row.agentId, row.engine, row.tool, row.reason, row.refused], ['worker-1', 'codex', 'shell', 'error', true]);
  assert.match(row.detail, /board is locked/);
});

const preToolUse = (groups) => (f) => fs.writeFileSync(f, JSON.stringify({ hooks: { PreToolUse: groups } }));
const BROKEN = {
  'cut off': (f) => fs.writeFileSync(f, '{"hooks":'),
  'not an object': (f) => fs.writeFileSync(f, '[]'),
  'hooks of the wrong type': (f) => fs.writeFileSync(f, '{"hooks":[]}'),
  'an event of the wrong type': (f) => fs.writeFileSync(f, '{"hooks":{"PreToolUse":{}}}'),
  'a group that is null': preToolUse([null]),
  'a group whose hooks are not a list': preToolUse([{ matcher: 'Bash', hooks: { type: 'command', command: 'bash git-guard.sh' } }]),
  'a group with no hooks': preToolUse([{ matcher: 'Bash' }]),
  'a group whose matcher is not text': preToolUse([{ matcher: ['Bash'], hooks: [] }]),
  'a group whose matcher matches nothing': preToolUse([{ matcher: 'Bash(', hooks: [{ type: 'command', command: 'bash git-guard.sh' }] }]),
  'a hook that is null': preToolUse([{ matcher: 'Bash', hooks: [null] }]),
  'a hook with no type': preToolUse([{ matcher: 'Bash', hooks: [{ command: 'bash git-guard.sh' }] }]),
  'a hook whose command is not text': preToolUse([{ matcher: 'Bash', hooks: [{ type: 'command', command: ['git-guard.sh'] }] }]),
  'unreadable': (f) => { fs.rmSync(f); fs.mkdirSync(f); }
};
for (const [how, damage] of Object.entries(BROKEN)) {
  test('settings.json ' + how + ' with no earlier hook list refuses the call until it is readable', { skip: !POSIX }, async (t) => {
    const { call, server, settings, home, unanswered } = await floor(t, { provider: 'codex', scripts: [['git-guard.sh', DENY_ADD_ALL]], options: WIDE });
    const good = fs.readFileSync(settings, 'utf8');
    damage(settings);
    const res = await call('git status');
    assert.equal(decisionOf(res), 'deny');
    assert.ok(reasonOf(res).includes(settings), reasonOf(res));
    assert.match(reasonOf(res), /not checked and did not run/);
    const [row, ...rest] = unanswered();
    assert.deepEqual(rest, []);
    assert.deepEqual([row.hook, row.reason, row.refused, row.agentId], ['settings.json', 'settings', true, 'worker-1']);
    assert.ok(row.detail);
    assert.equal(decisionOf(await server.handle({ hook_event_name: 'PostToolUse', agent_id: 'worker-1', cwd: home, tool_name: 'shell', tool_input: { command: 'git status' } })), undefined);
    fs.rmSync(settings, { recursive: true });
    fs.writeFileSync(settings, good);
    assert.deepEqual(await call('git status'), {});
    assert.equal(decisionOf(await call('git add -A')), 'deny');
  });

  test('settings.json ' + how + ' after a good read keeps the last good hook list', { skip: !POSIX }, async (t) => {
    const { call, settings, unanswered } = await floor(t, { provider: 'codex', scripts: [['git-guard.sh', DENY_ADD_ALL]], options: WIDE });
    assert.deepEqual(await call('git status'), {});
    damage(settings);
    assert.deepEqual(await call('git status'), {});
    assert.equal(reasonOf(await call('git add -A')), 'git-guard: blocked');
    const rows = unanswered();
    assert.equal(rows.length, 1, 'one row for one broken file, not one per call');
    assert.deepEqual([rows[0].hook, rows[0].reason, rows[0].refused], ['settings.json', 'settings', false]);
  });
}

test('a machine with no settings.json has no hooks to run, but one that loses the file keeps them', { skip: !POSIX }, async (t) => {
  const { call, settings } = await floor(t, { provider: 'codex', scripts: [['git-guard.sh', DENY_ADD_ALL]], options: WIDE });
  const good = fs.readFileSync(settings, 'utf8');
  fs.rmSync(settings);
  assert.deepEqual(await call('git add -A'), {});
  fs.writeFileSync(settings, good);
  assert.equal(decisionOf(await call('git add -A')), 'deny');
  fs.rmSync(settings);
  assert.equal(decisionOf(await call('git add -A')), 'deny');
});

for (const script of ['stringified-path-guard.py', 'git-dir-write-guard.sh', 'heredoc-backslash-guard.py']) {
  test(script + ' runs for a Codex worker and counts as a guard', { skip: !POSIX }, async (t) => {
    const { call, rows } = await floor(t, { provider: 'codex', scripts: [[script, DENY_ADD_ALL]], options: WIDE });
    assert.equal(decisionOf(await call('git add -A')), 'deny');
    assert.equal(rows.find((r) => r.kind === 'guard-deny').guard, script);
    assert.equal(studio.STUDIO_HOOK_KINDS[script], 'guard');
  });
}

test('a PreToolUse hook that is neither run nor left out by name is reported once', { skip: !POSIX }, async (t) => {
  const { call, rows, settings } = await floor(t, {
    provider: 'codex', scripts: [['git-guard.sh', DENY_ADD_ALL], ['usage-hard-stop.sh', ADVISE], ['added-tomorrow.sh', ADVISE]], options: WIDE
  });
  const cfg = JSON.parse(fs.readFileSync(settings, 'utf8'));
  cfg.hooks.PreToolUse.push({ matcher: 'Read', hooks: [{ type: 'command', command: 'node -e "0" --token=hunter2' }, { type: 'http', url: 'http://localhost/x' }] });
  fs.writeFileSync(settings, JSON.stringify(cfg));
  const reported = () => rows.filter((r) => r.kind === 'studio-hook-unlisted').map((r) => r.hook);
  assert.deepEqual(await call('git status'), {});
  assert.deepEqual(await call('git status'), {});
  fs.writeFileSync(settings, JSON.stringify(cfg, null, 2));
  assert.deepEqual(await call('git status'), {});
  assert.deepEqual(reported(), [
    'added-tomorrow.sh (PreToolUse[2].hooks[0])',
    'node (PreToolUse[3].hooks[0])',
    'not a command (PreToolUse[3].hooks[1])'
  ]);
  assert.ok(!JSON.stringify(rows).includes('hunter2'));
});

async function reportedFor(t, commands) {
  const { call, rows, settings } = await floor(t, { provider: 'codex', scripts: [], options: WIDE });
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: commands.map((command) => ({ type: 'command', command })) }] } }));
  assert.deepEqual(await call('git status'), {});
  return rows.filter((r) => r.kind === 'studio-hook-unlisted').map((r) => r.hook);
}

test('two unlisted hooks run by the same program are both reported', { skip: !POSIX }, async (t) => {
  assert.deepEqual(await reportedFor(t, ['node a.js', 'node "/opt/my hooks/new-guard.js" --strict', 'bash wrap.sh one', 'bash wrap.sh two', 'node a.js']), [
    'node a.js (PreToolUse[0].hooks[0])',
    'node new-guard.js (PreToolUse[0].hooks[1])',
    'wrap.sh (PreToolUse[0].hooks[2])',
    'wrap.sh (PreToolUse[0].hooks[3])'
  ]);
});

test('the row for an unlisted hook never holds a value from its command line', { skip: !POSIX }, async (t) => {
  const reported = await reportedFor(t, [
    'API_KEY=hunter2 node hook.js',
    'A=1 API_KEY="x hunter2 y" node hook.js',
    "API_KEY='x hunter2 y' /usr/bin/node hook.js",
    'API_KEY=x\\ hunter2 node hook.js',
    'API_KEY="x hunter2 node hook.js',
    'API_KEY=$(echo hunter2 | cat) node hook.js',
    'API_KEY="$(echo "x hunter2 y")" node hook.js',
    'API_KEY=${X:-x hunter2 y} node hook.js',
    'API_KEY=hunter2.py node hook.js',
    'curl -H hunter2 https://hunter2.sh/x',
    'API_KEY=hunter2; node hook.js'
  ]);
  assert.equal(reported.length, 11);
  assert.ok(!reported.join('\n').includes('hunter2'), reported.join('\n'));
  for (const i of [0, 1, 2, 3, 8]) assert.equal(reported[i], `node hook.js (PreToolUse[0].hooks[${i}])`);
});

test('every left-out hook has a reason and is not also run', () => {
  for (const [script, reason] of Object.entries(studio.STUDIO_HOOKS_LEFT_OUT)) {
    assert.ok(reason.trim(), script);
    assert.ok(!studio.STUDIO_HOOK_ALLOWLIST.PreToolUse.includes(script), script);
  }
});

// ─── The shims' own limit ────────────────────────────────────────────────────

const live = new Set();
test.afterEach(() => { for (const c of live) c.kill('SIGKILL'); });

function runShim(t, name, args, stdin, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-guard-shim-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'shim.cjs');
  fs.writeFileSync(file, docs[name]);
  const base = { ...process.env };
  delete base.HIVE_HOOK_SHIM_WAIT_MS;
  delete base.HIVE_HOOK_GUARD_WAIT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], { env: { ...base, AGENT_ID: 'worker-1', ...env }, timeout: HANG_GUARD_MS, killSignal: 'SIGKILL' });
    live.add(child);
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (status) => { live.delete(child); resolve({ status, stdout }); });
    child.stdin.end(JSON.stringify(stdin));
  });
}

// Accepts the connection and never answers: Camp too busy to reply.
async function silentCamp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-silent-'));
  const conns = new Set();
  const server = net.createServer((c) => { conns.add(c); c.on('error', () => {}); c.resume(); });
  await new Promise((r) => server.listen(path.join(dir, 's.sock'), r));
  t.after(async () => { for (const c of conns) c.destroy(); await new Promise((r) => server.close(r)); rmTree(dir); });
  return path.join(dir, 's.sock');
}

test('a shim that hangs up before Camp answers leaves a log row; an answered call, a Claude session and a send-only bridge do not', { skip: !POSIX }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-shim-gave-up-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  for (const provider of ['codex', 'claude', 'pi']) await hive.ensureAgent({ id: 'w-' + provider, name: 'W', isGod: false, provider, cwd: home });
  const rows = [];
  let logged;
  const firstRow = new Promise((r) => { logged = r; });
  hive.appendLog = (row) => { if (row.kind === 'studio-hook-unanswered') { rows.push(row); logged(); } };
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const releases = [];
  server.handle = (p) => (p.tool_name === 'quick' ? Promise.resolve({}) : new Promise((r) => releases.push(r)));
  server.start();
  t.after(() => { for (const r of releases) r({}); server.stop(); });
  await new Promise((r) => server.server.listening ? r() : server.server.once('listening', r));
  const send = (agent_id, tool_name, hangUp) => new Promise((resolve, reject) => {
    const c = net.createConnection(hive.sockPath(), () => c.write(JSON.stringify({ hook_event_name: 'PreToolUse', agent_id, tool_name }) + '\n', () => { if (hangUp === 'end') c.end(); else if (hangUp) c.destroy(); }));
    c.on('error', reject);
    c.on('close', resolve);
    c.resume();
  });
  await send('w-codex', 'quick', false);
  await send('w-claude', 'shell', true);
  await send('w-pi', 'shell', 'end');
  await send('w-codex', 'shell', true);
  await firstRow;
  assert.equal(rows.length, 1);
  const { ms, ...row } = rows[0];
  assert.equal(typeof ms, 'number');
  assert.deepEqual(row, { kind: 'studio-hook-unanswered', agentId: 'w-codex', engine: 'codex', event: 'PreToolUse', tool: 'shell', hook: 'camp-shim', hookKind: 'guard', reason: 'shim-gave-up', limitMs: 30000, refused: true });
});

const PRE_CASES = [
  ['HOOK_SHIM', [], { hook_event_name: 'PreToolUse', tool_name: 'shell' }, (o) => o.hookSpecificOutput?.permissionDecision, (o) => o.hookSpecificOutput?.permissionDecisionReason],
  ['AGY_HOOK_SHIM', ['PreToolUse'], { toolCall: { name: 'run_command', args: {} } }, (o) => o.decision, (o) => o.reason],
  ['GEMINI_HOOK_SHIM', [], { hook_event_name: 'BeforeTool', tool_name: 'shell' }, (o) => o.decision, (o) => o.reason],
  ['GROK_HOOK_SHIM', [], { hookEventName: 'pre_tool_use', toolName: 'shell' }, (o) => o.decision, (o) => o.reason]
];
for (const [name, args, stdin, decision, reason] of PRE_CASES) {
  test(name + ': Camp not answering in time refuses a guarded call', { skip: !POSIX }, async (t) => {
    const HIVE_SOCK = await silentCamp(t);
    const res = await runShim(t, name, args, stdin, { HIVE_SOCK, HIVE_HOOK_GUARD_WAIT_MS: '50' });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout || '{}');
    assert.equal(decision(out), 'deny');
    assert.match(reason(out), /timed out.*try the same call again/is);
  });

  test(name + ': Camp not running lets the call through at once, so a worker is not stuck', { skip: !POSIX }, async (t) => {
    const res = await runShim(t, name, args, stdin, { HIVE_SOCK: path.join(os.tmpdir(), 'md-no-camp-' + process.pid + '.sock'), HIVE_HOOK_GUARD_WAIT_MS: '50' });
    assert.deepEqual(res, { status: 0, stdout: '' });
  });
}

test('a Claude session (no guard wait in its env) keeps the old shim behaviour', { skip: !POSIX }, async (t) => {
  const HIVE_SOCK = await silentCamp(t);
  const res = await runShim(t, 'HOOK_SHIM', [], { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, { HIVE_SOCK, HIVE_HOOK_SHIM_WAIT_MS: '50' });
  assert.deepEqual(res, { status: 0, stdout: '' });
});

test('non-Claude workers get the guard wait at spawn, Claude workers do not, and each engine waits longer than the shim', { skip: !POSIX }, async (t) => {
  const { STUDIO_HOOK_LIMITS_DEFAULT: d } = loadTs('src/main/studioHookLimits.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-guard-spawn-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  // The agy spawn check needs a camp script that exists; the bundled one is only in a build.
  const campScript = path.join(home, 'camp-server.js');
  fs.writeFileSync(campScript, '');
  hive.setCampMcpServerPath(campScript);
  const envOf = async (provider) => (await hive.ensureAgent({ id: 'w-' + provider, name: 'W', isGod: false, provider, cwd: home })).env;
  for (const provider of ['codex', 'grok', 'gemini', 'antigravity']) assert.equal((await envOf(provider)).HIVE_HOOK_GUARD_WAIT_MS, String(d.shimMs), provider);
  assert.equal((await envOf('claude')).HIVE_HOOK_GUARD_WAIT_MS, undefined);

  const read = (...p) => JSON.parse(fs.readFileSync(path.join(home, ...p), 'utf8'));
  assert.ok(read('.grok', 'hooks', 'munder-hive.json').hooks.PreToolUse[0].hooks[0].timeout * 1000 > d.shimMs, 'grok');
  assert.ok(read('.gemini', 'config', 'hooks.json')['munder-hive'].PreToolUse[0].hooks[0].timeout * 1000 > d.shimMs, 'antigravity');
  const codex = fs.readFileSync(path.join((await envOf('codex')).CODEX_HOME, 'config.toml'), 'utf8');
  assert.ok(Number(/\[\[hooks\.PreToolUse\.hooks\]\][^[]*?\ntimeout = (\d+)/.exec(codex)[1]) * 1000 > d.shimMs, 'codex');
});
