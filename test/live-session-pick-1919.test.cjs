'use strict';

// Card task-20261205161036-1919: a live session whose card or step moves to a different pick keeps its model,
// records the decision once, and does not re-pick, log or loop-notice on every pass. A session that has ended switches
// at its fresh start.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-high' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const EASY_TIERS = { top: [], strong: [], medium: [], light: [FLASH] };
const NORMAL_TIERS = { top: [], strong: [], medium: [SONNET], light: [] };
const NOW = Date.parse('2026-12-05T16:00:00Z');
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });

function harness(card) {
  const ledger = [];
  const log = [];
  const loopNotes = [];
  const picker = createAgentPicker({
    now: () => NOW,
    nextCard: () => card.current,
    walk: (_id, step) => resolveAgentWalk({
      tiers: step?.difficulty === 'easy' ? EASY_TIERS : NORMAL_TIERS,
      agentTier: step?.difficulty === 'easy' ? 'light' : 'medium',
      isGod: false, nowMs: NOW, kind: step?.kind
    }),
    pin: () => null,
    usable: () => true,
    readings: () => ({ claude: reading(0), agy: reading(0), codex: reading(0) }),
    candidateOf: (_id, entry) => ({
      engine: entry.provider === 'antigravity' ? 'agy' : 'claude',
      label: `${entry.provider}/${entry.model}`
    }),
    fallback: () => [],
    ledger: (row) => ledger.push(row),
    log: (row) => log.push(row),
    reportSwitchLoop: (_id, text) => loopNotes.push(text),
    reportPin: () => {}
  });
  return { picker, ledger, log, loopNotes };
}

const normalStep = { id: 'c1', title: 'Card 1', kind: 'code', status: 'doing', steps: [{ title: 'Build', difficulty: 'normal', kind: 'code' }] };
const easyStep = { id: 'c2', title: 'Card 2', kind: 'code', status: 'doing', steps: [{ title: 'Tests', difficulty: 'easy', kind: 'code' }] };

test('a live session keeps its model when the next step picks another, records why once, and never loop-notices', () => {
  const card = { current: easyStep };
  const h = harness(card);
  for (let pass = 0; pass < 6; pass++) {
    const r = h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: true });
    assert.deepEqual(r.entry, SONNET, 'the live session stays on its model');
    assert.equal(r.kept, true);
    assert.match(r.reason, /kept the live session on claude\/claude-sonnet-5-5/);
    assert.match(r.reason, /applies at its next fresh start/);
  }
  assert.equal(h.ledger.filter((row) => row.deferred).length, 1, 'one decision row for the change, not one per pass');
  assert.equal(h.log.length, 0, 'no model-pick row on each pass while the session is live');
  assert.deepEqual(h.loopNotes, [], 'a deliberate keep is not a switch loop');
});

test('a session that has ended switches to the pick at its fresh start', () => {
  const card = { current: easyStep };
  const h = harness(card);
  h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: true });
  const r = h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: false });
  assert.deepEqual(r.entry, FLASH, 'the fresh start takes the pick');
  assert.equal(r.kept, false);
  assert.equal(h.log.length, 1, 'the fresh pick is logged');
});

test('a new step that changes the pick again is decided once more while the session is live', () => {
  const card = { current: easyStep };
  const h = harness(card);
  h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: true });
  card.current = normalStep;
  const back = h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: true });
  assert.deepEqual(back.entry, SONNET, 'the normal step matches the session, so it is kept as before');
  card.current = easyStep;
  h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: true });
  assert.equal(h.ledger.filter((row) => row.deferred).length, 2, 'a changed step records its own decision');
});

test('a live session whose pick already matches its model behaves as before', () => {
  const card = { current: normalStep };
  const h = harness(card);
  const r = h.picker.choose({ agentId: 'w1', isGod: false, current: SONNET, live: true });
  assert.deepEqual(r.entry, SONNET);
  assert.equal(h.ledger.filter((row) => row.deferred).length, 0);
});

test('the fresh-start IPC tells the picker whether the agent has a live session', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = indexSource();
  assert.match(source, /agentPicker\.choose\(\{ agentId, isGod, current, live: !!ptyForAgent\(agentId\) \}\)/);
});
