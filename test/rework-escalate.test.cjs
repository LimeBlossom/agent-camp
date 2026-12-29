'use strict';

// Lime 2026-11-29: a send-back for small errors must not put a card on the top tier. Every
// rework message carries "escalate": false (a fix list) or {"reason": "..."} (the model could
// not handle the problem). The harness refuses a rework without it; only escalate:{reason}
// sets card.escalation, and cardEscalation reads that field alone, never the send-back count.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardEscalation } = loadTs('src/shared/modelTiers.ts');
const { patchCard, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const BASE = { dependsOn: [], createdAt: '2026-11-29T00:00:00Z' };

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-escalate-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', difficulty: 'hard', ...BASE }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', `m${n++}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, card, send };
}

const REWORK = { to: 'w1', act: 'request', subject: 'feltlib rework: 4 small fixes', body: 'Lazy preview import; exact slices.', rework: 'c' };

for (const [label, escalate] of [['omitted', undefined], ['true', true], ['a string', 'yes'], ['an empty reason', { reason: '  ' }]]) {
  test(`a rework whose escalate is ${label} is refused: not delivered, card untouched, sender told`, async (t) => {
    const { hive, card, send } = await floor(t);
    send('god-1', escalate === undefined ? REWORK : { ...REWORK, escalate });
    assert.equal(hive.inbox('w1').length, 0);
    assert.equal(card().sendBacks, undefined);
    assert.equal(card().status, 'blocked');
    const back = hive.inbox('god-1').map((m) => m.subject).join('\n');
    assert.match(back, /refused/);
    assert.match(back, /escalate/);
  });
}

test('escalate without rework is refused', async (t) => {
  const { hive, send } = await floor(t);
  send('god-1', { to: 'w1', act: 'inform', subject: 'fyi', body: 'x', escalate: false });
  assert.equal(hive.inbox('w1').length, 0);
  assert.match(hive.inbox('god-1').map((m) => m.subject).join('\n'), /escalate/);
});

test('noCodeChange that is not a boolean, or without rework, is refused', async (t) => {
  for (const msg of [{ ...REWORK, escalate: false, noCodeChange: 'yes' }, { to: 'w1', act: 'inform', subject: 'fyi', body: 'x', noCodeChange: true }]) {
    const { hive, card, send } = await floor(t);
    send('god-1', msg);
    assert.equal(hive.inbox('w1').length, 0);
    assert.equal(card().sendBacks, undefined);
    assert.match(hive.inbox('god-1').map((m) => m.subject).join('\n'), /noCodeChange/);
  }
});

test('patch_card rework carries noCodeChange to the card', async (t) => {
  const { hive, card } = await floor(t);
  hive.writeTasks(hive.tasks().tasks.map((c) => ({ ...c, sentBackHead: { head: 'a'.repeat(40), at: '2026-11-29T00:00:00.000Z', by: 'god-1' } })));
  const rework = { fixes: 'paste the output', escalate: false };
  const bad = hive.reworkFromPatch('god-1', 'task-patch', { id: 'c', rework: { ...rework, noCodeChange: 'yes' } });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /noCodeChange/);
  assert.equal(hive.reworkFromPatch('god-1', 'task-patch', { id: 'c', rework: { ...rework, noCodeChange: true } }).ok, true);
  assert.equal(card().sentBackHead.noCodeChange, true);
  assert.equal(hive.reworkFromPatch('god-1', 'task-patch', { id: 'c', rework }).ok, true);
  assert.equal(card().sentBackHead.noCodeChange, undefined, 'a later normal send-back clears it');
});

test('escalate:false counts the send-back and leaves the card off the top tier', async (t) => {
  const { hive, card, send } = await floor(t);
  send('god-1', { ...REWORK, escalate: false });
  assert.equal(hive.inbox('w1').length, 0, 'card 2478: the card carries the rework, not mail');
  assert.equal(card().sendBacks, 1);
  assert.equal(card().escalation ?? undefined, undefined);
  assert.equal(cardEscalation(card()), undefined);
});

test('escalate:{reason} counts the send-back and escalates the card with that reason', async (t) => {
  const { card, send } = await floor(t);
  send('god-1', { ...REWORK, escalate: { reason: 'same rig bug failed twice' } });
  const c = card();
  assert.equal(c.sendBacks, 1);
  assert.equal(c.escalation.reason, 'same rig bug failed twice');
  assert.equal(c.escalation.by, 'god-1');
  assert.equal(c.escalation.source, 'send-back');
  assert.ok(c.escalation.at);
  assert.equal(c.escalationHistory.length, 1);
  assert.deepEqual(cardEscalation(c), { reason: 'send-back', detail: 'same rig bug failed twice' });
});

test('migration: a hard card escalated only by its send-back count is no longer escalated', () => {
  assert.equal(cardEscalation({ difficulty: 'hard', sendBacks: 3 }), undefined);
  assert.equal(cardEscalation({ difficulty: 'hard', sendBacks: 1, escalation: null }), undefined);
  assert.deepEqual(cardEscalation({ difficulty: 'hard', sendBacks: 2, escalation: { reason: 'r', by: 'w1', at: 'x', step: 1 } }), { reason: 'self', detail: 'r' });
});

test('patch_card carries rework with a required escalate (card 2478: send carries none)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-send-escalate-'));
  try {
    const base = { id: 'c', outboxDir: dir };
    assert.equal(patchCard({ ...base, rework: { fixes: 'b' } }).ok, false, 'rework without escalate');
    assert.equal(patchCard({ ...base, rework: { fixes: '', escalate: false } }).ok, false, 'rework without fixes');
    assert.equal(patchCard({ ...base, rework: { fixes: 'b', escalate: { reason: '' } } }).ok, false, 'empty reason');
    const small = patchCard({ ...base, rework: { fixes: 'b', escalate: false } });
    assert.equal(small.ok, true, small.error);
    assert.deepEqual(JSON.parse(fs.readFileSync(small.outboxPath, 'utf8')).body.rework, { fixes: 'b', escalate: false });
    const mixed = patchCard({ ...base, status: 'todo', rework: { fixes: 'b', escalate: false } });
    assert.equal(mixed.ok, false, 'rework with another field is refused');
    assert.match(mixed.error, /status/);
    const big = patchCard({ ...base, rework: { fixes: 'b', escalate: { reason: 'wrong approach' } } });
    assert.deepEqual(JSON.parse(fs.readFileSync(big.outboxPath, 'utf8')).body.rework.escalate, { reason: 'wrong approach' });
    const same = patchCard({ ...base, rework: { fixes: 'b', escalate: false, noCodeChange: true } });
    assert.deepEqual(JSON.parse(fs.readFileSync(same.outboxPath, 'utf8')).body.rework, { fixes: 'b', escalate: false, noCodeChange: true });
    assert.match(String(patchCard({ ...base, rework: { fixes: 'b', escalate: false, noCodeChange: 'yes' } }).error), /noCodeChange/);
  } finally { rmTree(dir); }
  const props = CAMP_MCP_TOOLS.find((x) => x.name === 'patch_card').inputSchema.properties;
  assert.ok(props.rework.properties.escalate);
  assert.equal(props.rework.properties.noCodeChange?.type, 'boolean');
  assert.deepEqual(props.rework.required, ['fixes', 'escalate'], 'optional: a code change is the default');
  assert.equal(CAMP_MCP_TOOLS.find((x) => x.name === 'send').inputSchema.properties.rework, undefined);
});

test('the protocols tell a rework sender about escalate', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-escalate-prompt-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const promptOf = (args) => args.find((a) => typeof a === 'string' && a.includes('HIVE PROTOCOL')) ?? '';
  for (const meta of [{ id: 'w1', name: 'Worker', provider: 'claude', cwd: home }, { id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true }]) {
    assert.match(promptOf((await hive.ensureAgent(meta)).args), /"escalate":false/, `${meta.id} prompt`);
  }
  const proto = fs.readFileSync(path.join(home, 'hive', 'PROTOCOL.md'), 'utf8');
  assert.match(proto, /"escalate"/);
});
