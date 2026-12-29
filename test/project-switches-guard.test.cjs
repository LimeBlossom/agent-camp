'use strict';

// Every path that starts or resumes work on a card asks the project switch (shared/projectSwitches.ts).
// A new call to one of these fails here until it goes through the helper or is listed with its reason.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'src', 'main');
const lines = fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.ts'))
  .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*|import |export (async )?function )/.test(l))
    .map((l) => ({ file: f, line: l.trim() })));
const calls = (pattern) => lines.filter((l) => pattern.test(l.line));

/** Unfiltered readers of an agent's open cards, per file: what they read them for starts nothing. */
const OPEN_CARDS_READERS = {
  'hivePool.ts': 0,
  'hiveContext.ts': 1, // which branch a live agent holds
  'mainEngine.ts': 1, // stall work; held ids come off through campHeldCardIds
  'mainNudges.ts': 1, // stuck-hold key; sendTodoNudge drops held cards first
  'mainPool.ts': 5, // restart-pending and patch gate checks, and the all-held wake refusal
  'mainSpawn.ts': 1, // holds a spawn under a pending restart
  'poolAssignment.ts': 1 // workerHasBusyCards, which takes the switch
};

test('open cards are offered through offerCards, or the reader is listed', () => {
  const bare = {};
  for (const { file, line } of calls(/(?<![\w.])openCards\(/)) {
    if (!line.includes('offerCards(')) bare[file] = (bare[file] ?? 0) + 1;
  }
  for (const [file, n] of Object.entries(bare)) assert.ok(n <= (OPEN_CARDS_READERS[file] ?? 0), `${file} has ${n} openCards reads outside offerCards`);
});

test('a fresh session starts only through startFresh, which asks the switch', () => {
  assert.deepEqual([...new Set(calls(/freshStartHook\?\.\(|freshStartHook\(/).map((l) => l.file))], ['hiveRework.ts']);
  const src = fs.readFileSync(path.join(dir, 'hiveRework.ts'), 'utf8');
  assert.match(src, /heldOffId\(cardId\)\) return;\n\s*try \{ this\.freshStartHook/);
});

test('each other start path asks the switch', () => {
  const asks = {
    'hivePool.ts': /heldOff\(/, 'poolAssignment.ts': /switchedOff/, 'mainPool.ts': /switchedOff: \(card\) => hive\.heldOff\(card\)/,
    'mainBrokers.ts': /heldOff: \(cardId\) => hive\.heldOffId/, 'mainEngine.ts': /heldOff: \(cardId\) => hive\.heldOffId/,
    'mainServices.ts': /heldOff: \(cardId\) => hive\.heldOffId/, 'mainSpawnRequests.ts': /hive\.heldOffId/,
    'hiveMerge.ts': /this\.heldOff\(task\)/, 'hiveAutoMerge.ts': /this\.heldOff\(card\)/, 'hiveRouting.ts': /this\.heldOffId\(offCard\)/,
    'hiveTaskMessages.ts': /!this\.heldOff\(c\)/, 'quotaWatch.ts': /heldOffId/, 'hooks.ts': /heldOffId/, 'mainLimits.ts': /heldOffCards/
  };
  for (const [file, pattern] of Object.entries(asks)) assert.match(fs.readFileSync(path.join(dir, file), 'utf8'), pattern, file);
});

test('no agent tool can change the switches', () => {
  for (const f of fs.readdirSync(dir).filter((n) => /Tools\.ts$|mcp/i.test(n))) {
    if (!f.endsWith('.ts')) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /writeProjectSwitches|setProjectSwitch/, f);
  }
});
