'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { TelemetryCollector } = loadTs('src/main/telemetry.ts');

function metric(sessionId, value) {
  return {
    resourceMetrics: [{
      resource: { attributes: [{ key: 'agent.id', value: { stringValue: 'bulbasaur' } }] },
      scopeMetrics: [{ metrics: [{
        name: 'claude_code.token.usage',
        sum: { dataPoints: [{
          attributes: [
            { key: 'session.id', value: { stringValue: sessionId } },
            { key: 'type', value: { stringValue: 'output' } }
          ],
          asInt: value
        }] }
      }] }]
    }]
  };
}

test('live usage keeps the registry session id when a stale overlapping session exports later', () => {
  let currentSessionId = 'current-session';
  const telemetry = new TelemetryCollector({ resolveSessionId: () => currentSessionId });

  telemetry.ingestMetrics(metric('current-session', 10));
  telemetry.ingestMetrics(metric('stale-session', 20));

  const sample = telemetry.getAgentUsage('bulbasaur');
  assert.equal(sample.sessionId, currentSessionId);
  assert.equal(sample.output, 30, 'usage still aggregates both sessions');
});

test('live usage keeps the newest live session when the registry session id is undefined', () => {
  const telemetry = new TelemetryCollector({ resolveSessionId: () => undefined });

  telemetry.ingestMetrics(metric('older-session', 10));
  telemetry.ingestMetrics(metric('newest-live-session', 20));

  const sample = telemetry.getAgentUsage('bulbasaur');
  assert.equal(sample.sessionId, 'newest-live-session');
  assert.ok(sample.sessionId, 'live session id remains truthy for the cost-ledger gate');
});

test('live usage keeps the newest live session when the registry points to a non-live session', () => {
  const telemetry = new TelemetryCollector({ resolveSessionId: () => 'registered-but-not-live' });

  telemetry.ingestMetrics(metric('newest-live-session', 20));

  const sample = telemetry.getAgentUsage('bulbasaur');
  assert.equal(sample.sessionId, 'newest-live-session');
  assert.ok(sample.sessionId, 'live session id remains truthy for the cost-ledger gate');
});
