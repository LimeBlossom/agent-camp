'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { readProjectFocus, PROJECT_FOCUS_FILE } = loadTs('src/main/projectFocus.ts');
const { setFocus, floorSummary } = loadTs('src/main/campTools.ts');

const NOW = '2026-12-07T10:00:00Z';
const card = (id, project, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW,
  project, assignment: 'pool', kind: 'code', ...extra
});
const worker = (id, projects, extra = {}) => ({
  id, dormant: true, restorable: true, role: 'Developer', kinds: ['code', 'research'], projects, ...extra
});
const state = (extra = {}) => ({ workers: [worker('ada', ['WWR', 'PokeCamp'])], ...extra });
const pick = (cards, s) => { const m = planPoolClaim(cards, s); return m ? [m.cardId, m.assignee] : null; };

test('a focus-project card is claimed before an older card of another project', () => {
  const cards = [card('old', 'PokeCamp', { createdAt: '2026-12-01T10:00:00Z' }), card('new', 'WWR')];
  assert.deepEqual(pick(cards, state({ focus: 'WWR' })), ['new', 'ada']);
});

test('no focus leaves the order unchanged', () => {
  const cards = [card('old', 'PokeCamp', { createdAt: '2026-12-01T10:00:00Z' }), card('new', 'WWR')];
  const unfocused = pick(cards, state());
  assert.deepEqual(pick(cards, state({ focus: null })), unfocused);
  assert.deepEqual(unfocused, ['old', 'ada']);
});

test('another project\'s card is still claimed when no focus card fits any idle worker', () => {
  const cards = [card('wwr', 'WWR'), card('poke', 'PokeCamp')];
  const s = state({ focus: 'WWR', workers: [worker('ada', ['PokeCamp'])] });
  assert.deepEqual(pick(cards, s), ['poke', 'ada']);
});

test('a focus card that needs a capability no worker has does not block other cards', () => {
  const cards = [card('wwr', 'WWR', { needs: ['unity'] }), card('poke', 'PokeCamp')];
  assert.deepEqual(pick(cards, state({ focus: 'WWR' })), ['poke', 'ada']);
});

function hive(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-focus-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: 'boss', agents: {} }));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }]));
  return root;
}

test('set_focus refuses a caller who is not the Boss and writes nothing', (t) => {
  const root = hive(t);
  const r = setFocus({ hiveRoot: root, agentId: 'worker', args: { project: 'WWR' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /Boss only/);
  assert.equal(fs.existsSync(path.join(root, PROJECT_FOCUS_FILE)), false);
});

test('set_focus refuses an unknown project and names the valid ones', (t) => {
  const root = hive(t);
  const r = setFocus({ hiveRoot: root, agentId: 'boss', args: { project: 'Nope' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /Unknown project "Nope".*WWR, PokeCamp/);
  assert.equal(readProjectFocus(root), null);
});

test('set_focus sets the focus, and null clears it', (t) => {
  const root = hive(t);
  assert.equal(setFocus({ hiveRoot: root, agentId: 'boss', args: { project: 'WWR' } }).ok, true);
  assert.equal(readProjectFocus(root), 'WWR');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, PROJECT_FOCUS_FILE), 'utf8')).setBy, 'boss');
  assert.equal(setFocus({ hiveRoot: root, agentId: 'boss', args: { project: null } }).ok, true);
  assert.equal(readProjectFocus(root), null);
});

test('floor shows the focus, and omits the line when there is none', (t) => {
  const root = hive(t);
  assert.doesNotMatch(floorSummary({ hiveRoot: root }).summary, /FOCUS/);
  setFocus({ hiveRoot: root, agentId: 'boss', args: { project: 'PokeCamp' } });
  assert.match(floorSummary({ hiveRoot: root }).summary, /FOCUS: PokeCamp/);
});
