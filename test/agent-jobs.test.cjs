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

test('parseProcStatFull parses state, ppid, pgid, and starttimeTicks even with spaces and parens in comm', () => {
  // Fields after ')': state(0) ppid(1) pgrp(2) session(3) ... starttime(19)
  const fields = ['S', '200', '210', '210', '0', '-1', '4194304', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', '1234567', '0'];
  const line = `211 (python3 (export) 1) ${fields.join(' ')}`;
  assert.deepEqual(parseProcStatFull(211, line), {
    pid: 211,
    ppid: 200,
    pgid: 210,
    sid: 210,
    state: 'S',
    starttimeTicks: 1234567
  });
  assert.equal(parseProcStatFull(5, 'garbage'), null);
  assert.equal(parseProcStatFull(5, '5 (x) S 1 1'), null);
});

test('parseProcCmdline splits NUL-separated argv and drops trailing empty strings', () => {
  assert.deepEqual(
    parseProcCmdline(Buffer.from(['timeout', '3000', 'python3', 'tools/export.py', 'shapelayers', ''].join('\x00'))),
    ['timeout', '3000', 'python3', 'tools/export.py', 'shapelayers']
  );
  assert.deepEqual(parseProcCmdline(''), []);
});

test('parseProcUptime parses the first float from /proc/uptime', () => {
  assert.equal(parseProcUptime('1161039.55 25524723.50\n'), 1161039.55);
  assert.equal(parseProcUptime('not-a-number'), null);
});

test('formatJobLabel strips wrappers and interpreters to a readable command label', () => {
  assert.equal(
    formatJobLabel(['timeout', '3000', 'python3', 'tools/export.py', 'shapelayers', 'out/export-crowbar']),
    'export.py shapelayers'
  );
  assert.equal(
    formatJobLabel(['timeout', '-k', '10', '--signal=TERM', '3000', 'env', 'FOO=1', 'nice', '-n', '5', 'nohup', 'python3', '-u', 'tools/export.py', 'shapelayers']),
    'export.py shapelayers'
  );
  assert.equal(
    formatJobLabel(['node', '/work/tools/bakehash.mjs', '--all']),
    'bakehash.mjs'
  );
  assert.equal(
    formatJobLabel(['/bin/bash', '/work/tools/render.sh', 'crowbar']),
    'render.sh crowbar'
  );
  assert.equal(formatJobLabel(['sleep', '30']), 'sleep 30');
  assert.equal(formatJobLabel([]), '');
});

test('findAgentJobs finds agent-started jobs, ignores MCP servers, zombies, nested children, and other agents', () => {
  const uptimeSec = 10_000;
  const nowMs = 1_700_000_000_000;
  const clkTck = 100;
  // started 7 min ago => starttimeTicks = (10000 - 420) * 100 = 958000
  const ticksAgo = (sec) => (uptimeSec - sec) * clkTck;

  const procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    // Agent A PTY tree (root 200, pgid 200)
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1800), argv: ['bwrap', '--', 'node', 'jail-net.cjs'] },
    { pid: 201, ppid: 200, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1799), argv: ['node', 'jail-net.cjs'] },
    { pid: 202, ppid: 201, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1798), argv: ['claude'] },
    // MCP server in same pgid: must NOT count as a job
    { pid: 203, ppid: 202, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1797), argv: ['node', 'camp-mcp.cjs'] },
    // Job 1: Claude snapshot shell -> timeout python3 export.py -> render.sh -> chrome (in another pgid)
    { pid: 210, ppid: 202, pgid: 210, state: 'S', starttimeTicks: ticksAgo(420), argv: ['/bin/bash', '-c', 'source /home/u/.claude/shell-snapshots/snapshot-bash-1.sh && eval ...'] },
    { pid: 211, ppid: 210, pgid: 210, state: 'S', starttimeTicks: ticksAgo(420), argv: ['timeout', '3000', 'python3', 'tools/export.py', 'shapelayers', 'out/export-crowbar'] },
    { pid: 212, ppid: 211, pgid: 210, state: 'S', starttimeTicks: ticksAgo(410), argv: ['/bin/bash', 'render.sh'] },
    { pid: 213, ppid: 212, pgid: 213, state: 'S', starttimeTicks: ticksAgo(400), argv: ['chrome', '--headless'] },
    // Job 2: second concurrent snapshot shell -> bakehash.mjs (started 2 min ago)
    { pid: 220, ppid: 202, pgid: 220, state: 'S', starttimeTicks: ticksAgo(120), argv: ['/bin/bash', '-c', 'source /home/u/.claude/shell-snapshots/snapshot-bash-2.sh && eval ...'] },
    { pid: 221, ppid: 220, pgid: 220, state: 'S', starttimeTicks: ticksAgo(120), argv: ['node', '/work/bakehash.mjs'] },
    // Zombie child in its own pgid: must NOT count as a running job
    { pid: 230, ppid: 202, pgid: 230, state: 'Z', starttimeTicks: ticksAgo(60), argv: ['sleep', '5'] },
    // Agent B PTY tree (root 300): must NOT appear under Agent A
    { pid: 300, ppid: 100, pgid: 300, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 310, ppid: 300, pgid: 310, state: 'S', starttimeTicks: ticksAgo(30), argv: ['sleep', '60'] }
  ];

  const jobs = findAgentJobs(procs, 200, { nowMs, uptimeSec, clkTck });
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].label, 'export.py shapelayers');
  assert.equal(jobs[0].pid, 211);
  assert.equal(jobs[0].startedAt, nowMs - 420_000);
  assert.equal(jobs[1].label, 'bakehash.mjs');
  assert.equal(jobs[1].pid, 221);
  assert.equal(jobs[1].startedAt, nowMs - 120_000);

  // Unknown root or agent with only MCP server => empty
  assert.deepEqual(findAgentJobs(procs, 999, { nowMs, uptimeSec, clkTck }), []);
  const onlyMcp = procs.filter((p) => p.pid < 210 || p.pid >= 300);
  assert.deepEqual(findAgentJobs(onlyMcp, 200, { nowMs, uptimeSec, clkTck }), []);

  // Agent B has a detached non-snapshot job (e.g. Codex/agy): still detected
  const jobsB = findAgentJobs(procs, 300, { nowMs, uptimeSec, clkTck });
  assert.equal(jobsB.length, 1);
  assert.equal(jobsB[0].label, 'sleep 60');
});

test('tile view helpers format elapsed time, info line, badge, and tooltip for idle/stopped vs working', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatJobElapsed(45_000), '45s');
  assert.equal(formatJobElapsed(7 * 60_000), '7m');
  assert.equal(formatJobElapsed(72 * 60_000), '1h 12m');

  const job1 = { pid: 3845793, label: 'export.py shapelayers', startedAt: now - 7 * 60_000 };
  const job2 = { pid: 3845900, label: 'bakehash.mjs', startedAt: now - 2 * 60_000 };

  // Halted & idle with 1 job => "stopped · 1 job running: export.py shapelayers · 7m"
  assert.equal(
    agentJobsInfoLine({ status: 'idle', halted: true, jobs: [job1], now }),
    'stopped · 1 job running: export.py shapelayers · 7m'
  );
  // Idle with stoppedWhy and 2 jobs => "stopped · 2 jobs running: export.py shapelayers · 7m"
  assert.equal(
    agentJobsInfoLine({ status: 'idle', halted: false, stoppedWhy: 'stopped: card 2101 doing, no done received', jobs: [job1, job2], now }),
    'stopped · 2 jobs running: export.py shapelayers · 7m'
  );
  // Plain idle (not halted, no stoppedWhy) with 1 job => "1 job running: export.py shapelayers · 7m"
  assert.equal(
    agentJobsInfoLine({ status: 'idle', halted: false, jobs: [job1], now }),
    '1 job running: export.py shapelayers · 7m'
  );
  // No jobs => null (tile falls back to bare stopped / idle)
  assert.equal(agentJobsInfoLine({ status: 'idle', halted: true, jobs: [], now }), null);
  // Mid-step (working/thinking/compacting) => null (normal working tile)
  assert.equal(agentJobsInfoLine({ status: 'working', halted: true, jobs: [job1], now }), null);

  // Badge: not a bare "stopped" when jobs are alive
  const badge1 = agentJobsBadge({ status: 'idle', halted: true, jobs: [job1], now });
  assert.equal(badge1.label, '1 job');
  assert.match(badge1.title, /export\.py shapelayers/);
  const badge2 = agentJobsBadge({ status: 'idle', halted: false, jobs: [job1, job2], now });
  assert.equal(badge2.label, '2 jobs');
  assert.match(badge2.title, /bakehash\.mjs/);
  assert.equal(agentJobsBadge({ status: 'idle', halted: true, jobs: [], now }), null);
  assert.equal(agentJobsBadge({ status: 'working', halted: false, jobs: [job1], now }), null);

  // Tooltip lists all running jobs
  const tip = agentJobsTooltip([job1, job2], now);
  assert.match(tip, /export\.py shapelayers/);
  assert.match(tip, /bakehash\.mjs/);
  assert.match(tip, /7m/);
  assert.match(tip, /2m/);
});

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

test('main, preload, useHive, AgentStrip and AgentCard are wired for hive:agentJobs', () => {
  const mainSrc = indexSource();
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/preload/index.ts'), 'utf8');
  const useHiveSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/hooks/useHive.ts'), 'utf8');
  const stripSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentStrip.tsx'), 'utf8');
  const cardSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentCard.tsx'), 'utf8');

  assert.match(mainSrc, /ipcMain\.handle\(['"]hive:agentJobs['"]/);
  assert.match(preloadSrc, /hiveAgentJobs/);
  const tilesSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/hooks/agentJobsTiles.ts'), 'utf8');
  assert.match(useHiveSrc, /refreshAgentJobTiles\(agentJobsTileApi/);
  assert.match(tilesSrc, /hiveAgentJobs\(\)/);
  assert.match(stripSrc, /jobs=\{a\.jobs\}/);
  assert.match(cardSrc, /agentJobsInfoLine/);
  assert.match(cardSrc, /agentJobsBadge/);
});
