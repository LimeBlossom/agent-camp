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

const canScope = process.platform === 'linux'
  && spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { timeout: 5000 }).status === 0;

test('live: a process started with the prefix sees the scope caps', { skip: !canScope }, () => {
  const read = 'd=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup); cat $d/pids.max $d/memory.high $d/memory.max';
  const r = spawnSync('systemd-run', [...agentScopePrefix(), 'sh', '-c', read], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  const GIB = 1024 ** 3;
  assert.deepEqual(r.stdout.trim().split('\n'), [
    String(AGENT_SCOPE_LIMITS.tasksMax),
    String(parseInt(AGENT_SCOPE_LIMITS.memoryHigh, 10) * GIB),
    String(parseInt(AGENT_SCOPE_LIMITS.memoryMax, 10) * GIB)
  ]);
});
