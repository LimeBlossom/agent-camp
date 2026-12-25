'use strict';

// Card 2235: Camp derives a spawn's engines from its work kind, and writes the weekly
// engine ledger ask itself (no Boss wake). Design: hive agents/tepig research/2235-design.md.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { defaultEnginesForKind, spawnRequestEngines, KIND_ENGINES, ENGINE_FULL_PERCENT } = loadTs('src/main/engineChoice.ts');
const { engineLedgerAsk } = loadTs('src/main/engineLedger.ts');
const { ENGINE_LEDGER_REVIEW_MISSION } = loadTs('src/main/config.ts');

const DAY = 86_400_000;
const NOW = 100 * DAY;

function ledger(workers) {
  const lines = [];
  workers.forEach((w, i) => {
    const id = 'w' + i;
    lines.push({ ts: NOW - DAY, kind: 'start', workerId: id, provider: w.provider, chosenBy: 'ladder' });
    if (w.outcome) lines.push({ ts: NOW - DAY + 1, kind: 'end', workerId: id, outcome: w.outcome, durationMs: 60_000 });
  });
  return lines.map((e) => JSON.stringify(e)).join('\n') + '\n';
}
const ask = (text, over = {}) => engineLedgerAsk(text, NOW, { readings: {}, openAskExists: false, ...over });

test('writing starts on agy, where the writing model runs, and never gets codex', () => {
  assert.deepEqual(defaultEnginesForKind('writing'), ['agy', 'claude', 'agy-claude']);
});

test('code, research, design, game-design, neural-net, coverage and unknown kinds never get codex', () => {
  for (const k of ['code', 'research', 'design', 'game-design', 'neural-net', 'coverage', undefined, 'not-a-kind']) {
    const e = defaultEnginesForKind(k);
    assert.deepEqual(e, ['claude', 'agy-claude', 'agy'], String(k));
    assert.equal(e.includes('codex'), false);
  }
});

test('a hard card bypasses the kind defaults; a plain request gets them', () => {
  assert.deepEqual(spawnRequestEngines({ hard: false, kind: 'splat' }), defaultEnginesForKind('splat'));
  assert.deepEqual(spawnRequestEngines({ hard: false }), defaultEnginesForKind('code'));
  assert.equal(spawnRequestEngines({ hard: true, kind: 'splat' }), undefined);
  assert.equal(spawnRequestEngines({ hard: true }), undefined);
});

test('a named engine list, command or provider beats the kind defaults', () => {
  assert.equal(spawnRequestEngines({ hard: false, engines: [], kind: 'splat' }), undefined);
  assert.equal(spawnRequestEngines({ hard: false, engines: ['claude'] }), undefined);
  assert.equal(spawnRequestEngines({ hard: false, command: 'claude' }), undefined);
  assert.equal(spawnRequestEngines({ hard: false, provider: 'codex' }), undefined);
});

test('art kinds keep the codex-first walk', () => {
  for (const k of ['splat', 'visual-judgment', 'image-making', 'video']) {
    assert.equal(defaultEnginesForKind(k)[0], 'codex', k);
  }
  assert.ok(KIND_ENGINES.code);
});

test('no runs this week: a one-line result, never a decision', () => {
  const a = ask('');
  assert.equal(a.action, 'result');
  assert.match(a.questionMd, /No temporary workers ran this week/);
});

test('an ask for this ledger is skipped while the previous one is still open', () => {
  const text = ledger([1, 2, 3].map(() => ({ provider: 'antigravity', outcome: 'reaped-idle' })));
  assert.deepEqual(ask(text, { openAskExists: true }), { action: 'skip' });
});

test('an engine with 3+ runs and half or more reaped stands out', () => {
  const text = ledger([{ provider: 'antigravity', outcome: 'reaped-idle' }, { provider: 'antigravity', outcome: 'reaped-idle' }, { provider: 'antigravity', outcome: 'done' }]);
  const a = ask(text);
  assert.equal(a.action, 'decision');
  assert.match(a.questionMd, /^\*\*[^\n]*antigravity[^\n]*\*\*/);
  assert.match(a.questionMd, /\| Engine \| Effort \|/);
  assert.deepEqual(a.answers, ['Keep', 'Change']);
});

test('two runs, one reaped is below the bar: nothing stands out', () => {
  const a = ask(ledger([{ provider: 'antigravity', outcome: 'reaped-idle' }, { provider: 'antigravity', outcome: 'done' }]));
  assert.equal(a.action, 'result');
  assert.match(a.questionMd, /Nothing stands out/);
});

// Card loj9i6: the ladder the ask judges is the code order, so a week of only art workers (which walk the
// codex-first order and are logged chosenBy ladder, as index.ts writes them) or named engines says nothing about it.
function startsLedger(workers, prefix) {
  return workers.map((w, i) => JSON.stringify({ ts: NOW - DAY, kind: 'start', workerId: prefix + i, ...w })).join('\n') + '\n';
}
const artLedger = (n) => startsLedger(Array.from({ length: n }, () => ({ provider: 'codex', chosenBy: 'ladder', workKind: 'image-making' })), 'a');
const namedLedger = (providers) => startsLedger(providers.map((provider) => ({ provider, chosenBy: 'named' })), 'n');
const LADDER = [{ id: 'claude', provider: 'claude' }, { id: 'agy-claude', provider: 'antigravity' }];

test('a week of only art workers walking their own order does not flag unused code-order engines', () => {
  const a = ask(artLedger(2), { ladder: LADDER });
  assert.equal(a.action, 'result');
  assert.match(a.questionMd, /Nothing stands out/);
});

test('a week of only named-engine workers does not flag unused code-order engines', () => {
  const a = ask(namedLedger(['codex', 'codex']), { ladder: LADDER });
  assert.equal(a.action, 'result');
  assert.match(a.questionMd, /Nothing stands out/);
});

test('a week with a ladder-picked worker still flags a ladder engine that ran nothing', () => {
  const text = artLedger(1) + ledger([{ provider: 'claude', outcome: 'done' }]);
  const a = ask(text, { ladder: LADDER });
  assert.equal(a.action, 'decision');
  assert.match(a.questionMd, /agy-claude is in the default order but ran no workers this week/);
});

test('an engine at the full cutoff stands out; just under does not', () => {
  const text = ledger([{ provider: 'claude', outcome: 'done' }]);
  const full = ask(text, { readings: { claude: ENGINE_FULL_PERCENT } });
  assert.equal(full.action, 'decision');
  assert.match(full.questionMd, /claude/);
  assert.equal(ask(text, { readings: { claude: ENGINE_FULL_PERCENT - 1 } }).action, 'result');
});

test('a ladder engine with zero runs stands out', () => {
  const a = ask(ledger([{ provider: 'claude', outcome: 'done' }]), { ladder: ['claude', 'agy'] });
  assert.equal(a.action, 'decision');
  assert.match(a.questionMd, /agy/);
});

test('the weekly mission is Camp-handled: kind engine-ledger, no body for the Boss', () => {
  assert.equal(ENGINE_LEDGER_REVIEW_MISSION.kind, 'engine-ledger');
  assert.equal(ENGINE_LEDGER_REVIEW_MISSION.intervalMs, 7 * DAY);
  assert.ok(!ENGINE_LEDGER_REVIEW_MISSION.body, 'no Boss prompt body');
});

test('Boss protocol no longer carries the engine list or an engines field', () => {
  const { protocolBossMarkdown } = loadTs('src/main/hive.ts');
  const md = protocolBossMarkdown();
  assert.doesNotMatch(md, /"engines"/);
  assert.doesNotMatch(md, /agy-claude/);
  assert.match(md, /"kind"/);
  assert.match(md, /"difficulty"/);
});
