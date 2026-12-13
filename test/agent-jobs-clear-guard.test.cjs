'use strict';

// Card task-20261208043608-2339: Lime can always clear an agent's background jobs:
// a kill control on the tile (desktop + phone), plus a runaway cap.
//
// 2228 State/Path/Test table coverage:
//   Row 1 (started / running): live PTY job discovered with timeout, cardId, knownMembers; ignores CLI/MCP & other agents.
//   Row 2 (agent stopped / orphaned): plain stop leaves background job alive and marks it orphaned (survives stop).
//   Row 3 (cleared): manual clear kills running, stopped, and dormant agent jobs (and ONLY them), logs kill.
//   Row 4 (guard-killed): runaway guard kills orphan past own timeout or Camp default ceiling, logs kill, notes tile & card.
//   Row 5 (finished): naturally finished job (and PID-recycled stranger) is pruned without killing or logging.
//   Row 6 (agent live again): a new session takes the agent's reparented orphans off the orphan clock (no guard kill
//                       while live); the clock restarts from that session's end; the new session drops the old notice.
//   Row 7 (session ended, PTY already exited): a job no poll saw is adopted by its AGENT_ID env marker, so the guard
//                       and the clear control reach it; Camp's tree, the dead session's group, other agents and
//                       unmarked processes are never adopted; adoptOrphans (Camp restart) picks up live agents' jobs.
//   Row 8 (edge paths): concurrent clears run one kill and share its result; failed noteCard does not abort the guard
//                       kill or log.
// Plus:
//   - parseJobTimeoutMs unit tests
//   - Real Linux E2E: plain stop leaves job alive; clear kills it & only it; guard kills real orphan past ceiling
//   - Phone server + PHONE_PAGE tests (jobs on live & dormant tiles, Clear jobs button -> POST /api/clear-jobs, guard notice)
//   - Desktop tiles follow main's notices; a failed Clear jobs keeps the tile's jobs and says why
//   - Desktop main/preload/renderer wiring tests

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const ROOT = path.resolve(__dirname, '..');

const agentJobs = loadTs('src/main/agentJobs.ts');
const { hardKillTree, isAlive } = loadTs('src/main/procKill.ts');
const { startPhoneServer, phoneSnapshot } = loadTs('src/main/phone.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

function makeTicks(uptimeSec, clkTck = 100) {
  return (secAgo) => (uptimeSec - secAgo) * clkTck;
}

// ---------------------------------------------------------------------------
// 1. parseJobTimeoutMs
// ---------------------------------------------------------------------------
test('parseJobTimeoutMs parses GNU timeout durations through common command wrappers', () => {
  assert.equal(typeof agentJobs.parseJobTimeoutMs, 'function', 'parseJobTimeoutMs must be exported from src/main/agentJobs.ts');
  const { parseJobTimeoutMs } = agentJobs;

  assert.equal(parseJobTimeoutMs(['timeout', '3000', 'python3', 'tools/export.py']), 3_000_000);
  assert.equal(parseJobTimeoutMs(['timeout', '45s', 'node', 'bake.mjs']), 45_000);
  assert.equal(parseJobTimeoutMs(['timeout', '15m', 'bash', 'build.sh']), 900_000);
  assert.equal(parseJobTimeoutMs(['timeout', '2h', 'python3', 'train.py']), 7_200_000);
  assert.equal(parseJobTimeoutMs(['timeout', '1.5m', 'sleep', '200']), 90_000);
  assert.equal(parseJobTimeoutMs(['timeout', '-k', '10', '--signal=TERM', '600', 'python3', 'run.py']), 600_000);
  assert.equal(parseJobTimeoutMs(['env', 'FOO=1', 'nice', '-n', '5', 'nohup', 'timeout', '120', 'node', 'job.mjs']), 120_000);
  assert.equal(parseJobTimeoutMs(['timeout', '0', 'sleep', '30']), null);
  assert.equal(parseJobTimeoutMs(['python3', 'tools/export.py']), null);
  assert.equal(parseJobTimeoutMs([]), null);

  const { parseEnvironValue } = agentJobs;
  assert.equal(parseEnvironValue(Buffer.from('HOME=/h\0AGENT_ID=agent-a\0PATH=/bin\0'), 'AGENT_ID'), 'agent-a');
  assert.equal(parseEnvironValue('MY_AGENT_ID=x\0HOME=/h\0', 'AGENT_ID'), null);
  assert.equal(parseEnvironValue('AGENT_ID=\0', 'AGENT_ID'), null);
});

// ---------------------------------------------------------------------------
// 2. 2228 Lifecycle Row 1: started -> tracked
// ---------------------------------------------------------------------------
test('job lifecycle [row 1]: started -> tracked with timeout, cardId, and knownMembers while ignoring CLI/MCP and other agents', () => {
  assert.equal(typeof agentJobs.createAgentJobManager, 'function', 'createAgentJobManager must be exported from src/main/agentJobs.ts');
  const uptimeSec = 10_000;
  const nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  const procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    // Agent A (root 200, pgid 200)
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1800), argv: ['bwrap', '--', 'claude'] },
    { pid: 201, ppid: 200, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1799), argv: ['claude'] },
    { pid: 202, ppid: 201, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1798), argv: ['node', 'camp-mcp.cjs'] },
    // Job under Agent A with own timeout 600s
    { pid: 210, ppid: 201, pgid: 210, state: 'S', starttimeTicks: ticksAgo(120), argv: ['timeout', '600', 'python3', 'tools/export.py', 'crowbar'] },
    { pid: 211, ppid: 210, pgid: 210, state: 'S', starttimeTicks: ticksAgo(115), argv: ['python3', 'tools/export.py', 'crowbar'] },
    // Agent B (root 300, pgid 300)
    { pid: 300, ppid: 100, pgid: 300, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap', '--', 'claude'] },
    { pid: 310, ppid: 300, pgid: 310, state: 'S', starttimeTicks: ticksAgo(30), argv: ['sleep', '60'] }
  ];

  const logs = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => new Map([['agent-a', 200], ['agent-b', 300]]),
    cardForAgent: (id) => (id === 'agent-a' ? 'task-2339-a' : 'task-2339-b'),
    snapshot: () => ({ entries: procs, uptimeSec, nowMs }),
    now: () => nowMs,
    selfPid: 100,
    appendLog: (ev) => logs.push(ev)
  });

  const byAgent = mgr.sync();
  assert.equal(byAgent['agent-a']?.length, 1);
  assert.equal(byAgent['agent-a'][0].label, 'export.py crowbar');
  assert.equal(byAgent['agent-b']?.length, 1);
  assert.equal(byAgent['agent-b'][0].label, 'sleep 60');
  assert.equal(logs.length, 0);
});

// ---------------------------------------------------------------------------
// 3. 2228 Lifecycle Row 2: agent stopped -> job survives as orphan
// ---------------------------------------------------------------------------
test('job lifecycle [row 2]: plain stop leaves background job alive and marks it orphaned (survives stop)', () => {
  assert.equal(typeof agentJobs.createAgentJobManager, 'function');
  const uptimeSec = 10_000;
  let nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  let liveRoots = new Map([['agent-a', 200]]);
  let procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1800), argv: ['bwrap', '--', 'claude'] },
    { pid: 210, ppid: 200, pgid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['python3', 'tools/export.py'] }
  ];

  const signals = [];
  const logs = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    snapshot: () => ({ entries: procs, uptimeSec, nowMs }),
    now: () => nowMs,
    signal: (pid, sig) => signals.push({ pid, sig }),
    selfPid: 100,
    appendLog: (ev) => logs.push(ev)
  });

  // Discover while live, then mark session ended (plain stop)
  mgr.sync();
  mgr.markSessionEnded('agent-a', nowMs);

  // Plain stop must NOT kill the background job
  assert.equal(signals.length, 0);
  assert.equal(logs.length, 0);

  // Simulate PTY exiting and child reparented to PID 1 (agent is now stopped/dormant)
  liveRoots = new Map();
  procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 210, ppid: 1, pgid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['python3', 'tools/export.py'] }
  ];

  const afterStop = mgr.sync();
  assert.equal(afterStop['agent-a']?.length, 1, 'orphaned job must remain visible after agent stops/goes dormant');
  assert.equal(afterStop['agent-a'][0].pid, 210);
  assert.equal(afterStop['agent-a'][0].label, 'export.py');
});

// ---------------------------------------------------------------------------
// 4. 2228 Lifecycle Row 3: manual clear (running, stopped, dormant) + safety + log
// ---------------------------------------------------------------------------
test('job lifecycle [row 3]: manual clear kills running, stopped, and dormant agent jobs (and ONLY them), logs kill, leaves CLI/Camp/other agents untouched', async () => {
  assert.equal(typeof agentJobs.createAgentJobManager, 'function');
  const uptimeSec = 10_000;
  const nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  // Agent A is RUNNING with a job (210 -> 211) plus its CLI/MCP (200, 201, 202 in pgid 200).
  // Agent B is RUNNING with its own job (310).
  // Agent C was stopped/dormant with a surviving orphan job (410, reparented to PID 1).
  let liveRoots = new Map([['agent-a', 200], ['agent-b', 300], ['agent-c', 400]]);
  let procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1800), argv: ['bwrap', '--', 'claude'] },
    { pid: 201, ppid: 200, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1799), argv: ['claude'] },
    { pid: 202, ppid: 201, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1798), argv: ['node', 'camp-mcp.cjs'] },
    { pid: 210, ppid: 201, pgid: 210, state: 'S', starttimeTicks: ticksAgo(90), argv: ['python3', 'tools/export.py'] },
    { pid: 211, ppid: 210, pgid: 210, state: 'S', starttimeTicks: ticksAgo(85), argv: ['blender', '-b', 'scene.blend'] },
    { pid: 300, ppid: 100, pgid: 300, state: 'S', starttimeTicks: ticksAgo(1500), argv: ['bwrap', '--', 'claude'] },
    { pid: 310, ppid: 300, pgid: 310, state: 'S', starttimeTicks: ticksAgo(40), argv: ['node', 'other-agent-job.mjs'] },
    { pid: 400, ppid: 100, pgid: 400, state: 'S', starttimeTicks: ticksAgo(1400), argv: ['bwrap', '--', 'claude'] },
    { pid: 410, ppid: 400, pgid: 410, state: 'S', starttimeTicks: ticksAgo(50), argv: ['bash', 'orphan-build.sh'] }
  ];

  const signals = [];
  const logs = [];
  const deadPids = new Set();
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    snapshot: () => ({ entries: procs.filter((p) => !deadPids.has(p.pid)), uptimeSec, nowMs }),
    now: () => nowMs,
    sleep: async () => {},
    graceMs: 10,
    selfPid: 100,
    signal: (target, sig) => {
      signals.push({ target, sig });
      // Simulate SIGKILL killing the target pid or pgid
      if (sig === 'SIGKILL') {
        for (const p of procs) {
          if (target < 0 ? p.pgid === -target : p.pid === target) deadPids.add(p.pid);
        }
      }
    },
    appendLog: (ev) => logs.push(ev)
  });

  // Initial scan; then stop Agent C so it becomes dormant with orphan 410
  mgr.sync();
  mgr.markSessionEnded('agent-c', nowMs);
  liveRoots.delete('agent-c');
  deadPids.add(400);
  procs = procs.map((p) => (p.pid === 410 ? { ...p, ppid: 1 } : p));

  // Clear running Agent A's jobs
  const resA = await mgr.clearJobs('agent-a', { source: 'desktop' });
  assert.equal(resA.ok, true);
  assert.equal(resA.killed, true);
  assert.deepEqual(resA.pids.sort((a, b) => a - b), [210, 211]);

  // Verify NEVER touched Camp (100), Agent A CLI/MCP (200/201/202), Agent B (300/310), or Agent C (410)
  for (const s of signals) {
    assert.notEqual(Math.abs(s.target), 100, 'must never signal Camp');
    assert.notEqual(Math.abs(s.target), 200, 'must never signal Agent A CLI session/pgid');
    assert.notEqual(Math.abs(s.target), 201, 'must never signal Agent A CLI');
    assert.notEqual(Math.abs(s.target), 202, 'must never signal Agent A MCP');
    assert.notEqual(Math.abs(s.target), 300, 'must never signal Agent B');
    assert.notEqual(Math.abs(s.target), 310, 'must never signal Agent B job');
    assert.notEqual(Math.abs(s.target), 410, 'must never signal Agent C job when clearing A');
  }
  assert.equal(logs.length, 1);
  assert.equal(logs[0].kind, 'agent-jobs-killed');
  assert.equal(logs[0].agentId, 'agent-a');
  assert.deepEqual([...logs[0].pids].sort((a, b) => a - b), [210, 211]);
  assert.match(logs[0].command, /export\.py/);
  assert.equal(logs[0].trigger, 'manual');
  assert.ok(logs[0].reason);

  // Clear dormant Agent C's orphan job
  const resC = await mgr.clearJobs('agent-c', { source: 'phone' });
  assert.equal(resC.ok, true);
  assert.equal(resC.killed, true);
  assert.deepEqual(resC.pids, [410]);
  assert.equal(logs.length, 2);
  assert.equal(logs[1].agentId, 'agent-c');
  assert.equal(logs[1].source, 'phone');
  assert.match(logs[1].command, /orphan-build\.sh/);

  // Agent B's job is still untouched and visible
  const remaining = mgr.sync();
  assert.equal(remaining['agent-a'], undefined);
  assert.equal(remaining['agent-c'], undefined);
  assert.equal(remaining['agent-b']?.length, 1);
  assert.equal(remaining['agent-b'][0].pid, 310);

  // Clearing an agent with no jobs is a safe no-op with no extra log
  const resEmpty = await mgr.clearJobs('agent-a', { source: 'desktop' });
  assert.equal(resEmpty.ok, true);
  assert.equal(resEmpty.killed, false);
  assert.equal(logs.length, 2);
});

// ---------------------------------------------------------------------------
// 5. 2228 Lifecycle Row 4: runaway guard (own timeout & Camp default ceiling)
// ---------------------------------------------------------------------------
test('job lifecycle [row 4]: runaway guard kills orphan past own timeout or Camp default ceiling, logs kill, notes tile and card, leaves active-session jobs alone', async () => {
  assert.equal(typeof agentJobs.createAgentJobManager, 'function');
  const uptimeSec = 10_000;
  let nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  // Agent A: orphan with own timeout 120s (started 100s ago -> 20s left)
  // Agent B: orphan with NO own timeout (Camp default ceiling = 300s in this test)
  // Agent C: ACTIVE session with job running 900s (must NOT be guard-killed!)
  const liveRoots = new Map([['agent-a', 200], ['agent-b', 300], ['agent-c', 400]]);
  const procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 210, ppid: 200, pgid: 210, state: 'S', starttimeTicks: ticksAgo(100), argv: ['timeout', '120', 'python3', 'slow-export.py'] },
    { pid: 300, ppid: 100, pgid: 300, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 310, ppid: 300, pgid: 310, state: 'S', starttimeTicks: ticksAgo(10), argv: ['node', 'no-timeout-job.mjs'] },
    { pid: 400, ppid: 100, pgid: 400, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 410, ppid: 400, pgid: 410, state: 'S', starttimeTicks: ticksAgo(900), argv: ['python3', 'active-session-job.py'] }
  ];

  const deadPids = new Set();
  const logs = [];
  const cardNotes = [];
  const notices = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    cardForAgent: (id) => `card-${id}`,
    snapshot: () => ({ entries: procs.filter((p) => !deadPids.has(p.pid)), uptimeSec, nowMs }),
    now: () => nowMs,
    sleep: async () => {},
    graceMs: 10,
    defaultCeilingMs: 300_000, // 5 min default ceiling
    selfPid: 100,
    signal: (target, sig) => {
      if (sig === 'SIGTERM' || sig === 'SIGKILL') {
        for (const p of procs) {
          if (target < 0 ? p.pgid === -target : p.pid === target) deadPids.add(p.pid);
        }
      }
    },
    appendLog: (ev) => logs.push(ev),
    noteCard: (cardId, note) => cardNotes.push({ cardId, note }),
    onKillNotice: (n) => notices.push(n)
  });

  mgr.sync();
  // End sessions for A and B (C stays active!)
  mgr.markSessionEnded('agent-a', nowMs);
  mgr.markSessionEnded('agent-b', nowMs);
  liveRoots.delete('agent-a');
  liveRoots.delete('agent-b');
  deadPids.add(200);
  deadPids.add(300);

  // At +10s: neither A (20s left on own timeout) nor B (300s default) is past ceiling
  nowMs += 10_000;
  let killed = await mgr.sweepRunaways(nowMs);
  assert.equal(killed.length, 0);
  assert.equal(logs.length, 0);

  // At +25s: A is past its own 120s timeout (started 100s before t0 -> 125s elapsed); B is still under 300s default; C is active
  nowMs += 15_000;
  killed = await mgr.sweepRunaways(nowMs);
  assert.equal(killed.length, 1);
  assert.equal(killed[0].agentId, 'agent-a');
  assert.deepEqual(killed[0].pids, [210]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].trigger, 'guard');
  assert.equal(logs[0].agentId, 'agent-a');
  assert.match(logs[0].command, /slow-export\.py/);
  assert.match(logs[0].reason, /timeout|ceiling|runaway/i);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].agentId, 'agent-a');
  assert.equal(cardNotes.length, 1);
  assert.equal(cardNotes[0].cardId, 'card-agent-a');
  assert.match(cardNotes[0].note, /slow-export\.py/);
  assert.ok(mgr.getNotice('agent-a'), 'tile notice must be stored for agent-a');

  // At +310s from t0: B is now past Camp's 300s default ceiling; C is STILL active and untouched!
  nowMs += 285_000;
  killed = await mgr.sweepRunaways(nowMs);
  assert.equal(killed.length, 1);
  assert.equal(killed[0].agentId, 'agent-b');
  assert.deepEqual(killed[0].pids, [310]);
  assert.equal(logs.length, 2);
  assert.equal(cardNotes.length, 2);
  assert.equal(cardNotes[1].cardId, 'card-agent-b');

  // Agent C's active-session job was NEVER killed
  assert.equal(deadPids.has(410), false, 'active-session job must never be killed by runaway guard');
});

// ---------------------------------------------------------------------------
// 6. 2228 Lifecycle Row 5: finished job & PID-recycling protection
// ---------------------------------------------------------------------------
test('job lifecycle [row 5]: naturally finished job (and recycled PID stranger) is pruned without killing or logging', async () => {
  assert.equal(typeof agentJobs.createAgentJobManager, 'function');
  const uptimeSec = 10_000;
  let nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  let liveRoots = new Map([['agent-a', 200]]);
  let procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 210, ppid: 200, pgid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['python3', 'done-soon.py'] }
  ];

  const signals = [];
  const logs = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    snapshot: () => ({ entries: procs, uptimeSec, nowMs }),
    now: () => nowMs,
    sleep: async () => {},
    defaultCeilingMs: 60_000,
    selfPid: 100,
    signal: (target, sig) => signals.push({ target, sig }),
    appendLog: (ev) => logs.push(ev)
  });

  mgr.sync();
  mgr.markSessionEnded('agent-a', nowMs);
  liveRoots = new Map();

  // Job 210 exited naturally and the kernel recycled PID 210 for an unrelated process (different starttimeTicks!)
  procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 210, ppid: 1, pgid: 210, state: 'S', starttimeTicks: ticksAgo(1), argv: ['unrelated-daemon'] }
  ];

  nowMs += 120_000; // past ceiling
  const killed = await mgr.sweepRunaways(nowMs);
  assert.equal(killed.length, 0);
  assert.equal(signals.length, 0, 'must NEVER kill a recycled PID with a different starttimeTicks');
  assert.equal(logs.length, 0);
  assert.equal(mgr.sync()['agent-a'], undefined);
});

// ---------------------------------------------------------------------------
// 7. 2228 Lifecycle Row 6: edge paths (new session, concurrent clear, failed noteCard)
// ---------------------------------------------------------------------------
test('job lifecycle [row 6]: an agent live again takes its reparented orphan off the orphan clock; the clock restarts from the next session end; the new session drops the old notice', async () => {
  const uptimeSec = 10_000;
  let nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  const liveRoots = new Map([['agent-a', 200]]);
  const procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 210, ppid: 200, pgid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['python3', 'long_export.py'] }
  ];
  const deadPids = new Set();
  const logs = [];
  const signals = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    snapshot: () => ({ entries: procs.filter((p) => !deadPids.has(p.pid)), uptimeSec, nowMs }),
    now: () => nowMs,
    sleep: async () => {},
    graceMs: 0,
    defaultCeilingMs: 60_000,
    selfPid: 100,
    agentOf: () => null,
    signal: (target, sig) => {
      signals.push([target, sig]);
      for (const p of procs) {
        if (target < 0 ? p.pgid === -target : p.pid === target) deadPids.add(p.pid);
      }
    },
    appendLog: (ev) => logs.push(ev)
  });
  mgr.sync();

  // A restart: session 1 ends, its PTY dies, and the job is reparented to init.
  mgr.markSessionEnded('agent-a', nowMs);
  liveRoots.delete('agent-a');
  deadPids.add(200);
  procs.find((p) => p.pid === 210).ppid = 1;

  // Session 2 starts on a new PTY.
  nowMs += 10_000;
  procs.push({ pid: 300, ppid: 100, pgid: 300, state: 'S', starttimeTicks: ticksAgo(0), argv: ['bwrap'] });
  liveRoots.set('agent-a', 300);
  mgr.markSessionStarted('agent-a');

  // Ten minutes on, far past the 60 s ceiling, the agent is live: the guard leaves its job alone.
  nowMs += 10 * 60_000;
  assert.deepEqual(await mgr.sweepRunaways(nowMs), []);
  assert.deepEqual(signals, []);
  assert.equal(mgr.sync()['agent-a']?.[0]?.pid, 210, 'the reparented job stays on the live tile');

  // Session 2 ends: the ceiling counts from this end, not session 1's.
  const end2 = nowMs;
  mgr.markSessionEnded('agent-a', end2);
  liveRoots.delete('agent-a');
  deadPids.add(300);
  assert.deepEqual(await mgr.sweepRunaways(end2 + 59_000), [], 'inside the ceiling of the latest session end');
  const killed = await mgr.sweepRunaways(end2 + 60_000);
  assert.equal(killed.length, 1);
  assert.deepEqual(killed[0].pids, [210]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].trigger, 'guard');
  assert.ok(mgr.getNotice('agent-a'));
  assert.deepEqual(Object.keys(mgr.listNotices()), ['agent-a']);

  // The next session drops the notice in main, and tiles follow listNotices.
  procs.push({ pid: 400, ppid: 100, pgid: 400, state: 'S', starttimeTicks: ticksAgo(0), argv: ['bwrap'] });
  liveRoots.set('agent-a', 400);
  mgr.markSessionStarted('agent-a');
  assert.equal(mgr.getNotice('agent-a'), null);
  assert.deepEqual(mgr.listNotices(), {});
});

test('job lifecycle [row 7]: a session whose PTY exited before any poll leaves jobs that are adopted by AGENT_ID, so the guard and clear reach them; Camp, the dead session group, other agents and unmarked processes are never adopted', async () => {
  const uptimeSec = 10_000;
  let nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  const liveRoots = new Map([['agent-a', 200], ['agent-b', 300]]);
  const procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    // A Camp helper started for agent-a (it carries agent-a's id but is Camp's own child).
    { pid: 150, ppid: 100, pgid: 100, state: 'S', starttimeTicks: ticksAgo(30), argv: ['node', 'camp-helper.js'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(50), argv: ['bwrap'] },
    { pid: 300, ppid: 100, pgid: 300, state: 'S', starttimeTicks: ticksAgo(500), argv: ['bwrap'] }
  ];
  const markers = new Map([[150, 'agent-a']]);
  const deadPids = new Set();
  const logs = [];
  const signals = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    snapshot: () => ({ entries: procs.filter((p) => !deadPids.has(p.pid)), uptimeSec, nowMs }),
    now: () => nowMs,
    sleep: async () => {},
    graceMs: 0,
    defaultCeilingMs: 60_000,
    selfPid: 100,
    agentOf: (pid) => markers.get(pid) ?? null,
    signal: (target, sig) => {
      signals.push([target, sig]);
      for (const p of procs) {
        if (target < 0 ? p.pgid === -target : p.pid === target) deadPids.add(p.pid);
      }
    },
    appendLog: (ev) => logs.push(ev)
  });
  mgr.markSessionStarted('agent-a');
  mgr.markSessionStarted('agent-b');

  // agent-a's PTY exits before any poll; what it left behind is already reparented to init.
  deadPids.add(200);
  liveRoots.delete('agent-a');
  procs.push(
    // A lingering MCP server in agent-a's own session group: part of the CLI, not a job.
    { pid: 220, ppid: 1, pgid: 200, state: 'S', starttimeTicks: ticksAgo(40), argv: ['node', 'mcp-server.js'] },
    { pid: 230, ppid: 1, pgid: 230, state: 'S', starttimeTicks: ticksAgo(20), argv: ['timeout', '120', 'python3', 'export.py'] },
    { pid: 231, ppid: 230, pgid: 230, state: 'S', starttimeTicks: ticksAgo(20), argv: ['python3', 'export.py'] },
    { pid: 240, ppid: 1, pgid: 240, state: 'S', starttimeTicks: ticksAgo(15), argv: ['sleep', '600'] },
    // agent-b's job, reparented by an earlier restart of agent-b, and one of Lime's own processes.
    { pid: 350, ppid: 1, pgid: 350, state: 'S', starttimeTicks: ticksAgo(25), argv: ['sleep', '900'] },
    { pid: 360, ppid: 1, pgid: 360, state: 'S', starttimeTicks: ticksAgo(25), argv: ['vim', 'notes.md'] }
  );
  for (const pid of [220, 230, 231, 240]) markers.set(pid, 'agent-a');
  markers.set(350, 'agent-b');

  const end = nowMs;
  mgr.markSessionEnded('agent-a', end);
  const shown = mgr.sync();
  assert.deepEqual(shown['agent-a'].map((j) => [j.pid, j.label]), [[230, 'export.py'], [240, 'sleep 600']]);
  assert.equal(shown['agent-b'], undefined, "ending agent-a's session adopts only agent-a's processes");

  // Guard: 240 has no timeout (60 s ceiling from the session end); 230 runs under its own 120 s timeout.
  assert.deepEqual(await mgr.sweepRunaways(end + 59_000), []);
  const guarded = await mgr.sweepRunaways(end + 60_000);
  assert.equal(guarded.length, 1);
  assert.deepEqual(guarded[0].pids, [240]);

  // Clear reaches the other adopted job and its child.
  const cleared = await mgr.clearJobs('agent-a', { source: 'desktop' });
  assert.equal(cleared.killed, true);
  assert.deepEqual(cleared.pids, [230, 231]);
  assert.deepEqual(logs.map((l) => [l.trigger, l.pids]), [['guard', [240]], ['manual', [230, 231]]]);

  // A Camp restart: adoptOrphans picks up the live agent-b's reparented job, which stays off the orphan clock.
  mgr.adoptOrphans();
  assert.deepEqual(mgr.sync()['agent-b']?.map((j) => j.pid), [350]);
  assert.deepEqual(await mgr.sweepRunaways(end + 3_600_000), []);

  const untouchable = [100, 150, 220, 300, 350, 360];
  for (const [target] of signals) {
    assert.ok(!untouchable.includes(Math.abs(target)), `signal ${target} must never reach Camp, its helper, agent-a's CLI group, agent-b or Lime's process`);
  }
  for (const pid of untouchable) assert.equal(deadPids.has(pid), false, `pid ${pid} must survive`);
});

test('job lifecycle [row 8]: concurrent clears run one kill and share its result; a failed card note does not stop the guard kill or log', async () => {
  const uptimeSec = 10_000;
  let nowMs = 1_700_000_000_000;
  const ticksAgo = makeTicks(uptimeSec);

  const liveRoots = new Map([['agent-a', 200]]);
  const procs = [
    { pid: 100, ppid: 1, pgid: 100, state: 'S', starttimeTicks: ticksAgo(3600), argv: ['electron'] },
    { pid: 200, ppid: 100, pgid: 200, state: 'S', starttimeTicks: ticksAgo(1000), argv: ['bwrap'] },
    { pid: 210, ppid: 200, pgid: 210, state: 'S', starttimeTicks: ticksAgo(60), argv: ['python3', 'orphan1.py'] }
  ];
  const deadPids = new Set();
  const logs = [];
  const signals = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    cardForAgent: () => 'missing-card-id',
    snapshot: () => ({ entries: procs.filter((p) => !deadPids.has(p.pid)), uptimeSec, nowMs }),
    now: () => nowMs,
    sleep: async () => new Promise((r) => setTimeout(r, 15)),
    graceMs: 15,
    defaultCeilingMs: 60_000,
    selfPid: 100,
    agentOf: () => null,
    signal: (target, sig) => {
      signals.push([target, sig]);
      for (const p of procs) {
        if (target < 0 ? p.pgid === -target : p.pid === target) deadPids.add(p.pid);
      }
    },
    appendLog: (ev) => logs.push(ev),
    noteCard: () => { throw new Error('card not found'); }
  });

  mgr.sync();
  mgr.markSessionEnded('agent-a', nowMs);
  liveRoots.delete('agent-a');
  deadPids.add(200);
  nowMs += 65_000;

  // noteCard throws, but the guard kill still lands, logs and stores its notice.
  const killed = await mgr.sweepRunaways(nowMs);
  assert.equal(killed.length, 1);
  assert.equal(logs.length, 1);
  assert.ok(mgr.getNotice('agent-a'));

  // Two clears at once (desktop and phone) run one kill and return the same result.
  liveRoots.set('agent-a', 500);
  procs.push(
    { pid: 500, ppid: 100, pgid: 500, state: 'S', starttimeTicks: ticksAgo(5), argv: ['bwrap'] },
    { pid: 510, ppid: 500, pgid: 510, state: 'S', starttimeTicks: ticksAgo(2), argv: ['sleep', '99'] }
  );
  mgr.markSessionStarted('agent-a');
  mgr.sync();
  const termsBefore = signals.filter(([, sig]) => sig === 'SIGTERM').length;
  const [r1, r2] = await Promise.all([
    mgr.clearJobs('agent-a', { source: 'desktop' }),
    mgr.clearJobs('agent-a', { source: 'phone' })
  ]);
  assert.equal(r2, r1, 'the second clear joins the first one in flight');
  assert.equal(r1.ok, true);
  assert.equal(r1.killed, true);
  assert.deepEqual(r1.pids, [510]);
  assert.equal(signals.filter(([, sig]) => sig === 'SIGTERM').length - termsBefore, 1, 'one SIGTERM, not one per clear');
  assert.equal(logs.length, 2, 'concurrent clears log one kill');
  assert.equal(deadPids.has(500), false, "the clear never touches the agent's CLI");
});

// ---------------------------------------------------------------------------
// 8. Real Linux E2E: stopped agent's job survives stop; clear kills it & only it;
//    runaway guard kills orphan past ceiling
// ---------------------------------------------------------------------------
test('real Linux E2E: stopped agent job survives plain stop; clear control kills it and only it; guard kills orphan past ceiling', {
  skip: process.platform !== 'linux' ? 'Linux /proc only' : false
}, async (t) => {
  assert.equal(typeof agentJobs.createAgentJobManager, 'function');

  const spawnFakeAgent = () => {
    const script = `
      const { spawn } = require('node:child_process');
      // Job control puts sleep in its own process group inside the agent's session, like a
      // shell job; a setsid'd (detached) child would read as a helper daemon (card 2407).
      const sh = spawn('/bin/bash', ['-c', 'set -m; /bin/sleep 60 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      sh.stdout.on('data', (d) => {
        out += d;
        const m = out.match(/^(\\d+)\\n/);
        if (m) process.stdout.write('child:' + m[1] + '\\n');
      });
      setInterval(() => {}, 10000);
    `;
    const proc = spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: ['ignore', 'pipe', 'inherit']
    });
    const childPidPromise = new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('timed out waiting for child pid')), 5000);
      proc.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const m = buf.match(/child:(\d+)\n/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
    });
    return { proc, childPidPromise };
  };

  const a = spawnFakeAgent();
  const b = spawnFakeAgent();
  const c = spawnFakeAgent();
  const childA = await a.childPidPromise;
  const childB = await b.childPidPromise;
  const childC = await c.childPidPromise;

  t.after(() => {
    for (const pid of [a.proc.pid, b.proc.pid, c.proc.pid, childA, childB, childC]) {
      if (pid) hardKillTree(pid);
    }
  });

  const liveRoots = new Map([
    ['agent-a', a.proc.pid],
    ['agent-b', b.proc.pid],
    ['agent-c', c.proc.pid]
  ]);
  const logs = [];
  const cardNotes = [];
  const notices = [];
  let clock = Date.now();

  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    cardForAgent: (id) => `card-${id}`,
    now: () => clock,
    graceMs: 100,
    defaultCeilingMs: 60_000,
    appendLog: (ev) => logs.push(ev),
    noteCard: (cardId, note) => cardNotes.push({ cardId, note }),
    onKillNotice: (n) => notices.push(n)
  });

  // Discover all 3 live jobs
  const initial = mgr.sync();
  assert.equal(initial['agent-a']?.length, 1);
  assert.equal(initial['agent-b']?.length, 1);
  assert.equal(initial['agent-c']?.length, 1);

  // 1) Plain stop of Agent A (kill PTY process group -a.proc.pid, same as hardKillTree in procKill.ts)
  mgr.markSessionEnded('agent-a', clock);
  hardKillTree(a.proc.pid);
  liveRoots.delete('agent-a');
  await new Promise((r) => setTimeout(r, 100));

  // Verify Agent A's background job SURVIVED the stop and is still reported!
  assert.equal(isAlive(childA), true, 'stopped agent background job must survive plain stop (B)');
  const afterStop = mgr.sync();
  assert.equal(afterStop['agent-a']?.length, 1, 'surviving orphan job must stay visible on stopped/dormant agent');
  assert.equal(afterStop['agent-a'][0].pid, childA);

  // 2) Manual clear on stopped/dormant Agent A kills childA and ONLY childA
  const clearRes = await mgr.clearJobs('agent-a', { source: 'desktop' });
  assert.equal(clearRes.ok, true);
  assert.equal(clearRes.killed, true);
  assert.ok(clearRes.pids.includes(childA));

  // Wait briefly for kernel reap
  const deadlineA = Date.now() + 2000;
  while (isAlive(childA) && Date.now() < deadlineA) await new Promise((r) => setTimeout(r, 30));
  assert.equal(isAlive(childA), false, 'clearJobs must kill Agent A background job');
  assert.equal(isAlive(b.proc.pid), true, 'clearJobs must NOT kill Agent B CLI');
  assert.equal(isAlive(childB), true, 'clearJobs must NOT kill Agent B background job');
  assert.equal(isAlive(process.pid), true, 'clearJobs must NOT kill Camp');

  assert.equal(logs.length, 1);
  assert.equal(logs[0].agentId, 'agent-a');
  assert.ok(logs[0].pids.includes(childA));
  assert.match(logs[0].command, /sleep/);
  assert.equal(logs[0].trigger, 'manual');

  // 3) Stop Agent C -> job survives -> advance clock past ceiling -> runaway guard kills real orphan
  mgr.markSessionEnded('agent-c', clock);
  hardKillTree(c.proc.pid);
  liveRoots.delete('agent-c');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isAlive(childC), true, 'Agent C background job must survive stop');

  clock += 65_000;
  const guardKilled = await mgr.sweepRunaways(clock);
  assert.equal(guardKilled.length, 1);
  assert.equal(guardKilled[0].agentId, 'agent-c');

  const deadlineC = Date.now() + 2000;
  while (isAlive(childC) && Date.now() < deadlineC) await new Promise((r) => setTimeout(r, 30));
  assert.equal(isAlive(childC), false, 'runaway guard must kill orphan past ceiling');
  assert.equal(isAlive(childB), true, 'runaway guard must NOT kill active Agent B job');
  assert.equal(logs.length, 2);
  assert.equal(logs[1].trigger, 'guard');
  assert.equal(logs[1].agentId, 'agent-c');
  assert.equal(notices.length, 1);
  assert.equal(cardNotes.length, 1);
  assert.equal(cardNotes[0].cardId, 'card-agent-c');
});

test('real Linux E2E [row 7]: a job started after the last poll of a session whose PTY already exited is adopted by AGENT_ID and cleared', {
  skip: process.platform !== 'linux' ? 'Linux /proc only' : false
}, async (t) => {
  const agentId = `e2e-agent-${process.pid}`;
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
    child.unref();
    process.stdout.write('child:' + child.pid + '\\n');
    setInterval(() => {}, 10000);
  `;
  const root = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, AGENT_ID: agentId }
  });
  const child = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('timed out waiting for child pid')), 5000);
    root.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/child:(\d+)\n/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });
  t.after(() => {
    for (const pid of [root.pid, child]) if (pid) hardKillTree(pid);
  });

  const liveRoots = new Map([[agentId, root.pid]]);
  const logs = [];
  const mgr = agentJobs.createAgentJobManager({
    liveRoots: () => liveRoots,
    graceMs: 100,
    defaultCeilingMs: 60_000,
    appendLog: (ev) => logs.push(ev)
  });
  mgr.markSessionStarted(agentId);

  // The PTY exits before any poll saw its job; the job is reparented away from Camp.
  hardKillTree(root.pid);
  const rootDeadline = Date.now() + 2000;
  while (isAlive(root.pid) && Date.now() < rootDeadline) await new Promise((r) => setTimeout(r, 30));
  liveRoots.delete(agentId);
  assert.equal(isAlive(child), true, 'the background job survives its PTY');

  mgr.markSessionEnded(agentId);
  assert.deepEqual(mgr.sync()[agentId]?.map((j) => j.pid), [child], 'the untracked job is adopted and shown');

  const res = await mgr.clearJobs(agentId, { source: 'desktop' });
  assert.equal(res.killed, true);
  assert.deepEqual(res.pids, [child]);
  const deadline = Date.now() + 2000;
  while (isAlive(child) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(isAlive(child), false, 'clear kills the adopted job');
  assert.equal(isAlive(process.pid), true);
  assert.equal(logs.length, 1);
  assert.match(logs[0].command, /sleep 60/);
});

test('desktop tiles follow main: a notice main dropped leaves the tile, and a failed Clear jobs keeps the jobs and says why', async () => {
  const view = loadTs('src/shared/agentJobsView.ts');
  const job = { pid: 42, label: 'export.py', startedAt: 1 };
  const notice = { agentId: 'a1', pids: [42], command: 'python3 export.py', reason: 'runaway-guard: orphan exceeded own timeout', killedAt: 5 };
  const tiles = new Map([
    ['a1', { id: 'a1', jobs: [job], jobKillNotice: notice }],
    ['a2', { id: 'a2' }]
  ]);
  const updates = [];
  const store = {
    tiles: () => [...tiles.values()],
    update: (id, patch) => { updates.push([id, patch]); tiles.set(id, { ...tiles.get(id), ...patch }); }
  };
  let mainJobs = { a1: [job] };
  let mainNotices = {};
  let clearImpl = async () => { throw new Error('ipc gone'); };
  const api = { jobs: async () => mainJobs, notices: async () => mainNotices, clear: (id) => clearImpl(id) };

  // A new session dropped the notice in main: the desktop tile drops it too and keeps its job.
  await view.refreshAgentJobTiles(api, store);
  assert.equal(tiles.get('a1').jobKillNotice, undefined);
  assert.deepEqual(tiles.get('a1').jobs, [job]);
  assert.deepEqual(updates.map(([id]) => id), ['a1'], 'an unchanged tile is not touched');
  mainNotices = { a1: notice };
  await view.refreshAgentJobTiles(api, store);
  assert.deepEqual(tiles.get('a1').jobKillNotice, notice);

  // The IPC call fails: jobs and notice stay, and the tile says why.
  assert.equal(await view.clearAgentJobsFromTile(api, store, 'a1'), null);
  assert.deepEqual(tiles.get('a1').jobs, [job]);
  assert.deepEqual(tiles.get('a1').jobKillNotice, notice);
  assert.equal(tiles.get('a1').jobClearError, 'ipc gone');
  assert.equal(view.agentJobsAlertLine(notice, 'ipc gone'), 'Could not clear jobs: ipc gone');

  // Camp refuses: same.
  clearImpl = async (id) => ({ ok: false, agentId: id, killed: false, pids: [], command: '', reason: 'invalid agentId', error: 'invalid agentId' });
  await view.clearAgentJobsFromTile(api, store, 'a1');
  assert.deepEqual(tiles.get('a1').jobs, [job]);
  assert.equal(tiles.get('a1').jobClearError, 'invalid agentId');

  // ok but nothing killed while main still sees the job: the tile shows main's jobs, not an empty list.
  clearImpl = async (id) => { mainNotices = {}; return { ok: true, agentId: id, killed: false, pids: [], command: '', reason: 'manual-clear (desktop)' }; };
  await view.clearAgentJobsFromTile(api, store, 'a1');
  assert.deepEqual(tiles.get('a1').jobs, [job]);
  assert.equal(tiles.get('a1').jobKillNotice, undefined);
  assert.equal(tiles.get('a1').jobClearError, undefined);

  // A clear that killed: main reports no job, so the tile has none.
  clearImpl = async (id) => { mainJobs = {}; return { ok: true, agentId: id, killed: true, pids: [42], command: 'python3 export.py', reason: 'manual-clear (desktop)' }; };
  await view.clearAgentJobsFromTile(api, store, 'a1');
  assert.equal(tiles.get('a1').jobs, undefined);
  assert.equal(view.agentJobsAlertLine(undefined, undefined), null);
  assert.equal(view.agentJobsAlertLine(notice, undefined), 'Runaway job killed: python3 export.py');
});

// ---------------------------------------------------------------------------
// 9. Phone UI & HTTP endpoint: jobs shown (incl. dormant) + POST /api/clear-jobs
// ---------------------------------------------------------------------------
test('phone server and page show running background jobs and Clear jobs control posting to /api/clear-jobs', async () => {
  const cleared = [];
  const job = { pid: 9991, label: 'export.py crowbar', startedAt: Date.now() - 120_000 };
  const notice = { agentId: 'a2', pids: [8881], command: 'stale.py', reason: 'runaway-guard', killedAt: Date.now() - 5000 };

  // Snapshot check: includes jobs on live agents AND dormant agents with orphan jobs
  const snap = phoneSnapshot({
    token: () => 'secret',
    state: () => ({
      agents: [{ id: 'a1', name: 'Grookey', status: 'idle', action: '', isGod: false, character: '' }],
      restorableAgents: [{ id: 'a2', name: 'Charmander', status: 'dormant', action: '', isGod: false, character: '' }]
    }),
    tasks: () => [],
    transcript: () => null,
    answer: () => ({ ok: true }),
    message: () => ({ ok: true }),
    agentJobs: () => ({ a1: [job], a2: [{ pid: 9992, label: 'bake.mjs', startedAt: Date.now() - 60_000 }] }),
    jobKillNotice: (id) => (id === 'a2' ? notice : null)
  }, 'test-build');

  const a1 = snap.agents.find((x) => x.id === 'a1');
  const a2 = snap.agents.find((x) => x.id === 'a2');
  assert.equal(a1?.jobs?.length, 1, 'live agent on phone must carry its running jobs');
  assert.equal(a1.jobs[0].label, 'export.py crowbar');
  assert.equal(a2?.jobs?.length, 1, 'dormant agent with live orphan jobs must appear on phone with its jobs');
  assert.equal(a2?.jobNotice?.command, 'stale.py');

  // HTTP POST /api/clear-jobs check
  let handler;
  const origCreate = http.createServer;
  const origIfaces = os.networkInterfaces;
  http.createServer = (fn) => { handler = fn; return { listen: (_p, _h, cb) => cb?.(), close() {}, on() {} }; };
  os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
  try {
    startPhoneServer({
      token: () => 'secret',
      state: () => ({ agents: [], restorableAgents: [] }),
      tasks: () => [],
      transcript: () => null,
      answer: () => ({ ok: true }),
      message: () => ({ ok: true }),
      clearAgentJobs: async (id) => {
        cleared.push(id);
        return { ok: true, agentId: id, killed: true, pids: [9991], command: 'export.py', reason: 'manual-clear' };
      }
    }, 'test-build');
  } finally {
    http.createServer = origCreate;
    os.networkInterfaces = origIfaces;
  }

  const req = new (require('node:events').EventEmitter)();
  req.method = 'POST';
  req.url = '/api/clear-jobs';
  req.headers = { authorization: 'Bearer secret' };
  let status = 0;
  let body = '';
  const res = {
    writeHead(s) { status = s; },
    end(b) { body = String(b ?? ''); }
  };
  const handled = handler(req, res);
  req.emit('data', Buffer.from(JSON.stringify({ agentId: 'a1' })));
  req.emit('end');
  await handled;
  await new Promise((r) => setImmediate(r));

  assert.equal(status, 200, `expected 200 from POST /api/clear-jobs, got ${status}: ${body}`);
  assert.deepEqual(cleared, ['a1']);
  assert.equal(JSON.parse(body).ok, true);

  // Phone page UI check: renders Clear jobs button and posts to /api/clear-jobs
  const SCRIPT = PHONE_PAGE.slice(PHONE_PAGE.indexOf('<script>') + 8, PHONE_PAGE.indexOf('</script>'));
  class DomNode {
    constructor(tag) { this.tagName = tag; this.childNodes = []; this.parentNode = null; this.dataset = {}; this.className = ''; this.attrs = {}; this.style = {}; }
    get children() { return this.childNodes.filter((n) => n.tagName !== '#text'); }
    get lastElementChild() { const c = this.children; return c[c.length - 1] || null; }
    appendChild(n) { return this.insertBefore(n, null); }
    insertBefore(n, ref) {
      if (n.parentNode) n.parentNode.removeChild(n);
      const i = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
      this.childNodes.splice(i, 0, n);
      n.parentNode = this;
      return n;
    }
    removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
    set textContent(t) { this.childNodes = []; if (t) { const tx = new DomNode('#text'); tx.data = String(t); this.appendChild(tx); } }
    get textContent() { return this.tagName === '#text' ? this.data : this.childNodes.map((n) => n.textContent).join(''); }
    setAttribute(k, v) { this.attrs[k] = v; }
    addEventListener() {}
    closest(tag) { let n = this; while (n && n.tagName !== tag.toUpperCase()) n = n.parentNode; return n; }
    all(pred, acc = []) { this.childNodes.forEach((c) => { if (pred(c)) acc.push(c); c.all(pred, acc); }); return acc; }
  }
  const posts = [];
  const bodyEl = new DomNode('BODY');
  const byId = {};
  for (const id of ['stamp', 'main', 'askBadge', 'resultsBadge', 'feedbackBadge']) byId[id] = bodyEl.appendChild(new DomNode(id === 'main' ? 'MAIN' : 'SPAN'));
  const nav = bodyEl.appendChild(new DomNode('NAV'));
  byId.nav = nav;
  for (const t of ['floor', 'ask', 'tasks']) { const btn = nav.appendChild(new DomNode('BUTTON')); btn.dataset.tab = t; }
  const document = {
    hidden: false, activeElement: null,
    createElement: (tag) => new DomNode(tag.toUpperCase()),
    createTextNode: (t) => { const n = new DomNode('#text'); n.data = String(t); return n; },
    getElementById: (id) => byId[id],
    querySelectorAll: (sel) => bodyEl.all((n) => sel[0] === '.' ? n.className.split(' ')[0] === sel.slice(1) : n.tagName === (sel === 'nav button' ? 'BUTTON' : sel.toUpperCase())),
    addEventListener() {}
  };
  vm.runInNewContext(SCRIPT, {
    document,
    location: { hash: '#tok', pathname: '/' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { scrollY: 0, scrollTo() {} },
    fetch: (u, o) => {
      if (o && o.method === 'POST') {
        posts.push({ path: u, body: JSON.parse(o.body) });
        return Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      return Promise.resolve({ status: 200, json: () => Promise.resolve(snap) });
    },
    setInterval() {},
    Date, JSON, Object, Array, String
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const clearBtns = byId.main.all((n) => n.tagName === 'BUTTON' && /clear jobs/i.test(n.textContent));
  assert.ok(clearBtns.length >= 1, `expected Clear jobs button on phone tile, rendered: ${byId.main.textContent}`);
  clearBtns[0].onclick({ stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  assert.ok(posts.some((p) => p.path === '/api/clear-jobs' && p.body.agentId === 'a1'), `expected POST /api/clear-jobs for a1, got ${JSON.stringify(posts)}`);
});

// ---------------------------------------------------------------------------
// 10. Desktop main, preload, renderer wiring for Clear jobs & runaway guard
// ---------------------------------------------------------------------------
test('desktop main, preload, useHive, AgentStrip and AgentCard wire Clear jobs (live + dormant) and runaway guard', () => {
  const mainSrc = indexSource();
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/preload/index.ts'), 'utf8');
  const useHiveSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/hooks/useHive.ts'), 'utf8');
  const stripSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentStrip.tsx'), 'utf8');
  const cardSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentCard.tsx'), 'utf8');

  assert.match(mainSrc, /ipcMain\.handle\(['"]hive:clearAgentJobs['"]/);
  assert.match(mainSrc, /createAgentJobManager/);
  assert.match(mainSrc, /sweepRunaways/);
  assert.match(mainSrc, /markSessionEnded/);
  assert.match(preloadSrc, /hiveClearAgentJobs/);
  assert.match(preloadSrc, /onAgentJobKilled/);
  assert.match(useHiveSrc, /onAgentJobKilled/);
  assert.match(stripSrc, /onClearJobs/);
  assert.match(cardSrc, /onClearJobs/);
  assert.match(cardSrc, /Clear jobs/i);

  // Round 2 (merge review 4baec0574): tiles follow main's notices, Clear only changes a tile on success,
  // Camp restarts re-adopt jobs, and card notes go through the shared append primitive.
  const tilesSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/hooks/agentJobsTiles.ts'), 'utf8');
  assert.match(mainSrc, /ipcMain\.handle\(['"]hive:agentJobNotices['"]/);
  assert.match(mainSrc, /agentJobManager\.adoptOrphans\(\)/);
  assert.match(mainSrc, /noteCard: \(cardId, note\) => \{\s*if \(hive\.enabled\(\)\) hive\.appendCardNote\(cardId, note\);/);
  assert.match(preloadSrc, /hiveAgentJobNotices/);
  assert.match(tilesSrc, /hiveAgentJobNotices\(\)/);
  assert.match(useHiveSrc, /refreshAgentJobTiles\(agentJobsTileApi/);
  assert.match(stripSrc, /clearAgentJobsFromTile\(agentJobsTileApi, agentJobsTileStore, a\.id\)/);
  assert.doesNotMatch(stripSrc, /hiveClearAgentJobs\(a\.id\)\.then/);
  assert.match(cardSrc, /agentJobsAlertLine\(jobKillNotice, jobClearError\)/);
});
