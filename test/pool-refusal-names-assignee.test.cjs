'use strict';

/**
 * Card camp-pool-refusal-names-assignee:
 * 12-08 20:2x CST: card 2391 (original steps included an in-game video) was re-queued to the pool
 * ("re-queued to pool: tepig-mxeuvkm8 not free"); the Boss's patch adding a video step was refused with
 * "Pool cards require generic code or research across all steps." and the Boss had to find the fix.
 *   1. The refusal names who can take the card (previous assignee first) and offers a corrected patch.
 *   2. The not-free re-queue leaves a card with a non-generic step (video, visual-judgment...) on its assignee.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { normalizePoolEdit } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-08T20:20:00Z';
const VIDEO_STEPS = [{ title: 'tests', kind: 'code' }, { title: 'fix', kind: 'code' }, { title: 'in-game video', kind: 'video' }];

const queued = (extra = {}) => ({
  id: 'c-2391', title: 'WWR frozen slide', status: 'todo', assignment: 'pool', assignee: '', project: 'WWR', kind: 'code',
  priority: 'high', dependsOn: [], createdAt: NOW,
  notes: 're-queued to pool: tepig-mxeuvkm8 not free', ...extra
});
const KNOWN = new Set(['god-1', 'alpha-w', 'tepig-mxeuvkm8', 'zeta-w']);

test('1: the refusal lists the previous assignee first, then the other workers, and gives a corrected patch', () => {
  const reason = normalizePoolEdit(queued(), { steps: VIDEO_STEPS }, KNOWN, undefined, 'god-1', true);
  assert.match(reason, /Pool cards require generic code, research or neural-net across all steps/);
  assert.match(reason, /video/, 'names the step kind that is not pool work');
  const at = (id) => reason.indexOf(id);
  assert.ok(at('tepig-mxeuvkm8') > 0, 'previous assignee named');
  assert.ok(at('tepig-mxeuvkm8') < at('alpha-w') && at('alpha-w') < at('zeta-w'), 'previous assignee first, then the rest in order');
  assert.ok(!reason.includes('god-1'), 'the Boss is not offered as a worker');
  assert.match(reason, /\{[^}]*"assignment":"manual"[^}]*"assignee":"tepig-mxeuvkm8"[^}]*\}|\{[^}]*"assignee":"tepig-mxeuvkm8"[^}]*"assignment":"manual"[^}]*\}/, 'corrected patch with the assignee filled in');
});

test('1b: with no previous assignee on record the list is just the known workers', () => {
  const reason = normalizePoolEdit(queued({ notes: '' }), { steps: VIDEO_STEPS }, KNOWN, undefined, 'god-1', true);
  assert.match(reason, /alpha-w/);
  assert.match(reason, /"assignee":"alpha-w"/);
});

test('1c: a refusal for a non-step reason (no project) is unchanged', () => {
  const reason = normalizePoolEdit(queued({ project: '' }), {}, KNOWN, undefined, 'god-1', true);
  assert.equal(reason, 'A pool card needs a project.');
});

test('1d: a card needing unity is offered only workers configured for unity (unmodelled assignees stay)', () => {
  const needs = { 'alpha-w': ['unity'], 'zeta-w': ['network'] };
  const lookup = (id) => (id === 'tepig-mxeuvkm8' ? undefined : needs[id] ?? []);
  const reason = normalizePoolEdit(queued({ needs: ['unity'] }), { steps: VIDEO_STEPS }, KNOWN, undefined, 'god-1', true, false, lookup);
  assert.ok(reason.includes('alpha-w'), 'unity worker named');
  assert.ok(reason.includes('tepig-mxeuvkm8'), 'previous assignee outside the pool config stays');
  assert.ok(!reason.includes('zeta-w'), 'worker without unity dropped');
});

test('1e: when no worker has the card needs the refusal says so instead of dropping the list', () => {
  const reason = normalizePoolEdit(queued({ needs: ['unity'], notes: '' }), { steps: VIDEO_STEPS }, KNOWN, undefined, 'god-1', true, false, () => []);
  assert.match(reason, /Pool cards require generic code, research or neural-net across all steps/);
  assert.match(reason, /No worker is eligible/);
  assert.match(reason, /unity/);
  assert.ok(!reason.includes('Corrected patch'), 'no patch offered');
});

async function setupFloor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-names-assignee-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => ['w1']);
  hive.setPoolWorkerUnavailableSource(() => false);
  hive.setFreshStartHook(() => {});
  hive.writeTasks(tasks);
  return { hive, card: (id) => hive.tasks().tasks.find((x) => x.id === id) };
}

const FIT = { projects: ['WWR'], kinds: ['code', 'video'] };

const owned = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'WWR', kind: 'code',
  assignment: 'pool', assignee: 'w1', claimId: 'claim-' + id, claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW, ...extra
});
const otherDoing = () => owned('other', { status: 'doing', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined });

test('2: the not-free re-queue keeps a card with a video or visual-judgment step on its assignee; a code card still goes back', async (t) => {
  const { hive, card } = await setupFloor(t, [
    owned('c-video', { steps: VIDEO_STEPS }),
    owned('c-visual', { steps: [{ title: 'look', kind: 'visual-judgment' }] }),
    owned('c-plain'),
    otherDoing()
  ]);
  const released = hive.reclaimUnavailablePoolCards();
  assert.deepEqual(released, ['c-plain'], 'only the generic card is released');
  for (const id of ['c-video', 'c-visual']) {
    assert.equal(card(id).assignee, 'w1', id + ' stays on its assignee');
    assert.equal(card(id).claimId, 'claim-' + id, id + ' keeps its claim');
  }
});

test('3: a sent-back role card whose assignee is unavailable goes to a free fallback worker, not the pool', async (t) => {
  const { hive, card } = await setupFloor(t, [
    owned('c-sent', { steps: VIDEO_STEPS, sendBacks: 1, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined }),
    owned('c-sent-code', { sendBacks: 1 })
  ]);
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: hive.root(), role: 'Developer' });
  hive.setPoolWorkerConfigSource(() => FIT);
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  const released = hive.reclaimUnavailablePoolCards();
  assert.deepEqual(released, ['c-sent-code'], 'the plain card still returns to the pool');
  assert.equal(card('c-sent').assignee, 'w2', 'the role card moves to the free worker');
  assert.equal(card('c-sent').assignment, 'pool');
  assert.match(card('c-sent').notes, /w1 unavailable/);
});

test('3c: a switched-off fallback worker is skipped; the role card waits', async (t) => {
  const { hive, card } = await setupFloor(t, [owned('c-sent', { steps: VIDEO_STEPS, sendBacks: 1 })]);
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: hive.root(), role: 'Developer' });
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  hive.setPoolWorkerConfigSource(() => FIT);
  hive.setAgentOff((id) => id === 'w2');
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  assert.equal(card('c-sent').assignee, 'w1');
});

test('3b: with no free fallback the role card keeps waiting on its assignee', async (t) => {
  const { hive, card } = await setupFloor(t, [owned('c-sent', { steps: VIDEO_STEPS, sendBacks: 1 })]);
  hive.setPoolWorkerUnavailableSource(() => true);
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  assert.equal(card('c-sent').assignee, 'w1');
});

test('3d: fallback waits for a worker with every required capability before assigning and starting', async (t) => {
  const { hive, card } = await setupFloor(t, [
    owned('c-video', { steps: VIDEO_STEPS, needs: ['unity', 'network'] })
  ]);
  for (const id of ['w2', 'w3', 'w4']) {
    await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: hive.root(), role: 'Developer' });
  }
  const needs = { w2: ['unity'], w4: ['network'] };
  const starts = [];
  hive.setPoolWorkerConfigSource((id) => (needs[id] ? { ...FIT, needs: needs[id] } : undefined));
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  hive.setLiveAgentSource(() => ['w2', 'w3', 'w4']);
  hive.setFreshStartHook((agentId, cardId) => starts.push([agentId, cardId]));

  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  assert.equal(card('c-video').assignee, 'w1');
  assert.deepEqual(starts, []);

  needs.w4.push('unity');
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  assert.equal(card('c-video').assignee, 'w4');
  assert.deepEqual(starts, [['w4', 'c-video']]);
  await hive.flushWrites();
  const log = logText(hive).trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.filter((row) => row.kind === 'pool-reassign').map(({ id, from, to }) => ({ id, from, to })), [
    { id: 'c-video', from: 'w1', to: 'w4' }
  ]);
});

for (const [name, cfg] of [['wrong project', { projects: ['GravityTactics'], kinds: ['code', 'video'] }], ['kinds miss video', { projects: ['WWR'], kinds: ['code'] }], ['no config entry', undefined]]) {
  test('3e: fallback skips a worker with ' + name + ' and takes a fitting one', async (t) => {
    const { hive, card } = await setupFloor(t, [owned('c-video', { steps: VIDEO_STEPS })]);
    for (const id of ['w2', 'w3']) await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: hive.root(), role: 'Developer' });
    const starts = [];
    hive.setPoolWorkerConfigSource((id) => (id === 'w2' ? cfg : undefined));
    hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
    hive.setLiveAgentSource(() => ['w2', 'w3']);
    hive.setFreshStartHook((a, c) => starts.push([a, c]));
    assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
    assert.equal(card('c-video').assignee, 'w1', 'no fitting worker: stays');
    assert.deepEqual(starts, []);
    hive.setPoolWorkerConfigSource((id) => (id === 'w3' || (id === 'w2' && cfg) ? (id === 'w3' ? FIT : cfg) : undefined));
    hive.reclaimUnavailablePoolCards();
    assert.equal(card('c-video').assignee, 'w3');
    assert.deepEqual(starts, [['w3', 'c-video']]);
  });
}

test('3f: heldAnswer and dependency-blocked role cards stay on their unavailable assignee', async (t) => {
  const { hive, card } = await setupFloor(t, [
    owned('c-held', { steps: VIDEO_STEPS, heldAnswer: 'waiting' }),
    owned('c-dep', { steps: VIDEO_STEPS, dependsOn: ['c-open'] }),
    { id: 'c-open', title: 'open', status: 'todo', dependsOn: [], priority: 'low', createdAt: NOW, project: 'WWR', kind: 'code', assignment: 'manual', assignee: 'w9' }
  ]);
  await hive.ensureAgent({ id: 'w2', name: 'w2', provider: 'claude', cwd: hive.root(), role: 'Developer' });
  hive.setPoolWorkerConfigSource(() => FIT);
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  hive.setLiveAgentSource(() => ['w2']);
  hive.reclaimUnavailablePoolCards();
  assert.equal(card('c-held').assignee, 'w1');
  assert.equal(card('c-dep').assignee, 'w1');
});

test('3g: a doing role card whose owner is switched off or unavailable stays on its owner, unfenced; a generic doing card is re-queued', async (t) => {
  for (const mode of ['off', 'unavailable']) {
    const { hive, card } = await setupFloor(t, [
      owned('c-video', { steps: VIDEO_STEPS, status: 'doing' }),
      owned('c-plain', { status: 'doing' })
    ]);
    if (mode === 'off') hive.setAgentOff((id) => id === 'w1');
    else hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
    const fenced = [];
    hive.setPoolOwnerFence({ paused: () => false, fence: (id) => fenced.push(id) });
    hive.setLiveAgentSource(() => ['w1']);
    const released = hive.reclaimUnavailablePoolCards();
    assert.deepEqual(released, ['c-plain'], mode + ': only the generic card is released');
    assert.deepEqual(fenced, ['w1'], mode + ': only the released generic card fences the owner');
    assert.equal(card('c-video').assignee, 'w1');
    assert.equal(card('c-video').status, 'doing');
    assert.equal(card('c-video').claimId, 'claim-c-video');
  }
});
