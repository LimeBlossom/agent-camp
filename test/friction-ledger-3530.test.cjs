'use strict';

// Card 3530: a friction ledger. Every refusal the harness already sends an agent also appends one normalized row
// to <hive>/friction.jsonl (written only by the harness); a worker or reviewer reports friction the harness cannot
// see with report_friction. When one normalized reason recurs (FRICTION_DIGEST_COUNT rows, or FRICTION_DIGEST_AGENTS
// distinct agents, inside FRICTION_WINDOW_MS) the Boss gets ONE digest; it does not repeat until the reason has been
// quiet for FRICTION_QUIET_MS, and never once the Boss marks the reason handled with a card id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const {
  normalizeFrictionReason, FRICTION_FILE, FRICTION_DIGEST_COUNT, FRICTION_DIGEST_AGENTS, FRICTION_WINDOW_MS, FRICTION_QUIET_MS,
} = loadTs('src/main/friction.ts');
const { WORKER_MCP_TOOLS, handleWorkerToolCall } = loadTs('src/main/workerTools.ts');
const { getCampMcpTools } = loadTs('src/main/campTools.ts');
const { REVIEWER_ROLE } = loadTs('src/shared/reviewReport.ts');

const GOD = 'god-1';
const WORKER = 'worker-1';
const REVIEWER = 'sprig';
const CARD = 'mine';
const T0 = Date.parse('2026-12-10T06:00:00.000Z');
/** One reason as it recurs: the step number varies, the pattern does not. */
const COVERAGE = (step) => `an accept needs coverage evidence for step ${step}`;

async function rig(t, home) {
  const fresh = !home;
  if (fresh) {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-3530-'));
    t.after(() => rmTree(home));
  }
  const hive = new HiveManager(() => home);
  // A restarted rig reuses the registry and the card on disk (ensureAgent would refuse the project-less doing card).
  if (fresh) {
    await hive.ensureAgent({ id: GOD, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
    await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: REVIEWER_ROLE });
  }
  hive.setLiveAgentSource(() => []);
  if (fresh) {
    hive.writeTasks([
      { id: CARD, title: 'Mine', assignee: WORKER, status: 'doing', dependsOn: [], priority: 'high', createdAt: '2026-12-10T05:00:00.000Z', notes: '' },
    ]);
  }
  const ledger = () => {
    const f = path.join(hive.root(), FRICTION_FILE);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  /** Writes one outbox file from `from` and routes it. */
  const send = async (from, name, msg) => {
    const outbox = path.join(hive.root(), 'agents', from, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name + '.json'), JSON.stringify(msg));
    await hive.routeOnce();
  };
  /** Friction digests the Boss got, whether left in its inbox or filed as a digest line. */
  const digests = () => [...hive.inbox(GOD), ...filedDigest(hive, GOD)]
    .filter((m) => m.from === 'harness' && /friction/i.test(String(m.subject ?? '')));
  const record = (over = {}) => hive.recordFriction({ agentId: WORKER, card: CARD, kind: 'review-report', reason: COVERAGE(2), source: 'harness', ...over });
  return { home, hive, ledger, send, digests, record };
}

// ---- 1. normalization ----

test('normalizeFrictionReason strips card ids, SHAs and numbers so one pattern is one reason', () => {
  assert.equal(normalizeFrictionReason(COVERAGE(2)), normalizeFrictionReason(COVERAGE(17)));
  const a = normalizeFrictionReason('task-20261210051228-3530 reviews task-20261209000000-9001 at 3df1f0195abcdef0123456789abcdef012345678; your report names b425dfb41');
  const b = normalizeFrictionReason('task-20261208010101-2188 reviews snip-20261209-145032 at 19018fc0c0000000000000000000000000000000; your report names 7d859a3f3');
  assert.equal(a, b, 'two cards and two heads, one pattern');
  assert.doesNotMatch(a, /\d/, 'no digits survive');
  assert.match(a, /reviews/, 'the words of the reason are kept');
  assert.notEqual(normalizeFrictionReason(COVERAGE(2)), normalizeFrictionReason('review.tokens.adds must be non-empty text'), 'different patterns stay apart');
});

// ---- 2. refusals the harness already sends append a row ----

test('a refused task-patch appends one normalized harness row to friction.jsonl', async (t) => {
  const r = await rig(t);
  await r.send(WORKER, 'raw-patch', { to: 'harness', act: 'task-patch', body: { id: CARD, status: 'done' } });
  const rows = r.ledger();
  assert.equal(rows.length, 1, 'one row for the one refusal');
  const row = rows[0];
  assert.equal(typeof row.ts, 'number');
  assert.equal(row.agentId, WORKER);
  assert.equal(row.card, CARD);
  assert.equal(row.kind, 'task-patch');
  assert.equal(row.source, 'harness');
  assert.ok(row.reason, 'with a reason');
  assert.equal(row.reason, normalizeFrictionReason(row.reason), 'the reason is stored normalized');
});

test('a refused done appends a harness row', async (t) => {
  const r = await rig(t);
  await r.send(WORKER, 'vague-done', { to: 'boss', act: 'done', subject: 'finished', body: 'all good' });
  const rows = r.ledger().filter((x) => /^done-refused/.test(x.kind));
  assert.equal(rows.length, 1, JSON.stringify(r.ledger()));
  assert.equal(rows[0].agentId, WORKER);
  assert.equal(rows[0].source, 'harness');
});

test('a refused review report appends a row each time it is resubmitted', async (t) => {
  const r = await rig(t);
  const review = { card: CARD, verdict: 'accept' };
  await r.send(REVIEWER, 'review-1', { to: 'boss', act: 'done', subject: 'review', body: 'x', review });
  await r.send(REVIEWER, 'review-2', { to: 'boss', act: 'done', subject: 'review', body: 'x', review });
  const rows = r.ledger().filter((x) => x.kind === 'review-report');
  assert.equal(rows.length, 2, 'every resubmit is friction: ' + JSON.stringify(r.ledger()));
  assert.ok(rows.every((x) => x.agentId === REVIEWER && x.source === 'harness'));
  assert.equal(rows[0].reason, rows[1].reason);
});

test('recording friction sends the agent no new mail', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT + 1; i++) r.record({ ts: T0 + i });
  assert.deepEqual(r.hive.inbox(WORKER), [], 'friction is surfaced to the Boss only');
});

// ---- 4. threshold: exactly one digest ----

test('FRICTION_DIGEST_COUNT rows of one reason in the window give the Boss exactly one digest', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT - 1; i++) r.record({ reason: COVERAGE(i + 1), card: `card-${i}`, ts: T0 + i * 1000 });
  assert.equal(r.digests().length, 0, 'one short of the threshold: no digest');
  for (let i = FRICTION_DIGEST_COUNT - 1; i < FRICTION_DIGEST_COUNT * 3; i++) r.record({ reason: COVERAGE(i + 1), card: `card-${i}`, ts: T0 + i * 1000 });
  const d = r.digests();
  assert.equal(d.length, 1, 'one digest, not one per row past the threshold');
  const text = String(d[0].subject) + '\n' + String(d[0].body);
  assert.match(text, /coverage evidence/, 'names the reason');
  assert.match(text, new RegExp(`\\b${FRICTION_DIGEST_COUNT} rows in `), 'gives the exact count');
  assert.match(text, new RegExp(WORKER), 'names the agents');
  assert.match(text, /card-0/, 'samples the cards');
});

test('FRICTION_DIGEST_AGENTS distinct agents on one reason give one digest before the row count is reached', async (t) => {
  assert.ok(FRICTION_DIGEST_AGENTS < FRICTION_DIGEST_COUNT, 'the agent threshold is the lower one');
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_AGENTS; i++) r.record({ agentId: `agent-${i}`, ts: T0 + i });
  assert.equal(r.digests().length, 1);
});

test('rows of one reason spread wider than the window never reach the threshold', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT * 2; i++) r.record({ ts: T0 + i * (FRICTION_WINDOW_MS + 1) });
  assert.equal(r.digests().length, 0);
});

test('a digested reason digests again only after it has been quiet for FRICTION_QUIET_MS', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: T0 + i });
  assert.equal(r.digests().length, 1);
  const busy = T0 + FRICTION_DIGEST_COUNT + Math.floor(FRICTION_QUIET_MS / 2);
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: busy + i });
  assert.equal(r.digests().length, 1, 'still recurring, not quiet: no repeat');
  const later = busy + FRICTION_DIGEST_COUNT + FRICTION_QUIET_MS + 1;
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: later + i });
  assert.equal(r.digests().length, 2, 'quiet, then a fresh burst: a second digest');
});

test('the one-digest state survives a Camp restart', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: T0 + i });
  assert.equal(r.digests().length, 1);
  const again = await rig(t, r.home);
  again.record({ ts: T0 + FRICTION_DIGEST_COUNT });
  assert.equal(again.digests().length, 1, 'a restarted harness does not digest the same burst again');
});

// ---- 5. handled reasons ----

test('a reason the Boss marked handled with a card id does not re-digest, even after it goes quiet', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) r.record({ ts: T0 + i });
  assert.equal(r.digests().length, 1);
  r.hive.markFrictionHandled(COVERAGE(9), 'task-20261210060000-4000');
  const later = T0 + FRICTION_DIGEST_COUNT + FRICTION_QUIET_MS + 1;
  for (let i = 0; i < FRICTION_DIGEST_COUNT * 2; i++) r.record({ ts: later + i });
  assert.equal(r.digests().length, 1, 'handled: recorded, never digested again');
  assert.equal(r.ledger().length, FRICTION_DIGEST_COUNT * 3, 'rows are still recorded');
});

test('a handled reason never digests in the first place', async (t) => {
  const r = await rig(t);
  r.hive.markFrictionHandled(COVERAGE(1), 'task-20261210060000-4000');
  for (let i = 0; i < FRICTION_DIGEST_COUNT * 2; i++) r.record({ ts: T0 + i });
  assert.equal(r.digests().length, 0);
});

test('the Boss has a tool to mark a friction reason handled with a card id', () => {
  const tool = getCampMcpTools().find((x) => /friction/.test(x.name));
  assert.ok(tool, 'a Boss camp tool for friction');
  const props = Object.keys(tool.inputSchema.properties ?? {});
  assert.ok(props.includes('reason') && props.includes('card'), 'it takes reason and card: ' + props.join(', '));
});

// ---- 3. report_friction ----

test('report_friction is a worker/reviewer tool taking card, what and expected', () => {
  const tool = WORKER_MCP_TOOLS.find((x) => x.name === 'report_friction');
  assert.ok(tool, 'listed for workers and reviewers');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['card', 'expected', 'what']);
});

test('report_friction writes an agent-sourced row through the harness', async (t) => {
  const r = await rig(t);
  const ctx = { hiveRoot: r.hive.root(), agentId: WORKER, cwd: r.home };
  const res = await handleWorkerToolCall('report_friction', { card: CARD, what: 'The brief says commit to main but finish_card refuses step 3', expected: 'the brief and the gate agree' }, ctx, { timeoutMs: 1500, pollMs: 5, graceMs: 50 });
  assert.notEqual(res.isError, true, JSON.stringify(res));
  assert.equal(r.ledger().length, 0, 'the agent never writes the ledger itself');
  await r.hive.routeOnce();
  const rows = r.ledger();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agentId, WORKER);
  assert.equal(rows[0].card, CARD);
  assert.equal(rows[0].source, 'agent');
  assert.equal(rows[0].reason, normalizeFrictionReason('The brief says commit to main but finish_card refuses step 3'));
  assert.match(String(rows[0].expected), /agree/);
  assert.deepEqual(r.hive.inbox(GOD).filter((m) => m.from === WORKER), [], 'a report is a ledger row, not Boss mail');
});

test('report_friction refuses an empty what', async (t) => {
  const r = await rig(t);
  const ctx = { hiveRoot: r.hive.root(), agentId: WORKER, cwd: r.home };
  const res = await handleWorkerToolCall('report_friction', { card: CARD, what: ' ', expected: 'x' }, ctx, { timeoutMs: 1500, pollMs: 5, graceMs: 50 });
  assert.equal(res.isError, true);
});

// ---- boundary: tokens go on the done ----

test('the tool text tells a worker tokens may ride on the done', () => {
  const finish = WORKER_MCP_TOOLS.find((x) => x.name === 'finish_card');
  assert.match(finish.description, /tokens/i, 'finish_card names tokens in its description');
});

test('routeSdkAgentSpawn routing rows are not friction; a spawnStall refusal still is', async (t) => {
  const r = await rig(t);
  const { routeSdkAgentSpawn } = loadTs('src/main/agentSdkScheduler.ts');
  const d = { running: () => true, beat: () => {}, log: (e) => r.hive.appendLog(e), logged: new Set() };
  for (const id of ['sdk-a', 'sdk-b', 'sdk-c']) routeSdkAgentSpawn(id, d);
  assert.deepEqual(r.ledger(), [], 'routing notices are not refusals');
  assert.deepEqual(r.digests(), [], 'and give the Boss no digest');
  const { SpawnStallWatch } = loadTs('src/main/spawnStall.ts');
  const watch = new SpawnStallWatch({
    now: () => T0, schedule: () => () => {}, isLive: () => false, saveEvidence: () => '',
    log: (e) => r.hive.appendLog(e), restart: () => {}, mailBoss: () => {},
  });
  watch.refusedSpawn(WORKER, 'card clone missing; spawn refused');
  const rows = r.ledger();
  assert.equal(rows.length, 1, 'a real refusal still counts');
  assert.equal(rows[0].kind, 'spawn-refused');
  assert.equal(rows[0].agentId, WORKER);
});

// ---- Boss split: the digest is a decision, so it reaches Pikachu with Pichu seated ----

test('with Pichu seated, the friction digest reaches Pikachu and never Pichu', async (t) => {
  const { PICHU_ID } = loadTs('src/shared/bossLane.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-3530-lane-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.standingDispatcher = true;
  await hive.ensureAgent({ id: GOD, name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  assert.equal(hive.dispatcherId(), PICHU_ID);
  for (let i = 0; i < FRICTION_DIGEST_COUNT; i++) hive.recordFriction({ agentId: WORKER, card: CARD, kind: 'review-report', reason: COVERAGE(i), source: 'harness', ts: T0 + i * 1000 });
  const atGod = [...hive.inbox(GOD), ...filedDigest(hive, GOD)].filter((m) => /friction/i.test(String(m.subject ?? '')));
  const atPichu = [...hive.inbox(PICHU_ID), ...filedDigest(hive, PICHU_ID)].filter((m) => /friction/i.test(String(m.subject ?? '')));
  assert.equal(atGod.length, 1, 'one digest for Pikachu');
  assert.equal(atGod[0].bossKind, 'friction-digest');
  assert.equal(atPichu.length, 0, 'Pichu gets no friction digest');
});

// ---- Boss split gap: a Pichu tool-gate refusal is a ledger row ----

test('a dispatcher call to a Decider-only tool is refused and lands in the friction ledger', async (t) => {
  const { queueToolGateRefusal } = loadTs('src/main/friction.ts');
  const { DISPATCHER_TOOL_REFUSAL } = loadTs('src/shared/bossLane.ts');
  const { hive, ledger, home } = await rig(t);
  const pichu = 'pichu-1';
  await hive.ensureAgent({ id: pichu, name: 'Pichu', provider: 'claude', cwd: home, isDispatcher: true });
  queueToolGateRefusal(hive.root(), pichu, 'merge');
  await hive.routeOnce();
  const rows = ledger();
  assert.equal(rows.length, 1, 'one refusal, one row');
  assert.equal(rows[0].agentId, pichu);
  assert.equal(rows[0].source, 'harness');
  assert.equal(rows[0].kind, 'tool-gate-refused');
  assert.equal(rows[0].reason, normalizeFrictionReason(DISPATCHER_TOOL_REFUSAL('merge')));
});

test('the camp MCP server reports each dispatcher gate refusal to the ledger', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'campMcpServer.ts'), 'utf8');
  assert.match(src, /DISPATCHER_TOOL_REFUSAL\(name\)[\s\S]{0,200}queueToolGateRefusal\(hiveRoot, agentId, name\)|queueToolGateRefusal\(hiveRoot, agentId, name\)[\s\S]{0,200}DISPATCHER_TOOL_REFUSAL\(name\)/);
});
