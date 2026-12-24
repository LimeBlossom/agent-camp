'use strict';

// Card 969: follow-ups to the friction ledger (card 3530): every logged refusal site yields a ledger row, the
// work-mail row carries a card, friction_handled runs end to end, the digest count is exact, quiet reasons are
// pruned from friction-state.json, and a digest names every kind that triggered it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('../test-support/fixture-identity.cjs');
const { execFileSync } = require('node:child_process');
const cloneScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-969-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = cloneScratch;
const cloneGit = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { FRICTION_FILE, FRICTION_STATE_FILE, FRICTION_DIGEST_COUNT, FRICTION_QUIET_MS, normalizeFrictionReason } = loadTs('src/main/friction.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { SpawnStallWatch } = loadTs('src/main/spawnStall.ts');
const { handleCampMcpCall } = loadTs('src/main/campTools.ts');

const GOD = 'god-1';
const WORKER = 'tepig-1';
const OTHER = 'tepig-2';
const CARD = 'mine';
const T0 = Date.parse('2026-12-10T06:00:00.000Z');

async function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-969-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: GOD, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: OTHER, name: 'Other', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: CARD, title: 'Mine', assignee: WORKER, status: 'doing', dependsOn: [], priority: 'high', createdAt: '2026-12-10T05:00:00.000Z', notes: '' }]);
  const ledger = () => {
    const f = path.join(hive.root(), FRICTION_FILE);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(hive.root(), FRICTION_STATE_FILE), 'utf8'));
  const digests = () => [...hive.inbox(GOD), ...filedDigest(hive, GOD)].filter((m) => m.from === 'harness' && /friction/i.test(String(m.subject ?? '')));
  const send = async (from, name, msg) => {
    const outbox = path.join(hive.root(), 'agents', from, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name + '.json'), JSON.stringify(msg));
    await hive.routeOnce();
  };
  const record = (over = {}) => hive.recordFriction({ agentId: WORKER, card: CARD, kind: 'review-report', reason: 'an accept needs coverage evidence', source: 'harness', ...over });
  return { home, hive, ledger, state, digests, send, record };
}

// ---- 1. every refusal site yields a ledger row ----

test('a refused spawn (spawnStall site) yields a ledger row', async (t) => {
  const r = await rig(t);
  const watch = new SpawnStallWatch({ now: () => T0, schedule: () => () => {}, isLive: () => true, saveEvidence: () => '', log: (row) => r.hive.appendLog(row), restart: () => {}, mailBoss: () => {} });
  watch.refusedSpawn(WORKER, 'no free GPU slot');
  const rows = r.ledger();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].kind, 'spawn-refused');
  assert.equal(rows[0].agentId, WORKER);
});

test('a failed card clone (real workerContext refusal) yields a ledger row with its card', async (t) => {
  const r = await rig(t);
  const hiveRoot = r.hive.root();
  const repo = path.join(r.home, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  cloneGit(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  cloneGit(repo, 'add', 'README.md');
  cloneGit(repo, 'commit', '-m', 'init');
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
  const wt = path.join(cloneScratch, 'tepig-2', 'repo');
  cloneGit(repo, 'worktree', 'add', '-b', 'tepig-2/mine', wt, 'main');
  fs.writeFileSync(path.join(wt, 'test.txt'), 'red\n');
  cloneGit(wt, 'add', 'test.txt');
  cloneGit(wt, 'commit', '-m', 'red test');
  const head = cloneGit(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(wt, 'wip.txt'), 'uncommitted\n');
  r.hive.writeTasks([{ id: CARD, title: 'Mine', assignee: WORKER, status: 'doing', project: 'TestProj', dependsOn: [], priority: 'high',
    createdAt: '2026-12-10T05:00:00.000Z', notes: '',
    testsReady: { branch: 'tepig-2/mine', worktree: wt, head, then: 'implement', declaredAt: new Date().toISOString() } }]);
  await assert.rejects(() => r.hive.workerContext(r.hive.registry().agents[WORKER], hiveRoot, false), /Cannot start Worker on card mine/);
  const rows = r.ledger().filter((x) => x.kind === 'card-clone-failed');
  assert.equal(rows.length, 1, JSON.stringify(r.ledger()));
  assert.equal(rows[0].agentId, WORKER);
  assert.equal(rows[0].card, CARD);
});

test('a guard deny (real HookServer PreToolUse) yields a ledger row', async (t) => {
  const r = await rig(t);
  const server = new HookServer(r.hive, () => null, () => ({ notifications: false }));
  const out = await server.handle({ hook_event_name: 'PreToolUse', agent_id: WORKER, session_id: 's1', cwd: r.home,
    tool_name: 'Bash', tool_input: { command: 'git push origin master' } });
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  const rows = r.ledger().filter((x) => x.kind === 'guard-deny');
  assert.equal(rows.length, 1, JSON.stringify(r.ledger()));
  assert.equal(rows[0].agentId, WORKER);
});

test('a refused work mail yields a ledger row that names the recipient card', async (t) => {
  const r = await rig(t);
  r.hive.send({ to: WORKER, from: OTHER, act: 'request', subject: 'please do X', body: 'b' }, OTHER);
  const rows = r.ledger();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].kind, 'work-mail-refused');
  assert.equal(rows[0].agentId, OTHER);
  assert.equal(rows[0].card, CARD, 'the card comes from the log row, not null');
});

// ---- 3. friction_handled end to end ----

test('friction_handled routes through the camp tool, the outbox and routeOnce', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: T0 + i });
  assert.equal(r.digests().length, 1);
  const res = handleCampMcpCall('friction_handled', { reason: 'an accept needs coverage evidence', card: 'task-1-2' }, { hiveRoot: r.hive.root(), agentId: GOD });
  assert.notEqual(res.isError, true, JSON.stringify(res));
  await r.hive.routeOnce();
  assert.equal(r.state().reasons[normalizeFrictionReason('an accept needs coverage evidence')].handled, 'task-1-2');
  const later = T0 + FRICTION_QUIET_MS + 1000;
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: later + i });
  assert.equal(r.digests().length, 1, 'handled: no second digest');
});

test('friction_handled from a non-Boss agent is refused at the tool and at the router', async (t) => {
  const r = await rig(t);
  const res = handleCampMcpCall('friction_handled', { reason: 'x y', card: 'c' }, { hiveRoot: r.hive.root(), agentId: WORKER });
  assert.match(JSON.stringify(res), /Boss/);
  // A forged outbox file skips the tool: the router gate still refuses it.
  await r.send(WORKER, 'forged', { to: 'harness', act: 'friction-handled', body: { reason: 'x y', card: 'c' } });
  assert.ok(!fs.existsSync(path.join(r.hive.root(), FRICTION_STATE_FILE)) || !r.state().reasons['x y']?.handled);
  await r.hive.appends.flush();
  assert.match(logText(r.hive), /friction-handled-refused/);
});

// ---- 4. exact digest count ----

test('the digest states the exact row count', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT * 3; i++) r.record({ ts: T0 + i });
  const d = r.digests();
  assert.equal(d.length, 1);
  assert.match(String(d[0].body), new RegExp(`\\b${FRICTION_DIGEST_COUNT} rows in \\d+ min from 1 agent\\(s\\)`));
});

// ---- 5. pruning ----

test('friction-state keeps no reason gone quiet past the window, but keeps handled ones', async (t) => {
  const r = await rig(t);
  r.record({ reason: 'quiet reason one', ts: T0 });
  r.record({ reason: 'handled reason two', ts: T0 });
  r.hive.markFrictionHandled('handled reason two', 'task-1-2');
  r.record({ reason: 'fresh reason three', ts: T0 + FRICTION_QUIET_MS + 1000 });
  const reasons = Object.keys(r.state().reasons);
  assert.ok(!reasons.includes('quiet reason one'), reasons.join('|'));
  assert.ok(reasons.includes('handled reason two'));
  assert.ok(reasons.includes('fresh reason three'));
});

// ---- 6. kinds ----

test('a digest names the kinds across all the rows that triggered it', async (t) => {
  const r = await rig(t);
  ['task-patch', 'done-refused', 'review-report', 'task-patch', 'guard-deny'].forEach((kind, i) => r.record({ kind, ts: T0 + i }));
  const d = r.digests();
  assert.equal(d.length, 1);
  for (const k of ['task-patch', 'done-refused', 'review-report', 'guard-deny']) assert.match(String(d[0].body), new RegExp(k), k);
});
