'use strict';

// Hardening of the agent-sdk worker engine: wake backoff, tail-preserving output cap,
// chunk-safe key redaction, engine fall-through, pane log cap, resume-miss failure.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const REPO = path.join(__dirname, '..');
const KEY = 'sk-ant-hardening-secret-987654321';
const { CreditsJobBroker, TailCappedOutput, KeyRedactor } = loadTs('src/main/creditsJob.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { AgentSdkWorkerEngine, parseAgentSdkOutput } = loadTs('src/main/agentSdkWorker.ts');
const { appendCappedLog } = loadTs('src/main/paneLog.ts');
const { chooseEngine, chooseSpawnEngine } = loadTs('src/main/engineChoice.ts');

function tmp(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-hard-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// ── #1 backoff ──────────────────────────────────────────────────────────────────────────────
function sched(wake, over = {}) {
  let now = 1_000_000;
  const calls = { wakes: 0, log: [] };
  const deps = {
    enrolled: () => ['a'], cwdOf: () => '/wt', tasks: () => [{ id: 'c1', assignee: 'a', status: 'todo' }], inbox: () => [],
    prompt: () => 'p', wake: async (r) => { calls.wakes++; return wake(r); }, pane: () => {}, log: (e) => calls.log.push(e), now: () => now, ...over
  };
  return { s: new AgentSdkScheduler(deps), calls, advance: (ms) => { now += ms; } };
}
const fail = (exit) => async () => ({ ok: false, exit, text: '', turns: 0, error: 'x', resumed: false, dormant: false });

test('a failed wake is not retried every beat: backoff doubles, then clears on success', async () => {
  let ok = false;
  const { s, calls, advance } = sched(async () => (ok ? { ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false } : fail('error')()));
  await s.tick();
  assert.equal(calls.wakes, 1);
  advance(15_000);
  assert.deepEqual(await s.tick(), []);
  assert.equal(calls.wakes, 1);
  advance(50_000);
  await s.tick();
  assert.equal(calls.wakes, 2);
  assert.ok(s.holdRemainingMs('a') > 100_000, 'second failure doubles the hold');
  ok = true;
  advance(200_000);
  await s.tick();
  assert.equal(calls.wakes, 3);
  assert.equal(s.holdRemainingMs('a'), 0);
});

test('a refused wake (key/ledger) holds at least 5 minutes; a thrown wake also holds', async () => {
  let r = sched(fail('refused'));
  await r.s.tick();
  r.advance(120_000);
  await r.s.tick();
  assert.equal(r.calls.wakes, 1);
  r.advance(200_000);
  await r.s.tick();
  assert.equal(r.calls.wakes, 2);
  r = sched(async () => { throw new Error('boom'); });
  await r.s.tick();
  await r.s.tick();
  assert.equal(r.calls.wakes, 1);
});

test('a missing worktree is logged once, not every beat', async () => {
  const r = sched(fail('error'), { cwdOf: () => undefined });
  await r.s.tick(); await r.s.tick();
  assert.equal(r.calls.log.filter((e) => e.exit === 'refused').length, 1);
});

test('held and unenrolled agents stay untouched and keep no backoff state', async () => {
  let held = true;
  const r = sched(fail('error'), { held: () => held });
  await r.s.tick();
  assert.equal(r.calls.wakes, 0);
  held = false;
  await r.s.tick();
  assert.equal(r.calls.wakes, 1);
  const u = sched(fail('error'), { enrolled: () => [] });
  await u.s.tick();
  assert.equal(u.calls.wakes, 0);
  assert.equal(u.s.holdRemainingMs('a'), 0);
  const h = sched(fail('error'), { held: () => true });
  await h.s.tick();
  assert.equal(h.s.holdRemainingMs('a'), 0);
});

test('expired and unenrolled backoff entries are pruned from the failures map', async () => {
  let enrolled = ['a'];
  const r = sched(fail('error'), { enrolled: () => enrolled });
  await r.s.tick();
  assert.equal(r.s.failures.size, 1);
  enrolled = [];
  await r.s.tick();
  assert.equal(r.s.failures.size, 0, 'unenrolled agent pruned');
  enrolled = ['a'];
  await r.s.tick();
  assert.equal(r.s.failures.size, 1);
  r.advance(60_000 + 1_800_000 + 1);
  enrolled = ['b'];
  await r.s.tick();
  assert.equal(r.s.failures.size, 0);
  enrolled = ['a'];
  await r.s.tick();
  r.advance(1_000);
  assert.equal(r.s.failures.size, 1, 'a fresh hold is kept while it (or its decay window) is live');
});

test('chooseSpawnEngine: agent-sdk falls through to claude, and a lone agent-sdk gets a clear diagnostic', () => {
  const free = () => true;
  const ok = chooseSpawnEngine(['agent-sdk', 'claude'], {}, free, () => false);
  assert.equal(ok.choice.engine.id, 'claude');
  const only = chooseSpawnEngine(['agent-sdk'], {}, free, () => false);
  assert.match(only.error, /none of the requested engines \(agent-sdk\)/);
  assert.match(only.error, /config\.agentSdkAgents/);
  const none = chooseSpawnEngine(['claude'], {}, () => false, () => false);
  assert.ok(!/agentSdkAgents/.test(none.error));
});

// ── #2 tail, #4 redaction ───────────────────────────────────────────────────────────────────
test('TailCappedOutput keeps the end of a chatty run', () => {
  const o = new TailCappedOutput(100, 100);
  for (let i = 0; i < 100; i++) o.append('x'.repeat(50) + '\n');
  o.append('CREDITS_USAGE {"cost_usd":0.5}\n');
  const out = o.toString();
  assert.ok(out.length < 1000);
  assert.match(out, /chars truncated/);
  assert.ok(out.endsWith('CREDITS_USAGE {"cost_usd":0.5}\n'));
});

test('KeyRedactor hides a key and a multi-byte char split across chunks', () => {
  const r = new KeyRedactor(KEY);
  let out = '';
  const buf = Buffer.from(`pre ${KEY} mid ${KEY} é€ end`);
  for (let i = 0; i < buf.length; i += 3) out += r.push(buf.subarray(i, i + 3));
  out += r.flush();
  assert.equal(out, 'pre [key] mid [key] é€ end');
  const r2 = new KeyRedactor(KEY);
  assert.equal(r2.push(`a ${KEY.slice(0, 10)}`), 'a ');
  assert.equal(r2.flush(), KEY.slice(0, 10));
});

function broker(t, script) {
  const home = tmp(t);
  const file = path.join(home, 's.mjs');
  fs.writeFileSync(file, script);
  const b = new CreditsJobBroker({
    hiveRoot: () => path.join(home, 'hive'), agent: () => null, allowed: () => false, getKey: () => KEY, notify: () => {},
    log: () => {}, resultsRoot: () => path.join(home, 'r'), parentEnv: () => ({ PATH: process.env.PATH })
  });
  return { b, file };
}

test('a chatty wake over 1 MB still yields the trailing result and usage markers, with no key leak', async (t) => {
  const { b, file } = broker(t, `
const k = process.env.CAMP_CONSOLE_KEY;
for (let i = 0; i < 40; i++) process.stdout.write('y'.repeat(50000) + k + '\\n');
process.stdout.write('WORKER_RESULT_BEGIN\\nall done\\nWORKER_RESULT_END\\nCREDITS_USAGE {"cost_usd":0.42,"num_turns":7,"is_error":true}\\n');
`);
  const pane = [];
  const res = await b.runCamp(file, [], 60, 'j', { onData: (c) => pane.push(c) });
  assert.ok(res.stdout.length < 1_100_000);
  assert.ok(!res.stdout.includes(KEY) && !pane.join('').includes(KEY));
  const p = parseAgentSdkOutput(res.stdout);
  assert.equal(p.costUsd, 0.42);
  assert.equal(p.turns, 7);
  assert.equal(p.isError, true);
});

// ── #3 fall-through ─────────────────────────────────────────────────────────────────────────
test('chooseEngine falls through from a blocked agent-sdk to claude', () => {
  const pick = chooseEngine(['agent-sdk', 'claude'], {}, () => true, (e) => e.id === 'agent-sdk');
  assert.equal(pick.engine.id, 'claude');
  assert.equal(chooseEngine(['agent-sdk'], {}, () => true, (e) => e.id === 'agent-sdk'), null);
});

// ── #5 pane log cap ─────────────────────────────────────────────────────────────────────────
test('appendCappedLog rotates instead of growing without bound', (t) => {
  const f = path.join(tmp(t), 'pane.log');
  for (let i = 0; i < 50; i++) appendCappedLog(f, 'z'.repeat(100) + '\n', 1000);
  assert.ok(fs.statSync(f).size <= 1000);
  assert.ok(fs.statSync(`${f}.1`).size <= 1000);
  const src = indexSource();
  assert.match(src, /appendCappedLog\(join\(dir,/);
});

// ── resume-miss retry that fails again ──────────────────────────────────────────────────────
test('a resume miss retried fresh that fails again exits with an error and clears the session once', async () => {
  const exits = [], logs = []; let runs = 0, cleared = 0;
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: () => '/h', scratchRoot: () => '/s',
    runCamp: async () => {
      runs++;
      return { ok: false, stdout: runs === 1 ? 'CREDITS_USAGE {"is_error":true,"error":"No conversation found with session ID"}' : 'CREDITS_USAGE {"subtype":"error_max_turns","num_turns":40,"cost_usd":0.3}' };
    },
    writePayload: () => {}, removePayload: () => {}, getSession: () => 'old', recordSession: () => {}, clearSession: () => { cleared++; },
    pane: () => {}, log: (e) => logs.push(e), onExit: (id, why) => exits.push([id, why])
  });
  const res = await engine.wake({ agentId: 'a', wake: 'doing', cwd: '/wt', prompt: 'p' });
  assert.equal(runs, 2);
  assert.equal(cleared, 1);
  assert.equal(res.ok, false);
  assert.equal(res.exit, 'error');
  assert.equal(res.resumed, false);
  assert.equal(exits.length, 1);
  assert.ok(logs.some((e) => e.kind === 'agent-sdk-resume-miss'));
});

test('the last failed wake reason is kept for the stall notice and cleared by a successful wake', async () => {
  let ok = false;
  const refusal = { ok: false, exit: 'refused', text: '', turns: 0, error: 'the credit is marked exhausted after a billing error', resumed: false, dormant: false };
  const { s, advance } = sched(async () => (ok ? { ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false } : refusal));
  assert.equal(s.lastWakeFailure('a'), undefined);
  await s.tick();
  assert.equal(s.lastWakeFailure('a').exit, 'refused');
  assert.equal(s.lastWakeFailure('a').error, 'the credit is marked exhausted after a billing error');
  ok = true;
  advance(600_000);
  await s.tick();
  assert.equal(s.lastWakeFailure('a'), undefined);
});

test('a failure is dropped when the agent leaves SDK opt-in', async () => {
  let enrolled = ['a'];
  const refusal = { ok: false, exit: 'refused', text: '', turns: 0, error: 'x', resumed: false, dormant: false };
  const { s, advance } = sched(async () => refusal, { enrolled: () => enrolled });
  await s.tick();
  assert.ok(s.lastWakeFailure('a'));
  enrolled = [];
  advance(1_000_000);
  await s.tick();
  assert.equal(s.lastWakeFailure('a'), undefined);
});
