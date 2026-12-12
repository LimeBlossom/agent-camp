'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { resolveLiveLimitStep } = loadTs('src/main/limitWaitTable.ts');

const base = (overrides = {}) => ({
  decisionKind: 'ok',
  current: 'antigravity',
  existingWait: undefined,
  closingTimeActive: false,
  refused: false,
  hasWork: true,
  quiet: true,
  ...overrides
});

test('local engine never holds on wait and clears any existing wait', () => {
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'wait', current: 'local' })),
    { action: 'continue', clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'wait', current: 'local', existingWait: { engine: 'local' } })),
    { action: 'continue', clearWait: true }
  );
});

test('local engine switches back to premium when decision is switch, quiet, and hasWork', () => {
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'switch', current: 'local', quiet: true, hasWork: true })),
    { action: 'switch', clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'switch', current: 'local', quiet: true, hasWork: false, refused: true })),
    { action: 'switch', clearWait: false }
  );
});

test('local engine never holds on switch when idle or unquiet', () => {
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'switch', current: 'local', hasWork: false, refused: false })),
    { action: 'continue', clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'switch', current: 'local', quiet: false, existingWait: { engine: 'local' } })),
    { action: 'continue', clearWait: true }
  );
});

test('ok clears stale wait when w.engine mismatches current or is local', () => {
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'ok', current: 'antigravity', existingWait: { engine: 'claude' } })),
    { action: 'continue', clearWait: true }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'ok', current: 'local', existingWait: { engine: 'local' } })),
    { action: 'continue', clearWait: true }
  );
});

test('ok preserves HARD_MODEL_WAIT (w.engine === undefined), unknown current, and closingTime', () => {
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'ok', current: 'antigravity', existingWait: { engine: undefined } })),
    { action: 'continue', clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'ok', current: undefined, existingWait: { engine: 'claude' } })),
    { action: 'continue', clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'ok', current: 'antigravity', existingWait: { engine: 'claude' }, closingTimeActive: true })),
    { action: 'continue', clearWait: false }
  );
});

test('non-local engine still holds on wait and on idle/unquiet switch', () => {
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'wait', current: 'claude' })),
    { action: 'hold', hard: true, clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'switch', current: 'claude', hasWork: false, refused: false })),
    { action: 'hold', hard: false, clearWait: false }
  );
  assert.deepEqual(
    resolveLiveLimitStep(base({ decisionKind: 'switch', current: 'claude', quiet: false })),
    { action: 'hold', hard: false, clearWait: false }
  );
});
