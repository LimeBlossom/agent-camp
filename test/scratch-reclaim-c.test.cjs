'use strict';

// Scratch reclaim tests, part c (Unity cache, holding, citations, wiring, submodules). Floor lives in test-support/scratch-reclaim-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { git, put, commit, age, ageWorktree, deps, fixture, reclaim, libRemote, addSub, detachUnbranched, DAY, AGENT } = require('../test-support/scratch-reclaim-fixture.cjs');
const { scanLeftovers, findProjects, defaultBranch, LEFTOVER_IDLE_DAYS, SAFE_QUIET_MS } = loadTs('src/main/leftovers.ts');
const { worktreeIsGcSafe } = loadTs('src/main/git.ts');
const {
  reclaimUnityCaches, runReclaim, runScratchHolding, formatReclaim, vaultCitedScratchPaths, isProtected, realReclaimDeps,
  HOLD_IDLE_DAYS, PURGE_HELD_DAYS, HOLDING_DIR, SCRATCH_SCAN_DEPTH
} = loadTs('src/main/scratchReclaim.ts');
const { scratchWaits, DEFAULT_FINISHED_HOURS, DEFAULT_UNITY_CACHE_HOURS } = loadTs('src/shared/scratchWaits.ts');
const HOUR = DAY / 24;
const CACHE_IDLE_DAYS = scratchWaits().unityCacheMs / DAY;

// ── 5. lossless Unity cache reclaim ───────────────────────────────────────────

function unityTree(f, name) {
  const p = f.wt(name);
  put(p, 'Assets/a.cs');
  put(p, 'ProjectSettings/ProjectSettings.asset', 'PlayerSettings:\n  productName: Game\n');
  git(p, 'add', 'Assets', 'ProjectSettings');
  git(p, 'commit', '-qm', 'unity');
  detachUnbranched(f, p, name);
  put(p, 'Library/big.bin', 'x'.repeat(4096));
  put(p, 'Temp/t.bin');
  put(p, 'obj/o.bin');
  // A locked tree is never archived, so these tests see only the cache step.
  git(f.repo, 'worktree', 'lock', p);
  return p;
}

test('the clean-up deletes Library, Temp and obj in a Unity worktree idle over CACHE_IDLE_DAYS, even with local-only commits', async (t) => {
  const f = fixture(t);
  const u = unityTree(f, 'unity-old');
  age(u, CACHE_IDLE_DAYS + 2);
  ageWorktree(u, CACHE_IDLE_DAYS + 2);
  const { report, events } = await reclaim(f, { days: CACHE_IDLE_DAYS + 3 });
  assert.ok(fs.existsSync(u), 'the worktree itself stays (it has local-only commits)');
  for (const d of ['Library', 'Temp', 'obj']) assert.equal(fs.existsSync(path.join(u, d)), false, `${d} deleted`);
  assert.ok(fs.existsSync(path.join(u, 'Assets', 'a.cs')), 'source untouched');
  assert.equal(git(u, 'status', '--porcelain'), '', 'nothing tracked changed');
  const c = report.caches.find((x) => x.path === u);
  assert.ok(c && c.freedBytes > 0, 'freed bytes reported');
  assert.ok(events.some((e) => e.kind === 'leftover-cache-reclaimed' && e.path === u && e.freedBytes > 0));
  assert.match(formatReclaim(null, null, '/nowhere', report), /Reclaimed Unity caches in 1 idle worktree, .* GB freed/);
});

test('reclaimUnityCaches leaves Unity caches alone when the tree is recent, live, or cited, and in a dry run', async (t) => {
  const f = fixture(t);
  const fresh = unityTree(f, 'unity-fresh');
  const live = unityTree(f, 'unity-live');
  const cited = unityTree(f, 'unity-cited');
  const dry = unityTree(f, 'unity-dry');
  for (const p of [live, cited, dry]) { age(p, CACHE_IDLE_DAYS + 2); ageWorktree(p, CACHE_IDLE_DAYS + 2); }
  const now = Date.now() + (CACHE_IDLE_DAYS + 3) * DAY;
  // `fresh` keeps a Library written "now" relative to the clock.
  fs.utimesSync(path.join(fresh, 'Library'), new Date(now - HOUR), new Date(now - HOUR));
  ageWorktree(fresh, CACHE_IDLE_DAYS + 2);
  const agents = [{ id: 'w1', cwd: live }];
  const base = { scratchRoot: f.scratch, hiveRoot: path.join(f.scratch, 'no-hive'), agents, cited: [cited], nowMs: now, log: () => {} };
  const dryReport = await reclaimUnityCaches({ ...base, dryRun: true });
  assert.ok(fs.existsSync(path.join(dry, 'Library')), 'a dry run deletes nothing');
  assert.ok(dryReport.caches.some((c) => c.path === dry), 'but lists it');
  const report = await reclaimUnityCaches({ ...base, dryRun: false });
  for (const p of [fresh, live, cited]) {
    assert.ok(fs.existsSync(path.join(p, 'Library')), `${path.basename(p)} keeps Library`);
    assert.ok(!report.caches.some((c) => c.path === p));
  }
  assert.equal(fs.existsSync(path.join(dry, 'Library')), false);
});

/** A worktree on its own branch with unmerged work: scanLeftovers does not list it until it has sat idle for days. */
function unmergedUnity(f, name) {
  const p = f.wt(name);
  put(p, 'Assets/a.cs');
  put(p, 'ProjectSettings/ProjectSettings.asset', 'PlayerSettings:\n  productName: Game\n');
  git(p, 'add', 'Assets', 'ProjectSettings');
  git(p, 'commit', '-qm', 'unity');
  put(p, 'Assets/wip.cs', 'uncommitted\n');
  put(p, 'Library/big.bin');
  return p;
}

test('an unmerged Unity worktree the leftover scan does not list loses its Library after the default wait, and nothing else', async (t) => {
  const f = fixture(t);
  const u = unmergedUnity(f, 'unity-busy-branch');
  const early = await reclaim(f, { days: (DEFAULT_UNITY_CACHE_HOURS / 2) / 24 });
  assert.equal(early.report.caches.length, 0, 'kept inside the wait');
  const { report, list } = await reclaim(f, { days: (DEFAULT_UNITY_CACHE_HOURS + 1) / 24 });
  assert.equal(list.length, 0, 'the leftover scan does not list it');
  assert.deepEqual(report.caches.map((c) => c.path), [u]);
  assert.equal(fs.existsSync(path.join(u, 'Library')), false);
  assert.equal(fs.readFileSync(path.join(u, 'Assets', 'wip.cs'), 'utf8'), 'uncommitted\n', 'uncommitted work stays');
});

/** A hive whose queue folder `queue` holds one request with the text `body`. */
function hiveWith(f, queue, body) {
  const hive = path.join(f.root, 'hive');
  put(hive, path.join(queue, 'r1.json'), body);
  return hive;
}

// 2026-12-23: the 09:21 pass deleted the Library of projects whose runs (unity-576-red-r2, roster-stills-refresh-1,
// firebolt-film-plate-2 and others) had been queued since between 01:47 and 07:02; each run then imported everything again.
for (const queue of ['agents/a1/unity-requests', 'agents/a1/unity-requests/.running', 'unity-preflight/requests']) {
  test(`a project with a request in ${queue} keeps its Library however long the run waits`, async (t) => {
    const f = fixture(t);
    const u = unmergedUnity(f, 'unity-queued');
    const link = path.join(f.root, 'link');
    fs.symlinkSync(f.scratch, link);
    const hiveRoot = hiveWith(f, queue, JSON.stringify({ project: path.join(link, path.relative(f.scratch, u)) }));
    const { report } = await reclaim(f, { days: 3, hiveRoot });
    assert.deepEqual(report.caches, []);
    assert.ok(fs.existsSync(path.join(u, 'Library')));
    fs.rmSync(path.join(hiveRoot, queue, 'r1.json'));
    assert.deepEqual((await reclaim(f, { days: 3, hiveRoot })).report.caches.map((c) => c.path), [u], 'reclaimed once nothing waits');
  });
}

test('a request naming its project relative to the agent folder keeps that Library', async (t) => {
  const f = fixture(t);
  const u = unmergedUnity(f, 'unity-relative');
  const queue = 'agents/a1/unity-requests';
  const hiveRoot = hiveWith(f, queue, JSON.stringify({ project: ' unity-relative ' }));
  const agents = [{ id: 'a1', cwd: f.own }];
  assert.deepEqual((await reclaim(f, { days: 3, hiveRoot, agents })).report.caches, []);
  assert.ok(fs.existsSync(path.join(u, 'Library')));
  assert.deepEqual((await reclaim(f, { days: 3, hiveRoot, agents: [] })).report.caches, [], 'kept when the agent folder is unknown');
  fs.rmSync(path.join(hiveRoot, queue, 'r1.json'));
  assert.deepEqual((await reclaim(f, { days: 3, hiveRoot, agents })).report.caches.map((c) => c.path), [u], 'reclaimed once nothing waits');
});

test('a queue with a request that cannot be read keeps every Library', async (t) => {
  const f = fixture(t);
  const u = unmergedUnity(f, 'unity-unknown');
  const { report } = await reclaim(f, { days: 3, hiveRoot: hiveWith(f, 'agents/a1/unity-requests', '{"project": ') });
  assert.deepEqual(report.caches, []);
  assert.ok(fs.existsSync(path.join(u, 'Library')));
});

test('a finished worktree with a Unity request waiting is not removed', async (t) => {
  const f = fixture(t);
  const w = f.wt('finished');
  commit(w, 'a.txt', 'x');
  f.land('finished');
  age(w, 5); ageWorktree(w, 5);
  const { report } = await reclaim(f, { days: 5, hiveRoot: hiveWith(f, 'agents/a1/unity-requests', JSON.stringify({ project: w })) });
  assert.deepEqual([...report.removed, ...report.archived], []);
  assert.ok(fs.existsSync(w));
  assert.equal((await reclaim(f, { days: 5 })).report.removed.length, 1, 'removed when nothing waits');
});

test('a Unity run dated only by Library/ArtifactDB keeps the cache', async (t) => {
  const f = fixture(t);
  const u = unmergedUnity(f, 'unity-ran');
  put(u, 'Library/ArtifactDB');
  const days = (DEFAULT_UNITY_CACHE_HOURS + 1) / 24;
  const ran = new Date(Date.now() + days * DAY - HOUR);
  fs.utimesSync(path.join(u, 'Library', 'ArtifactDB'), ran, ran);
  const { report } = await reclaim(f, { days });
  assert.equal(report.caches.length, 0);
  assert.ok(fs.existsSync(path.join(u, 'Library')));
});

test('a live run out of time starts no cache delete; a dry run still lists every one', async (t) => {
  const f = fixture(t);
  const u = unmergedUnity(f, 'unity-late');
  const base = { scratchRoot: f.scratch, hiveRoot: path.join(f.scratch, 'no-hive'), agents: [], cited: [], nowMs: Date.now() + DAY, cacheBudgetMs: 0, log: () => {} };
  assert.deepEqual((await reclaimUnityCaches({ ...base, dryRun: true })).caches.map((c) => c.path), [u]);
  assert.equal((await reclaimUnityCaches({ ...base, dryRun: false })).caches.length, 0);
  assert.ok(fs.existsSync(path.join(u, 'Library')));
});

test('scratchCleanup hours set both waits; a bad value falls back to its default', async (t) => {
  assert.deepEqual(scratchWaits({ finishedHours: 6, unityCacheHours: 1 }), { finishedMs: 6 * HOUR, unityCacheMs: HOUR });
  const dflt = { finishedMs: DEFAULT_FINISHED_HOURS * HOUR, unityCacheMs: DEFAULT_UNITY_CACHE_HOURS * HOUR };
  for (const bad of [0, -1, 0.1, NaN, Infinity, 1e9, '3', null]) assert.deepEqual(scratchWaits({ finishedHours: bad, unityCacheHours: bad }), dflt, String(bad));
  const f = fixture(t);
  const u = unmergedUnity(f, 'unity-long-wait');
  const { report } = await reclaim(f, { days: 5 / 24, waits: scratchWaits({ unityCacheHours: 10 }) });
  assert.equal(report.caches.length, 0);
  assert.ok(fs.existsSync(path.join(u, 'Library')));
});

// ── 7. non-git scratch: hold, then purge ──────────────────────────────────────

function holdFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-hold-'));
  t.after(() => rmTree(root));
  const scratch = path.join(root, 'scratch');
  const own = path.join(scratch, AGENT);
  fs.mkdirSync(own, { recursive: true });
  return { root, scratch, own };
}

test('runScratchHolding moves idle non-git scratch to a dated holding folder, then purges it after a second window', async (t) => {
  const h = holdFixture(t);
  put(h.own, 'old-clips/a.mp4');
  put(h.own, 'old-log.txt');
  put(h.own, 'recent/b.txt');
  age(path.join(h.own, 'old-clips'), HOLD_IDLE_DAYS + 1);
  age(path.join(h.own, 'old-log.txt'), HOLD_IDLE_DAYS + 1);
  const now = Date.now();
  const events = [];
  const opts = { scratchRoot: h.scratch, hiveRoot: path.join(h.scratch, 'no-hive'), agentIds: [AGENT], agents: [], cited: [], dryRun: false, nowMs: now, log: (e) => events.push(e) };
  const first = await runScratchHolding(opts);
  const day = new Date(now).toISOString().slice(0, 10);
  const heldClips = path.join(h.scratch, HOLDING_DIR, day, AGENT, 'old-clips');
  assert.equal(fs.existsSync(path.join(h.own, 'old-clips')), false, 'moved out');
  assert.ok(fs.existsSync(path.join(heldClips, 'a.mp4')), 'into the dated holding folder');
  assert.ok(fs.existsSync(path.join(h.scratch, HOLDING_DIR, day, AGENT, 'old-log.txt')));
  assert.ok(fs.existsSync(path.join(h.own, 'recent', 'b.txt')), 'recent work stays');
  assert.deepEqual(first.held.map((x) => x.from).sort(), [path.join(h.own, 'old-clips'), path.join(h.own, 'old-log.txt')].sort());
  assert.equal(first.purged.length, 0, 'never moved and deleted in one step');
  assert.ok(events.some((e) => e.kind === 'scratch-held' && e.from === path.join(h.own, 'old-clips') && e.to === heldClips));

  const early = await runScratchHolding({ ...opts, nowMs: now + (PURGE_HELD_DAYS - 1) * DAY });
  assert.equal(early.purged.length, 0);
  assert.ok(fs.existsSync(heldClips), 'still held inside the second window');

  const late = await runScratchHolding({ ...opts, nowMs: now + (PURGE_HELD_DAYS + 1) * DAY });
  assert.ok(late.purged.some((x) => x.path === heldClips));
  assert.equal(fs.existsSync(heldClips), false, 'deleted after the second window');
  assert.ok(events.some((e) => e.kind === 'scratch-purged' && e.path === heldClips));
});

test('runScratchHolding never moves git work, a live cwd, an open card\'s path, a cited path or a parent of one, and a dry run moves nothing', async (t) => {
  const h = holdFixture(t);
  put(h.own, 'has-repo/inner/Repo/f.txt');
  git(path.join(h.own, 'has-repo/inner/Repo'), 'init', '-q');
  put(h.own, 'has-worktree-file/wt/.git', 'gitdir: /somewhere/.git/worktrees/wt\n');
  put(h.own, 'live/x.txt');
  put(h.own, 'cited/x.txt');
  put(h.own, 'parent/child/x.txt');
  put(h.own, 'dry/x.txt');
  put(h.own, 'carded/x.txt');
  for (const n of ['has-repo', 'has-worktree-file', 'live', 'cited', 'parent', 'dry', 'carded']) age(path.join(h.own, n), HOLD_IDLE_DAYS + 1);
  const base = {
    scratchRoot: h.scratch, hiveRoot: path.join(h.scratch, 'no-hive'), agentIds: [AGENT], agents: [{ id: 'w1', cwd: path.join(h.own, 'live') }],
    tasks: [{ id: 'c1', status: 'doing', notes: `output in ${path.join(h.own, 'carded')}` }],
    cited: [path.join(h.own, 'cited'), path.join(h.own, 'parent', 'child', 'x.txt')], nowMs: Date.now(), log: () => {}
  };
  const dry = await runScratchHolding({ ...base, dryRun: true });
  assert.deepEqual(dry.held.map((x) => path.basename(x.from)), ['dry']);
  assert.ok(fs.existsSync(path.join(h.own, 'dry')), 'dry run moved nothing');
  const live = await runScratchHolding({ ...base, dryRun: false });
  assert.deepEqual(live.held.map((x) => path.basename(x.from)), ['dry']);
  for (const n of ['has-repo', 'has-worktree-file', 'live', 'cited', 'parent', 'carded']) assert.ok(fs.existsSync(path.join(h.own, n)), `${n} stays`);
  assert.deepEqual(live.protected.map((p) => path.basename(p)).sort(), ['cited', 'parent']);
});

test('runScratchHolding only touches registered agents\' folders, never the holding folder or other roots', async (t) => {
  const h = holdFixture(t);
  put(h.scratch, 'unowned-pre-hive/old/x.txt');
  put(h.scratch, 'loose.log');
  age(path.join(h.scratch, 'unowned-pre-hive'), HOLD_IDLE_DAYS + 1);
  age(path.join(h.scratch, 'loose.log'), HOLD_IDLE_DAYS + 1);
  const r = await runScratchHolding({ scratchRoot: h.scratch, hiveRoot: path.join(h.scratch, 'no-hive'), agentIds: [AGENT], agents: [], cited: [], dryRun: false, nowMs: Date.now(), log: () => {} });
  assert.equal(r.held.length, 0);
  assert.ok(fs.existsSync(path.join(h.scratch, 'unowned-pre-hive', 'old', 'x.txt')));
  assert.ok(fs.existsSync(path.join(h.scratch, 'loose.log')));
});

// ── 7b. the scan reaches deeper under agent scratch roots ─────────────────────

test('findProjects descends SCRATCH_SCAN_DEPTH under an agent scratch root, and only 2 elsewhere', async (t) => {
  const h = holdFixture(t);
  const deep = path.join(h.own, 'reel', 'projects', 'nested');
  fs.mkdirSync(deep, { recursive: true });
  git(deep, 'init', '-q');
  assert.ok(SCRATCH_SCAN_DEPTH >= 4);
  assert.deepEqual((await findProjects([h.scratch])).repos, [], 'the default depth misses it');
  assert.deepEqual((await findProjects([{ path: h.scratch, depth: SCRATCH_SCAN_DEPTH }])).repos, [deep]);
});

// ── 8. vault citations ───────────────────────────────────────────────────────

test('vaultCitedScratchPaths reads every spelling of a cited scratch path, expands braces and skips bare roots', (t) => {
  const h = holdFixture(t);
  const vault = path.join(h.root, 'Vault');
  put(vault, '.obsidian/app.json', '{}');
  put(vault, 'Game/Doggos.md', 'Backup in `~/.hive-scratch/grookey-x/DoggosInDungeon-grookey-aggro-vscode-backup` stays.\n');
  put(vault, 'Notes/a.md', [
    'See /media/x/Programming/.hive-scratch/w1-abc123/reel-capture-20261010/builds/, and',
    'logs at .hive-scratch/w1-abc123/unity-results/title-shot-{1,3}/{result.json,unity.log}.',
    'Agents keep files under .hive-scratch/<agent-id>/ and .hive-scratch/w1-abc123/ by rule.',
    'Bare .hive-scratch/ is the root.'
  ].join('\n'));
  put(vault, '.obsidian/ignored.md', '.hive-scratch/w1-abc123/never-read');
  const got = vaultCitedScratchPaths([vault], h.scratch, [AGENT, 'grookey-x']).sort();
  assert.deepEqual(got, [
    path.join(h.scratch, 'grookey-x', 'DoggosInDungeon-grookey-aggro-vscode-backup'),
    path.join(h.scratch, AGENT, 'reel-capture-20261010', 'builds'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-1', 'result.json'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-1', 'unity.log'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-3', 'result.json'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-3', 'unity.log')
  ].sort());
});

test('isProtected: a cited path, anything inside it and every parent of it, but not a sibling', () => {
  const cited = ['/s/a/reel/builds'];
  assert.equal(isProtected('/s/a/reel/builds', cited), true);
  assert.equal(isProtected('/s/a/reel/builds/x.mp4', cited), true);
  assert.equal(isProtected('/s/a/reel', cited), true);
  assert.equal(isProtected('/s/a/reel-old', cited), false);
  assert.equal(isProtected('/s/a/other', cited), false);
});

// ── wiring ───────────────────────────────────────────────────────────────────

test('the ops standup runs the reclaim and holding steps live, with vault citations, before formatting', () => {
  const scan = fs.readFileSync(path.join(__dirname, '..', 'src/main/standupScan.ts'), 'utf8');
  const body = scan.slice(scan.indexOf('export async function scanForStandup('), scan.indexOf('export function runStandupScanOffMain('));
  assert.match(body, /runReclaim\(/);
  assert.match(body, /runScratchHolding\(/);
  assert.match(body, /vaultCitedScratchPaths\(/);
  assert.match(body, /SCRATCH_SCAN_DEPTH/);
  assert.doesNotMatch(body, /dryRun:\s*true/, 'the scheduled step is live; dry runs are for the review script');
  assert.match(body, /formatReclaim\(/);
  const src = indexSource();
  const standup = src.slice(src.indexOf('function sendOpsStandup('), src.indexOf('function sendOpsStandupWith('));
  assert.match(standup, /hiveScratchRoot\(\)/);
  assert.match(standup, /runStandupScanOffMain\(/, 'the scan runs in the standup child, off Camp\'s main thread');
  const withBody = src.slice(src.indexOf('function sendOpsStandupWith('), src.indexOf('\n}\n', src.indexOf('function sendOpsStandupWith(')));
  assert.match(withBody, /body: top \+/, 'the scratch clean-up, led by work not on the remote, opens the standup');
});

test('formatReclaim points at log.jsonl only for live actions it logged, never in a dry run or for skips', () => {
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const report = (dryRun) => ({
    dryRun, kept: [], protected: [], failed: [], archived: [],
    removed: many(25, (i) => ({ path: `/s/a/wt${i}`, of: '/r', head: 'abc', sizeBytes: 1 })),
    skipped: many(25, (i) => ({ path: `/s/a/sk${i}`, owner: 'a', why: ['in use'] }))
  });
  const sections = (text) => text.split(/\n(?=[A-Z])/);
  const live = sections(formatReclaim(report(false), null, ''));
  assert.match(live.find((s) => s.startsWith('Removed')), /and 5 more \(log\.jsonl has each\)/);
  assert.doesNotMatch(live.find((s) => s.startsWith('Pushed worktrees')), /log\.jsonl/);
  assert.doesNotMatch(formatReclaim(report(true), null, ''), /log\.jsonl/);
});

// ── submodules: a worktree holding submodules is removed by the cleanup ──────
test('runReclaim removes a merged, clean worktree that holds a submodule whose commits are pushed', async (t) => {
  const f = fixture(t);
  const remote = libRemote(f);
  const done = f.wt('done');
  addSub(done, remote);
  const head = git(done, 'rev-parse', 'HEAD');
  f.land('done');
  const { report } = await reclaim(f);
  assert.equal(fs.existsSync(done), false, 'the worktree is gone');
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/done'), head, 'the branch ref is kept');
  assert.deepEqual(report.removed.map((r) => r.path), [done]);
  assert.deepEqual(report.failed, []);
});

test('runReclaim keeps a worktree whose submodule holds an ignored file, even one identical to main\'s, and names it', async (t) => {
  const f = fixture(t);
  const remote = libRemote(f);
  const done = f.wt('done');
  addSub(done, remote);
  const sub = path.join(done, 'libs', 'sub');
  fs.appendFileSync(path.resolve(sub, git(sub, 'rev-parse', '--git-path', 'info/exclude')), 'notes.dat\n');
  f.land('done');
  // A submodule gitdir has no commondir, so there is no main copy to compare with: identical bytes hold too.
  put(f.repo, 'libs/sub/notes.dat', 'same\n');
  put(sub, 'notes.dat', 'same\n');
  fs.utimesSync(path.join(sub, 'notes.dat'), new Date(0), new Date(0));
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(path.join(sub, 'notes.dat')), 'the worktree and the file stay');
  assert.deepEqual(report.removed, []);
  const named = [...report.skipped, ...report.failed].map((e) => JSON.stringify(e));
  assert.ok(named.some((s) => s.includes('notes.dat')), named.join('\n'));
});

test('runReclaim keeps a worktree whose submodule holds a commit no remote has', async (t) => {
  const f = fixture(t);
  const remote = libRemote(f);
  const done = f.wt('done');
  addSub(done, remote);
  commit(path.join(done, 'libs', 'sub'), 'local-only.txt');
  git(done, 'add', 'libs/sub');
  git(done, 'commit', '-qm', 'bump submodule');
  f.land('done');
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(done), 'the worktree stays');
  assert.equal(report.removed.length, 0);
  const named = [...report.skipped, ...report.failed].map((e) => JSON.stringify(e));
  assert.ok(named.some((s) => /not on any remote/.test(s)), named.join('\n'));
});

