'use strict';

/**
 * Card 5570: every archive/unarchive write carries a caller and a reason, and a stale
 * writer (renderer roster, leftover PTY teardown, dormancy beat) cannot undo a newer
 * unarchive. Design rows are named in each test title.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const stubHiveGit = require('../test-support/stub-hive-git.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const causeMod = loadTs('src/main/archive-cause.ts');
const { retireAgent } = loadTs('src/renderer/src/hooks/useRetireAgent.ts');
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CALLERS = () => causeMod.ARCHIVE_CALLERS;
const callersOf = (kind) => Object.entries(CALLERS()).filter(([, v]) => v.kind === kind).map(([k]) => k);
const EXPLICIT = ['act:archive-agent', 'card-close', 'done-release'];
const cause = (caller, reason = 'because') => ({ caller, reason });

// Every HiveManager prunes os.tmpdir()'s precheck dirs whose owner process is gone (DonePrechecks ctor). A private TMPDIR
// leaves that prune only this file's own dirs.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cause-5570-'));
process.env.TMPDIR = TMP;
test.after(() => rmTree(TMP));

// Every git start in this file, whatever spawns it: a shim first on PATH logs the call, then runs the real git.
const GIT_STARTS = path.join(TMP, 'git-starts.log');
if (process.platform !== 'win32') {
  const bin = fs.mkdtempSync(path.join(TMP, 'shim-'));
  const real = process.env.PATH.split(path.delimiter).map((d) => path.join(d, 'git')).find((p) => fs.existsSync(p));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${GIT_STARTS}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + process.env.PATH;
}

let clock = 1_800_000_000_000;
const realNow = Date.now;
test.beforeEach(() => { clock = 1_800_000_000_000; Date.now = () => clock; });
test.afterEach(() => { Date.now = realNow; });
// Built on the real clock, so the frozen one never reaches the constructor.
const newHive = (home) => { const frozen = Date.now; Date.now = realNow; try { return stubHiveGit(new HiveManager(() => home, () => true)); } finally { Date.now = frozen; } };

async function rig(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cause-'));
  const hive = newHive(home);
  t.after(async () => { Date.now = realNow; try { await hive.flushCommits(); } finally { rmTree(home); } });
  await hive.ensureAgent({ id: 'boss', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: home });
  const entry = () => hive.registry().agents.charm;
  const rows = async (kind) => {
    await hive.flushCommits();
    try { await hive.appends.flush(); } catch { /* writer without flush */ }
    const all = logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return kind ? all.filter((r) => r.kind === kind && r.agentId === 'charm') : all;
  };
  const archive = (c = cause('pty-exit')) => hive.setArchived('charm', true, c);
  const unarchive = (c = cause('act:unarchive-agent')) => hive.setArchived('charm', false, c);
  return { hive, entry, rows, archive, unarchive, home, ...extra };
}
const advance = (s) => { clock += s * 1000; };

test('ARCHIVE_CALLERS names every archive and unarchive caller, flags only three as explicit', () => {
  const names = Object.keys(CALLERS());
  for (const n of ['ipc:hive:setArchived', 'pty:kill', 'breaker:stop', 'pty-exit', 'card-close', 'done-release', 'act:archive-agent', 'beat:dormancy-plan', 'act:unarchive-agent']) assert.ok(names.includes(n), n);
  assert.ok(callersOf('archive').filter((n) => n.startsWith('worker-reap')).length >= 4, 'four worker reap callers');
  assert.ok(callersOf('unarchive').filter((n) => n.startsWith('teardown-dormant:')).length >= 7, 'seven dormant:true teardown sites');
  assert.deepEqual(Object.entries(CALLERS()).filter(([, v]) => v.explicit).map(([k]) => k).sort(), [...EXPLICIT].sort());
  assert.ok(!CALLERS()['beat:dormancy-plan'].explicit, 'row 8c: the dormancy beat is gated');
});

test(`1: archived=true needs a cause | missing/blank/unknown caller or blank reason: false, registry unchanged, one archive-refused/no-cause row`, async (t) => {
  const { hive, entry, rows } = await rig(t);
  for (const c of [undefined, {}, cause(''), { caller: 'pty-exit', reason: '' }, { caller: 'pty-exit', reason: '  ' }, cause('nope')]) {
    assert.equal(hive.setArchived('charm', true, c), false);
    assert.equal(entry().archived, false);
  }
  assert.equal(hive.archiveOnExit('charm', cause('')), false);
  hive.setDormancy({ dormant: [], archived: ['charm'] }, cause('nope'));
  assert.equal(entry().archived, false);
  assert.equal((await rows('archive')).length, 0, 'no archive row without a cause');
  assert.ok((await rows('archive-refused')).length >= 7, 'every refusal leaves a row');
});

test(`2: every caller logs caller+reason | plain dormant agent: archived true, row has exact caller and non-blank reason`, async (t) => {
  for (const name of callersOf('archive')) {
    const { archive, entry, rows } = await rig(t);
    assert.equal(archive(cause(name, 'why ' + name)), true, name);
    assert.equal(entry().archived, true, name);
    const r = (await rows('archive')).at(-1);
    assert.equal(r.caller, name);
    assert.equal(r.reason, 'why ' + name);
    assert.equal(r.archived, true);
  }
});

test(`3: static coverage | source scan requires a cause literal from ARCHIVE_CALLERS; negative fixtures (unknown caller, blank reason) fail`, () => {
  const files = ['mainPty', 'mainIpc', 'mainBeats', 'hiveSetup', 'hiveTaskMessages', 'hiveRouting', 'hive', 'mainSpawn', 'mainStall', 'mainBrokers', 'spawnWiring'];
  const known = new Set(Object.keys(CALLERS()));
  const sites = [];
  for (const f of files) {
    const src = read('src/main/' + f + '.ts');
    for (const m of src.matchAll(/\b(?:hive|this)\.(setArchived|archiveOnExit|setDormancy)\(([^;\n]*)/g)) sites.push({ f, call: m[1], args: m[2] });
  }
  assert.ok(sites.length >= 8);
  for (const s of sites) {
    const lit = /caller:\s*'([^']+)'/.exec(s.args) || /\bcauseFor\('([^']+)'/.exec(s.args);
    assert.ok(lit && known.has(lit[1]) || /\b(cause|opts\.cause)\b/.test(s.args), s.f + ' ' + s.call + '(' + s.args + ') has no cause');
  }
  assert.ok(causeMod.scanCauseSites, 'scanCauseSites exported for the negative fixtures');
  assert.ok(causeMod.scanCauseSites("hive.setArchived(id, true);").length > 0, 'bare call flagged');
  assert.ok(causeMod.scanCauseSites("hive.setArchived(id, true, { caller: 'nope', reason: 'r' });").length > 0, 'unknown caller flagged');
  assert.ok(causeMod.scanCauseSites("hive.setArchived(id, true, { caller: 'pty:kill', reason: '' });").length > 0, 'blank reason flagged');
  assert.equal(causeMod.scanCauseSites("hive.setArchived(id, true, { caller: 'pty:kill', reason: 'killed' });").length, 0);
});

test(`5: direct setArchived(id,false) on an archived agent | row {kind:'unarchive', caller, reason} written, unarchivedAt set, archived false, never silent`, async (t) => {
  const { archive, unarchive, entry, rows } = await rig(t);
  archive();
  assert.equal(unarchive(cause('act:unarchive-agent', 'boss asked')), true);
  assert.equal(entry().archived, false);
  assert.equal(entry().unarchivedAt, clock);
  const r = (await rows('unarchive')).at(-1);
  assert.equal(r.caller, 'act:unarchive-agent');
  assert.equal(r.reason, 'boss asked');
});

test(`4: unarchive stamps | unarchive row has caller+reason; unarchivedAt set`, async (t) => {
  const { hive, archive, entry, rows, home } = await rig(t);
  fs.writeFileSync(path.join(home, 'roster.json'), JSON.stringify({ version: 1, savedAt: '', agents: [], archived: [], restorable: [], queues: {}, selectedId: null }));
  archive();
  hive.applyUnarchiveAgentMessage('boss', { agentId: 'charm', reason: 'back to work' });
  const r = (await rows('unarchive')).at(-1);
  assert.ok(r && r.caller === 'act:unarchive-agent' && r.reason);
  if (!entry().archived) assert.equal(entry().unarchivedAt, clock);
});

test(`5b: direct setArchived(id,false) on a non-archived agent | no-op: no stamp, no row, registry unchanged`, async (t) => {
  const { unarchive, entry, rows } = await rig(t);
  const before = JSON.stringify(entry());
  assert.equal(unarchive(), false);
  assert.equal(JSON.stringify(entry()), before);
  assert.equal((await rows('unarchive')).length, 0);
});

test(`6: setDormancy dormant branch on an archived agent | caller+reason row, stamp set`, async (t) => {
  const { hive, archive, entry, rows } = await rig(t);
  archive();
  hive.setDormancy({ dormant: ['charm'], archived: [] }, cause('act:unarchive-agent', 'restore'));
  assert.equal(entry().archived, false);
  assert.equal(entry().dormant, true);
  assert.equal(entry().unarchivedAt, clock);
  assert.equal((await rows('unarchive')).at(-1).caller, 'act:unarchive-agent');
});

test(`7: stamp persisted across Camp restart | unarchive, reload, pty:kill teardown at 5 s: refused stale-after-unarchive`, async (t) => {
  const { hive, archive, unarchive, home, entry } = await rig(t);
  archive(); unarchive();
  await hive.flushCommits();
  advance(5);
  const again = newHive(home);
  assert.equal(again.registry().agents.charm.unarchivedAt > 0, true);
  assert.equal(again.setArchived('charm', true, cause('pty:kill')), false);
  assert.equal(again.registry().agents.charm.archived, false);
  void entry;
});

test(`8: R3 window, teardown callers | each at 5 s refused (row names caller, why stale-after-unarchive); each at 61 s archived`, async (t) => {
  const gated = callersOf('archive').filter((n) => !EXPLICIT.includes(n));
  assert.ok(gated.includes('beat:dormancy-plan') && gated.includes('pty:kill'));
  for (const name of gated) {
    const { archive, unarchive, entry, rows } = await rig(t);
    archive(); unarchive(); advance(5);
    assert.equal(archive(cause(name)), false, name);
    assert.equal(entry().archived, false, name);
    const ref = (await rows('archive-refused')).at(-1);
    assert.equal(ref.caller, name);
    assert.equal(ref.why, 'stale-after-unarchive');
    advance(56);
    assert.equal(archive(cause(name)), true, name + ' at 61 s');
    assert.equal(entry().archived, true);
    assert.equal(entry().unarchivedAt, undefined, 'a successful archive clears the stamp');
  }
});

test(`8b: beat:dormancy-plan 5 s after unarchive | unarchive, run beat at 5 s: archived false, one archive-refused row (caller beat:dormancy-plan, why stale-after-unarchive), stays unarchived; same beat at 61 s with roster lacking it archives with caller+reason row, stamp cleared`, async (t) => {
  const { hive, archive, unarchive, entry, rows } = await rig(t);
  archive(); unarchive(); advance(5);
  hive.setDormancy({ dormant: [], archived: ['charm'] }, cause('beat:dormancy-plan', 'not on roster'));
  assert.equal(entry().archived, false);
  const ref = (await rows('archive-refused')).at(-1);
  assert.deepEqual([ref.caller, ref.why], ['beat:dormancy-plan', 'stale-after-unarchive']);
  advance(56);
  hive.setDormancy({ dormant: [], archived: ['charm'] }, cause('beat:dormancy-plan', 'not on roster'));
  assert.equal(entry().archived, true);
  assert.equal(entry().unarchivedAt, undefined);
});

test(`9a: explicit caller act:archive-agent at 5 s after unarchive | archived true, row caller+reason, unarchivedAt cleared`, async (t) => {
  const { archive, unarchive, entry, rows } = await rig(t);
  archive(); unarchive(); advance(5);
  assert.equal(archive(cause('act:archive-agent', 'explicit')), true);
  assert.equal(entry().archived, true);
  assert.equal(entry().unarchivedAt, undefined);
  const r = (await rows('archive')).at(-1);
  assert.deepEqual([r.caller, r.reason], ['act:archive-agent', 'explicit']);
});

test(`9b: explicit caller card-close at 5 s after unarchive | archived true, row caller+reason, unarchivedAt cleared`, async (t) => {
  const { archive, unarchive, entry, rows } = await rig(t);
  archive(); unarchive(); advance(5);
  assert.equal(archive(cause('card-close', 'explicit')), true);
  assert.equal(entry().archived, true);
  assert.equal(entry().unarchivedAt, undefined);
  const r = (await rows('archive')).at(-1);
  assert.deepEqual([r.caller, r.reason], ['card-close', 'explicit']);
});

test(`9c: explicit caller done-release at 5 s after unarchive | archived true, row caller+reason, unarchivedAt cleared`, async (t) => {
  const { archive, unarchive, entry, rows } = await rig(t);
  archive(); unarchive(); advance(5);
  assert.equal(archive(cause('done-release', 'explicit')), true);
  assert.equal(entry().archived, true);
  assert.equal(entry().unarchivedAt, undefined);
  const r = (await rows('archive')).at(-1);
  assert.deepEqual([r.caller, r.reason], ['done-release', 'explicit']);
});

test(`10: stamp cleared by PTY respawn | archived, exit-record written, stamp cleared`, async (t) => {
  const { hive, archive, unarchive, entry, home, rows } = await rig(t);
  archive(); unarchive(); advance(1);
  await hive.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: home });
  assert.equal(entry().unarchivedAt, undefined);
  advance(4);
  assert.equal(archive(cause('pty-exit')), true);
  assert.equal((await rows('archive')).at(-1).caller, 'pty-exit');
});

test(`11: stamp cleared by SDK respawn (no ptyToAgent entry) | unarchivedAt cleared right after bind; later pty-exit teardown at 5 s archives normally`, async (t) => {
  const { hive, archive, unarchive, entry, home } = await rig(t);
  archive(); unarchive();
  await hive.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: home });
  assert.equal(entry().unarchivedAt, undefined);
  advance(5);
  assert.equal(archive(cause('pty-exit')), true);
});

test(`12: stamp lifecycle | archive at 61 s clears stamp; second unarchive makes a fresh stamp`, async (t) => {
  const { archive, unarchive, entry } = await rig(t);
  archive(); unarchive(); advance(61); assert.ok(entry().unarchivedAt);
  assert.equal(archive(cause('pty-exit')), true);
  advance(10); unarchive();
  assert.equal(entry().unarchivedAt, clock);
});

test(`13a: dormant:true teardown on a never-archived agent (index.ts 5784,5890,5954,7728,8650,10476,10508) | no archive row, no stamp, no unarchive row, no archive-refused row`, async (t) => {
  for (const name of callersOf('unarchive').filter((n) => n.startsWith('teardown-dormant:'))) {
    const { hive, entry, rows } = await rig(t);
    hive.setDormancy({ dormant: ['charm'], archived: [] }, cause(name, 'park'));
    assert.equal(entry().unarchivedAt, undefined);
    assert.equal((await rows('unarchive')).length + (await rows('archive')).length + (await rows('archive-refused')).length, 0, name);
  }
});

test(`13b: dormant:true teardown on an ALREADY-ARCHIVED agent (silent unarchive via setDormancy dormant branch) | archived false, one unarchive row with caller+reason, unarchivedAt set, no archive row; the same call on a second pass is a no-op (no second row, stamp unchanged)`, async (t) => {
  for (const name of callersOf('unarchive').filter((n) => n.startsWith('teardown-dormant:'))) {
    const { hive, archive, entry, rows } = await rig(t);
    archive();
    hive.setDormancy({ dormant: ['charm'], archived: [] }, cause(name, 'park'));
    assert.equal(entry().archived, false);
    assert.equal(entry().unarchivedAt, clock);
    const u = await rows('unarchive');
    assert.equal(u.length, 1);
    assert.deepEqual([u[0].caller, u[0].reason], [name, 'park']);
    assert.equal((await rows('archive')).length, 1, 'only the setup archive row');
    const stamp = entry().unarchivedAt;
    advance(1);
    hive.setDormancy({ dormant: ['charm'], archived: [] }, cause(name, 'park'));
    assert.equal((await rows('unarchive')).length, 1, 'second pass is a no-op');
    assert.equal(entry().unarchivedAt, stamp);
  }
});

// Runs the real teardownPty source (extracted from mainPty.ts, so its supersededBy derivation is what executes)
// against a real HiveManager; every other collaborator is a no-op stub.
const ts = require('typescript');
const { logText } = require('../test-support/hive-log.cjs');
function loadTeardown(hive, extra = {}) {
  const full = read('src/main/mainPty.ts');
  const start = full.indexOf('export function teardownPty(');
  const code = ts.transpile(full.slice(start, full.indexOf('\n}\n', start) + 2).replace('export function', 'function'), { target: ts.ScriptTarget.ES2022, alwaysStrict: false, noImplicitUseStrict: true });
  const stub = () => new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub()), apply: () => undefined });
  const real = { hive, ptyToAgent: new Map(), lastPtyOfAgent: new Map(), liveWorkers: new Map(), worktreePaths: new Map(), worktreeOrigins: new Map(), ptyRunSessions: new Map(),
    failedLimitSwitchPtys: new Set(), externalRestartQuitting: false, ...extra, console, Map, Set, Date, Object, Array, Symbol, undefined };
  const scope = new Proxy(real, { has: (o, k) => typeof k === 'string' && (k in o || !(k in globalThis)) , get: (o, k) => (typeof k === 'symbol' ? undefined : k in o ? o[k] : stub()) });
  const teardownPty = new Function('scope', 'with (scope) { ' + code + '; return teardownPty; }')(scope);
  return { teardownPty, ptyToAgent: real.ptyToAgent, lastPtyOfAgent: real.lastPtyOfAgent, real };
}

test(`14: refused archive inside teardownPty per exit kind | in window: archived false, PTY unmapped, one archive-refused row, no throw; same kinds at 61 s archive`, async (t) => {
  const { hive, archive, unarchive, entry, rows } = await rig(t);
  const { teardownPty, ptyToAgent } = loadTeardown(hive);
  archive(); unarchive(); advance(5);
  const kinds = [{ exited: true, caller: 'pty-exit' }, { caller: 'pty:kill' }, { caller: 'breaker:stop' }, { exited: true, caller: 'pty-exit', reason: 'declined' }];
  for (const [i, k] of kinds.entries()) {
    ptyToAgent.set('A' + i, 'charm');
    teardownPty('A' + i, { reason: 'because', ...k });
    assert.equal(entry().archived, false, JSON.stringify(k));
    assert.ok(!ptyToAgent.has('A' + i), 'PTY unmapped');
  }
  assert.equal((await rows('archive-refused')).length, kinds.length);
  advance(56);
  ptyToAgent.set('Z', 'charm');
  teardownPty('Z', { exited: true, caller: 'pty-exit', reason: 'exited' });
  assert.equal(entry().archived, true, 'outside the window the same teardown archives');
});

test(`15: superseded PTY R2 per caller | at 5 s and 120 s: archived false, one archive-refused (superseded-pty, caller, oldPtyId, livePtyId), B untouched, A removed`, async (t) => {
  for (const name of callersOf('archive').filter((n) => !EXPLICIT.includes(n) && n !== 'beat:dormancy-plan' && n !== 'ipc:hive:setArchived')) {
    for (const wait of [5, 120]) {
      const { hive, archive, unarchive, entry, rows } = await rig(t);
      const { teardownPty, ptyToAgent } = loadTeardown(hive);
      archive(); unarchive(); advance(wait);
      ptyToAgent.set('A', 'charm'); ptyToAgent.set('B', 'charm');
      teardownPty('A', { caller: name, reason: 'because' });
      assert.equal(entry().archived, false, name);
      assert.ok(!ptyToAgent.has('A') && ptyToAgent.get('B') === 'charm', 'A removed, B untouched');
      const ref = (await rows('archive-refused')).at(-1);
      assert.deepEqual([ref.why, ref.caller, ref.ptyId, ref.livePtyId], ['superseded-pty', name, 'A', 'B']);
    }
  }
});

test('15b: teardownPty with only its own PTY mapped is not superseded (pid !== id inversion guard)', async (t) => {
  const { hive, archive, entry, rows } = await rig(t);
  const { teardownPty, ptyToAgent } = loadTeardown(hive);
  ptyToAgent.set('A', 'charm');
  teardownPty('A', { caller: 'pty:kill', reason: 'because' });
  assert.equal(entry().archived, true);
  assert.equal((await rows('archive-refused')).length, 0);
});

test(`16: superseded, no stamp ever | refused superseded-pty`, async (t) => {
  const { hive, entry, rows } = await rig(t);
  assert.equal(hive.setArchived('charm', true, { ...cause('pty:kill'), supersededBy: 'B', ptyId: 'A' }), false);
  assert.equal(entry().archived, false);
  assert.equal((await rows('archive-refused')).at(-1).why, 'superseded-pty');
});

test(`17: sole PTY teardown | archived true, caller+reason row (no regression)`, async (t) => {
  const { archive, entry, rows } = await rig(t);
  assert.equal(archive(cause('pty-exit', 'exited')), true);
  assert.equal(entry().archived, true);
  assert.equal((await rows('archive')).at(-1).caller, 'pty-exit');
});

const verdictRig = async (t, setup) => {
  assert.equal(typeof causeMod.ipcRetireVerdict, 'function');
  const r = await rig(t);
  setup(r);
  return { ...r, verdict: (live) => causeMod.ipcRetireVerdict(r.hive, 'charm', { hasLivePty: live }) };
};
const STALE = { ok: false, error: 'stale-roster' };

test(`18: ipc stale roster, no respawn | refused stale-after-unarchive, {ok:false,error:'stale-roster'}, stays unarchived`, async (t) => {
  const { verdict, entry, rows } = await verdictRig(t, (r) => { r.archive(); r.unarchive(); advance(5); });
  assert.deepEqual(verdict(false), STALE);
  assert.equal(entry().archived, false);
  assert.equal((await rows('archive-refused')).at(-1).why, 'stale-after-unarchive');
});

test(`19: ipc stale roster after PTY respawn | refused stale-roster-live-pty, live PTY untouched`, async (t) => {
  const { verdict, entry, rows } = await verdictRig(t, (r) => { r.archive(); r.unarchive(); advance(5); });
  assert.deepEqual(verdict(true), STALE);
  assert.equal((await rows('archive-refused')).at(-1).why, 'stale-roster-live-pty');
  advance(115);
  assert.deepEqual(verdict(true), STALE);
  assert.equal(entry().archived, false);
});

test(`20a: ipc legit retire, dormant agent no stamp | archived true, ok:true, caller ipc:hive:setArchived reason 'user retire'`, async (t) => {
  const { verdict, entry, rows } = await verdictRig(t, (r) => r.hive.setDormancy({ dormant: ['charm'], archived: [] }, cause('teardown-dormant:x', 'park')));
  assert.deepEqual(verdict(false), { ok: true });
  assert.equal(entry().archived, true);
  const r = (await rows('archive')).at(-1);
  assert.deepEqual([r.caller, r.reason], ['ipc:hive:setArchived', 'user retire']);
});

test(`20b: ipc legit retire, working SDK agent (no ptyToAgent entry), no stamp | archived true, ok:true`, async (t) => {
  const { verdict, entry } = await verdictRig(t, () => {});
  assert.deepEqual(verdict(false), { ok: true });
  assert.equal(entry().archived, true);
});

test(`20c: unarchive, SDK respawn, hive:setArchived at 5 s | stamp already cleared by 11: archived true, ok:true, NOT refused stale-after-unarchive`, async (t) => {
  const { verdict, entry } = await verdictRig(t, () => {});
  const r = await rig(t);
  r.archive(); r.unarchive(); advance(1);
  await r.hive.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: r.home });
  advance(4);
  assert.deepEqual(causeMod.ipcRetireVerdict(r.hive, 'charm', { hasLivePty: false }), { ok: true });
  assert.equal(r.entry().archived, true);
  void verdict; void entry;
});

test(`20d: unarchive, hive:setArchived at 61 s (stamp older than 60 s) | archived true, ok:true, stamp cleared; a stuck refusal fails`, async (t) => {
  const { verdict, entry } = await verdictRig(t, (r) => { r.archive(); r.unarchive(); advance(61); });
  assert.deepEqual(verdict(false), { ok: true });
  assert.equal(entry().archived, true);
  assert.equal(entry().unarchivedAt, undefined);
});

test(`19b: ipc on PTY-mapped agent, NO stamp ever (R4 not stamp-dependent) | refused stale-roster-live-pty, {ok:false,error:'stale-roster'}, registry archived stays false, one archive-refused row, PTY still mapped and not killed`, async (t) => {
  const { verdict, entry, rows } = await verdictRig(t, () => {});
  assert.equal(entry().unarchivedAt, undefined);
  assert.deepEqual(verdict(true), STALE);
  assert.equal(entry().archived, false);
  const refused = await rows('archive-refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].why, 'stale-roster-live-pty');
  const h = read('src/main/mainIpc.ts');
  const at = h.indexOf("ipcMain.handle('hive:setArchived'");
  assert.match(h.slice(at, at + 900), /ipcRetireVerdict[\s\S]*hasLivePty/);
  assert.doesNotMatch(h.slice(at, at + 900), /ptyManager\.kill|teardownPty/, 'a refused retire leaves the PTY untouched');
});

test(`20e: PTY-mapped working agent, no stamp, retire | never silently archived: archived false, PTY untouched; same assertions as 19b, failing if R4 checks the stamp`, async (t) => {
  const { verdict, entry } = await verdictRig(t, () => {});
  assert.deepEqual(verdict(true), STALE);
  assert.equal(entry().archived, false);
  advance(500);
  assert.deepEqual(verdict(true), STALE);
  assert.equal(entry().archived, false);
});

test(`21: renderer reaction | hiveSetArchived {ok:false}: archiveAgent not called, retire false; {ok:true}: called`, async () => {
  const deps = (res, calls) => ({
    t: (k) => k, confirm: () => true, hiveTasks: async () => ({ tasks: [] }),
    hiveSetArchived: async () => res, archiveAgent: (id) => calls.push(id)
  });
  const refused = [];
  assert.equal(await retireAgent({ id: 'charm', name: 'Charm' }, deps({ ok: false, error: 'stale-roster' }, refused)), false);
  assert.deepEqual(refused, []);
  const shown = [];
  await retireAgent({ id: 'charm', name: 'Charm' }, { ...deps({ ok: false, error: 'stale-roster' }, []), confirm: (m) => { shown.push(m); return true; } });
  assert.ok(shown.includes('commandCenter.retireStaleRoster'), 'stale-roster refusal tells the user');
  const ok = [];
  assert.equal(await retireAgent({ id: 'charm', name: 'Charm' }, deps({ ok: true }, ok)), true);
  assert.deepEqual(ok, ['charm']);
});

test(`22a: unarchive callers named | table-driven: each caller unarchives an archived agent: archived false, row {kind:'unarchive', caller, reason} exact, unarchivedAt set`, async (t) => {
  assert.ok(callersOf('unarchive').length >= 8);
  for (const name of callersOf('unarchive')) {
    const { hive, archive, entry, rows } = await rig(t);
    archive();
    hive.setDormancy({ dormant: ['charm'], archived: [] }, cause(name, 'r-' + name));
    assert.equal(entry().archived, false, name);
    assert.equal(entry().unarchivedAt, clock);
    const u = (await rows('unarchive')).at(-1);
    assert.deepEqual([u.caller, u.reason], [name, 'r-' + name]);
  }
});

test(`22b: unarchive with blank caller or reason | returns false, archived stays true, no stamp, one unarchive-refused/no-cause row, no throw`, async (t) => {
  for (const c of [cause('', ''), { caller: 'act:unarchive-agent', reason: '' }, { caller: 'x', reason: '' }]) {
    const { hive, archive, entry, rows } = await rig(t);
    archive();
    assert.equal(hive.setArchived('charm', false, c), false);
    assert.equal(entry().archived, true);
    assert.equal(entry().unarchivedAt, undefined);
    assert.equal((await rows('unarchive-refused')).length, 1);
  }
});

test(`22c: unarchive with unknown caller | refused: archived stays true, no stamp, one unarchive-refused row naming caller; with a missing cause object likewise refused`, async (t) => {
  const { hive, archive, entry, rows } = await rig(t);
  archive();
  assert.equal(hive.setArchived('charm', false, cause('nope', 'r')), false);
  hive.setDormancy({ dormant: ['charm'], archived: [] }, { caller: 'nope' });
  assert.equal(hive.setArchived('charm', false, undefined), false);
  assert.equal(entry().archived, true);
  assert.equal(entry().unarchivedAt, undefined);
  const refused = await rows('unarchive-refused');
  assert.equal(refused.length, 3);
  assert.equal(refused[0].caller, 'nope');
});

test(`22d: static coverage of unarchive calls | source scan requires a cause literal from ARCHIVE_CALLERS; negative fixtures (unknown caller, blank reason) fail`, () => {
  assert.ok(causeMod.scanCauseSites("hive.setArchived(id, false);").length > 0);
  assert.ok(causeMod.scanCauseSites("hive.setDormancy({ dormant: [id], archived: [] });").length > 0);
  assert.ok(causeMod.scanCauseSites("hive.setDormancy({ dormant: [id], archived: [] }, { caller: 'nope', reason: 'r' });").length > 0);
  assert.ok(causeMod.scanCauseSites("hive.setArchived(id, false, { caller: 'act:unarchive-agent', reason: '' });").length > 0);
  assert.equal(causeMod.scanCauseSites("hive.setDormancy({ dormant: [id], archived: [] }, { caller: 'act:unarchive-agent', reason: 'r' });").length, 0);
  assert.match(indexSource() + read('src/main/mainPty.ts'), /teardown-dormant:/);
  assert.match(read('src/main/hiveTaskMessages.ts'), /act:unarchive-agent/);
});

test(`8c: beat:dormancy-plan is not an explicit bypass | only act:archive-agent, card-close, done-release bypass R3; test asserts beat:dormancy-plan is gated`, () => {
  assert.deepEqual(Object.entries(CALLERS()).filter(([, v]) => v.explicit).map(([k]) => k).sort(), [...EXPLICIT].sort());
  assert.equal(CALLERS()['beat:dormancy-plan'].explicit, false);
});

test(`22e: refused unarchive is not success | unknown caller: no agent-unarchived row, no hive:agentUnarchived emit, edit receipt not ok, registry stays archived`, async (t) => {
  const { hive, archive, entry, rows, home } = await rig(t);
  fs.writeFileSync(path.join(home, 'roster.json'), JSON.stringify({ version: 1, savedAt: '', agents: [], archived: [], restorable: [], queues: {}, selectedId: null }));
  archive();
  const emitted = [];
  hive.emit = (ch) => { emitted.push(ch); };
  const saved = causeMod.ARCHIVE_CALLERS['act:unarchive-agent'];
  delete causeMod.ARCHIVE_CALLERS['act:unarchive-agent'];
  try { hive.applyUnarchiveAgentMessage('boss', { agentId: 'charm', reason: 'back' }); } finally { causeMod.ARCHIVE_CALLERS['act:unarchive-agent'] = saved; }
  assert.equal(entry().archived, true);
  assert.equal((await rows('agent-unarchived')).length, 0);
  assert.equal((await rows('unarchive-refused')).length, 1);
  assert.ok(!emitted.includes('hive:agentUnarchived'), 'no unarchived event');
  assert.ok(!entry().unarchiveHold, 'no unarchive hold');
});

test(`22f: never-archived agent goes dormant on any cause | blank/unknown/missing cause: dormant true, one dormant row, no unarchive/refused rows, setDormancy returns the id`, async (t) => {
  for (const c of [undefined, cause('nope'), cause(''), { caller: 'pty-exit', reason: '' }]) {
    const { hive, entry, rows } = await rig(t);
    assert.deepEqual(hive.setDormancy({ dormant: ['charm'], archived: [] }, c), ['charm']);
    assert.equal(entry().dormant, true);
    assert.equal(entry().archived, false);
    assert.equal((await rows('dormant')).length, 1);
    assert.equal((await rows('unarchive')).length + (await rows('unarchive-refused')).length, 0);
  }
});

// ---- follow-up 5570-2: no-ptyId callers and superseded-PTY side effects (design rows 7e..7g) ----
const livePty = (hive, on = true) => { assert.equal(typeof hive.setLivePtyCheck, 'function', 'hive.setLivePtyCheck(fn) exists'); hive.setLivePtyCheck((id) => on && id === 'charm'); };

test('7e2: explicit no-ptyId callers archive an agent with a live PTY, inside and outside the window', async (t) => {
  for (const name of EXPLICIT) {
    const { hive, archive, unarchive, entry } = await rig(t);
    livePty(hive);
    archive(); unarchive(); advance(5);
    assert.equal(hive.setArchived('charm', true, cause(name)), true, name + ' at 5 s');
    assert.equal(entry().archived, true, name);
    unarchive(); advance(120);
    assert.equal(hive.setArchived('charm', true, cause(name)), true, name + ' at 120 s');
  }
});

test('7e3: beat:dormancy-plan with a live PTY | refused live-pty outside the window; no live PTY archives; in window with no live PTY stays stale-after-unarchive', async (t) => {
  const a = await rig(t);
  livePty(a.hive);
  a.hive.setDormancy({ dormant: [], archived: ['charm'] }, cause('beat:dormancy-plan'));
  assert.equal(a.entry().archived, false);
  assert.equal((await a.rows('archive-refused')).at(-1).why, 'live-pty');
  livePty(a.hive, false);
  a.hive.setDormancy({ dormant: [], archived: ['charm'] }, cause('beat:dormancy-plan'));
  assert.equal(a.entry().archived, true);
  const b = await rig(t);
  livePty(b.hive, false);
  b.archive(); b.unarchive(); advance(5);
  b.hive.setDormancy({ dormant: [], archived: ['charm'] }, cause('beat:dormancy-plan'));
  assert.equal(b.entry().archived, false);
  assert.equal((await b.rows('archive-refused')).at(-1).why, 'stale-after-unarchive');
});

test('7e4: archiveOnExit and setArchived without a ptyId, non-explicit caller, live PTY | refused live-pty; a teardown cause with a ptyId is not affected', async (t) => {
  const { hive, entry, rows } = await rig(t);
  livePty(hive);
  assert.equal(hive.archiveOnExit('charm', cause('pty-exit')), false);
  assert.equal(hive.setArchived('charm', true, cause('breaker:stop')), false);
  assert.equal(entry().archived, false);
  assert.equal((await rows('archive-refused')).at(-1).why, 'live-pty');
  assert.equal(hive.setArchived('charm', true, { ...cause('pty:kill'), ptyId: 'A' }), true, 'own-PTY teardown archive unaffected');
});

function spies() {
  const calls = [];
  const rec = (n) => (...a) => { calls.push(n + ':' + a.join(',')); };
  return { calls, extra: { breaker: { forget: rec('breaker.forget') }, telemetry: { forgetAgent: rec('telemetry.forgetAgent') }, liveSessions: new Map([['charm', 'live']]), confirmedModels: new Map([['charm', 'm']]) } };
}
const KINDS = [{ exited: true, caller: 'pty-exit' }, { caller: 'pty:kill' }, { dormant: true, caller: 'beat:dormancy-plan' }, { exited: true, caller: 'pty-exit', reason: 'declined' }];

test('7e5: superseded old PTY teardown, per kind | agent-keyed cleanup untouched (breaker, telemetry, liveSessions, confirmedModels), agent neither archived nor dormant, own PTY unmapped', async (t) => {
  for (const k of KINDS) {
    const { hive, entry } = await rig(t);
    const s = spies();
    const { teardownPty, ptyToAgent, real } = loadTeardown(hive, s.extra);
    ptyToAgent.set('A', 'charm'); ptyToAgent.set('B', 'charm');
    teardownPty('A', { reason: 'because', ...k });
    const tag = JSON.stringify(k);
    assert.deepEqual(s.calls, [], 'no agent-keyed forget calls ' + tag);
    assert.ok(real.liveSessions.has('charm') && real.confirmedModels.has('charm'), 'live agent maps kept ' + tag);
    assert.equal(entry().archived, false, tag);
    assert.equal(entry().dormant, false, tag);
    assert.ok(!ptyToAgent.has('A') && ptyToAgent.has('B'), 'only A unmapped ' + tag);
  }
});

test('7g: sole-PTY teardown, per kind | agent-keyed cleanup still runs (control for 7e5)', async (t) => {
  for (const k of KINDS) {
    const { hive } = await rig(t);
    const s = spies();
    const { teardownPty, ptyToAgent, real } = loadTeardown(hive, s.extra);
    ptyToAgent.set('A', 'charm');
    teardownPty('A', { reason: 'because', ...k });
    assert.ok(s.calls.some((c) => c.startsWith('breaker.forget')) && s.calls.some((c) => c.startsWith('telemetry.forgetAgent')), JSON.stringify(k));
    assert.ok(!real.liveSessions.has('charm') && !real.confirmedModels.has('charm'), JSON.stringify(k));
  }
});

// 5570 follow-up: dormant callers, nothing-mapped, restart. lastPtyOfAgent is the tombstone mainSpawn writes at spawn.
const DORMANT = ['pool-teardown', 'idle-park', 'pool-reclaim', 'external-restart-exit', 'external-restart', 'engine-switch', 'limit-switch', 'card-close-park', 'model-close-park'].map((n) => 'teardown-dormant:' + n);
const EXITS = [{ exited: true, caller: 'pty-exit' }, { caller: 'pty:kill' }, { caller: 'breaker:stop' }, { caller: 'worker-reap:idle' }];
const spawn = (m, last, pid) => { m.ptyToAgent.set(pid, 'charm'); m.lastPtyOfAgent.set('charm', pid); void last; };

test('F1: dormant caller with A superseded by live B | agent not parked, no stamp, no unarchive/dormant row, refused row', async (t) => {
  for (const name of DORMANT) {
    const { hive, entry, rows, archive, unarchive } = await rig(t);
    const sent = [];
    const m = loadTeardown(hive, { liveWebContents: () => ({ send: (ch) => sent.push(ch) }) });
    spawn(m, null, 'A'); spawn(m, null, 'B');
    m.teardownPty('A', { dormant: true, caller: name, reason: 'park' });
    assert.ok(!sent.includes('hive:agentDormant'), name + ' renderer not told dormant');
    assert.ok(!entry().dormant, name + ' live agent stays un-dormant');
    assert.equal((await rows('dormant')).length, 0, name);
    assert.ok(m.ptyToAgent.has('B') && !m.ptyToAgent.has('A'), name);
    archive(); advance(61); // archived agent: a stale dormant teardown must not unarchive/stamp
    spawn(m, null, 'C');
    m.teardownPty('B', { dormant: true, caller: name, reason: 'park' });
    assert.equal(entry().archived, true, name + ' archived agent stays archived');
    assert.equal(entry().unarchivedAt, undefined, name + ' no stamp');
    assert.equal((await rows('unarchive')).length, 0, name);
    assert.equal((await rows('dormant-refused')).at(-1)?.why, 'superseded-pty', name);
    void unarchive;
  }
});

test('F2: A torn down after B already left (nothing mapped) | no archive, no dormant, for every caller kind', async (t) => {
  for (const k of [...EXITS, ...DORMANT.map((caller) => ({ dormant: true, caller }))]) {
    const { hive, entry, rows } = await rig(t);
    const sent = [];
    const m = loadTeardown(hive, { liveWebContents: () => ({ send: (ch) => sent.push(ch) }) });
    spawn(m, null, 'A'); spawn(m, null, 'B');
    m.ptyToAgent.delete('B'); // B exited and was cleaned up; tombstone stays
    m.teardownPty('A', { reason: 'late', ...k });
    assert.ok(!sent.includes('hive:agentDormant'), JSON.stringify(k) + ' renderer not told dormant');
    assert.equal(entry().archived, false, JSON.stringify(k));
    assert.ok(!entry().dormant, JSON.stringify(k));
    assert.equal((await rows('archive')).length + (await rows('dormant')).length, 0, JSON.stringify(k));
  }
});

test('F3: after a restart (empty maps) or with a stale persisted ptyId, a sole-PTY exit/kill/park still acts', async (t) => {
  for (const k of [...EXITS, { dormant: true, caller: DORMANT[0] }]) {
    const { hive, entry } = await rig(t);
    hive.registry().agents.charm.ptyId = 'STALE';
    const m = loadTeardown(hive); // fresh process: no tombstone
    m.ptyToAgent.set('A', 'charm');
    m.teardownPty('A', { reason: 'legit', ...k });
    assert.ok(k.dormant ? entry().dormant : entry().archived, JSON.stringify(k));
  }
});

test('F4: mainSpawn writes the lastPtyOfAgent tombstone at the one ptyToAgent.set site, teardownPty reads it, nothing deletes it', () => {
  const spawnSrc = read('src/main/mainSpawn.ts');
  assert.match(spawnSrc, /lastPtyOfAgent\.set\(/);
  assert.match(read('src/main/mainBoot.ts'), /export const lastPtyOfAgent = new Map/);
  assert.match(read('src/main/mainPty.ts'), /lastPtyOfAgent\.get\(/);
  for (const rel of ['src/main/mainPty.ts', 'src/main/mainSpawn.ts', 'src/main/mainPool.ts']) assert.doesNotMatch(read(rel), /lastPtyOfAgent\.(delete|clear)\(/);
});

test(`0: a HiveManager built under the frozen clock leaves a live run's done-precheck dir alone | the ctor tmp prune reads the owner, not the clock`, async (t) => {
  const dir = loadTs('src/main/campTempDir.ts').campTempDir('done-precheck');
  t.after(() => rmTree(dir));
  await rig(t);
  assert.ok(fs.existsSync(dir), 'frozen Date.now (a month ahead) made the ctor prune delete a live precheck dir');
});

// Last, so the log also holds every earlier test's starts.
test('git: rig, archive, flush and a restart start no git process | real hive git under gate load timed this file out', { skip: process.platform === 'win32' && 'sh shim' }, async (t) => {
  const { hive, home, archive, rows } = await rig(t);
  // The stubbed init leaves no .git, and without one a flush returns before it reaches gitAsync.
  fs.mkdirSync(path.join(hive.root(), '.git'), { recursive: true });
  archive(cause('act:archive-agent'));
  await rows('archive');
  const again = newHive(home);
  await again.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: home });
  await again.flushCommits();
  const starts = fs.existsSync(GIT_STARTS) ? fs.readFileSync(GIT_STARTS, 'utf8').trim().split('\n') : [];
  assert.deepEqual([starts.length, starts.slice(0, 3)], [0, []]);
});
