'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const engines = loadTs('src/main/engineChoice.ts');
const { buildSwitchChoices } = loadTs('src/main/switchChoices.ts');
const { createAgentPicker, claudeFallback } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const localEngine = loadTs('src/main/localEngine.ts');

const LOCAL = { provider: 'claude', model: 'triage-local' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-medium' };

test('retired local trial is absent from current and archived engine selectors', () => {
  assert.equal(engines.getEngines().local, undefined);
  assert.notEqual(engines.engineFor('claude', 'triage-local'), 'local');
  assert.deepEqual(engines.parseEngineList(['local', 'claude']), ['claude']);
});

test('desktop and phone switch choices discard stale triage-local config at every health state', () => {
  for (const ollamaHealthy of [true, false]) {
    const choices = buildSwitchChoices({
      isBoss: true,
      ollamaHealthy,
      tiers: [SONNET, LOCAL],
      current: LOCAL,
      catalog: [OPUS, LOCAL],
      allowed: (entries) => entries
    });
    assert.ok(choices.some((entry) => entry.model === SONNET.model));
    assert.ok(choices.some((entry) => entry.model === OPUS.model));
    assert.equal(choices.some((entry) => entry.model === LOCAL.model), false);
  }
});

test('quota fallback cannot select the archived local candidate when every provider is full', () => {
  const candidates = [
    { engine: 'claude', label: 'claude/claude-sonnet-5-6' },
    { engine: 'codex', label: 'codex/gpt-6.2' },
    { engine: 'local', label: 'claude/triage-local' }
  ];
  const pick = engines.limitSwitchPick(candidates, {
    claude: { percent: 100, roomAtMs: 9e12 },
    codex: { percent: 100, roomAtMs: 9e12 }
  }, 0);
  assert.notEqual(candidates[pick.index]?.engine, 'local', 'retiring the trial must never route quota fallback to Ollama');
});

test('a stale local-only launch recipe is refused instead of becoming a paid provider launch', () => {
  const staleRecipe = { provider: 'codex', command: 'codex', args: ['--model', 'gpt-6.2'], resume: false };
  assert.equal(localEngine.localOnlyRecipe(staleRecipe, undefined), null);
});

test('stale triage-local entries in archived tiers and fallback recipes never become a Boss pick', () => {
  const tiers = { top: [OPUS], strong: [], medium: [SONNET], light: [FLASH, LOCAL] };
  const walk = (_id, step) => resolveAgentWalk({ tiers, agentTier: 'light', nowMs: 1, kind: step?.kind });
  const picker = createAgentPicker({
    now: () => 1,
    nextCard: () => ({ id: 'stale-local-recipe', kind: 'code', status: 'todo', assignee: 'boss' }),
    walk,
    pin: () => null,
    usable: () => true,
    readings: () => ({ claude: { percent: 100 }, codex: { percent: 100 }, agy: { percent: 100 } }),
    candidateOf: (_id, entry) => ({ engine: entry.model === LOCAL.model ? 'local' : entry.provider, label: `${entry.provider}/${entry.model}` }),
    ledger: () => {},
    reportPin: () => {},
    fallback: () => [...claudeFallback(tiers), LOCAL]
  });

  const result = picker.choose({ agentId: 'boss', isGod: true, current: LOCAL });
  assert.deepEqual(result.entry, FLASH, 'stale history/config must recover to the configured hosted fallback');
});
