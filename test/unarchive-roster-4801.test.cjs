'use strict';

/**
 * Card 4801: unarchive_agent said "restored" while the agent had no roster row, so the next
 * roster-write sync archived it again; and a restorable agent could leave `restorable`
 * without landing in `archived` (the restore-team "pty already exists" branch, 09:17 CST).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { ARCHIVE_AGENT_ACT, UNARCHIVE_AGENT_ACT } = loadTs('src/shared/agentArchive.ts');
const { planDormancy } = loadTs('src/shared/dormantWake.ts');
const { RosterStore, rosterPath, rosterBackupDir } = loadTs('src/main/roster.ts');
const { dismissFromLists, reopenFromLists } = loadTs('src/renderer/src/store/archiveLists.ts');
// New module on this card: loaded lazily so the other tests still run while it is missing.
const restoreMod = () => loadTs('src/main/rosterRestore.ts');
const unarchivedRosterRow = (...a) => restoreMod().unarchivedRosterRow(...a);
const lastRosterRow = (...a) => restoreMod().lastRosterRow(...a);

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const row = (id, extra = {}) => ({ id, name: id, character: 'jim', accent: 'blue', description: 'w', project: 'p', tmuxTarget: '', cwd: '/w', status: 'idle', action: 'idle', progress: 0, ...extra });
const snapshot = (lists = {}) => ({ version: 1, savedAt: 'x', agents: [], archived: [], restorable: [], queues: {}, selectedId: null, ...lists });

async function rig(t, rosterLists) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-unarchive-4801-'));
  const emitted = [];
  const hive = new HiveManager(() => home, (channel, payload) => { emitted.push({ channel, payload }); return true; });
  t.after(async () => { try { await hive.flushCommits(); } finally { rmTree(home); } });
  await hive.ensureAgent({ id: 'boss', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', role: 'reviewer', cwd: home });
  if (rosterLists) fs.writeFileSync(rosterPath(home), JSON.stringify(snapshot(rosterLists)), 'utf8');
  const root = path.join(home, 'hive');
  const send = (from, body, act) => {
    const file = `${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    fs.writeFileSync(path.join(root, 'agents', from, 'outbox', file), JSON.stringify({ to: 'harness', act, body }), 'utf8');
    return hive.routeOnce();
  };
  const reg = () => JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
  const inbox = (id) => fs.readdirSync(path.join(root, 'agents', id, 'inbox')).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(root, 'agents', id, 'inbox', f), 'utf8')));
  return { home, hive, emitted, send, reg, inbox };
}

/** The roster-write sync (index.ts syncDormancyWithRoster) at runtime, over what is on disk now. */
function syncPlan(home, reg) {
  const snap = new RosterStore(() => home).read();
  const ids = (list) => (list ?? []).map((r) => r.id);
  return planDormancy(reg.agents, {
    godId: reg.godId, liveIds: new Set(), boot: false,
    rosterIds: new Set([...ids(snap?.agents), ...ids(snap?.restorable)]),
    restorableIds: new Set(ids(snap?.restorable))
  });
}

test('unarchive of a roster-less agent puts a rebuilt row on restorable and survives the next roster-write sync', async (t) => {
  const { home, emitted, send, reg, inbox } = await rig(t, { agents: [], archived: [], restorable: [] });
  send('boss', { agentId: 'sprig' }, ARCHIVE_AGENT_ACT);
  assert.equal(reg().agents.sprig.archived, true);
  send('boss', { agentId: 'sprig' }, UNARCHIVE_AGENT_ACT);
  assert.equal(reg().agents.sprig.dormant, true);
  const snap = new RosterStore(() => home).read();
  const placed = snap.restorable.find((r) => r.id === 'sprig');
  assert.ok(placed, 'the rebuilt row is on roster.json restorable');
  assert.equal(placed.name, 'Sprigatito');
  assert.equal(placed.cwd, home);
  assert.equal(placed.provider, 'claude');
  assert.notEqual(placed.archived, true);
  assert.equal(placed.ptyId, undefined);
  const ev = emitted.find((e) => e.channel === 'hive:agentUnarchived' && e.payload?.id === 'sprig');
  assert.ok(ev, 'the renderer hears about it');
  assert.equal(ev.payload.entry?.id, 'sprig', 'the event carries the row for a renderer that holds none');
  assert.ok(inbox('boss').some((m) => /sprig restored/.test(m.subject)));
  assert.deepEqual(syncPlan(home, reg()), { dormant: [], archived: [] }, 'the next sync leaves it dormant');
});

test('unarchive of an agent the roster already lists as archived moves that row to restorable, keeping its look', async (t) => {
  const { home, send, reg } = await rig(t, { archived: [row('sprig', { character: 'meredith', archived: true, command: 'claude --x' })] });
  send('boss', { agentId: 'sprig' }, ARCHIVE_AGENT_ACT);
  send('boss', { agentId: 'sprig' }, UNARCHIVE_AGENT_ACT);
  const snap = new RosterStore(() => home).read();
  assert.equal(snap.archived.some((r) => r.id === 'sprig'), false);
  const placed = snap.restorable.find((r) => r.id === 'sprig');
  assert.equal(placed?.character, 'meredith');
  assert.equal(placed?.command, 'claude --x');
  assert.deepEqual(syncPlan(home, reg()), { dormant: [], archived: [] });
});

test('unarchive refuses with the reason, and leaves the agent archived, when the roster cannot take it', async (t) => {
  const { emitted, send, reg, inbox } = await rig(t, null);
  send('boss', { agentId: 'sprig' }, ARCHIVE_AGENT_ACT);
  send('boss', { agentId: 'sprig' }, UNARCHIVE_AGENT_ACT);
  assert.equal(reg().agents.sprig.archived, true, 'still archived');
  assert.notEqual(reg().agents.sprig.dormant, true);
  assert.equal(emitted.some((e) => e.channel === 'hive:agentUnarchived'), false);
  const refusal = inbox('boss').find((m) => /unarchive/i.test(m.subject) && /refused/.test(m.subject));
  assert.ok(refusal, 'a refusal is mailed');
  assert.match(refusal.subject, /sprig: the roster cannot take it \(no roster on disk\)/);
  assert.equal(inbox('boss').some((m) => /sprig restored/.test(m.subject)), false);
});

test('the rebuilt row takes the newest roster backup that held the agent, then the registry', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-unarchive-row-'));
  try {
    const dir = rosterBackupDir(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'roster-2026-12-11T15-00-00-000Z-1-write.json'), JSON.stringify(snapshot({ restorable: [row('sprig', { character: 'pam' })] })));
    fs.writeFileSync(path.join(dir, 'roster-2026-12-11T15-10-00-000Z-2-write.json'), JSON.stringify(snapshot({ agents: [row('sprig', { character: 'meredith', ptyId: 'pty-sprig', command: 'claude --y' })] })));
    fs.writeFileSync(path.join(dir, 'roster-2026-12-11T15-20-00-000Z-3-write.json'), JSON.stringify(snapshot({ agents: [row('other')] })));
    const last = lastRosterRow(home, 'sprig');
    assert.equal(last?.character, 'meredith');
    assert.equal(lastRosterRow(home, 'nobody'), null);
    const built = unarchivedRosterRow('sprig', { id: 'sprig', name: 'Sprigatito', role: 'reviewer', cwd: '/c', provider: 'claude' }, last);
    assert.equal(built.name, 'Sprigatito');
    assert.equal(built.cwd, '/c');
    assert.equal(built.provider, 'claude');
    assert.equal(built.character, 'meredith');
    assert.equal(built.command, 'claude --y');
    assert.equal(built.ptyId, undefined);
    assert.notEqual(built.archived, true);
    const bare = unarchivedRosterRow('sprig', { id: 'sprig', name: 'Sprigatito', cwd: '/c' }, null);
    assert.equal(bare.id, 'sprig');
    assert.equal(bare.name, 'Sprigatito');
    assert.equal(typeof bare.character, 'string');
  } finally { rmTree(home); }
});

test('a dismissed restorable agent lands in archived; one respawned onto agents just leaves restorable', () => {
  const a = row('a');
  const state = { agents: [], restorableAgents: [a], archivedAgents: [] };
  const out = dismissFromLists(state, 'a');
  assert.deepEqual(out.restorableAgents, []);
  assert.equal(out.archivedAgents.length, 1);
  assert.equal(out.archivedAgents[0].id, 'a');
  assert.equal(out.archivedAgents[0].archived, true);
  const live = { agents: [row('a', { ptyId: 'p' })], restorableAgents: [a], archivedAgents: [] };
  const kept = dismissFromLists(live, 'a');
  assert.deepEqual(kept.restorableAgents, []);
  assert.equal(kept.agents, live.agents);
  assert.equal(kept.archivedAgents, live.archivedAgents);
  assert.equal(dismissFromLists(state, 'nobody'), null);
});

test('reopen takes the archived entry, else the rebuilt one; never doubles a row', () => {
  const arch = row('a', { archived: true, character: 'pam' });
  const fromArchived = reopenFromLists({ agents: [], restorableAgents: [], archivedAgents: [arch] }, 'a', row('a', { character: 'jim' }));
  assert.deepEqual(fromArchived.archivedAgents, []);
  assert.equal(fromArchived.restorableAgents[0].character, 'pam');
  assert.notEqual(fromArchived.restorableAgents[0].archived, true);
  const rebuilt = reopenFromLists({ agents: [], restorableAgents: [], archivedAgents: [] }, 'a', row('a'));
  assert.equal(rebuilt.restorableAgents.length, 1);
  assert.equal(rebuilt.restorableAgents[0].id, 'a');
  assert.equal(reopenFromLists({ agents: [], restorableAgents: [], archivedAgents: [] }, 'a', undefined), null);
  assert.equal(reopenFromLists({ agents: [], restorableAgents: [row('a')], archivedAgents: [] }, 'a', row('a')), null);
  assert.equal(reopenFromLists({ agents: [row('a')], restorableAgents: [], archivedAgents: [] }, 'a', row('a')), null);
});

// Behavioural: the real store and the real restore hook, with only React and window stubbed.
function loadRenderer(spawnPty) {
  const Module = require('node:module');
  const errors = [];
  const origErr = console.error;
  console.error = (...x) => errors.push(x.map(String).join(' '));
  globalThis.window = { cth: { gitIsRepo: async () => false, chooseAgentModel: async () => ({ ok: false }), spawnPty } };
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'react') {
      return {
        createContext: () => ({ Provider: () => null, Consumer: () => null }),
        useSyncExternalStore: (_s, get) => get(), useState: (v) => [v, () => {}], useRef: (v) => ({ current: v }),
        useMemo: (fn) => fn(), useCallback: (fn) => fn, useDebugValue: () => {}, useEffect: () => {}
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  const { useStore } = loadTs('src/renderer/src/store/store.ts');
  const restore = loadTs('src/renderer/src/hooks/useRestoreTeam.ts');
  return { useStore, restore, errors, cleanup: () => { console.error = origErr; Module._load = origLoad; delete globalThis.window; } };
}
const restorable = (id) => ({ id, name: id, cwd: '/w', command: 'claude', provider: 'claude', character: 'jim', accent: 'blue' });

test('store: dismissing a non-live restorable agent archives it; a live one only leaves restorable', (t) => {
  const ctx = loadRenderer(async () => ({ ok: true }));
  t.after(ctx.cleanup);
  ctx.useStore.setState({ agents: [], restorableAgents: [restorable('a')], archivedAgents: [] });
  ctx.useStore.getState().removeRestorableAgent('a');
  let s = ctx.useStore.getState();
  assert.deepEqual(s.restorableAgents, []);
  assert.deepEqual(s.archivedAgents.map((x) => x.id), ['a']);
  assert.equal(s.archivedAgents[0].archived, true);

  ctx.useStore.setState({ agents: [row('b')], restorableAgents: [restorable('b')], archivedAgents: [] });
  ctx.useStore.getState().removeRestorableAgent('b');
  s = ctx.useStore.getState();
  assert.deepEqual(s.restorableAgents, []);
  assert.deepEqual(s.archivedAgents, [], 'a respawned agent is not archived');
});

test('store: reopenArchivedAgent adopts main\'s row for an agent in no list', (t) => {
  const ctx = loadRenderer(async () => ({ ok: true }));
  t.after(ctx.cleanup);
  ctx.useStore.setState({ agents: [], restorableAgents: [], archivedAgents: [] });
  ctx.useStore.getState().reopenArchivedAgent('a', restorable('a'));
  assert.deepEqual(ctx.useStore.getState().restorableAgents.map((x) => x.id), ['a']);
});

test('restore: a refused respawn ("already exists") drops the restorable row; an agent with no floor card gets one', async (t) => {
  const ctx = loadRenderer(async () => ({ ok: false, error: 'pty a already exists' }));
  t.after(ctx.cleanup);
  ctx.useStore.setState({ agents: [row('a')], restorableAgents: [restorable('a')], archivedAgents: [] });
  await ctx.restore.useRestoreTeam(null).restoreTeam('a');
  let s = ctx.useStore.getState();
  assert.deepEqual(s.restorableAgents, [], 'live agent leaves restorable');
  assert.deepEqual(s.archivedAgents, [], 'and is not archived');

  ctx.useStore.setState({ agents: [], restorableAgents: [restorable('a')], archivedAgents: [] });
  await ctx.restore.useRestoreTeam(null).restoreTeam('a');
  s = ctx.useStore.getState();
  assert.deepEqual(s.restorableAgents, [], 'no longer restorable');
  assert.deepEqual(s.agents.map((x) => x.id), ['a'], 'gets a floor card');
  assert.deepEqual(s.archivedAgents, []);
});

test('a provider change in the registry drops the backup row command (lopvbt)', () => {
  const last = row('a', { provider: 'claude', command: 'claude --resume' });
  const swapped = unarchivedRosterRow('a', { id: 'a', provider: 'codex', command: 'codex' }, last);
  assert.equal(swapped.provider, 'codex');
  assert.equal(swapped.command, 'codex', 'registry command replaces the claude one');
  const bare = unarchivedRosterRow('a', { id: 'a', provider: 'codex' }, last);
  assert.equal(bare.command, undefined, 'no claude command carried onto codex');
  const same = unarchivedRosterRow('a', { id: 'a', provider: 'claude' }, last);
  assert.equal(same.command, 'claude --resume', 'unchanged provider keeps the backup command');
});
