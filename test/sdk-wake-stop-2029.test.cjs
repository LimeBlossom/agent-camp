'use strict';

/** task-20261206033910-2029: a running or stalled headless wake can be stopped from the detail panel and the agent strip. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const AGENT = 'squirtle';
const CARD = 'card-stop';
const STOP_WAIT_MS = 5_000;

/** A wake that blocks until its abort signal fires, then reports an aborted wake. */
function blockingWake() {
  const seen = [];
  const wake = (req) => new Promise((resolve) => {
    seen.push(req);
    req.signal.addEventListener('abort', () => resolve({ ok: false, exit: 'aborted', text: '', turns: 2, error: 'stopped by the user', resumed: false, dormant: false }));
  });
  return { wake, seen };
}

function schedulerFixture(wake) {
  let now = 1_000_000;
  const tasks = [{ id: CARD, assignee: AGENT, status: 'doing' }];
  const logs = [];
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [AGENT], cwdOf: () => '/wt', tasks: () => tasks, inbox: () => [],
    prompt: () => 'p', wake, pane: () => {}, log: (e) => logs.push(e), now: () => now
  });
  return { scheduler, logs, tasks, advance: (ms) => { now += ms; } };
}

const settle = () => new Promise((r) => setImmediate(r));

test('stop() aborts a running wake: the wake ends and the fleet row returns to idle', async () => {
  const { wake, seen } = blockingWake();
  const f = schedulerFixture(wake);
  const beat = f.scheduler.tick();
  await settle();
  assert.equal(f.scheduler.isRunning(AGENT), true);
  assert.ok(seen[0].signal instanceof AbortSignal, 'the wake request carries an abort signal');
  assert.equal(f.scheduler.stop(AGENT), true);
  await beat;
  assert.equal(f.scheduler.isRunning(AGENT), false);
  assert.deepEqual(f.scheduler.queuedMessageIds(AGENT), []);
  assert.equal(f.scheduler.progressOf(AGENT), undefined);
  assert.equal(f.scheduler.lastWakeFailure(AGENT)?.exit, 'aborted');
});

test('stop() works on a stalled wake (no stream for the stall window)', async () => {
  const { wake } = blockingWake();
  const f = schedulerFixture(wake);
  const beat = f.scheduler.tick();
  await settle();
  f.advance(60 * 60 * 1000);
  assert.equal(f.scheduler.stop(AGENT), true);
  await beat;
  assert.equal(f.scheduler.isRunning(AGENT), false);
});

test('stop() with no running wake does nothing', async () => {
  const f = schedulerFixture(async () => ({ ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false }));
  assert.equal(f.scheduler.stop(AGENT), false);
});

test('a stopped wake is held back, not re-woken on the next beat, and the card is left as it was', async () => {
  const { wake, seen } = blockingWake();
  const f = schedulerFixture(wake);
  const beat = f.scheduler.tick();
  await settle();
  f.scheduler.stop(AGENT);
  await beat;
  assert.ok(f.scheduler.holdRemainingMs(AGENT) > 0, 'a hold keeps the stopped agent from being woken straight back');
  const woke = await f.scheduler.tick();
  assert.deepEqual(woke, []);
  assert.equal(seen.length, 1);
  assert.equal(f.tasks[0].status, 'doing');
});

test('the worker engine aborts its run through the signal and reports exit aborted without a resume retry', async () => {
  let runs = 0;
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: () => '/h', scratchRoot: () => '/s',
    runCamp: (_s, _a, _t, _j, opts) => new Promise((resolve) => {
      runs++;
      opts.signal.addEventListener('abort', () => resolve({ ok: false, stdout: 'could not resume', aborted: true }));
    }),
    writePayload: () => {}, removePayload: () => {}, getSession: () => 'tracked', recordSession: () => {}, pane: () => {}, log: () => {}
  });
  const ac = new AbortController();
  const p = engine.wake({ agentId: 'a', wake: 'todo', cwd: '/wt', prompt: 'p', signal: ac.signal });
  await settle();
  ac.abort();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.exit, 'aborted');
  assert.equal(runs, 1);
  assert.equal(engine.isActive('a'), false);
});

test('the credits job runner kills the child process when its signal aborts', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-stop-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'hang.mjs');
  fs.writeFileSync(script, "console.log('pid:' + process.pid); setInterval(() => {}, 1000);");
  const broker = new CreditsJobBroker({
    hiveRoot: () => dir, agent: () => null, allowed: () => false, getKey: () => 'sk-ant-x', notify: () => {}, log: () => {},
    resultsRoot: () => dir, parentEnv: () => ({ PATH: process.env.PATH })
  });
  const ac = new AbortController();
  // Abort only once the child reports its pid, so the kill hits a running process however slow the host is.
  let seen = '';
  let pid = 0;
  const p = broker.runCamp(script, [], 600, 'job', {
    signal: ac.signal,
    onData: (chunk) => {
      seen += chunk;
      const m = /pid:(\d+)/.exec(seen);
      if (m && !pid) { pid = Number(m[1]); ac.abort(); }
    }
  });
  const res = await p;
  assert.ok(pid > 0, 'the child reported its pid before the abort');
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the child process is gone');
});

test('wiring: stop IPC, preload, detail panel and agent strip all offer Stop for a running SDK wake', () => {
  assert.match(indexSource(), /ipcMain\.handle\('agent-sdk:stop'[\s\S]{0,200}agentSdkScheduler\.stop\(/);
  assert.match(read('src/preload/index.ts'), /agentSdkStop[\s\S]{0,120}agent-sdk:stop/);
  for (const rel of ['src/renderer/src/components/AgentDetailPanel.tsx', 'src/renderer/src/components/AgentStrip.tsx']) {
    const src = read(rel);
    assert.match(src, /agentSdkStop\(/, rel);
    assert.match(src, /sdkAgent\.stop/, rel);
  }
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'));
  assert.ok(en.sdkAgent.stop && en.sdkAgent.stopTip);
});
