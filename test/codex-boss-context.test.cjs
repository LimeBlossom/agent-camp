'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { codexContextFromTail, codexContextState } = loadTs('src/main/codexUsage.ts');
const { readContextTokens } = loadTs('src/main/transcript.ts');
const { passesContextPressure } = loadTs('src/shared/contextPressure.ts');

// Sanitized replay of the input reading and usable window in Grookey's Dec 1 report.
// IDs, cwd and other usage counters are synthetic.
const fixturePath = path.join(__dirname, 'fixtures/codex-boss-context.jsonl');
const fixture = fs.readFileSync(fixturePath, 'utf8');
const [session, started, usage] = fixture.trimEnd().split('\n');
const sampleAt = Date.parse('2026-12-01T15:20:55.615Z');
const nextAt = '2026-12-01T15:25:00.000Z';
const compacted = JSON.stringify({ timestamp: nextAt, type: 'compacted', payload: { replacement_history: [] } });
const rule = {
  enabled: true, everyMs: 3_600_000, minContextPct: 60, minContextPctLargeWindow: 25,
  bossMinContextTokens: 120_000, message: '',
};

function aboveBossBudget(reading) {
  return passesContextPressure({ isGod: true, contextTokens: reading?.tokens, contextLimit: reading?.limit }, rule);
}

function laterUsage(input, cached, limit = 475_000) {
  const row = JSON.parse(usage);
  row.timestamp = nextAt;
  row.payload.info.model_context_window = limit;
  row.payload.info.last_token_usage = {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: 0,
    total_tokens: input,
  };
  return JSON.stringify(row);
}

test('the former Claude reader reproduces the 120k Codex miss', () => {
  // The IPC returned zero for a learned rollout path when its Claude reader found no usage.
  const legacy = { tokens: readContextTokens(fixturePath) ?? 0 };
  assert.equal(legacy.tokens, 0);
  assert.equal(aboveBossBudget(legacy), false);
});

test('the actual 169,320 / 475,000 Codex reading passes the exact Boss gate', () => {
  const reading = codexContextFromTail(fixture);
  assert.deepEqual(reading, { tokens: 169_320, limit: 475_000, atMs: sampleAt });
  assert.equal(aboveBossBudget(reading), true);
});

test('Codex cached input is counted once, with no output or cumulative usage in the gauge', () => {
  for (const [input, cached, eligible] of [[119_999, 119_900, false], [120_000, 119_900, true]]) {
    const reading = codexContextFromTail(fixture + laterUsage(input, cached, 360_000));
    assert.deepEqual(reading, { tokens: input, limit: 360_000, atMs: Date.parse(nextAt) });
    assert.equal(aboveBossBudget(reading), eligible);
  }
});

test('a fresh session has no reading until a valid model sample arrives', () => {
  for (const tail of ['', session, [session, started].join('\n'), 'partial jsonl row']) {
    const reading = codexContextFromTail(tail);
    assert.equal(reading, null);
    assert.equal(aboveBossBudget(reading), false);
  }
});

test('a resumed thread can display its latest reading but old samples cannot authorize compaction', () => {
  const resumedAt = sampleAt + 1;
  assert.equal(codexContextFromTail(fixture)?.atMs, sampleAt);
  assert.equal(codexContextFromTail(fixture, resumedAt), null);
  assert.equal(codexContextFromTail(fixture + laterUsage(130_000, 125_000), resumedAt)?.tokens, 130_000);
});

test('compaction invalidates the old reading until a fresh post-compact request', () => {
  assert.equal(codexContextFromTail(fixture + compacted), null);
  const reset = laterUsage(0, 0);
  assert.equal(codexContextFromTail(fixture + compacted + '\n' + reset), null);
  const after = laterUsage(29_247, 7_040).replace(nextAt, '2026-12-01T15:26:00.000Z');
  const reading = codexContextFromTail([fixture.trimEnd(), compacted, reset, after].join('\n'));
  assert.equal(reading?.tokens, 29_247);
  assert.equal(aboveBossBudget(reading), false);
});

test('rate-limit-only events cannot refresh sample age, and an unknown window cannot clear the gate', () => {
  const quotaOnly = JSON.stringify({
    timestamp: nextAt, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {} },
  });
  assert.equal(codexContextFromTail(fixture + quotaOnly)?.atMs, sampleAt);
  assert.equal(codexContextFromTail(fixture + quotaOnly, sampleAt + 1), null);
  assert.equal(codexContextFromTail([session, laterUsage(169_320, 168_000, null)].join('\n')), null);
});

test('only the matching completed turn authorizes its reading', () => {
  const endedAt = Date.parse('2026-12-01T15:20:55.932Z');
  assert.equal(codexContextState(fixture).completedAt, endedAt);
  assert.equal(codexContextState(fixture + fixture.trimEnd().split('\n').at(-1).replace('2026-12-01T15:20:55.932Z', nextAt)).completedAt, endedAt);
  assert.equal(codexContextState([session, started, usage].join('\n')).completedAt, null);
  assert.equal(codexContextState(fixture.replace('"task_complete","turn_id":"fixture-turn"', '"task_complete","turn_id":"other-turn"')).completedAt, null);
  for (const type of ['task_started', 'user_message', 'turn_aborted', 'context_compacted']) {
    const event = JSON.stringify({ timestamp: nextAt, type: 'event_msg', payload: { type, turn_id: 'next-turn' } });
    assert.equal(codexContextState(fixture + event).completedAt, null, type);
  }
});

test('a clipped first turn can use its own sample, and intervening boundaries rule out inference', () => {
  const complete = fixture.trimEnd().split('\n').at(-1);
  const endedAt = Date.parse(JSON.parse(complete).timestamp);
  const suffix = ['truncated row fragment', usage, complete].join('\n');
  const event = (type, timestamp = nextAt) => JSON.stringify({
    timestamp, type: 'event_msg', payload: { type, turn_id: 'next-turn' },
  });
  assert.equal(codexContextState(suffix, true).completedAt, endedAt);
  assert.equal(codexContextState(suffix).completedAt, null);
  assert.equal(codexContextState([session, suffix].join('\n'), true).completedAt, null);
  assert.equal(codexContextState([complete, usage, event('task_complete')].join('\n'), true).completedAt, null);
  assert.equal(codexContextState([usage, event('turn_aborted'), complete].join('\n'), true).completedAt, null);
  assert.equal(codexContextState([usage, event('user_message'), complete].join('\n'), true).completedAt, null);
  assert.equal(codexContextState([compacted, usage, complete].join('\n'), true).completedAt, null);
  assert.equal(codexContextState([complete, usage].join('\n'), true).completedAt, null);
  assert.equal(codexContextState([usage, event('task_started', JSON.parse(usage).timestamp),
    event('task_complete')].join('\n'), true).completedAt, null);
});

test('a later turn that did not reach the model cannot reuse the previous high reading', () => {
  const event = (type) => JSON.stringify({ timestamp: nextAt, type: 'event_msg', payload: { type, turn_id: 'next-turn' } });
  const later = codexContextState(fixture + [event('task_started'), event('task_complete')].join('\n'));
  assert.equal(later.reading.tokens, 169_320, 'dashboard can still display the latest accounting');
  assert.equal(later.completedAt, null, 'the earlier model sample does not authorize a new command');
});

test('Claude keeps its own input, output and separate cache accounting', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-claude-context-'));
  t.after(() => rmTree(dir));
  const transcript = path.join(dir, 'session.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'assistant',
    message: { usage: {
      input_tokens: 300,
      output_tokens: 200,
      cache_creation_input_tokens: 500,
      cache_read_input_tokens: 119_000,
    } },
  }) + '\n');
  const tokens = readContextTokens(transcript);
  assert.equal(tokens, 120_000);
  assert.equal(aboveBossBudget({ tokens }), true);
});
