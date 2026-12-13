'use strict';

// The fresh-start engine pick follows the card's current step, not its single kind, and
// a card hop does not re-pick. Live 2026-11-27 17:31-17:34Z: Charmander hopped five
// splat cards (each closed blocked within a minute) and every fresh start picked
// codex/gpt-6.2-astra for the tests-first step.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const picker = () => loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');

const NOW = Date.parse('2026-11-27T17:31:00Z');
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const NEON = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const RES = [{ provider: 'codex', kinds: ['splat', 'visual-judgment', 'image-making'], until: '2027-01-01T00:00:00Z', note: 'Astra splat work' }];
const TIERS = { top: [ASTRA], strong: [OPUS, NEON], medium: [], light: [] };
const READY = { branch: 'charmander/red', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement', uncovered: [], declaredAt: '2026-11-27T17:00:00Z' };
const ENGINE = { claude: 'claude', antigravity: 'agy', codex: 'codex' };
const cand = (e) => ({ engine: ENGINE[e.provider], label: `${e.provider}/${e.model}` });
const art = (id, extra = {}) => ({ id, title: id, kind: 'splat', tests: true, status: 'todo', assignee: 'charmander', ...extra });
const walkFor = (kind) => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW, reservations: RES, kind });

function rig(over = {}) {
  const s = { cards: [], readings: {}, ledger: [], reports: [], pins: {}, usable: () => true, ...over };
  const p = picker().createAgentPicker({
    now: () => NOW,
    nextCard: () => s.cards[0],
    walk: (_id, step) => walkFor(step?.kind),
    pin: (id) => s.pins[id] ?? null,
    usable: (_id, e) => s.usable(e),
    readings: () => s.readings,
    candidateOf: (_id, e) => cand(e),
    ledger: (row) => s.ledger.push(row),
    reportPin: (id, text) => s.reports.push({ id, text })
  });
  const choose = (current = OPUS, agentId = 'charmander', isGod = false) => p.choose({ agentId, isGod, current });
  return { s, p, choose };
}
const picks = (s) => s.ledger.filter((r) => r.kind === 'agent-pick');

test('an art card before testsReady picks as code: the reserved engine is not on its walk', () => {
  const { s, choose } = rig({ cards: [art('wwr-px-bull-wrathbull')] });
  const r = choose();
  assert.deepEqual(r.entry, OPUS);
  const [row] = picks(s);
  assert.equal(row.card, 'wwr-px-bull-wrathbull');
  assert.equal(row.step.number, 1);
  assert.equal(row.step.total, 2);
  assert.equal(row.step.title, 'tests');
  assert.equal(row.step.kind, 'code');
  assert.match(row.reason, /step 1\/2 tests \(code\)/);
  assert.match(row.reason, /codex reserved until 2027-01-01 for splat, visual-judgment, image-making \(Astra splat work\): excluded/);
});

test('after testsReady the same card picks the reserved engine for its art step', () => {
  const { s, choose } = rig({ cards: [art('wwr-px-bull-wrathbull', { testsReady: READY })] });
  const r = choose();
  assert.deepEqual(r.entry, ASTRA);
  const [row] = picks(s);
  assert.equal(row.step.number, 2);
  assert.equal(row.step.kind, 'splat');
  assert.match(row.reason, /step 2\/2 [^;]*\(splat\)/);
  assert.match(row.reason, /reserved/);
});

test('a mixed card switches engine at the step boundary', () => {
  const steps = [{ title: 'measure and capture', kind: 'visual-judgment' }, { title: 'implement', kind: 'code' }];
  const card = art('wwr-px-board-dither-compare', { kind: 'visual-judgment', steps, status: 'doing' });
  const { s, choose } = rig({ cards: [card] });
  assert.deepEqual(choose(OPUS).entry, ASTRA);
  s.cards = [{ ...card, stepsDone: [{ step: 1, title: 'measure and capture', kind: 'visual-judgment', summary: 'Lime ruled B' }] }];
  assert.deepEqual(choose(ASTRA).entry, OPUS);
  assert.deepEqual(picks(s).map((r) => [r.step.number, r.step.kind, r.chosen]), [
    [1, 'visual-judgment', 'codex/gpt-6.2-astra'],
    [2, 'code', 'claude/claude-opus-5-5']
  ]);
});

test('hopping between five cards makes one pick', () => {
  const five = ['wwr-px-leapfrog', 'wwr-px-bull-wrathbull', 'wwr-px-bloodbear', 'wwr-px-dragon-boss', 'wwr-px-fire-vfx'].map((id) => art(id));
  const LATER = { claude: { percent: 70 }, agy: { percent: 5 } };
  const control = pickAgentEntry({ walk: walkFor('code'), candidateOf: cand, readings: LATER, nowMs: NOW });
  assert.deepEqual(control.entry, NEON, 'a fresh walk under the later readings would move to the emptier engine');

  const { s, choose } = rig({ readings: { claude: { percent: 10 }, agy: { percent: 60 } } });
  let current = OPUS;
  for (let i = 0; i < five.length; i++) {
    s.cards = five.slice(i);
    const r = choose(current);
    assert.deepEqual(r.entry, OPUS, `hop ${i} keeps the session's pick`);
    current = r.entry;
    s.readings = LATER;
  }
  assert.equal(picks(s).length, 1);
  const kept = s.ledger.filter((r) => r.kind === 'agent-pick-kept');
  assert.deepEqual(kept.map((r) => r.card), five.slice(1).map((c) => c.id));
  for (const r of kept) {
    assert.equal(r.chosen, 'claude/claude-opus-5-5');
    assert.match(r.reason, /step 1\/2 tests \(code\)/);
  }
});

test('the kept pick lapses when the step kind changes, the engine moved, it stops being usable, or the agent idled', () => {
  const { s, p, choose } = rig({ cards: [art('a1')] });
  choose(OPUS);
  s.cards = [art('a2', { testsReady: READY })];
  assert.deepEqual(choose(OPUS).entry, ASTRA, 'a splat step re-picks');
  assert.equal(picks(s).length, 2);

  s.cards = [art('a3')];
  choose(ASTRA);
  assert.equal(picks(s).length, 3, 'back on a code step re-picks');
  choose(NEON);
  assert.equal(picks(s).length, 4, 'a limit or model switch moved the agent, so the next start re-picks');

  s.usable = (e) => e.provider !== 'claude';
  const moved = choose(OPUS).entry;
  assert.notDeepEqual(moved, OPUS, 'a refused or spent entry is not picked again');
  assert.equal(picks(s).length, 5, 'an entry that is refused or spent is not kept');
  s.usable = () => true;

  choose(moved);
  assert.equal(picks(s).length, 5, 'kept');
  p.forget('charmander');
  choose(moved);
  assert.equal(picks(s).length, 6, 'after the agent idles, its next start picks');
});

test('the Boss walks every fresh start', () => {
  const { s, choose } = rig();
  choose(OPUS, 'god', true);
  choose(OPUS, 'god', true);
  assert.equal(picks(s).length, 2);
});

test('a stored codex pin ignored on a code step is reported to the boss once and left in place', () => {
  const pin = { entry: SOL, source: 'stored' };
  const { s, p, choose } = rig({ cards: [art('wwr-px-fire-vfx')], pins: { charmander: pin } });
  assert.deepEqual(choose(OPUS).entry, OPUS);
  p.forget('charmander');
  choose(OPUS);
  assert.equal(s.reports.length, 1);
  const { id, text } = s.reports[0];
  assert.equal(id, 'charmander');
  assert.match(text, /codex\/gpt-6\.2-sol/);
  assert.match(text, /wwr-px-fire-vfx/);
  assert.match(text, /step 1\/2 tests \(code\)/);
  assert.match(text, /reserved until 2027-01-01/);
  assert.match(text, /left in place/);
  assert.equal(s.pins.charmander, pin, 'the pin is Lime\'s and is never removed');
});

test('main picks through the agent picker, walks the current step, and forgets on idle and pin clears', () => {
  const src = indexSource();
  const at = src.indexOf("ipcMain.handle('engine:chooseForAgent'");
  assert.ok(at >= 0);
  const handler = src.slice(at, src.indexOf('\n});', at));
  assert.ok(/agentPicker\.choose\(/.test(handler), 'the handler picks through agentPicker.choose');
  assert.ok(!/pickAgentEntry\(/.test(handler), 'the handler no longer walks on its own');
  assert.ok(!/next\?\.kind/.test(src), "the walk's kind comes from the current step, not the card's kind");
  assert.ok(/currentStep\(/.test(src), 'index.ts reads the current step');
  assert.ok((src.match(/agentPicker\.forget\(/g) ?? []).length >= 2, 'forget on idle and on a cleared pin');
  assert.ok(/reportPin:/.test(src), 'ignored reserved pins are reported to the boss');
});

test('a silent pick (report:false) keeps an ignored reserved pin out of the boss mail and still ledgers the pick', () => {
  const pin = { entry: SOL, source: 'stored' };
  const { s, p } = rig({ cards: [art('wwr-px-fire-vfx')], pins: { charmander: pin } });
  assert.deepEqual(p.choose({ agentId: 'charmander', isGod: false, current: OPUS, report: false }).entry, OPUS);
  assert.equal(s.reports.length, 0, 'no boss mail for the silent pick');
  assert.equal(picks(s).length, 1, 'the pick is still ledgered');
  assert.equal(s.pins.charmander, pin, 'the pin stays in place');
});
