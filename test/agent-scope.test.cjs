'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { spawnSync } = require('node:child_process');
const { wrapForAgentScope, agentScopePrefix, AGENT_SCOPE_LIMITS } = loadTs('src/main/agentScope.ts');
const SCOPE_PROPS = [
  `--property=TasksMax=${AGENT_SCOPE_LIMITS.tasksMax}`,
  `--property=MemoryHigh=${AGENT_SCOPE_LIMITS.memoryHigh}`,
  `--property=MemoryMax=${AGENT_SCOPE_LIMITS.memoryMax}`
];

test('enabled: the agent runs under systemd-run in agents.slice with its argv intact', () => {
  const r = wrapForAgentScope('/usr/bin/claude', ['--model', 'x', 'multi\nline'], true);
  assert.equal(r.file, 'systemd-run');
  assert.deepEqual(r.args, [
    '--user', '--scope', '--quiet', '--collect', '--slice=agents.slice', ...SCOPE_PROPS, '--',
    '/usr/bin/claude', '--model', 'x', 'multi\nline'
  ]);
});

test('disabled: file and args pass through untouched', () => {
  const args = ['a'];
  const r = wrapForAgentScope('/usr/bin/claude', args, false);
  assert.equal(r.file, '/usr/bin/claude');
  assert.equal(r.args, args);
});

test('the prefix ends with -- so agent flags are never read as systemd-run flags', () => {
  assert.equal(agentScopePrefix().at(-1), '--');
});

test('each agent scope caps its own tasks and memory below the shared slice', () => {
  assert.ok(AGENT_SCOPE_LIMITS.tasksMax > 0);
  for (const p of SCOPE_PROPS) assert.ok(agentScopePrefix().includes(p), p);
});

// A scope start can be slow on a loaded host (user manager busy), so both
// calls get a generous deadline; only a real failure to start a scope skips,
// and the skip names why. Once a scope runs, its cap files are polled for
// inside it so a late controller setup is waited on rather than raced.
const SCOPE_START_TIMEOUT_MS = 60000;
const CGROUP_POLL_TRIES = 100;
const CGROUP_POLL_SLEEP_S = 0.1;

function whyNoScope() {
  if (process.platform !== 'linux') return 'not linux';
  const r = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'],
    { encoding: 'utf8', timeout: SCOPE_START_TIMEOUT_MS });
  if (r.status === 0) return null;
  return `systemd-run --user --scope cannot start a scope here (status=${r.status} signal=${r.signal} error=${r.error && r.error.message}): ${(r.stderr || '').trim()}`;
}

test('live: a process started with the prefix sees the scope caps', (t) => {
  const why = whyNoScope();
  if (why) { console.log('SKIP agent-scope live:', why); t.skip(why); return; }
  const read = 'd=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup); '
    + `i=0; while [ ! -r $d/memory.max ] && [ $i -lt ${CGROUP_POLL_TRIES} ]; do sleep ${CGROUP_POLL_SLEEP_S}; i=$((i+1)); done; `
    + 'cat $d/pids.max $d/memory.high $d/memory.max';
  const r = spawnSync('systemd-run', [...agentScopePrefix(), 'sh', '-c', read], { encoding: 'utf8', timeout: SCOPE_START_TIMEOUT_MS });
  assert.equal(r.status, 0, `status=${r.status} signal=${r.signal} error=${r.error && r.error.message} stderr=${r.stderr}`);
  const GIB = 1024 ** 3;
  assert.deepEqual(r.stdout.trim().split('\n'), [
    String(AGENT_SCOPE_LIMITS.tasksMax),
    String(parseInt(AGENT_SCOPE_LIMITS.memoryHigh, 10) * GIB),
    String(parseInt(AGENT_SCOPE_LIMITS.memoryMax, 10) * GIB)
  ]);
});
