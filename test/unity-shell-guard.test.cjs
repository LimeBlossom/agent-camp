'use strict';

// The jail covers the Unity editors, but a worker outside sandboxedAgents has no jail. Camp's PreToolUse guard refuses
// its shell launches too, direct or through a repo script, and names the same broker request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-unity-guard-')));
process.on('exit', () => rmTree(base));
process.env.MD_HIVE_SCRATCH_ROOT = path.join(base, 'scratch');

const { unityGuardDeny, UNITY_GUARD_ID } = loadTs('src/main/unityGuard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const REPO = path.join(base, 'Game');
const HOME = path.join(base, 'home');
const AGENT_DIR = path.join(base, 'agents', 'w1');
const EDITOR = `${HOME}/Unity/Hub/Editor/6000.3.11f1/Editor/Unity`;

function script(name, ...lines) {
  const file = path.join(REPO, 'scripts', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o755 });
}
script('check-unity-errors.sh', '#!/bin/bash', 'set -e', 'UNITY="$HOME/Unity/Hub/Editor/$VERSION/Editor/Unity"',
  '"$UNITY" -batchmode -quit \\', '  -projectPath "$PROJECT" \\', '  -logFile "$LOG"');
script('array.sh', '#!/usr/bin/env bash', 'ARGS=(', '  -batchmode', '  -quit', ')', '"$UNITY" "${ARGS[@]}"');
script('string.sh', '#!/bin/sh', 'ARGS="-batchmode -quit"', '"$UNITY" $ARGS');
script('outer.sh', '#!/bin/sh', 'bash scripts/check-unity-errors.sh');
script('rooted.sh', '#!/bin/sh', 'cd "$(dirname "$0")/.."', 'bash scripts/check-unity-errors.sh');
script('loop.sh', '#!/bin/sh', './scripts/loop.sh');
script('lint.sh', '#!/bin/sh', '# never run Unity -batchmode here', 'grep -rn -- -batchmode "$1"', 'npm run lint');

const ctx = (over = {}) => ({ cwd: REPO, home: HOME, env: { AGENT_DIR }, ...over });

test('every way a shell command starts Unity is refused', () => {
  for (const cmd of [
    `${EDITOR} -batchmode -quit -projectPath ${REPO}`,
    '~/Unity/Hub/Editor/6000.3.11f1/Editor/Unity -batchmode',
    '"$UNITY" -batchmode -quit',
    `timeout -k 5 600 ${EDITOR} -batchmode`,
    `nohup xvfb-run -a ${EDITOR} -batchMode &`,
    `bash -c '${EDITOR} -batchmode'`,
    `echo "$(${EDITOR} -batchmode)"`,
    'bash scripts/check-unity-errors.sh',
    'bash -x scripts/check-unity-errors.sh --quick',
    'bash -o pipefail scripts/check-unity-errors.sh -c Release',
    './scripts/check-unity-errors.sh 2>&1 | tail -20',
    'timeout 600 bash scripts/check-unity-errors.sh',
    'source scripts/check-unity-errors.sh',
    'bash scripts/array.sh',
    'bash scripts/string.sh',
    'bash scripts/outer.sh',
    // A runner flag's word value is not the command it runs.
    'timeout -s KILL 600 bash scripts/check-unity-errors.sh',
    'timeout --signal KILL 600 bash scripts/check-unity-errors.sh',
    'env -u VAR bash scripts/check-unity-errors.sh',
    'sudo -u user ./scripts/check-unity-errors.sh',
    'sudo -Eu user bash scripts/check-unity-errors.sh',
    'sudo --user git bash scripts/check-unity-errors.sh',
    'stdbuf -o L bash scripts/check-unity-errors.sh',
    'ionice -c idle bash scripts/check-unity-errors.sh',
    'exec -a name bash scripts/check-unity-errors.sh',
    'time -o times bash scripts/check-unity-errors.sh',
    `xvfb-run -s "-screen 0 1x1x24" ${EDITOR} -batchmode`,
    'env -S "bash scripts/check-unity-errors.sh"',
    'env --split-string="bash scripts/check-unity-errors.sh"',
    'env -C scripts bash check-unity-errors.sh',
    'sudo -D scripts ./check-unity-errors.sh',
    // A directory change the guard cannot follow, or that ends with its subshell, does not hide the script.
    'cd "$(git rev-parse --show-toplevel)" && bash scripts/check-unity-errors.sh',
    'cd "$REPO" && ./scripts/check-unity-errors.sh',
    '(cd scripts && ls); bash scripts/check-unity-errors.sh',
    '(cd /usr && ls); cd scripts && bash check-unity-errors.sh',
    'bash scripts/rooted.sh',
    `bash ${REPO}/scripts/rooted.sh`,
    // An operand the guard cannot evaluate is not taken as the command word.
    'timeout "$SECS" bash scripts/check-unity-errors.sh',
    'timeout ${T:-600} bash scripts/check-unity-errors.sh',
    'timeout -s KILL "$T" bash scripts/check-unity-errors.sh',
    'sudo $FLAG bash scripts/check-unity-errors.sh',
    'timeout 600 "$UNITY" -batchmode',
    'nohup "$UNITY" -batchmode',
    'ARGS="-batchmode -quit"; "$UNITY" $ARGS',
    'ARGS="-batchmode"; out=$("$UNITY" $ARGS); echo "$out"',
    'ARGS="-batchmode" ./scripts/lint.sh',
    'bash -e scripts/check-unity-errors.sh -n'
  ]) assert.ok(unityGuardDeny(cmd, ctx()), `expected DENY: ${cmd}`);
  assert.ok(unityGuardDeny(`cd ${REPO} && bash scripts/check-unity-errors.sh`, ctx({ cwd: base })), 'the script is found after a cd');
  assert.ok(unityGuardDeny(`bash ${REPO}/scripts/rooted.sh`, ctx({ cwd: base })), 'a script that moves to its own root');
});

test('commands and scripts that only mention Unity run', () => {
  for (const cmd of [
    'ls ~/Unity/Hub/Editor',
    'cat scripts/check-unity-errors.sh',
    'grep -rn -- -batchmode scripts',
    'pgrep -f "Unity -batchmode"',
    'git commit -m "Unity -batchmode is refused"',
    'bash scripts/lint.sh src',
    'bash scripts/loop.sh',
    'bash scripts/missing.sh',
    'command -v Unity',
    'sudo -n cat scripts/check-unity-errors.sh',
    'env -i grep Unity notes.txt',
    'sudo -s grep Unity notes.txt',
    'node --test test/unity-log-loop.test.cjs',
    'bash -n scripts/check-unity-errors.sh',
    'bash -xn scripts/check-unity-errors.sh',
    'bash -o noexec scripts/check-unity-errors.sh',
    'PATTERN="Unity -batchmode"; pgrep -f "$PATTERN"',
    'PATTERN="Unity -batchmode"; pgrep -f "$PATTERN" | head -5'
  ]) assert.equal(unityGuardDeny(cmd, ctx()), null, `expected allow: ${cmd}`);
});

test('the refusal names the broker request, ready to send when the project is known', () => {
  const spec = (reason) => JSON.parse(reason.split('\n').find((l) => l.startsWith('{')));
  const direct = unityGuardDeny(`${EDITOR} -batchmode -projectPath .`, ctx());
  assert.match(direct, /request_job with kind "unity"/);
  assert.ok(direct.includes(`${AGENT_DIR}/unity-requests/`), direct);
  assert.equal(spec(direct).project, REPO);
  assert.match(spec(unityGuardDeny('bash scripts/check-unity-errors.sh', ctx())).project, /absolute path/);
});

test('Camp refuses it at PreToolUse for unjailed agents on every CLI, and the Boss override does not lift it', async (t) => {
  const home = fs.mkdtempSync(path.join(base, 'hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'claude-1', name: 'A', provider: 'claude', cwd: REPO });
  await hive.ensureAgent({ id: 'codex-1', name: 'B', provider: 'codex', cwd: REPO });
  await hive.ensureAgent({ id: 'agy-1', name: 'C', provider: 'antigravity', cwd: REPO });
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: REPO, isGod: true });
  const server = new HookServer(hive, () => null, () => ({ notifications: false, bossJailEmergencyOff: true }));
  const fire = async (agent_id, tool_name, tool_input) => {
    const r = await server.handle({ hook_event_name: 'PreToolUse', agent_id, session_id: 's1', cwd: REPO, tool_name, tool_input });
    return r?.hookSpecificOutput ?? {};
  };
  const cmd = 'bash scripts/check-unity-errors.sh';
  for (const out of [
    await fire('claude-1', 'Bash', { command: cmd }),
    await fire('codex-1', 'exec_command', { cmd }),
    await fire('agy-1', 'run_command', { CommandLine: cmd, Cwd: REPO }),
    await fire('god-1', 'Bash', { command: `HIVE_GUARD_OVERRIDE="check" ${cmd}` })
  ]) {
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /Unity does not run from an agent's shell/);
  }
  assert.notEqual((await fire('claude-1', 'Bash', { command: 'git status' })).permissionDecision, 'deny');
  await hive.flushWrites();
  const log = logRows(hive);
  assert.equal(log.filter((e) => e.kind === 'guard-deny' && e.guard === UNITY_GUARD_ID).length, 4);
});
