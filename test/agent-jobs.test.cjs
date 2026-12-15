'use strict';

// Card task-20261207181954-2282: Agent tile shows "stopped" while the agent's
// background job still runs.
// Tests:
//   1. /proc stat, cmdline, uptime parsing and job label formatting (src/main/agentJobs.ts)
//   2. Process-tree discovery: detached / snapshot-shell jobs counted once per job,
//      ignoring MCP servers in the PTY session group, zombies, and other agents
//   3. Tile view formatting (src/shared/agentJobsView.ts): running-job info line,
//      badge label, and multi-job tooltip when idle/stopped vs bare stopped with no jobs
//   4. Live Linux fake-agent E2E: idle fake agent with a live child reports the
//      running-job state; after the child exits it reports stopped
//   5. Main/preload/renderer IPC wiring for hive:agentJobs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const ROOT = path.resolve(__dirname, '..');

const {
  parseProcStatFull,
  parseProcCmdline,
  parseProcUptime,
  formatJobLabel,
  findAgentJobs,
  listAgentJobsForRoot
} = loadTs('src/main/agentJobs.ts');

const {
  formatJobElapsed,
  agentJobsInfoLine,
  agentJobsBadge,
  agentJobsTooltip
} = loadTs('src/shared/agentJobsView.ts');

test('fake agent with idle session and live child reports running-job state; with no live child reports stopped', {
  skip: process.platform !== 'linux' ? 'Linux /proc only' : false
}, async (t) => {
  // Spawn a fake agent in its own process group (like a PTY) that starts/stops
  // a snapshot-bash background child on stdin commands.
  const agentScript = `
    const { spawn } = require('node:child_process');
    const readline = require('node:readline');
    let child = null;
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (line === 'start') {
        child = spawn('/bin/bash', ['-c', 'source /x/.claude/shell-snapshots/snapshot-bash-t.sh 2>/dev/null || true && sleep 30 && true'], {
          detached: true,
          stdio: 'ignore'
        });
        process.stdout.write('started:' + child.pid + '\\n');
      } else if (line === 'stop') {
        if (!child) { process.stdout.write('stopped\\n'); return; }
        const c = child;
        child = null;
        c.once('exit', () => process.stdout.write('stopped\\n'));
        try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch {} }
      }
    });
    process.stdout.write('ready\\n');
  `;

  const fakeAgent = spawn(process.execPath, ['-e', agentScript], {
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit']
  });
  t.after(() => {
    try { process.kill(-fakeAgent.pid, 'SIGKILL'); } catch { /* already gone */ }
    try { fakeAgent.kill('SIGKILL'); } catch { /* already gone */ }
  });

  const waitLine = (prefix) => new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${prefix}`)), 5000);
    const onData = (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (l.startsWith(prefix)) {
          clearTimeout(timer);
          fakeAgent.stdout.off('data', onData);
          resolve(l);
          return;
        }
      }
    };
    fakeAgent.stdout.on('data', onData);
  });

  await waitLine('ready');

  // 1) Idle fake agent with NO live child => no jobs, tile reports stopped
  const before = listAgentJobsForRoot(fakeAgent.pid);
  assert.deepEqual(before, []);
  assert.equal(agentJobsInfoLine({ status: 'idle', halted: true, jobs: before, now: Date.now() }), null);
  assert.equal(agentJobsBadge({ status: 'idle', halted: true, jobs: before, now: Date.now() }), null);

  // 2) Start a live background child => reports running-job state
  const startedP = waitLine('started:');
  fakeAgent.stdin.write('start\n');
  await startedP;

  let during = [];
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    during = listAgentJobsForRoot(fakeAgent.pid);
    if (during.length === 1 && during[0].label === 'sleep 30') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(during.length, 1, `expected 1 running job, got ${JSON.stringify(during)}`);
  assert.equal(during[0].label, 'sleep 30');
  assert.ok(during[0].pid > 0);
  assert.ok(during[0].startedAt <= Date.now());

  const line = agentJobsInfoLine({ status: 'idle', halted: true, jobs: during, now: Date.now() });
  assert.ok(line, 'expected running-job info line');
  assert.match(line, /^stopped · 1 job running: sleep 30 · \d+[smh]/);
  const badge = agentJobsBadge({ status: 'idle', halted: true, jobs: during, now: Date.now() });
  assert.equal(badge?.label, '1 job');

  // 3) End the child => back to stopped
  const stoppedP = waitLine('stopped');
  fakeAgent.stdin.write('stop\n');
  await stoppedP;

  const after = listAgentJobsForRoot(fakeAgent.pid);
  assert.deepEqual(after, []);
  assert.equal(agentJobsInfoLine({ status: 'idle', halted: true, jobs: after, now: Date.now() }), null);
  assert.equal(agentJobsBadge({ status: 'idle', halted: true, jobs: after, now: Date.now() }), null);
});
