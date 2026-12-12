'use strict';

// log.jsonl records WHY each fresh start got its engine: one compact `model-pick` event
// with the card, step, difficulty, the chosen engine and a reason code per skipped rung.
// A manual model-switch with from == to is not a switch and is not logged.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { switchLogRow } = loadTs('src/main/modelPick.ts');

const NOW = Date.parse('2026-11-30T16:26:00Z');
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-high' };
const ENGINE = { claude: 'claude', antigravity: 'agy', codex: 'codex' };
const TIERS = { top: [], strong: [OPUS, LUNA, FLASH], medium: [], light: [] };
const card = { id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'charmander', difficulty: 'normal' };

function rig({ readings = {}, blocked = [], pin = null, reservations = [], tiers = TIERS, current = LUNA } = {}) {
  const log = [];
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => card,
    walk: (_id, step) => ({ ...resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: NOW, reservations, kind: step?.kind }), difficulty: 'normal' }),
    pin: () => pin,
    usable: () => true,
    readings: () => readings,
    candidateOf: (_id, e) => ({ engine: ENGINE[e.provider], label: `${e.provider}/${e.model}`, blocked: blocked.includes(e.model), ...(e.maxPercent !== undefined ? { maxPercent: e.maxPercent } : {}) }),
    ledger: () => {},
    log: (row) => log.push(row),
    reportPin: () => {}
  });
  return { log, choose: () => p.choose({ agentId: 'charmander', isGod: false, current }) };
}
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });
const picks = (log) => log.filter((r) => r.kind === 'model-pick');

test('one model-pick per fresh pick, naming agent, card, step, kind, difficulty and the chosen engine', () => {
  const { log, choose } = rig();
  choose();
  const [row] = picks(log);
  assert.equal(picks(log).length, 1);
  assert.equal(row.agentId, 'charmander');
  assert.equal(row.card, 'c1');
  assert.equal(row.step.kind, 'code');
  assert.equal(typeof row.step.number, 'number');
  assert.equal(row.difficulty, 'normal');
  assert.equal(row.chosen, 'claude/claude-opus-5-5');
  assert.deepEqual(row.skipped, []);
});

test('a rung above the chosen one is skipped with a limit-hold code', () => {
  const { log, choose } = rig({ blocked: ['claude-opus-5-5'] });
  choose();
  const [row] = picks(log);
  assert.equal(row.chosen, 'codex/gpt-6-luna');
  assert.equal(row.skipped.length, 1);
  assert.equal(row.skipped[0].entry, 'claude/claude-opus-5-5');
  assert.equal(row.skipped[0].why, 'hold');
});

test('a full rung is skipped with its usage numbers; a capped rung names its cap', () => {
  const full = rig({ readings: { claude: reading(92), codex: reading(20) } });
  full.choose();
  const f = picks(full.log)[0].skipped[0];
  assert.equal(f.why, 'full');
  assert.equal(f.used, 92);

  const capped = rig({ readings: { claude: reading(60), codex: reading(20) }, tiers: { ...TIERS, strong: [{ ...OPUS, maxPercent: 50 }, LUNA, FLASH] } });
  capped.choose();
  const c = picks(capped.log)[0].skipped[0];
  assert.equal(c.why, 'cap');
  assert.equal(c.used, 60);
  assert.equal(c.max, 50);
});

test('a rung that has room but lost the weekly-usage balance records both numbers', () => {
  const { log, choose } = rig({ readings: { claude: reading(70), codex: reading(5) } });
  choose();
  const [row] = picks(log);
  assert.equal(row.chosen, 'codex/gpt-6-luna');
  assert.equal(row.skipped[0].why, 'balance');
  assert.equal(row.skipped[0].used, 70);
  assert.equal(row.skipped[0].chosenUsed, 5);
});

test('a reservation for another kind is listed as kind-reserved with its end time', () => {
  const res = [{ provider: 'codex', kinds: ['splat'], until: '2027-01-01T00:00:00Z' }];
  const { log, choose } = rig({ reservations: res, current: OPUS });
  choose();
  const [row] = picks(log);
  assert.ok(row.reserved.some((r) => r.entry === 'codex' && r.why === 'kind-reserved' && r.until === '2027-01-01T00:00:00Z'));
});

test('a pin is logged as pinned and the rungs above it are skipped as pinned', () => {
  const { log, choose } = rig({ pin: { entry: FLASH, source: 'phone' } });
  choose();
  const [row] = picks(log);
  assert.equal(row.chosen, 'antigravity/gemini-3.8-flash-high');
  assert.equal(row.pinned, true);
  assert.deepEqual(row.skipped.map((s) => s.why), ['pinned', 'pinned']);
});

test('the event is compact: no prose reason field', () => {
  const { log, choose } = rig();
  choose();
  assert.equal('reason' in picks(log)[0], false);
  assert.ok(JSON.stringify(picks(log)[0]).length < 700);
});

test('a kept pick (no re-walk) writes no model-pick', () => {
  const { log, choose } = rig({ current: OPUS });
  choose();
  choose();
  assert.equal(picks(log).length, 1);
});

test('switchLogRow: a switch from an engine to itself is not logged', () => {
  assert.equal(switchLogRow({ manual: true, from: 'a/b', to: 'a/b' }, 'x'), null);
  const row = switchLogRow({ manual: true, from: 'a/b', to: 'c/d' }, 'x');
  assert.equal(row.kind, 'model-switch');
  assert.equal(row.from, 'a/b');
  assert.equal(switchLogRow({ manual: false, from: 'a/b', to: 'c/d', resetAtMs: 1 }, 'x').kind, 'limit-switch');
});
