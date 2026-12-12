'use strict';

// camp-image-making-engine-guard (Lime 2026-11-28): concept art goes to an image
// generator, so an image-making card or spawn on a Claude engine is refused unless
// kindReason says why.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { createCard, patchCard, dispatchTask } = loadTs('src/main/campTools.ts');
const { imageMakingSpawnError } = loadTs('src/main/engineChoice.ts');

function hive() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imgguard-'));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }]));
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ agents: [
    { id: 'charmander-1', name: 'Charmander', engine: 'claude', model: 'claude-fable-5-2' },
    { id: 'worker-img', name: 'Image Worker', engine: 'codex', model: 'gpt-6.2-astra' },
    { id: 'fennekin-1', name: 'Fennekin', engine: 'agy', model: 'gemini-4-hydrogen-high' }
  ] }));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: {
    'charmander-1': { id: 'charmander-1', name: 'Charmander', provider: 'claude' },
    'reg-only': { id: 'reg-only', name: 'Reggie', provider: 'claude' }
  } }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'concepts', title: 'Junk monster concepts', project: 'WWR', kind: 'image-making', assignee: 'worker-img', status: 'todo' },
    { id: 'plain', title: 'Parser', project: 'WWR', kind: 'code', assignee: 'charmander-1', status: 'todo' }
  ] }));
  return root;
}

const sink = () => { const w = []; return { w, writeFileFn: (p, c) => w.push({ p, c }) }; };
const REFUSAL = /image-making.*Claude.*engines \["codex@50"\]/s;

test('create_card refuses image-making for a Claude assignee and names the image-worker route', () => {
  const hiveRoot = hive();
  const { w, writeFileFn } = sink();
  for (const assignee of ['charmander-1', 'Charmander', 'reg-only']) {
    const r = createCard({ hiveRoot, title: 'Concepts', project: 'WWR', assignee, kind: 'image-making', outboxDir: '/tmp/o', writeFileFn });
    assert.equal(r.ok, false, assignee);
    assert.match(r.error, REFUSAL);
    assert.match(r.error, /agy/);
    assert.match(r.error, /kindReason/);
  }
  assert.equal(w.length, 0);
});

test('create_card accepts image-making for a codex or agy worker, an unknown (yet to spawn) id, and other kinds on Claude', () => {
  const hiveRoot = hive();
  const { writeFileFn } = sink();
  for (const assignee of ['worker-img', 'fennekin-1', 'worker-not-spawned-yet']) {
    assert.equal(createCard({ hiveRoot, title: 'Concepts', project: 'WWR', assignee, kind: 'image-making', outboxDir: '/tmp/o', writeFileFn }).ok, true, assignee);
  }
  for (const kind of ['visual-judgment', 'splat', 'research', undefined]) {
    assert.equal(createCard({ hiveRoot, title: 'Look', project: 'WWR', assignee: 'charmander-1', kind, outboxDir: '/tmp/o', writeFileFn }).ok, true, String(kind));
  }
});

test('create_card kindReason override passes and is forwarded', () => {
  const hiveRoot = hive();
  const { writeFileFn } = sink();
  const r = createCard({ hiveRoot, title: 'Concepts', project: 'WWR', assignee: 'charmander-1', kind: 'image-making', kindReason: 'needs Blender felt renders, not 2D', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(r.ok, true);
  assert.equal(r.createPayload.body.kindReason, 'needs Blender felt renders, not 2D');
});

test('patch_card refuses when the assignee or the kind change lands image-making on Claude', () => {
  const hiveRoot = hive();
  const { w, writeFileFn } = sink();
  const toClaude = patchCard({ hiveRoot, id: 'concepts', assignee: 'charmander-1', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(toClaude.ok, false);
  assert.match(toClaude.error, REFUSAL);
  const kindFlip = patchCard({ hiveRoot, id: 'plain', kind: 'image-making', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(kindFlip.ok, false);
  assert.match(kindFlip.error, REFUSAL);
  const both = patchCard({ hiveRoot, id: 'new-id', kind: 'image-making', assignee: 'Charmander', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(both.ok, false);
  assert.equal(w.length, 0);
});

test('patch_card accepts non-routing patches, codex assignees and the override', () => {
  const hiveRoot = hive();
  const { writeFileFn } = sink();
  assert.equal(patchCard({ hiveRoot, id: 'concepts', notesAppend: 'x', outboxDir: '/tmp/o', writeFileFn }).ok, true);
  assert.equal(patchCard({ hiveRoot, id: 'plain', kind: 'image-making', assignee: 'worker-img', outboxDir: '/tmp/o', writeFileFn }).ok, true);
  assert.equal(patchCard({ hiveRoot, id: 'plain', kind: 'visual-judgment', outboxDir: '/tmp/o', writeFileFn }).ok, true);
  assert.equal(patchCard({ hiveRoot, id: 'concepts', assignee: 'charmander-1', kindReason: 'felt 3D on purpose', outboxDir: '/tmp/o', writeFileFn }).ok, true);
});

test('dispatch refuses image-making to a Claude assignee for a new card and an existing one', () => {
  const hiveRoot = hive();
  const { w, writeFileFn } = sink();
  const fresh = dispatchTask({ hiveRoot, card: { id: 'c9', title: 'Concepts', project: 'WWR', kind: 'image-making' }, assignee: 'charmander-1', contract: 'Make 30', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(fresh.ok, false);
  assert.match(fresh.error, REFUSAL);
  const existing = dispatchTask({ hiveRoot, card: 'concepts', assignee: 'Charmander', contract: 'Make 30', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(existing.ok, false);
  assert.match(existing.error, REFUSAL);
  assert.equal(w.length, 0);
});

test('dispatch accepts a codex worker and the override', () => {
  const hiveRoot = hive();
  const { writeFileFn } = sink();
  assert.equal(dispatchTask({ hiveRoot, card: 'concepts', assignee: 'worker-img', contract: 'Make 30', outboxDir: '/tmp/o', writeFileFn }).ok, true);
  assert.equal(dispatchTask({ hiveRoot, card: { id: 'c9', title: 'Concepts', project: 'WWR', kind: 'image-making', kindReason: 'felt 3D on purpose' }, assignee: 'charmander-1', contract: 'Make 30', outboxDir: '/tmp/o', writeFileFn }).ok, true);
  assert.equal(dispatchTask({ hiveRoot, card: 'plain', assignee: 'charmander-1', contract: 'Fix', outboxDir: '/tmp/o', writeFileFn }).ok, true);
});

test('spawn request: image-making with claude first (list or named provider) is refused; codex first, other kinds and the override pass', () => {
  for (const req of [
    { kind: 'image-making', engines: ['claude', 'codex'] },
    { kind: 'image-making', engines: ['agy-claude'] },
    { kind: 'image-making', provider: 'claude' },
    { kind: 'image-making', command: 'claude --model claude-fable-5-2' },
    { kind: 'image-making' }
  ]) {
    const err = imageMakingSpawnError(req);
    assert.ok(err, JSON.stringify(req));
    assert.match(err, /engines \["codex@50"\]/);
  }
  for (const req of [
    { kind: 'image-making', engines: ['codex@50'] },
    { kind: 'image-making', defaultCommand: 'codex' },
    { kind: 'image-making', engines: ['codex', 'claude'] },
    { kind: 'image-making', engines: ['agy'] },
    { kind: 'image-making', provider: 'codex' },
    { kind: 'visual-judgment', engines: ['claude'] },
    { kind: 'splat', provider: 'claude' },
    { engines: ['claude'] },
    { kind: 'image-making', engines: ['claude'], kindReason: 'felt 3D on purpose' }
  ]) {
    assert.equal(imageMakingSpawnError(req), undefined, JSON.stringify(req));
  }
});
