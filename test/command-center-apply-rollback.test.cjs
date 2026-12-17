'use strict';

// A failed Boss engine Apply must leave the Boss's pin (godPin) as it was before Apply.
// Runs the real applyBossEngine source against the real createModelSwitcher, with its
// choices from the real buildSwitchChoices. window.cth mirrors the engine:* IPC handlers
// in mainEngine.ts; only the config store and the restart are fakes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { buildSwitchChoices } = loadTs('src/main/switchChoices.ts');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const SRC = read('src/renderer/src/components/CommandCenterPanel.tsx');
const m = SRC.match(/const applyBossEngine = async[\s\S]*?\n  \};\n/);

const OPUS = { provider: 'claude', model: 'claude-opus-4-8' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-4-6' };
const CODEX = { provider: 'codex', model: 'gpt-5.4' };
const LOCAL = { provider: 'claude', model: 'triage-local' };

function build() {
  assert.ok(m, 'applyBossEngine found');
  const js = ts.transpileModule(m[0], { compilerOptions: { target: 'ES2020' } }).outputText;
  return new Function('deps', 'with (deps) { ' + js + '\n return applyBossEngine; }');
}

/** over: pin (saved godPin), target, restart ('ok' | 'false' | 'throw'), quiet, confirm, clearOk,
 *  getConfigThrows, persistThrowsOn (entry whose second persist throws), clearStoredFails. */
function rig(over = {}) {
  const pin = 'pin' in over ? over.pin : OPUS;
  const cfg = { godProvider: (pin ?? OPUS).provider, godModel: (pin ?? OPUS).model, godPin: pin ? { ...pin } : undefined };
  const s = { cfg, calls: [], restarts: 0, errors: {}, restarting: [] };
  const target = over.target ?? CODEX;
  const current = () => ({ provider: cfg.godProvider, model: cfg.godModel });
  let persists = 0;
  const switcher = createModelSwitcher({
    now: () => 1_000_000,
    agent: (id) => (id === 'boss' ? { id, name: 'Boss', isGod: true, current: current(), walk: [OPUS, SONNET], live: true } : null),
    quiet: () => over.quiet !== false,
    closing: () => false,
    choices: () => buildSwitchChoices({ isBoss: true, tiers: [OPUS, SONNET], current: current(), catalog: [CODEX], allowed: (e) => e }),
    persistPin: (id, entry) => {
      persists += 1;
      if (over.restoreThrows && persists > 1) throw new Error('disk full');
      cfg.godPin = { ...entry }; cfg.godProvider = entry.provider; cfg.godModel = entry.model;
    },
    persistEngine: () => {},
    storedPin: () => cfg.godPin ?? null,
    clearStoredPin: () => {
      if (over.clearStoredFails) return { ok: false, error: 'roster is read-only' };
      cfg.godPin = undefined; return { ok: true };
    },
    restart: async () => {
      s.restarts += 1;
      if (over.restart === 'throw') throw new Error('handoff write failed');
      return over.restart !== 'false';
    },
    ledger: () => {}
  });
  s.switcher = switcher;
  const deps = {
    bossEngineOf: () => cfg.godProvider, engineProvider: target.provider, engineModel: target.model,
    window: {
      confirm: () => { s.calls.push('confirm'); return over.confirm !== false; },
      cth: {
        getConfig: async () => { if (over.getConfigThrows) throw new Error('config unreadable'); return { ...cfg }; },
        // engine:clearPin
        clearAgentPin: async (id) => {
          s.calls.push('clear');
          if (over.clearOk === false) return false;
          switcher.clearPin(id); cfg.godPin = undefined; return true;
        },
        // engine:pinModel
        pinAgentModel: async (id, entry) => {
          s.calls.push('pin');
          const r = await switcher.switchAgentModel(id, entry, 'desktop', { confirmBoss: true });
          return r.ok ? { ok: true, noop: r.noop, ...(r.restartFailed ? { restartFailed: true } : {}) } : { ok: false, error: r.error };
        },
        // engine:restorePin
        restoreAgentPin: async (id, entry) => { s.calls.push('restore'); return switcher.restorePin(id, entry); },
        updateConfig: async () => { s.calls.push('updateConfig'); }
      }
    },
    t: (k) => k,
    setRestarting: (v) => { s.restarting.push(v); },
    setRestartErrors: (fn) => { s.errors = fn(s.errors); }
  };
  s.apply = () => build()(deps)({ id: 'boss', name: 'Boss' });
  return s;
}

/** After a rolled-back Apply nothing is left queued to restart the Boss later. */
async function assertNothingQueued(s) {
  assert.equal(s.switcher.status('boss'), null, 'no switch left queued');
  const before = s.restarts;
  await s.switcher.tick();
  assert.equal(s.restarts, before, 'a later tick does not restart the Boss');
  assert.deepEqual(s.restarting.at(-1), null, 'the busy state is cleared');
}

test('(a) the restart throws: the previous pin is back and the error shows', async () => {
  const s = rig({ restart: 'throw' });
  await s.apply();
  assert.deepEqual(s.cfg.godPin, OPUS);
  assert.deepEqual(s.switcher.pinnedEntry('boss', () => true), OPUS);
  assert.match(s.errors.boss, /handoff write failed/);
  await assertNothingQueued(s);
});

test('(b) the restart reports failure without throwing: the previous pin is back and an error shows', async () => {
  const s = rig({ restart: 'false' });
  await s.apply();
  assert.equal(s.restarts, 1, 'the restart was tried');
  assert.deepEqual(s.cfg.godPin, OPUS);
  assert.deepEqual(s.switcher.pinnedEntry('boss', () => true), OPUS);
  assert.match(s.errors.boss, /restart could not start/);
  await assertNothingQueued(s);
});

test('(c) previous pin claude/triage-local, new engine Codex: a refused pin puts the Ollama pin back', async () => {
  const s = rig({ pin: LOCAL, target: { provider: 'codex', model: 'gpt-unlisted' } });
  await s.apply();
  assert.deepEqual(s.cfg.godPin, LOCAL, 'the Ollama pin is not in the switch choices, and is still restored');
  assert.match(s.errors.boss, /not available/);
  await assertNothingQueued(s);
});

test('(c) previous pin claude/triage-local, new engine Codex: a failed restart puts the Ollama pin back', async () => {
  for (const restart of ['throw', 'false']) {
    const s = rig({ pin: LOCAL, restart });
    await s.apply();
    assert.deepEqual(s.cfg.godPin, LOCAL, restart);
    assert.ok(s.errors.boss, restart);
    await assertNothingQueued(s);
  }
});

test('no previous pin: a failed restart leaves the Boss unpinned again', async () => {
  const s = rig({ pin: null, restart: 'throw' });
  await s.apply();
  assert.equal(s.cfg.godPin, undefined);
  assert.equal(s.switcher.pinnedEntry('boss', () => true), null);
  assert.match(s.errors.boss, /handoff write failed/);
  await assertNothingQueued(s);
});

test('the Ollama pin could not be cleared: the pin stays and the error shows', async () => {
  const s = rig({ pin: LOCAL, clearOk: false });
  await s.apply();
  assert.deepEqual(s.cfg.godPin, LOCAL);
  assert.ok(!s.calls.includes('pin'), 'no pin attempt after a failed clear');
  assert.match(s.errors.boss, /Could not clear the Ollama pin/);
});

test('a refused pin with nothing cleared changes nothing and restores nothing', async () => {
  const s = rig({ target: { provider: 'codex', model: 'gpt-unlisted' } });
  await s.apply();
  assert.deepEqual(s.cfg.godPin, OPUS);
  assert.ok(!s.calls.includes('restore'));
  assert.match(s.errors.boss, /not available/);
});

test('the restore itself fails: both the failure and the lost pin are shown', async () => {
  const thrown = rig({ restart: 'throw', restoreThrows: true });
  await thrown.apply();
  assert.match(thrown.errors.boss, /handoff write failed/);
  assert.match(thrown.errors.boss, /previous pin could not be restored: disk full/);

  const refused = rig({ pin: null, restart: 'false', clearStoredFails: true });
  await refused.apply();
  assert.match(refused.errors.boss, /restart could not start/);
  assert.match(refused.errors.boss, /previous pin could not be restored: roster is read-only/);
});

test('the saved config cannot be read: nothing is touched and the error shows', async () => {
  const s = rig({ getConfigThrows: true });
  await s.apply();
  assert.deepEqual(s.calls, ['confirm']);
  assert.deepEqual(s.cfg.godPin, OPUS);
  assert.match(s.errors.boss, /config unreadable/);
  assert.equal(s.restarting.at(-1), null);
});

test('a declined confirm does nothing', async () => {
  const s = rig({ confirm: false });
  await s.apply();
  assert.deepEqual(s.calls, ['confirm']);
  assert.deepEqual(s.cfg.godPin, OPUS);
  assert.deepEqual(s.restarting, []);
});

test('an accepted pin keeps the new engine, started or queued for a quiet point', async () => {
  const started = rig();
  await started.apply();
  assert.deepEqual(started.cfg.godPin, CODEX);
  assert.equal(started.restarts, 1);
  assert.ok(!started.calls.includes('restore'));
  assert.equal(started.errors.boss, '');

  const queued = rig({ quiet: false });
  await queued.apply();
  assert.deepEqual(queued.switcher.status('boss'), { to: 'codex/gpt-5.4', state: 'pending' });
  assert.ok(!queued.calls.includes('restore'), 'waiting for a quiet terminal is not a failure');
  assert.equal(queued.errors.boss, '');
});

test('the restore reaches the real switcher: preload and the IPC handler are wired', () => {
  assert.match(read('src/preload/index.ts'), /restoreAgentPin: \([^)]*\)[^\n]*ipcRenderer\.invoke\('engine:restorePin', agentId, entry\)/);
  const main = read('src/main/mainEngine.ts');
  const handler = main.slice(main.indexOf("ipcMain.handle('engine:restorePin'"));
  assert.match(handler.slice(0, 700), /modelSwitcher\.restorePin\(agentId/);
  assert.match(main, /clearStoredPin: \(id\) => \{ const r = clearAgentPinDetailed\(id\)/);
  assert.match(main, /r\.restartFailed \? \{ restartFailed: true \}/, 'engine:pinModel passes the failed restart on');
});
