'use strict';
/** Agent SDK workers in the renderer: a headless badge, a working indicator while a wake streams, a return to the
 *  dormant look when it clears, and a headless notice in the detail pane (no terminal exists). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { sdkAgentView, sdkStateSnapshot } = loadTs('src/shared/sdkAgentView.ts');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const wake = { running: true, lastStreamAt: 1, queuedMessageIds: [], stalled: false };

test('an enrolled agent with a running wake shows the SDK badge and the working indicator', () => {
  const v = sdkAgentView('a1', { enrolled: ['a1'], wakes: { a1: wake } });
  assert.deepEqual(v, { isSdk: true, status: 'working', stalled: false, queued: 0 });
});

test('a stalled wake is flagged, and queued mail is counted', () => {
  const v = sdkAgentView('a1', { enrolled: ['a1'], wakes: { a1: { ...wake, stalled: true, queuedMessageIds: ['m1', 'm2'] } } });
  assert.equal(v.stalled, true);
  assert.equal(v.queued, 2);
});

test('when the wake clears the agent returns to the dormant look but keeps the SDK badge', () => {
  const v = sdkAgentView('a1', { enrolled: ['a1'], wakes: {} });
  assert.deepEqual(v, { isSdk: true, status: 'dormant', stalled: false, queued: 0 });
  assert.equal(sdkAgentView('a1', { enrolled: ['a1'], wakes: { a1: { ...wake, running: false } } }).status, 'dormant');
});

test('agents that are not enrolled are never badged, even with a stray wake row; no snapshot is safe', () => {
  assert.equal(sdkAgentView('b', { enrolled: ['a1'], wakes: { b: wake } }).isSdk, false);
  assert.equal(sdkAgentView('b', { enrolled: ['a1'], wakes: { b: wake } }).status, 'dormant');
  assert.deepEqual(sdkAgentView('a1', null), { isSdk: false, status: 'dormant', stalled: false, queued: 0 });
});

test('the main-side snapshot lists enrolled ids and only running wakes', () => {
  const s = sdkStateSnapshot(['a1', 'a2'], { isRunning: (id) => id === 'a1', lastStreamAt: () => 5, queuedMessageIds: () => ['m'] }, 5 + 1000);
  assert.deepEqual(s.enrolled, ['a1', 'a2']);
  assert.deepEqual(Object.keys(s.wakes), ['a1']);
  assert.equal(s.wakes.a1.running, true);
  assert.deepEqual(s.wakes.a1.queuedMessageIds, ['m']);
});

test('renderer wiring: strip card and detail pane use the view; main exposes the snapshot; i18n has the strings', () => {
  assert.match(read('src/renderer/src/components/AgentStrip.tsx'), /sdkAgentView/);
  assert.match(read('src/renderer/src/components/AgentDetailPanel.tsx'), /sdkAgentView/);
  assert.match(indexSource(), /ipcMain\.handle\('agent-sdk:state'/);
  assert.match(read('src/preload/index.ts'), /agent-sdk:state/);
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'));
  for (const k of ['badge', 'working', 'idle', 'headlessTitle', 'headlessDesc', 'stalled']) assert.ok(typeof en.sdkAgent?.[k] === 'string', k);
});

test('the detail pane for an SDK agent does not offer a PTY start button', () => {
  const src = read('src/renderer/src/components/AgentDetailPanel.tsx');
  assert.match(src, /!sdk\.isSdk && <PixelButton[\s\S]{0,200}restoreTeam\(agent\.id\)/);
});
