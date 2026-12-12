'use strict';

// Live 2026-11-29: every patch_card result carried backloggedAt:null, so a steps-only
// or status-only edit un-parked a card Lime had put in the Backlog.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { handleCampMcpCall } = loadTs('src/main/campTools.ts');

function patchBody(args) {
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-backlog-'));
  const res = handleCampMcpCall('patch_card', { id: 'c1', ...args }, { hiveRoot: outboxDir, agentId: 'a', outboxDir });
  assert.ok(!res.isError, res.content[0].text);
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  return JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8')).body;
}

test('a patch_card call that never names backloggedAt sends no backloggedAt key', () => {
  for (const args of [{ steps: [{ title: 't', kind: 'code' }] }, { status: 'doing' }, { notesAppend: 'x' }]) {
    const body = patchBody(args);
    assert.equal('backloggedAt' in body, false, JSON.stringify(body));
  }
});

test('an explicit null still un-parks and an ISO string still parks', () => {
  assert.equal(patchBody({ backloggedAt: null }).backloggedAt, null);
  assert.equal(patchBody({ backloggedAt: '2026-11-29T16:00:00Z' }).backloggedAt, '2026-11-29T16:00:00Z');
});

test('optional fields the caller left out are absent from the patch body', () => {
  const body = patchBody({ status: 'doing' });
  assert.deepEqual(Object.keys(body).sort(), ['id', 'status']);
});
