'use strict';

/**
 * A credits-only agent (config creditsOnlyAgents) keeps the engine it was first started
 * on for every later spawn, or is refused, never started on another engine:
 *  (1) the spawn boundary refuses another engine, or a hive that is off (no proxy);
 *      every refusal is one log line and one Boss mail;
 *  (2) the fresh-start picker returns the fixed engine without walking pins or tiers;
 *  (3) the limit walk (live and dormant, capacity included) sees the agent as pinned;
 *  (4) phone and desktop pins to another engine are refused;
 *  (5) the Bedrock / Vertex switches never reach a credits-only agent's PTY.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { creditsOnlySpawnCheck, CreditsOnlyNotices, sameEngine } = loadTs('src/main/creditsOnly.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const LOCAL = { provider: 'claude', model: 'triage-local' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-high' };

const INDEX = indexSource();
/** The body of a top-level function in index.ts, up to the next top-level declaration. */
function fnBody(name) {
  const start = INDEX.search(new RegExp(`\\n(async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} exists in index.ts`);
  const rest = INDEX.slice(start + 1);
  const end = rest.search(/\n(async function|function|const|let|ipcMain|interface|type) /);
  return end < 0 ? rest : rest.slice(0, end);
}

// (1)
test('an agent off the credits-only list spawns as before, anywhere, hive or not', () => {
  const r = creditsOnlySpawnCheck({ creditsOnly: false, hiveEnabled: false, anchor: OPUS, spawning: LUNA });
  assert.equal(r.ok, true);
});

test('a credits-only agent with the hive off is refused: no hive, no proxy', () => {
  const r = creditsOnlySpawnCheck({ creditsOnly: true, hiveEnabled: false, anchor: OPUS, spawning: OPUS });
  assert.equal(r.ok, false);
  assert.match(r.reason, /hive/i);
});

test('a credits-only agent is refused on any other engine than its anchor', () => {
  for (const other of [LUNA, FLASH, LOCAL]) {
    const r = creditsOnlySpawnCheck({ creditsOnly: true, hiveEnabled: true, anchor: OPUS, spawning: other });
    assert.equal(r.ok, false, `${other.provider}/${other.model}`);
    assert.match(r.reason, /credits-only/);
  }
});

test('another model on the same engine is the same usage and spawns', () => {
  const r = creditsOnlySpawnCheck({ creditsOnly: true, hiveEnabled: true, anchor: OPUS, spawning: SONNET });
  assert.deepEqual(r, { ok: true, anchor: OPUS });
});

test('the first credits-only spawn sets the anchor', () => {
  const r = creditsOnlySpawnCheck({ creditsOnly: true, hiveEnabled: true, anchor: null, spawning: OPUS });
  assert.deepEqual(r, { ok: true, anchor: OPUS });
});

test('engines compare by meter, so the local model is not Claude', () => {
  assert.equal(sameEngine(OPUS, SONNET), true);
  assert.equal(sameEngine(OPUS, LOCAL), false);
  assert.equal(sameEngine(OPUS, LUNA), false);
  assert.equal(sameEngine({ provider: 'crush', model: 'a' }, { provider: 'crush', model: 'a' }), true);
  assert.equal(sameEngine({ provider: 'crush', model: 'a' }, { provider: 'crush', model: 'b' }), false);
});

test('one Boss mail per refusal, not one per retry; a good spawn clears it', () => {
  const n = new CreditsOnlyNotices();
  assert.equal(n.first('a', 'r1'), true);
  assert.equal(n.first('a', 'r1'), false);
  assert.equal(n.first('a', 'r2'), true);
  assert.equal(n.first('b', 'r1'), true);
  n.clear('a');
  assert.equal(n.first('a', 'r1'), true);
});

test('spawn checks credits-only at the single spawn door, before install, worktree and hive', () => {
  const body = fnBody('spawnAgentProcess');
  const check = body.indexOf('creditsOnlySpawnCheck(');
  assert.ok(check > 0, 'spawnAgentProcess calls creditsOnlySpawnCheck');
  assert.ok(check < body.indexOf('isCommandAvailable(bin)'), 'before the missing-CLI installer');
  assert.ok(check < body.indexOf('opts.isolate === true'), 'before worktree isolation');
  assert.ok(check < body.indexOf('hive.ensureAgent('), 'before hive provisioning');
  const refuse = body.slice(check, check + 1500);
  assert.match(refuse, /kind: 'credits-only-refused'/, 'one log line');
  assert.match(refuse, /hive\.send\(\{ to: 'god'/, 'one Boss mail');
  assert.match(refuse, /return \{ ok: false, error/, 'no spawn');
});

test('a credits-only fixed engine the agent may not run on is not kept (the Boss on Fable)', () => {
  const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
  const tiers = { top: [], strong: [OPUS], medium: [], light: [] };
  const p = createAgentPicker({
    now: () => 0,
    nextCard: () => ({ id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'x', difficulty: 'normal' }),
    walk: (_id, step) => ({ ...resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: 0, kind: step?.kind }), difficulty: 'normal' }),
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: e.provider, label: `${e.provider}/${e.model}` }),
    ledger: () => {},
    reportPin: () => {},
    exclusion: (_id, e) => (/fable/.test(e.model) ? 'no fable' : null),
    fixedEntry: () => FABLE
  });
  const r = p.choose({ agentId: 'god', isGod: true, current: OPUS });
  assert.notEqual(r.entry.model, FABLE.model, 'the refused fixed engine is not returned');
  assert.doesNotMatch(r.reason, /credits-only/);
});

// (2)
test('the fresh-start picker keeps a credits-only agent on its fixed engine, pins and tiers unread', () => {
  const tiers = { top: [], strong: [LUNA, FLASH, OPUS], medium: [], light: [] };
  let pinReads = 0;
  const p = createAgentPicker({
    now: () => 0,
    nextCard: () => ({ id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'x', difficulty: 'normal' }),
    walk: (_id, step) => ({ ...resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: 0, kind: step?.kind }), difficulty: 'normal' }),
    pin: () => { pinReads++; return { entry: FLASH, source: 'stored' }; },
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: e.provider, label: `${e.provider}/${e.model}` }),
    ledger: () => {},
    reportPin: () => {},
    fixedEntry: (id) => (id === 'credits' ? OPUS : null)
  });
  const fixed = p.choose({ agentId: 'credits', isGod: false, current: LUNA });
  assert.deepEqual(fixed.entry, OPUS);
  assert.equal(fixed.quotaBlocked, false);
  assert.match(fixed.reason, /credits-only/);
  assert.equal(pinReads, 0, 'a pin is never consumed for a credits-only agent');
  const other = p.choose({ agentId: 'other', isGod: false, current: LUNA });
  assert.deepEqual(other.entry, FLASH, 'everyone else still follows the pin');
});

test('index wires the fixed engine into the picker', () => {
  const picker = INDEX.slice(INDEX.indexOf('agentPicker = createAgentPicker('), INDEX.indexOf("ipcMain.handle('engine:chooseForAgent'"));
  assert.match(picker, /fixedEntry: \(id\) => creditsOnlyEntry\(id\)/);
});

// (3)
test('the limit walk sees a credits-only agent as pinned to its fixed engine, live or dormant', () => {
  const body = fnBody('limitRosterAgents');
  assert.match(body, /creditsOnlyEntry\(a\.id\)/, 'the roster view reads the fixed engine');
  assert.match(body, /pinned: a\.isAssistant === true \|\| !!fixed/, 'pinned, so walkOf adds no tiers, fallback or local');
  assert.match(body, /walk: fixed \? \[fixed\]/, 'its walk is its one engine');
});

// (4)
test('phone and desktop pins to another engine are refused for a credits-only agent', () => {
  const sw = INDEX.slice(INDEX.indexOf('modelSwitcher = createModelSwitcher('));
  const refusal = sw.slice(sw.indexOf('pinRefusal:'), sw.indexOf('pinRefusal:') + 400);
  assert.match(refusal, /creditsOnlyPinRefusal\(id, entry\)/);
});

// (5)
test('Bedrock and Vertex switches never reach a credits-only PTY, inherited or set', () => {
  const parent = { HOME: '/h', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1' };
  const env = buildPtyEnv(parent, '/bin', { CLAUDE_CODE_USE_VERTEX: '1', AGENT_ID: 'x' }, 'linux', { creditsOnly: true });
  for (const k of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) assert.equal(env[k], undefined, k);
  assert.equal(env.AGENT_ID, 'x');
  assert.equal(env.HOME, '/h');
  const plain = buildPtyEnv(parent, '/bin', undefined, 'linux');
  assert.equal(plain.CLAUDE_CODE_USE_BEDROCK, '1', 'an operator choice still reaches everyone else');
});

test('the spawn passes the credits-only flag down to the PTY env', () => {
  const pty = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'pty.ts'), 'utf8');
  assert.match(pty, /buildPtyEnv\(process\.env, userPath, opts\.env, process\.platform, \{ creditsOnly: opts\.creditsOnly === true,/);
  assert.match(fnBody('spawnAgentProcess'), /creditsOnly: creditsOnlyRun/);
});
