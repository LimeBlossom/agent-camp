'use strict';

// Card task-20261208141932-2407: four review gaps in the agent-job tile display (card 2282).
//   1. The tile follows a job's exit promptly and its elapsed text keeps ticking.
//   2. A setsid'd helper daemon or MCP server under the agent is not a job.
//   3. A SIGSTOP'd (T) job reads as stopped, not running.
//   4. Interpreter flags that take a value do not become the job label.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.resolve(__dirname, '..');
const { parseProcStatFull, formatJobLabel, findAgentJobs, listAgentJobsForRoot } = loadTs('src/main/agentJobs.ts');
const view = loadTs('src/shared/agentJobsView.ts');

const clkTck = 100;
const uptimeSec = 100_000;
const nowMs = 1_700_000_000_000;
const ticksAgo = (sec) => (uptimeSec - sec) * clkTck;
const opts = { nowMs, uptimeSec, clkTck };

test('5. -e is a script flag for shells, inline code for node/ruby; -c/-m stay inline', () => {
  assert.equal(formatJobLabel(['bash', '-e', 'deploy.sh']), 'deploy.sh');
  assert.equal(formatJobLabel(['bash', '-ex', 'deploy.sh', 'prod']), 'deploy.sh prod');
  assert.equal(formatJobLabel(['bash', '-c', 'echo hi']), 'bash');
  assert.equal(formatJobLabel(['node', '-e', 'run()']), 'node');
  assert.equal(formatJobLabel(['ruby', '-e', 'puts 1']), 'ruby');
  assert.equal(formatJobLabel(['python3', '-c', 'print(1)']), 'python3');
  assert.equal(formatJobLabel(['python3', '-m', 'http.server']), 'python3');
});

test('2+3 live: setsid daemon under a fake agent is not a job; a SIGSTOPped job reads stopped', { skip: process.platform !== 'linux' }, async (t) => {
  // The fake agent leads its own session like a PTY child. setsid runs before job control so it
  // execs in place (not a group leader) and sleep 32 stays a child with a session of its own,
  // like a detached MCP server; job control then gives sleep 31 its own pgid in the agent's session.
  const agent = spawn('bash', ['-c', 'setsid sleep 32 & echo daemon $!; set -m; sleep 31 & echo job $!; wait'], {
    detached: true, stdio: ['ignore', 'pipe', 'ignore']
  });
  t.after(() => { try { process.kill(-agent.pid, 'SIGKILL'); } catch { /* gone */ } });
  const pids = {};
  await new Promise((resolve, reject) => {
    let buf = '';
    agent.stdout.on('data', (d) => {
      buf += d;
      for (const m of buf.matchAll(/(job|daemon) (\d+)/g)) pids[m[1]] = Number(m[2]);
      if (pids.job && pids.daemon) resolve();
    });
    agent.on('exit', () => reject(new Error('fake agent exited early')));
  });
  t.after(() => { for (const p of Object.values(pids)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } });
  const until = async (pred) => {
    for (let i = 0; i < 50; i++) {
      const jobs = listAgentJobsForRoot(agent.pid);
      if (pred(jobs)) return jobs;
      await new Promise((r) => setTimeout(r, 100));
    }
    return listAgentJobsForRoot(agent.pid);
  };
  const jobs = await until((j) => j.length === 1 && j[0].label === 'sleep 31');
  assert.deepEqual(jobs.map((j) => j.label), ['sleep 31']);
  assert.ok(!jobs[0].stopped);

  process.kill(pids.job, 'SIGSTOP');
  const frozen = await until((j) => j.length === 1 && j[0].stopped === true);
  assert.equal(frozen[0].stopped, true);
  process.kill(pids.job, 'SIGCONT');
});
