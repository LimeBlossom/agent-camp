'use strict';

// Card task-20261208164242-2417 (restart stage 1a): on restart_camp Camp drains instead of holding
// for an idle floor, writes hive/restart-resume.json right before teardown (one row per live agent,
// Boss included), and the next boot (stage 1b) resumes each session in place.
// Plan: hive research camp-restart-without-interrupting, report section 4, steps 1-2.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

// Loaded softly so each test fails on its own while the module is missing.
let resumeModule = {};
try { resumeModule = loadTs('src/main/restartResume.ts'); } catch (error) { resumeModule = { loadError: error }; }
const {
  RESTART_RESUME_FILE, DRAIN_TOOL_CALL_MS, DRAIN_CAP_MS, DRAIN_POLL_MS,
  buildRestartResume, engineCanResume, writeRestartResume, readRestartResume, drainVerdict, RestartResumer
} = resumeModule;

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const NOW = Date.parse('2026-12-08T22:00:00.000Z');
const SEC = 1_000;

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-resume-'));
  t.after(() => rmTree(root));
  return root;
}

const live = (over = {}) => ({ agentId: 'w1', engine: 'claude', cwd: '/work/w1', sessionId: 'sess-w1', model: 'claude-opus-5-5', cardId: 'card-1', step: 2, ...over });

test('the drain constants match the plan: cut calls younger than 30 s, cap the wait at 5 min, poll each second', () => {
  assert.equal(RESTART_RESUME_FILE, 'restart-resume.json');
  assert.equal(DRAIN_TOOL_CALL_MS, 30 * SEC);
  assert.equal(DRAIN_CAP_MS, 5 * 60 * SEC);
  assert.equal(DRAIN_POLL_MS, SEC);
});

test('engines that Camp can resume: claude, codex and agy resume; an engine with no resume flag cannot', () => {
  for (const engine of ['claude', 'codex', 'antigravity']) assert.equal(engineCanResume(engine), true, engine);
  for (const engine of ['qwen', 'custom', 'no-such-engine']) assert.equal(engineCanResume(engine), false, engine);
});

test('the resume record has one row per live agent, Boss included, with its session, card, step, cwd, model and open tool', () => {
  const file = buildRestartResume({
    nowMs: NOW,
    bossId: 'god',
    restartToken: 'tok-1', fromSha: OLD_SHA, toSha: NEW_SHA,
    live: [
      live({ agentId: 'god', cwd: '/work/hive', sessionId: 'sess-god', cardId: null, step: null }),
      live(),
      live({ agentId: 'w2', engine: 'codex', sessionId: 'thread-w2', model: 'gpt-5.5', cardId: 'card-2', step: 1 }),
      live({ agentId: 'w3', engine: 'antigravity', sessionId: 'conv-w3', model: 'gemini-4-neon-medium', cardId: null, step: null })
    ],
    inToolCall: [
      { agentId: 'w1', tools: ['Bash', 'Read'], openMs: 12 * SEC },
      { agentId: 'w2', tools: [], openMs: 3 * SEC }
    ]
  });
  assert.equal(file.version, 1);
  assert.equal(file.writtenAt, new Date(NOW).toISOString());
  assert.equal(file.restartToken, 'tok-1');
  assert.equal(file.fromSha, OLD_SHA);
  assert.equal(file.toSha, NEW_SHA);
  assert.deepEqual(file.agents.map((r) => r.agentId), ['god', 'w1', 'w2', 'w3']);
  const [god, w1, w2, w3] = file.agents;
  assert.equal(god.isBoss, true);
  assert.equal(god.resumable, true, 'the Boss resumes like any worker');
  assert.equal(god.openTool, null);
  assert.deepEqual(w1, {
    agentId: 'w1', isBoss: false, engine: 'claude', sessionId: 'sess-w1', resumable: true,
    cardId: 'card-1', step: 2, cwd: '/work/w1', model: 'claude-opus-5-5',
    openTool: { name: 'Bash', startedAt: new Date(NOW - 12 * SEC).toISOString(), openMs: 12 * SEC }
  });
  assert.equal(w2.engine, 'codex');
  assert.equal(w2.resumable, true);
  assert.deepEqual(w2.openTool, { name: null, startedAt: new Date(NOW - 3 * SEC).toISOString(), openMs: 3 * SEC }, 'a hook that named no tool still records the open call');
  assert.equal(w3.engine, 'antigravity');
  assert.equal(w3.resumable, true);
  assert.equal(w3.cardId, null);
  assert.equal(w3.step, null);
});

test('an agent with no session id or on an engine that cannot resume is recorded as not resumable, with why', () => {
  const file = buildRestartResume({
    nowMs: NOW, bossId: 'god', inToolCall: [],
    live: [live({ agentId: 'w1', sessionId: null }), live({ agentId: 'w2', engine: 'qwen', sessionId: 'q-1' })]
  });
  const [w1, w2] = file.agents;
  assert.equal(w1.resumable, false);
  assert.match(w1.why, /no session id/);
  assert.equal(w2.resumable, false);
  assert.match(w2.why, /cannot resume/);
  assert.equal(file.restartToken, null, 'meta defaults to null');
  assert.equal(file.fromSha, null);
  assert.equal(file.toSha, null);
  assert.equal('why' in buildRestartResume({ nowMs: NOW, bossId: null, inToolCall: [], live: [live()] }).agents[0], false, 'a resumable row carries no why');
});

test('the record is written atomically to hive/restart-resume.json and reads back; a missing or malformed file reads as null', (t) => {
  const root = tmpRoot(t);
  assert.equal(readRestartResume(root), null, 'missing');
  const file = buildRestartResume({ nowMs: NOW, bossId: 'god', inToolCall: [], live: [live()] });
  const written = writeRestartResume(root, file);
  assert.equal(written, path.join(root, RESTART_RESUME_FILE));
  assert.deepEqual(fs.readdirSync(root), [RESTART_RESUME_FILE], 'no temp file left behind');
  assert.deepEqual(readRestartResume(root), file);
  fs.writeFileSync(path.join(root, RESTART_RESUME_FILE), '{"version":1,"agents":');
  assert.equal(readRestartResume(root), null, 'truncated JSON');
  fs.writeFileSync(path.join(root, RESTART_RESUME_FILE), JSON.stringify({ version: 1, agents: 'nope' }));
  assert.equal(readRestartResume(root), null, 'agents is not a list');
  fs.writeFileSync(path.join(root, RESTART_RESUME_FILE), JSON.stringify({ ...file, version: 2 }));
  assert.equal(readRestartResume(root), null, 'unknown version');
});

test('drain: young tool calls are cut, a call open longer than 30 s holds the restart', () => {
  assert.deepEqual(drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW }), { ready: true, capped: false, holding: [], cut: [] });
  const young = drainVerdict({ inToolCall: [{ agentId: 'w1', tools: ['Bash'], openMs: DRAIN_TOOL_CALL_MS - 1 }], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + SEC });
  assert.equal(young.ready, true);
  assert.equal(young.capped, false);
  assert.deepEqual(young.holding, []);
  assert.deepEqual(young.cut, [{ agentId: 'w1', tool: 'Bash', openMs: DRAIN_TOOL_CALL_MS - 1 }]);
  const old = drainVerdict({
    inToolCall: [{ agentId: 'w1', tools: ['Bash'], openMs: DRAIN_TOOL_CALL_MS + 1 }, { agentId: 'w2', tools: ['Read'], openMs: 2 * SEC }],
    unityAgents: [], requestedAtMs: NOW, nowMs: NOW + SEC
  });
  assert.equal(old.ready, false);
  assert.deepEqual(old.holding, [{ agentId: 'w1', tool: 'Bash', openMs: DRAIN_TOOL_CALL_MS + 1 }]);
});

test('drain: at the 5-minute cap the restart goes ahead and names the calls it cuts', () => {
  const calls = [{ agentId: 'w1', tools: ['Bash'], openMs: 9 * 60 * SEC }];
  assert.equal(drainVerdict({ inToolCall: calls, unityAgents: [], requestedAtMs: NOW, nowMs: NOW + DRAIN_CAP_MS - 1 }).ready, false);
  const capped = drainVerdict({ inToolCall: calls, unityAgents: [], requestedAtMs: NOW, nowMs: NOW + DRAIN_CAP_MS });
  assert.equal(capped.ready, true);
  assert.equal(capped.capped, true);
  assert.deepEqual(capped.holding, []);
  assert.deepEqual(capped.cut, [{ agentId: 'w1', tool: 'Bash', openMs: 9 * 60 * SEC }]);
});

test('drain: an agent waiting on its own Unity run never holds the restart (the broker adopts the run at boot)', () => {
  const v = drainVerdict({ inToolCall: [{ agentId: 'u1', tools: ['Bash'], openMs: 20 * 60 * SEC }], unityAgents: ['u1'], requestedAtMs: NOW, nowMs: NOW + SEC });
  assert.equal(v.ready, true);
  assert.equal(v.capped, false);
  assert.deepEqual(v.holding, []);
  assert.deepEqual(v.cut, [{ agentId: 'u1', tool: 'Bash', openMs: 20 * 60 * SEC }]);
});

function resumer(over = {}) {
  let now = NOW;
  const logs = [];
  const sleeps = [];
  const deps = {
    root: () => null,
    bossId: () => 'god',
    live: () => [live({ agentId: 'god', cardId: null, step: null }), live(), live({ agentId: 'w2', sessionId: null })],
    openCalls: () => [],
    unityAgents: () => [],
    log: (e) => logs.push(e),
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    ...over
  };
  return { r: new RestartResumer(deps), logs, sleeps, advance: (ms) => { now += ms; }, nowOf: () => now };
}

test('resumable(): the live agents that have a session on an engine that can resume', () => {
  const { r } = resumer();
  assert.deepEqual([...r.resumable()].sort(), ['god', 'w1']);
});

test('drainTools() polls each second until no call older than 30 s is open, then logs one restart-drain row', async () => {
  let polls = 0;
  const h = resumer({ openCalls: () => (++polls <= 3 ? [{ agentId: 'w1', tools: ['Bash'], openMs: 45 * SEC }] : []) });
  const v = await h.r.drainTools(NOW);
  assert.equal(v.ready, true);
  assert.equal(v.capped, false);
  assert.deepEqual(h.sleeps, [DRAIN_POLL_MS, DRAIN_POLL_MS, DRAIN_POLL_MS]);
  const rows = h.logs.filter((e) => e.kind === 'restart-drain');
  assert.equal(rows.length, 1, JSON.stringify(h.logs));
  assert.equal(rows[0].capped, false);
  assert.equal(rows[0].waitedMs, 3 * DRAIN_POLL_MS);
  assert.deepEqual(rows[0].cut, []);
});

test('drainTools() stops at the cap counted from the start of the tool phase, and logs the calls it cut', async () => {
  const h = resumer({ openCalls: () => [{ agentId: 'w1', tools: ['Bash'], openMs: 10 * 60 * SEC }] });
  const requestedAtMs = NOW - 4 * 60 * SEC; // wrap-up for unresumable agents already took 4 min
  const v = await h.r.drainTools(requestedAtMs);
  assert.equal(v.ready, true);
  assert.equal(v.capped, true);
  assert.equal(h.nowOf(), requestedAtMs + DRAIN_CAP_MS, 'one minute of drain left after a 4-minute wrap-up');
  const row = h.logs.find((e) => e.kind === 'restart-drain');
  assert.equal(row.capped, true);
  assert.deepEqual(row.cut, [{ agentId: 'w1', tool: 'Bash', openMs: 10 * 60 * SEC }]);
});

test('drainTools() ends at once when the restart is cancelled', async () => {
  let cancelled = false;
  const h = resumer({ openCalls: () => { cancelled = true; return [{ agentId: 'w1', tools: ['Bash'], openMs: 45 * SEC }]; } });
  const v = await h.r.drainTools(NOW, () => cancelled);
  assert.equal(v.cancelled, true);
  assert.ok(h.sleeps.length <= 1, 'no polling after the cancel');
});

test('write() records every live agent with the restart token and both shas, logs it, and never throws', (t) => {
  const root = tmpRoot(t);
  const h = resumer({ root: () => root, openCalls: () => [{ agentId: 'w1', tools: ['Bash'], openMs: 5 * SEC }] });
  const out = h.r.write({ restartToken: 'tok-9', fromSha: OLD_SHA, toSha: NEW_SHA });
  assert.deepEqual(out, { ok: true, path: path.join(root, RESTART_RESUME_FILE) });
  const file = readRestartResume(root);
  assert.equal(file.restartToken, 'tok-9');
  assert.equal(file.fromSha, OLD_SHA);
  assert.equal(file.toSha, NEW_SHA);
  assert.deepEqual(file.agents.map((a) => [a.agentId, a.resumable]), [['god', true], ['w1', true], ['w2', false]]);
  assert.equal(file.agents[1].openTool.name, 'Bash');
  const row = h.logs.find((e) => e.kind === 'restart-resume-record');
  assert.ok(row, JSON.stringify(h.logs));
  assert.equal(row.agents, 3);
  assert.deepEqual(row.resumable, ['god', 'w1']);

  assert.equal(resumer().r.write({}).ok, false, 'no hive root');
  const blocked = path.join(root, 'a-file');
  fs.writeFileSync(blocked, 'x');
  const failed = resumer({ root: () => path.join(blocked, 'not-a-dir') }).r.write({});
  assert.equal(failed.ok, false);
  assert.equal(typeof failed.error, 'string');
});

// The controller's order: wrap-up (only agents that cannot resume), drain, record, watchdog, teardown.
function restartFixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-restart-resume-'));
  t.after(() => rmTree(root));
  const installDir = path.join(root, '.local/share/pokecamp');
  const builds = path.join(installDir, 'builds');
  const launcher = path.join(installDir, 'current.AppImage');
  const oldImage = path.join(builds, `PokeCamp-${OLD_SHA}.AppImage`);
  const newImage = path.join(builds, `PokeCamp-${NEW_SHA}.AppImage`);
  fs.mkdirSync(builds, { recursive: true });
  for (const image of [oldImage, newImage]) fs.writeFileSync(image, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.symlinkSync(newImage, launcher);
  const calls = [];
  const options = {
    platform: 'linux', packaged: true, appImage: oldImage, installDir, oldSha: OLD_SHA, args: [],
    getBlockers: () => [],
    startWatchdog: (request) => ({ arm() { calls.push(['watchdog', request]); }, cancel() { calls.push(['watchdog cancelled']); } }),
    teardownAndQuit: () => calls.push(['quit']),
    drain: async (requestedAtMs, isCancelled) => { calls.push(['drain', requestedAtMs, isCancelled]); return { ready: true, capped: false, holding: [], cut: [] }; },
    writeResumeRecord: (meta) => calls.push(['record', meta]),
    ...overrides
  };
  const { CampRestartController } = loadTs('src/main/campRestart.ts');
  return { controller: new CampRestartController(options), calls };
}

test('restart drains, then writes the resume record with the relaunch token, then arms the watchdog and tears down', async (t) => {
  let finish;
  const { controller, calls } = restartFixture(t, { beginShutdown: (complete) => { finish = complete; return { ok: true }; } });
  const before = Date.now();
  assert.equal((await controller.request({})).ok, true);
  const after = Date.now();
  assert.deepEqual(calls, [], 'nothing runs before the wrap-up ends');
  assert.equal((await finish()).ok, true);
  assert.deepEqual(calls.map(([a]) => a), ['drain', 'record', 'watchdog', 'quit']);
  const [, requestedAtMs, isCancelled] = calls[0];
  assert.ok(requestedAtMs >= before && requestedAtMs <= after, 'the drain cap counts from the request, not from the end of wrap-up');
  assert.equal(isCancelled(), false);
  const meta = calls[1][1];
  const watchdog = calls[2][1];
  assert.equal(meta.restartToken, watchdog.token, 'boot matches the record to its own --camp-restart-token');
  assert.equal(meta.fromSha, OLD_SHA);
  assert.equal(meta.toSha, NEW_SHA);
});

test('a restart cancelled during the drain writes no record and does not tear down', async (t) => {
  let finish;
  let cancel;
  let release;
  const { controller, calls } = restartFixture(t, {
    beginShutdown: (complete, c) => { finish = complete; cancel = c; return { ok: true }; },
    drain: (requestedAtMs, isCancelled) => new Promise((resolve) => { calls.push(['drain']); release = () => resolve({ ready: false, cancelled: isCancelled(), capped: false, holding: [], cut: [] }); })
  });
  assert.equal((await controller.request({})).ok, true);
  const done = finish();
  await new Promise((r) => setImmediate(r));
  cancel();
  release();
  const result = await done;
  assert.equal(result.ok, false);
  assert.match(result.error, /cancel/i);
  assert.deepEqual(calls.map(([a]) => a), ['drain']);
});

test('a resume record that cannot be written never blocks the restart (boot falls back to fresh sessions)', async (t) => {
  const { controller, calls } = restartFixture(t, { writeResumeRecord: () => { calls.push(['record']); throw new Error('disk full'); } });
  assert.equal((await controller.request({})).ok, true);
  assert.deepEqual(calls.map(([a]) => a), ['drain', 'record', 'watchdog', 'quit']);
});
