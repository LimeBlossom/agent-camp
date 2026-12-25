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
const { until } = require('../test-support/wait.cjs');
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
    sleep: async () => new Promise((r) => setImmediate(r)),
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
// State probes for the real-process tests: wait on what the kernel reports, not on a timer.
// Raced before: fixed 5s child-pid timers and 100ms/2s sleeps ahead of the reparent/alive
// asserts. Under 400 CPU burners, 64 runs 32 at a time, the timer version left 4/64 runs
// hung and this version passed 64/64.
const procField = (pid, idx) => {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[idx];
  } catch { return undefined; }
};
const parentOf = (pid) => Number(procField(pid, 1));
// A zombie awaiting its reaper is dead for our purposes; kill(pid, 0) still says alive.
const isRunning = (pid) => { const st = procField(pid, 0); return st !== undefined && st !== 'Z' && st !== 'X'; };
const waitFor = until;
// A forked child keeps its parent's command line until execve, and reads empty during it.
const execed = (pid) => waitFor(() => {
  try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').startsWith('/bin/sleep\0'); } catch { return false; }
});
const exited = (proc) => new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once('exit', r)));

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
      // No deadline: the test timeout bounds it; a pid that never arrives means the process died.
      proc.once('exit', () => reject(new Error('exited before reporting child pid')));
      proc.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const m = buf.match(/child:(\d+)\n/);
        if (m) {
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
  for (const pid of [childA, childB, childC]) await execed(pid);

  const shellOf = new Map([[childA, parentOf(childA)], [childB, parentOf(childB)], [childC, parentOf(childC)]]);
  // Settled = the agent is reaped and its shell is gone, so the sleep has been reparented.
  const stopSettled = async (agent, child) => {
    await exited(agent.proc);
    await waitFor(() => parentOf(child) !== shellOf.get(child));
  };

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
  await stopSettled(a, childA);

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
  await waitFor(() => !isRunning(childA));
  assert.equal(isRunning(childA), false, 'clearJobs must kill Agent A background job');
  assert.equal(isAlive(b.proc.pid), true, 'clearJobs must NOT kill Agent B CLI');
  assert.equal(isAlive(childB), true, 'clearJobs must NOT kill Agent B background job');
  assert.equal(isAlive(process.pid), true, 'clearJobs must NOT kill Camp');

  assert.equal(logs.length, 1);
  assert.equal(logs[0].agentId, 'agent-a');
  assert.ok(logs[0].pids.includes(childA));
  assert.equal(logs[0].command, '/bin/sleep 60');
  assert.equal(logs[0].trigger, 'manual');

  // 3) Stop Agent C -> job survives -> advance clock past ceiling -> runaway guard kills real orphan
  mgr.markSessionEnded('agent-c', clock);
  hardKillTree(c.proc.pid);
  liveRoots.delete('agent-c');
  await stopSettled(c, childC);
  assert.equal(isAlive(childC), true, 'Agent C background job must survive stop');

  clock += 65_000;
  const guardKilled = await mgr.sweepRunaways(clock);
  assert.equal(guardKilled.length, 1);
  assert.equal(guardKilled[0].agentId, 'agent-c');

  await waitFor(() => !isRunning(childC));
  assert.equal(isRunning(childC), false, 'runaway guard must kill orphan past ceiling');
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
    // No deadline: the test timeout bounds it; a pid that never arrives means the process died.
    root.once('exit', () => reject(new Error('exited before reporting child pid')));
    root.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/child:(\d+)\n/);
      if (m) {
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
  await exited(root);
  await waitFor(() => parentOf(child) !== root.pid);
  liveRoots.delete(agentId);
  assert.equal(isAlive(child), true, 'the background job survives its PTY');
  await execed(child);

  mgr.markSessionEnded(agentId);
  assert.deepEqual(mgr.sync()[agentId]?.map((j) => j.pid), [child], 'the untracked job is adopted and shown');

  const res = await mgr.clearJobs(agentId, { source: 'desktop' });
  assert.equal(res.killed, true);
  assert.deepEqual(res.pids, [child]);
  await waitFor(() => !isRunning(child));
  assert.equal(isRunning(child), false, 'clear kills the adopted job');
  assert.equal(isAlive(process.pid), true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].command, '/bin/sleep 60');
});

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