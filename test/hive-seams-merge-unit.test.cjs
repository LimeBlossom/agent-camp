'use strict';

// Card camp-suite-unit-seam-hive-merge: the merge path of HiveManager runs on a memory HiveStore and a scripted git,
// with no disk, no git process and no timers. The real adapters are covered in hive-seams-adapters.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore, fakeGitRunner, fakeAsyncGit, nodeAsyncGit } = loadTs('src/main/hiveSeams.ts');
const { GATE_CONFLICT_STACKS_MAX } = loadTs('src/main/hiveTypes.ts');

const PLAN = { repo: '/repo', base: 'lime/local', candidate: 'cand-sha', branch: 'w1/feature' };

function hive(store, git) {
  const h = new HiveManager(() => '/floor');
  h.setStore(store);
  h.setFfMergeDeps({ repos: { Camp: '/repo' }, git });
  return h;
}

test('a green suite is keyed by the candidate tree through the fake git and kept in the memory store', () => {
  const store = memoryHiveStore();
  const git = fakeGitRunner([['rev-parse --verify -q cand-sha^{tree}', 'tree-1\n']]);
  const h = hive(store, git);
  h.saveGreenSuite(PLAN, 'Camp suite green: 12 tests');
  assert.equal(h.savedGreenLine(PLAN), 'Camp suite green: 12 tests');
  const file = h.savedGreenSuitesFile();
  assert.ok(store.files.has(file), 'the verdict file is in the memory store');
  assert.equal(Object.keys(JSON.parse(store.files.get(file))).length >= 1, true);
  assert.deepEqual(git.calls[0].cwd, '/repo');
  assert.equal([...store.files.keys()].some((k) => k.includes('.tmp-')), false, 'the atomic write left no tmp file');

  // A fresh manager on the same store reads the verdict back from disk (the seam), not from memory of the first.
  const h2 = hive(store, git);
  assert.equal(h2.savedGreenLine(PLAN), 'Camp suite green: 12 tests');
});

test('a candidate whose tree cannot be resolved has no saved green line', () => {
  const h = hive(memoryHiveStore(), fakeGitRunner([['rev-parse', { status: 1, stderr: 'bad object' }]]));
  h.saveGreenSuite(PLAN, 'green');
  assert.equal(h.savedGreenLine(PLAN), undefined);
});

test('gate holds are reloaded from the store and a corrupt file is logged, not thrown', () => {
  const store = memoryHiveStore();
  const h = hive(store, fakeGitRunner());
  const file = h.gateHoldsFile();
  store.writeText(file, '{not json');
  const logged = [];
  h.appendLog = (row) => { logged.push(row); };
  h.loadGateHolds();
  assert.equal(logged[0]?.kind, 'gate-hold-load-failed');
  assert.equal(logged[0]?.file, file);
});

test('readJsonCached sees a rewrite through the store and a missing file returns the fallback', () => {
  const store = memoryHiveStore();
  const h = hive(store, fakeGitRunner());
  assert.deepEqual(h.readJsonCached('/floor/a.json', { none: true }), { none: true });
  h.atomicWriteJson('/floor/a.json', { n: 1 });
  assert.deepEqual(h.readJsonCached('/floor/a.json', null), { n: 1 });
  h.atomicWriteJson('/floor/a.json', { n: 2 });
  assert.deepEqual(h.readJsonCached('/floor/a.json', null), { n: 2 });
});

test('memoryHiveStore behaves like the node store on missing files, renames and directory listings', () => {
  const s = memoryHiveStore({ '/d/a.txt': 'x' });
  assert.throws(() => s.readText('/d/missing'), { code: 'ENOENT' });
  assert.equal(s.exists('/d'), true);
  assert.deepEqual(s.readdir('/d'), ['a.txt']);
  s.rename('/d/a.txt', '/d/b.txt');
  assert.equal(s.exists('/d/a.txt'), false);
  assert.equal(s.readText('/d/b.txt'), 'x');
  assert.equal(s.stat('/nope'), null);
  s.remove('/d');
  assert.equal(s.exists('/d/b.txt'), false);
});

test('the gate-conflict path reads tips and resolves through the injected async git, not a git process', async () => {
  const git = fakeAsyncGit([['rev-parse', (c) => ({ stdout: c.args.at(-1).includes('w1/feature') ? 'orig-sha\n' : 'base-sha\n' })]]);
  const h = new HiveManager(() => '/floor');
  h.setStore(memoryHiveStore());
  h.setFfMergeDeps({ repos: { Camp: '/repo' }, git: fakeGitRunner() });
  h.setAsyncGit(git);
  let seen;
  h.gateConflictResolver = async (input, deps) => { seen = { input, git: deps.git }; return { ok: false, reason: 'stub' }; };
  const prepared = { rebaseFailure: 'conflict', conflict: { files: ['a.txt'] } };
  const out = await h.resolveConflictAtGate({ repo: '/repo', target: 'lime/local', branch: 'w1/feature', base: 'x', candidate: 'y' }, prepared, 'card-1');
  assert.equal(seen.git, git, 'the resolver is handed the injected git');
  assert.equal(seen.input.base, 'base-sha');
  assert.equal(seen.input.original, 'orig-sha');
  assert.ok(git.calls.every((c) => c.cwd === '/repo'), 'every git read runs in the repo');
  assert.match(out.rebaseFailure, /could not/);
});

function staleProbe(forkAt, baseAt) {
  const git = fakeAsyncGit([
    ['rev-parse', (c) => ({ stdout: c.args.at(-1).includes('w1/feature') ? 'orig-sha\n' : 'base-sha\n' })],
    ['merge-base', 'fork-sha\n'],
    ['show -s', `${forkAt}\n${baseAt}\n`],
  ]);
  const h = new HiveManager(() => '/floor');
  h.setStore(memoryHiveStore());
  h.setFfMergeDeps({ repos: { Camp: '/repo' }, git: fakeGitRunner() });
  h.setAsyncGit(git);
  h.appendLog = () => {};
  let called = false;
  h.gateConflictResolver = async () => { called = true; return { ok: false, reason: 'stub' }; };
  return { h, called: () => called };
}
const CONFLICT = { rebaseFailure: 'conflict', conflict: { files: ['a.txt'] } };
const GATE_PLAN = { repo: '/repo', target: 'lime/local', branch: 'w1/feature', base: 'x', candidate: 'y' };

test('a conflicting branch forked more than a day before the target tip goes back unresolved', async () => {
  const p = staleProbe(1000, 1000 + 25 * 3600);
  const out = await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1');
  assert.equal(p.called(), false, 'the resolver never ran');
  assert.match(out.rebaseFailure, /25 h before its tip, too far behind to resolve at the gate; rebase it onto lime\/local/);
});

test('a conflicting branch forked under a day before the target tip is still resolved at the gate', async () => {
  const p = staleProbe(1000, 1000 + 23 * 3600);
  await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1');
  assert.equal(p.called(), true);
});

test('an old fork that conflicts only in built files is still rebased at the gate, with agents refused for any other file', async () => {
  const dll = 'Assets/Plugins/GravityTactics.Core.dll';
  const p = staleProbe(1000, 1000 + 25 * 3600);
  let input;
  p.h.gateConflictResolver = async (given) => { input = given; return { ok: false, reason: 'stub' }; };
  await p.h.resolveConflictAtGate({ ...GATE_PLAN, kind: 'GT' }, { rebaseFailure: 'conflict', conflict: { files: [dll] } }, 'card-1');
  assert.ok(input?.builtFiles.includes(dll));
  assert.match(input.agentRefusal, /25 h before its tip/);
  input = undefined;
  const out = await p.h.resolveConflictAtGate({ ...GATE_PLAN, kind: 'GT' }, { rebaseFailure: 'conflict', conflict: { files: [dll, 'a.txt'] } }, 'card-1');
  assert.equal(input, undefined, 'another conflicted file keeps the refusal');
  assert.match(out.rebaseFailure, /too far behind/);
});

const ORIG = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const sha = (ch) => ch.repeat(40);
const resolution = (over) => ({ resolved: sha('a'), original: ORIG, base: sha('d'), target: 'lime/local', branch: 'w1/feature', files: ['a.txt'], verdict: { ok: true, why: 'keeps both' }, resolvedAt: '2026-12-14T00:00:00.000Z', ...over });

/** A manager whose card holds `resolutions`, with the carrier and the resolver scripted. */
function gateProbe(resolutions, { carry = null } = {}) {
  const git = fakeAsyncGit([
    ['rev-parse', (c) => ({ stdout: c.args.at(-1).includes('w1/feature') ? `${ORIG}\n` : `${BASE}\n` })],
    ['merge-base', 'fork-sha\n'],
    ['show -s', '1000\n1000\n'],
  ]);
  const h = new HiveManager(() => '/floor');
  h.setStore(memoryHiveStore());
  h.setFfMergeDeps({ repos: { Camp: '/repo' }, git: fakeGitRunner() });
  h.setAsyncGit(git);
  const p = { h, logs: [], patches: [], carried: [], resolved: [] };
  h.appendLog = (row) => { p.logs.push(row); };
  h.cardRecord = () => ({ id: 'card-1', gateResolutions: resolutions });
  h.patchTask = (id, patch) => { p.patches.push(patch); };
  h.appendCardNote = () => {};
  h.gateResolutionCarrier = async (repo, base, held) => { p.carried.push({ repo, base, held }); return carry ? carry(base, held) : null; };
  h.gateConflictResolver = async (input) => {
    p.resolved.push(input);
    return { ok: true, rounds: 1, durationMs: 1, notes: ['kept it'], plan: { repo: input.repo, base: input.base, candidate: sha('9'), rebasedFrom: input.original, resolution: resolution({ resolved: sha('9'), base: input.base }) } };
  };
  return p;
}

test('a resolution held for another base is carried onto the target tip: no resolver run, and the card keeps the carried one', async () => {
  const p = gateProbe([resolution()], { carry: (base, held) => ({ ...held, resolved: sha('e'), base }) });
  const out = await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1');
  assert.deepEqual(p.carried.map((c) => [c.base, c.held.resolved]), [[BASE, sha('a')]]);
  assert.equal(p.resolved.length, 0, 'the resolver never ran');
  assert.equal(out.candidate, sha('e'));
  assert.equal(out.base, BASE);
  assert.equal(out.rebasedFrom, ORIG);
  assert.deepEqual(p.patches[0].gateResolutions.map((r) => r.resolved), [sha('a'), sha('e')]);
  assert.equal(p.logs.find((l) => l.kind === 'gate-conflict-resolved')?.carriedFrom, sha('a'));
});

test('a held resolution that cannot be carried goes to the resolver on the target tip', async () => {
  const p = gateProbe([resolution()]);
  await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1');
  assert.equal(p.carried.length, 1);
  assert.deepEqual(p.resolved.map((r) => r.base), [BASE]);
});

test('a resolution held for another branch tip is neither reused nor carried', async () => {
  const p = gateProbe([resolution({ original: sha('7') })]);
  await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1');
  assert.equal(p.carried.length, 0);
  assert.equal(p.resolved.length, 1);
});

test('a done in a conflict stack resolves onto the stack tip with its notes, and becomes the new tip', async () => {
  const p = gateProbe([]);
  const stack = { repo: '/repo', target: 'lime/local', files: new Set(['a.txt']), chain: Promise.resolve(), pending: 1, tip: sha('f'), members: ['w0/first'], notes: ['w0/first: kept both'] };
  await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1', undefined, stack);
  assert.equal(p.resolved[0].base, sha('f'));
  assert.deepEqual(p.resolved[0].earlier, ['w0/first: kept both']);
  assert.equal(stack.tip, sha('9'));
  assert.deepEqual(stack.members, ['w0/first', 'w1/feature']);
  assert.deepEqual(stack.notes, ['w0/first: kept both', 'w1/feature: kept it']);
  assert.deepEqual(p.logs.find((l) => l.kind === 'gate-conflict-resolved')?.stackedOn, ['w0/first']);
});

test('the first done of a conflict stack resolves on the target tip', async () => {
  const p = gateProbe([]);
  const stack = { repo: '/repo', target: 'lime/local', files: new Set(['a.txt']), chain: Promise.resolve(), pending: 1, members: [], notes: [] };
  await p.h.resolveConflictAtGate(GATE_PLAN, CONFLICT, 'card-1', undefined, stack);
  assert.equal(p.resolved[0].base, BASE);
  assert.equal('earlier' in p.resolved[0], false);
  assert.equal(stack.tip, sha('9'));
});

test('conflicting dones that share a file join one stack; others get their own', () => {
  const h = hive(memoryHiveStore(), fakeGitRunner());
  const stackFor = (files, target = 'lime/local') => { const s = h.conflictStackFor('/repo', target, files); s.pending++; return s; };
  const a = stackFor(['x.ts']);
  assert.equal(stackFor(['y.ts', 'x.ts']), a);
  assert.deepEqual([...a.files], ['x.ts', 'y.ts']);
  assert.equal(stackFor(['y.ts']), a, 'a file a later member brought in joins too');
  const z = stackFor(['z.ts']);
  assert.notEqual(z, a);
  assert.notEqual(stackFor(['x.ts'], 'release'), a, 'another target is another stack');
  const unread = stackFor([]);
  assert.notEqual(unread, a);
  assert.equal(stackFor([]), unread, 'dones whose files could not be read share one stack');
});

test('a stack is kept while every resolved member still waits for its turn, and retired once one left the queue', () => {
  const h = hive(memoryHiveStore(), fakeGitRunner());
  const a = h.conflictStackFor('/repo', 'lime/local', ['x.ts']);
  a.members.push('w/a');
  a.tip = sha('1');
  h.campSuiteJobs.push({ branch: 'w/a', conflictHandled: true, repo: '/repo', target: 'lime/local', position: 1, run: async () => {} });
  assert.equal(h.conflictStackFor('/repo', 'lime/local', ['x.ts']), a);
  h.campSuiteJobs.length = 0;
  const next = h.conflictStackFor('/repo', 'lime/local', ['x.ts']);
  assert.notEqual(next, a);
  assert.equal(next.tip, undefined, 'the next done resolves on the target as it is now');
});

test('at most GATE_CONFLICT_STACKS_MAX early resolves run at once, and a finished one hands its slot on', async () => {
  const h = hive(memoryHiveStore(), fakeGitRunner());
  const settle = async () => { for (let i = 0; i < 20; i++) await null; };
  const release = [];
  let started = 0;
  const runs = Array.from({ length: GATE_CONFLICT_STACKS_MAX + 2 }, () => h.withConflictSlot(() => { started++; return new Promise((done) => { release.push(done); }); }));
  await settle();
  assert.equal(started, GATE_CONFLICT_STACKS_MAX);
  release[0]();
  await settle();
  assert.equal(started, GATE_CONFLICT_STACKS_MAX + 1);
  assert.equal(h.conflictResolvesActive, GATE_CONFLICT_STACKS_MAX);
  release[1]();
  await settle();
  for (const done of release) done();
  await Promise.all(runs);
  assert.equal(h.conflictResolvesActive, 0);
});

test('the default async git is the real adapter and setAsyncGit() with nothing restores it', () => {
  const h = new HiveManager(() => '/floor');
  assert.equal(h.asyncGit, nodeAsyncGit);
  h.setAsyncGit(fakeAsyncGit());
  h.setAsyncGit();
  assert.equal(h.asyncGit, nodeAsyncGit);
});
