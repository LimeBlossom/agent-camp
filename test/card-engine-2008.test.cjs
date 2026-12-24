'use strict';

/**
 * Tests-first for task-20261206010139-2008:
 * Lime's model pick for a card is a typed `engine` field set only from Lime's own answer
 * (recorded by Boss via patch_card with engineQuote, or by Lime/harness), logged with the
 * quoted answer, and put first by the model pick regardless of tier and balance.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { answerNeedsBoss } = loadTs('src/main/answerRoute.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = Date.parse('2026-12-06T01:00:00Z');
const NOW_ISO = '2026-12-06T01:00:00Z';
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const ENGINE = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });

const baseCard = (extra = {}) => ({
  id: 'snip-20261129-231059',
  title: 'Chill Seekers present fail',
  status: 'todo',
  assignee: 'w1',
  dependsOn: [],
  difficulty: 'normal',
  ...extra
});

// 1. taskPatch validation and provenance

test('Boss can set engine with engineQuote, normalized and recorded in engineHistory', () => {
  const quote = "It's still clipping through its head. Assign to Astra.";
  const plan = planTaskMessage({
    act: 'task-patch',
    sender: 'boss',
    isBoss: true,
    tasks: [baseCard()],
    now: NOW_ISO,
    body: { id: 'snip-20261129-231059', engine: 'codex/gpt-6.2-astra', engineQuote: quote }
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.engine, 'codex/gpt-6.2-astra');
  assert.equal('engineQuote' in plan.patch, false, 'engineQuote is not stored as a stray card field');
  assert.deepEqual(plan.patch.engineHistory, [
    { old: null, new: 'codex/gpt-6.2-astra', who: 'boss', when: NOW_ISO, quote }
  ]);
});

test('Boss can pass engine as { provider, model } and it normalizes to provider/model', () => {
  const plan = planTaskMessage({
    act: 'task-patch',
    sender: 'boss',
    isBoss: true,
    tasks: [baseCard()],
    now: NOW_ISO,
    body: { id: 'snip-20261129-231059', engine: ASTRA, engineQuote: 'Assign to Astra.' }
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.engine, 'codex/gpt-6.2-astra');
});

test('Boss setting engine without engineQuote (or blank) is refused', () => {
  for (const extra of [{}, { engineQuote: '   ' }]) {
    const plan = planTaskMessage({
      act: 'task-patch',
      sender: 'boss',
      isBoss: true,
      tasks: [baseCard()],
      now: NOW_ISO,
      body: { id: 'snip-20261129-231059', engine: 'codex/gpt-6.2-astra', ...extra }
    });
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /engineQuote/i);
  }
});

test('Worker cannot set engine even with engineQuote', () => {
  const plan = planTaskMessage({
    act: 'task-patch',
    sender: 'w1',
    isBoss: false,
    tasks: [baseCard()],
    now: NOW_ISO,
    body: { id: 'snip-20261129-231059', engine: 'codex/gpt-6.2-astra', engineQuote: 'Assign to Astra.' }
  });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /not allowed/i);
});

test('Invalid engine is refused', () => {
  const plan = planTaskMessage({
    act: 'task-patch',
    sender: 'boss',
    isBoss: true,
    tasks: [baseCard()],
    now: NOW_ISO,
    body: { id: 'snip-20261129-231059', engine: 'nonexistent/model', engineQuote: 'Assign to Foo.' }
  });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /unknown provider/i);
});

test('Boss can clear engine with null without engineQuote, recording history', () => {
  const plan = planTaskMessage({
    act: 'task-patch',
    sender: 'boss',
    isBoss: true,
    tasks: [baseCard({ engine: 'codex/gpt-6.2-astra' })],
    now: NOW_ISO,
    body: { id: 'snip-20261129-231059', engine: null }
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.engine, undefined);
  assert.deepEqual(plan.patch.engineHistory, [
    { old: 'codex/gpt-6.2-astra', new: null, who: 'boss', when: NOW_ISO, quote: '' }
  ]);
});

test('Harness or human can set engine without engineQuote', () => {
  for (const sender of ['harness', 'human']) {
    const plan = planTaskMessage({
      act: 'task-patch',
      sender,
      isBoss: true,
      tasks: [baseCard()],
      now: NOW_ISO,
      body: { id: 'snip-20261129-231059', engine: 'codex/gpt-6.2-astra' }
    });
    assert.equal(plan.ok, true, `${sender} should be allowed: ${plan.reason}`);
    assert.equal(plan.patch.engine, 'codex/gpt-6.2-astra');
  }
});

// 2. campTools patch_card schema and forwarding

test('patch_card schema includes engine and engineQuote and forwards them to outbox', (t) => {
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-engine-'));
  t.after(() => rmTree(outboxDir));
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'patch_card');
  assert.ok('engine' in tool.inputSchema.properties, 'schema has engine');
  assert.ok('engineQuote' in tool.inputSchema.properties, 'schema has engineQuote');
  const res = handleCampMcpCall('patch_card', {
    id: 'c1',
    engine: 'codex/gpt-6.2-astra',
    engineQuote: 'Assign to Astra.'
  }, { hiveRoot: outboxDir, agentId: 'boss', outboxDir });
  assert.ok(!res.isError, res.content[0].text);
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  const body = JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8')).body;
  assert.equal(body.engine, 'codex/gpt-6.2-astra');
  assert.equal(body.engineQuote, 'Assign to Astra.');
});

// 3. tierPick & agentPick & modelPick

test('pickAgentEntry puts cardEngine first regardless of tier, balance, or fresh-restart pin', () => {
  const tiers = { top: [FABLE, ASTRA], strong: [FABLE], medium: [SONNET], light: [] };
  const walk = resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: NOW, difficulty: 'normal' });
  const readings = { claude: reading(10), codex: reading(85) };
  const pick = pickAgentEntry({
    walk,
    readings,
    nowMs: NOW,
    cardEngine: ASTRA,
    pin: FABLE,
    pinSource: 'fresh-restart',
    candidateOf: (e) => ({ engine: ENGINE[e.provider], label: `${e.provider}/${e.model}`, blocked: false })
  });
  assert.equal(pick.quotaBlocked, false);
  assert.equal(pick.cardEngine, true);
  assert.deepEqual(pick.entry, ASTRA);
});

test('pickAgentEntry waits for cardEngine when it is blocked', () => {
  const tiers = { top: [ASTRA], strong: [FABLE], medium: [SONNET], light: [] };
  const walk = resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: NOW, difficulty: 'normal' });
  const readings = { claude: reading(10), codex: reading(100) };
  const pick = pickAgentEntry({
    walk,
    readings,
    nowMs: NOW,
    cardEngine: ASTRA,
    candidateOf: (e) => ({ engine: ENGINE[e.provider], label: `${e.provider}/${e.model}`, blocked: e.provider === 'codex' })
  });
  assert.equal(pick.cardEngine, undefined);
  assert.equal(pick.entry, null);
  assert.equal(pick.quotaBlocked, true);
  assert.match(pick.reason, /waiting for card engine codex\/gpt-6\.2-astra/i);
});

test('createAgentPicker picks card.engine over memo and balance, and logs card-engine', () => {
  const tiers = { top: [FABLE, ASTRA], strong: [FABLE], medium: [SONNET], light: [] };
  const readings = { claude: reading(10), codex: reading(85) };
  let card = baseCard({ engine: undefined });
  const logs = [];
  const picker = createAgentPicker({
    now: () => NOW,
    nextCard: () => card,
    walk: (_id, step) => resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: NOW, difficulty: step?.difficulty }),
    pin: () => null,
    usable: () => true,
    readings: () => readings,
    candidateOf: (_id, e) => ({ engine: ENGINE[e.provider], label: `${e.provider}/${e.model}`, blocked: false }),
    ledger: () => {},
    log: (row) => logs.push(row),
    reportPin: () => {}
  });

  // First pick without card.engine -> picks SONNET (medium tier) and memos it.
  const first = picker.choose({ agentId: 'w1', isGod: false, current: FABLE });
  assert.deepEqual(first.entry, SONNET);

  // Now Lime sets engine: "codex/gpt-6.2-astra" on the card.
  card = baseCard({ engine: 'codex/gpt-6.2-astra' });
  const second = picker.choose({ agentId: 'w1', isGod: false, current: SONNET });
  assert.equal(second.kept, false);
  assert.deepEqual(second.entry, ASTRA);
  const lastLog = logs[logs.length - 1];
  assert.equal(lastLog.chosen, 'codex/gpt-6.2-astra');
  assert.equal(lastLog.assignmentReason, 'card-engine');
  assert.equal(lastLog.cardEngine, true);
});

// 4. answerRoute

test('answerNeedsBoss detects Astra in Lime answer', () => {
  assert.equal(answerNeedsBoss("It's still clipping through its head. Assign to Astra."), true);
});

// 5. HiveManager logs card-engine with quoted answer to log.jsonl

test('HiveManager logs card-engine with quote to log.jsonl when Boss patches engine', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-engine-log-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([baseCard()]);

  const outboxDir = path.join(hive.root(), 'agents', 'boss', 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  const quote = "It's still clipping through its head. Assign to Astra.";
  fs.writeFileSync(path.join(outboxDir, '1.json'), JSON.stringify({
    to: 'harness',
    act: 'task-patch',
    body: { id: 'snip-20261129-231059', engine: 'codex/gpt-6.2-astra', engineQuote: quote }
  }));

  await hive.routeOnce();
  await hive.flushWrites();
  const card = hive.tasks().tasks.find((x) => x.id === 'snip-20261129-231059');
  assert.equal(card.engine, 'codex/gpt-6.2-astra');

  const logLines = logText(hive)
    .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const ev = logLines.find((r) => r.kind === 'card-engine' && r.id === 'snip-20261129-231059');
  assert.ok(ev, 'log.jsonl should have a card-engine event');
  assert.equal(ev.engine, 'codex/gpt-6.2-astra');
  assert.equal(ev.quote, quote);
});
