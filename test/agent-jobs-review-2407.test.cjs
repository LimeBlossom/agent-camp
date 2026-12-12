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

test('1. job tiles poll fast while any tile has a job, and the elapsed clock ticks only while jobs show', () => {
  const job = { pid: 5, label: 'sleep 30', startedAt: nowMs - 5_000 };
  const idle = view.agentJobsPollMs([{ id: 'a' }, { id: 'b', jobs: [] }]);
  const active = view.agentJobsPollMs([{ id: 'a' }, { id: 'b', jobs: [job] }]);
  assert.equal(idle, view.AGENT_JOBS_POLL_IDLE_MS);
  assert.equal(active, view.AGENT_JOBS_POLL_ACTIVE_MS);
  assert.ok(active <= 2000, 'a finished job leaves the tile within about 2s');
  assert.equal(view.agentJobsClockMs([job]), view.AGENT_JOBS_CLOCK_MS);
  assert.ok(view.AGENT_JOBS_CLOCK_MS <= 1000, 'elapsed seconds tick every second');
  assert.equal(view.agentJobsClockMs([]), null);
  assert.equal(view.agentJobsClockMs(undefined), null);

  const useHiveSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/hooks/useHive.ts'), 'utf8');
  const cardSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentCard.tsx'), 'utf8');
  assert.match(useHiveSrc, /agentJobsPollMs\(/, 'useHive schedules the next job poll from agentJobsPollMs');
  assert.doesNotMatch(useHiveSrc, /setInterval\(\(\) => \{ void poll\(\); \}, 15000\)/);
  assert.match(cardSrc, /agentJobsClockMs\(/, 'AgentCard re-renders on the job clock');
});

test('2. a setsid daemon (own session) under the agent is not a job; a snapshot shell still is', () => {
  const procs = [
    { pid: 200, ppid: 1, pgid: 200, sid: 200, state: 'S', starttimeTicks: ticksAgo(1800), argv: ['bwrap'] },
    { pid: 202, ppid: 200, pgid: 200, sid: 200, state: 'S', starttimeTicks: ticksAgo(1798), argv: ['claude'] },
    // MCP-server-like helper started detached (setsid): its own session and pgid
    { pid: 240, ppid: 202, pgid: 240, sid: 240, state: 'S', starttimeTicks: ticksAgo(1790), argv: ['node', '/opt/mcp/server.js', '--stdio'] },
    { pid: 241, ppid: 240, pgid: 240, sid: 240, state: 'S', starttimeTicks: ticksAgo(1789), argv: ['uv', 'tool', 'uvx', 'blender-mcp'] },
    // Claude snapshot shell is setsid'd too, but it is the Bash tool's job wrapper
    { pid: 210, ppid: 202, pgid: 210, sid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['/bin/bash', '-c', 'source /h/.claude/shell-snapshots/snapshot-bash-1.sh && eval x'] },
    { pid: 211, ppid: 210, pgid: 211, sid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['python3', 'export.py'] },
    // Job-control child in its own pgid but the agent's session: a job
    { pid: 250, ppid: 202, pgid: 250, sid: 200, state: 'S', starttimeTicks: ticksAgo(30), argv: ['sleep', '60'] }
  ];
  const labels = findAgentJobs(procs, 200, opts).map((j) => j.label);
  assert.deepEqual(labels, ['export.py', 'sleep 60']);

  const fields = ['S', '200', '210', '205', '0', '-1', '4194304', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', '1234567', '0'];
  assert.equal(parseProcStatFull(211, `211 (x) ${fields.join(' ')}`).sid, 205);
});

test('3. a SIGSTOPped (T) job reads as stopped on the tile, not running', () => {
  const procs = [
    { pid: 200, ppid: 1, pgid: 200, sid: 200, state: 'S', starttimeTicks: ticksAgo(1800), argv: ['bwrap'] },
    { pid: 250, ppid: 200, pgid: 250, sid: 200, state: 'T', starttimeTicks: ticksAgo(120), argv: ['python3', 'bake.py'] },
    { pid: 260, ppid: 200, pgid: 260, sid: 200, state: 'S', starttimeTicks: ticksAgo(60), argv: ['sleep', '60'] }
  ];
  const jobs = findAgentJobs(procs, 200, opts);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].stopped, true);
  assert.ok(!jobs[1].stopped);

  assert.equal(
    view.agentJobsInfoLine({ status: 'idle', jobs: [jobs[0]], now: nowMs }),
    '1 job stopped: bake.py · 2m'
  );
  assert.equal(
    view.agentJobsInfoLine({ status: 'idle', halted: true, jobs, now: nowMs }),
    'stopped · 1 job running, 1 stopped: bake.py · 2m'
  );
  assert.match(view.agentJobsTooltip(jobs, nowMs), /^bake\.py · 2m · stopped\nsleep 60 · 1m$/);
  // A tile must repaint when a job is stopped or resumed.
  assert.equal(view.sameAgentJobs([jobs[0]], [{ ...jobs[0], stopped: false }]), false);
});

test('4. interpreter flags that take a value do not become the label', () => {
  assert.equal(formatJobLabel(['node', '-r', 'preload.js', 'script.js']), 'script.js');
  assert.equal(formatJobLabel(['python', '-W', 'ignore', 'x.py']), 'x.py');
  assert.equal(formatJobLabel(['node', '--require', 'ts-node/register', 'tools/bake.ts', 'all']), 'bake.ts all');
  assert.equal(formatJobLabel(['python3', '-X', 'utf8', '-u', 'export.py', 'shapes']), 'export.py shapes');
  // Unchanged: flag-free and inline-code forms
  assert.equal(formatJobLabel(['python3', '-u', 'export.py']), 'export.py');
  assert.equal(formatJobLabel(['node', '--import=tsx', 'run.ts']), 'run.ts');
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
