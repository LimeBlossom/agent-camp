'use strict';

/**
 * camp-card-keyed-context step 4: every guard in agentGuard.ts declares a required promptLine,
 * and the worker core is generated from the lines of guards whose measured denial rate clears
 * a named threshold, plus hive protocol essentials and VISUAL_CHECK_TIERS, under a size cap
 * (spec: vault Software Design/Card-Keyed Starting Context.md, Design 2; Lime ruling 2: a guard
 * that actually fires keeps its rule in context, a guard that rarely denies relies on its
 * denial message).
 *
 * Unit API:
 *   agentGuard.ts  AGENT_GUARDS: { [guardId]: { promptLine: string } }
 *                  GuardVerdict.guard: the id of the guard that denied, null on allow
 *   contextPack.ts guardDenialRates(logEntries, nowMs) -> { [guardId]: denials per day }
 *                    over CORE_RATE_WINDOW_DAYS; a legacy guard-deny entry with no `guard`
 *                    field is attributed from its reason text
 *                  CORE_DENIAL_THRESHOLD (denials per day), CORE_CAP (chars)
 *                  buildCore({ rates }) -> string
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-cardctx-core-')));
process.on('exit', () => rmTree(base));
const HOME = path.join(base, 'home');
const TMP = path.join(base, 'tmp');
const SCRATCH = path.join(base, 'scratch', 'bulb-1');
const OUTSIDE = path.join(base, 'GameDev');
for (const d of [HOME, TMP, SCRATCH, OUTSIDE]) fs.mkdirSync(d, { recursive: true });
process.env.MD_HIVE_SCRATCH_ROOT = path.join(base, 'scratch');
process.env.TMPDIR = TMP;

const { guardShellCommand, guardPatch, AGENT_GUARDS } = loadTs('src/main/agentGuard.ts');
const { buildCore, guardDenialRates, CORE_DENIAL_THRESHOLD, CORE_CAP, CORE_RATE_WINDOW_DAYS } = loadTs('src/main/contextPack.ts');
const { VISUAL_CHECK_TIERS } = loadTs('src/shared/workKind.ts');

const ctx = (over = {}) => ({ cwd: SCRATCH, home: HOME, env: {}, deleteRoots: [SCRATCH, TMP], pushRepos: [path.join(HOME, '.claude')], isBoss: false, ...over });
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-30T00:00:00Z');

/** One command per way agentGuard denies today; each must name a declared guard. */
const DENIALS = {
  push: 'git push origin HEAD',
  outside: `rm -rf ${OUTSIDE}/x`,
  unresolved: 'rm -rf "$NOPE/x"',
  script: 'bash -c "$SCRIPT"'
};

test('AGENT_GUARDS declares a non-empty promptLine for every guard', () => {
  assert.ok(AGENT_GUARDS && typeof AGENT_GUARDS === 'object', 'agentGuard.ts must export AGENT_GUARDS');
  const ids = Object.keys(AGENT_GUARDS);
  assert.ok(ids.length >= 4, `expected the push, delete-outside, delete-unresolved and shell-script guards, got ${ids.join(', ')}`);
  for (const id of ids) {
    const line = AGENT_GUARDS[id].promptLine;
    assert.equal(typeof line, 'string', `${id}.promptLine`);
    assert.ok(line.trim().length > 0, `${id}.promptLine is empty`);
  }
});

test('every denial names the declared guard that made it', () => {
  const seen = new Set();
  for (const [what, cmd] of Object.entries(DENIALS)) {
    const v = guardShellCommand(cmd, ctx());
    assert.ok(v.deny, `expected a deny for ${what}: ${cmd}`);
    assert.ok(Object.hasOwn(AGENT_GUARDS, v.guard), `${what} denial carries guard ${JSON.stringify(v.guard)}, not an AGENT_GUARDS id`);
    seen.add(v.guard);
  }
  assert.equal(seen.size, Object.keys(DENIALS).length, 'the four denial shapes come from four distinct guards');
  const patch = guardPatch(`*** Begin Patch\n*** Delete File: ${OUTSIDE}/a.txt\n*** End Patch`, ctx());
  assert.ok(patch.deny);
  assert.ok(Object.hasOwn(AGENT_GUARDS, patch.guard), 'an apply_patch deny names its guard too');
  assert.equal(guardShellCommand('ls', ctx()).guard ?? null, null, 'an allowed command names no guard');
});

const entry = (guard, daysAgo, extra = {}) => ({ kind: 'guard-deny', ts: NOW - daysAgo * DAY, agentId: 'a', command: 'x', reason: 'r', guard, ...extra });

test('guardDenialRates counts denials per day by guard inside the window only', () => {
  const pushId = guardShellCommand(DENIALS.push, ctx()).guard;
  const outsideId = guardShellCommand(DENIALS.outside, ctx()).guard;
  const log = [
    entry(pushId, 1), entry(pushId, 2), entry(pushId, 3),
    entry(outsideId, 1),
    entry(pushId, CORE_RATE_WINDOW_DAYS + 5),
    { kind: 'guard-override', ts: NOW - DAY, guard: pushId }
  ];
  const rates = guardDenialRates(log, NOW);
  assert.equal(rates[pushId], 3 / CORE_RATE_WINDOW_DAYS);
  assert.equal(rates[outsideId], 1 / CORE_RATE_WINDOW_DAYS);
});

test('guardDenialRates attributes a legacy guard-deny entry (no guard field) from its reason', () => {
  const pushId = guardShellCommand(DENIALS.push, ctx()).guard;
  const legacy = { kind: 'guard-deny', ts: NOW - DAY, agentId: 'a', command: 'git push',
    reason: "Denied by Camp's agent guard: git push is denied for agents; the boss pushes after review." };
  assert.equal(guardDenialRates([legacy], NOW)[pushId], 1 / CORE_RATE_WINDOW_DAYS);
});

test('the core carries the promptLine of a guard at the threshold and drops one below it', () => {
  const ids = Object.keys(AGENT_GUARDS);
  const [hot, cold] = ids;
  const rates = Object.fromEntries(ids.map((id) => [id, 0]));
  rates[hot] = CORE_DENIAL_THRESHOLD;
  rates[cold] = CORE_DENIAL_THRESHOLD / 2;
  const core = buildCore({ rates });
  assert.ok(core.includes(AGENT_GUARDS[hot].promptLine), `core lacks the line of ${hot}, which fires at the threshold`);
  assert.ok(!core.includes(AGENT_GUARDS[cold].promptLine), `core carries the line of ${cold}, which fires below the threshold`);
});

test('the core always carries VISUAL_CHECK_TIERS and the hive protocol essentials', () => {
  const core = buildCore({ rates: {} });
  assert.ok(core.includes(VISUAL_CHECK_TIERS), 'VISUAL_CHECK_TIERS is every worker\'s standing rule');
  for (const word of ['inform', 'patch_my_card', 'finish_card', 'memory.md', 'hive-ack']) {
    assert.ok(core.includes(word), `core lacks the protocol essential "${word}"`);
  }
});

test('the core never tells a worker to push', () => {
  const ids = Object.keys(AGENT_GUARDS);
  const core = buildCore({ rates: Object.fromEntries(ids.map((id) => [id, CORE_DENIAL_THRESHOLD * 100])) });
  assert.doesNotMatch(core, /push after commit|push before ending|pushing included/i);
});

test('the core stays under CORE_CAP even with every guard firing', () => {
  assert.ok(Number.isFinite(CORE_CAP) && CORE_CAP > 0, 'CORE_CAP is a named positive size');
  assert.equal(CORE_CAP, 12_000, 'the core must respect the wake assembler limit');
  const ids = Object.keys(AGENT_GUARDS);
  const rates = Object.fromEntries(ids.map((id) => [id, CORE_DENIAL_THRESHOLD * 100]));
  const core = buildCore({ rates });
  assert.ok(core.length <= CORE_CAP, `core is ${core.length} chars, cap ${CORE_CAP}`);
  for (const id of ids) assert.ok(core.includes(AGENT_GUARDS[id].promptLine), `core lacks active guard ${id}`);
  assert.ok(core.includes(VISUAL_CHECK_TIERS), 'the capped core still carries the complete visual-check rules');
  for (const word of ['inform', 'patch_my_card', 'finish_card', 'memory.md', 'hive-ack']) {
    assert.ok(core.includes(word), `the capped core still carries protocol essential "${word}"`);
  }
});
