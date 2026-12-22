'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { appendClaudeQuotaSnapshot, readClaudeQuotaHistory } = loadTs('src/main/claudeQuotaHistory.ts');
const { buildClaudeQuotaReport } = loadTs('src/main/claudeQuotaReport.ts');
const { confirmedClaudeInference } = loadTs('src/main/claudeInferenceEvidence.ts');

test('normal live usage samples confirm only the first successful Claude inference evidence', () => {
  const base = { agentId: 'worker', sessionId: 'session-live', ts: 123, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, model: 'claude-fable-5-2' };
  assert.equal(confirmedClaudeInference(base), null, 'a pick/startup with no observed tokens is not inference');
  assert.equal(confirmedClaudeInference({ ...base, sessionId: null, output: 4 }), null, 'unjoined usage stays unconfirmed');
  assert.deepEqual(confirmedClaudeInference({ ...base, output: 4 }), {
    ts: 123, kind: 'inference-confirmed', agentId: 'worker', sessionId: 'session-live',
    model: 'claude-fable-5-2', evidence: 'live-usage-sample', funding: 'unknown'
  });
  assert.equal(confirmedClaudeInference({ ...base, output: 4, model: 'gpt-6-luna' }), null);
});

test('quota history persists three meters, observed response status, and reset metadata across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-history-'));
  const file = path.join(dir, 'history.jsonl');
  appendClaudeQuotaSnapshot(file, {
    observedAt: '2026-11-20T10:00:00.000Z', source: 'limits.json', response: 'ok',
    meters: {
      fiveHour: { percent: 18, resetsAt: '2026-11-20T14:00:00.000Z' },
      sevenDay: { percent: 64, resetsAt: '2026-11-24T12:00:00.000Z' },
      sevenDayFable: { percent: 9, resetsAt: '2026-11-24T12:00:00.000Z' }
    }
  });
  appendClaudeQuotaSnapshot(file, {
    observedAt: '2026-11-20T10:05:00.000Z', source: 'refresh', response: 'limit',
    limit: { model: 'claude-fable-5-2', status: 429, resetAt: '2026-11-24T12:00:00.000Z' }, meters: null
  });

  // A fresh module load models an app restart; prior readings and the failed
  // response remain distinct records, with no fabricated meter values.
  const reloaded = loadTs('src/main/claudeQuotaHistory.ts');
  const history = reloaded.readClaudeQuotaHistory(file, { from: '2026-11-19', to: '2026-11-26' });
  assert.equal(history.length, 2);
  assert.equal(history[0].meters.sevenDayFable.percent, 9);
  assert.equal(history[0].meters.sevenDay.resetsAt, '2026-11-24T12:00:00.000Z');
  assert.equal(history[1].response, 'limit');
  assert.equal(history[1].meters, null);
  assert.equal(history[1].limit.status, 429);
});

test('history retention bounds storage without losing multiple weekly cycles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-retention-'));
  const file = path.join(dir, 'history.jsonl');
  const now = Date.parse('2026-11-30T00:00:00.000Z');
  for (let week = 0; week < 20; week++) {
    appendClaudeQuotaSnapshot(file, {
      observedAt: new Date(now - week * 7 * 86_400_000).toISOString(),
      source: 'limits.json', response: 'ok', meters: null
    }, { now, retentionDays: 90 });
  }
  const history = readClaudeQuotaHistory(file, { now, retentionDays: 90 });
  assert.ok(history.length >= 12, 'retain at least twelve weekly observations');
  assert.ok(history.length <= 14, 'discard observations outside the configured bound');
  assert.ok(history.every((row) => Date.parse(row.observedAt) >= now - 90 * 86_400_000));
});

test('report attributes only confirmed inference, deduplicates cumulative session usage, and shows ungenerated picks', () => {
  const report = buildClaudeQuotaReport({
    from: '2026-11-20', to: '2026-11-21', timezone: 'America/Chicago',
    quotaHistory: [
      { observedAt: '2026-11-20T10:00:00.000Z', response: 'ok', meters: { fiveHour: { percent: 18 }, sevenDay: { percent: 64 }, sevenDayFable: { percent: 9 } } },
      { observedAt: '2026-11-20T11:00:00.000Z', response: 'ok', meters: { fiveHour: { percent: 33 }, sevenDay: { percent: 67 }, sevenDayFable: { percent: 11 } } }
    ],
    events: [
      { ts: '2026-11-20T10:01:00.000Z', kind: 'model-pick', agentId: 'grookey', card: 'card-fable', chosen: 'claude/claude-fable-5-2', tier: 'top', assignmentReason: 'escalation', sessionId: 'session-a' },
      { ts: '2026-11-20T10:02:00.000Z', kind: 'inference-start', agentId: 'grookey', card: 'card-fable', sessionId: 'session-a', model: 'claude-fable-5-2' },
      { ts: '2026-11-20T10:03:00.000Z', kind: 'inference-confirmed', agentId: 'grookey', sessionId: 'session-a', model: 'claude-fable-5-2', evidence: 'live-usage-sample', funding: 'unknown' },
      { ts: '2026-11-20T10:05:00.000Z', kind: 'model-pick', agentId: 'snivy', card: 'card-pick-only', chosen: 'claude/claude-fable-5-2', tier: 'top', assignmentReason: 'manual-pick', sessionId: 'session-b' },
      { ts: '2026-11-20T10:06:00.000Z', kind: 'model-pick', agentId: 'bulbasaur', card: 'card-opus', chosen: 'claude/claude-opus-5-5', tier: 'strong', assignmentReason: 'fallback', sessionId: 'session-c' },
      { ts: '2026-11-20T10:07:00.000Z', kind: 'inference-confirmed', agentId: 'bulbasaur', card: 'card-opus', sessionId: 'session-c', model: 'claude-opus-5-5', funding: 'api' },
      { ts: '2026-11-20T10:08:00.000Z', kind: 'inference-confirmed', agentId: 'unknown', sessionId: 'session-d', model: 'claude-sonnet-5-6', funding: 'unknown' }
    ],
    usage: [
      { ts: '2026-11-20T10:04:00.000Z', agent_id: 'grookey', session_id: 'session-a', model: 'claude-fable-5-2', input: 100, output: 20, usd: 0 },
      { ts: '2026-11-20T10:09:00.000Z', agent_id: 'grookey', session_id: 'session-a', model: 'claude-fable-5-2', input: 100, output: 35, usd: 0 },
      { ts: '2026-11-20T10:10:00.000Z', agent_id: 'bulbasaur', session_id: 'session-c', model: 'claude-opus-5-5', input: 50, output: 10, usd: 0 }
    ]
  });
  assert.deepEqual(report.quotaHistory.map((row) => row.meters.sevenDayFable.percent), [9, 11]);
  assert.equal(report.cards.find((row) => row.card === 'card-fable').activity[0].model, 'claude-fable-5-2');
  assert.equal(report.cards.find((row) => row.card === 'card-fable').activity[0].output, 35, 'latest cumulative sample wins');
  assert.equal(report.cards.find((row) => row.card === 'card-fable').activity[0].funding, 'unknown');
  assert.equal(report.cards.find((row) => row.card === 'card-fable').activity[0].assignmentReason, 'escalation');
  assert.equal(report.cards.find((row) => row.card === 'card-pick-only').activity[0].status, 'picked-no-confirmed-inference');
  assert.equal(report.cards.find((row) => row.card === 'card-opus').activity[0].model, 'claude-opus-5-5');
  assert.ok(report.unattributed.some((row) => row.model === 'claude-sonnet-5-6'));
  assert.equal(report.attributionLimit, 'Quota readings are account-wide timing evidence; they cannot assign provider usage to a card or include activity outside Camp.');
});
