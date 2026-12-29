'use strict';

/** Card camp-low-disk-guard: the guard's cache pass (the standup scan child with cachesOnly), the wait the standup's
 *  own cache step uses, and the one slot both share. */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { until } = require('../test-support/wait.cjs');
const { put, age, git } = require('../test-support/scratch-reclaim-fixture.cjs');
const { GB, UNREADABLE } = require('../test-support/low-disk-fixture.cjs');

const leftovers = loadTs('src/main/leftovers.ts');
const tmpSweep = loadTs('src/main/tmpWorktreeSweep.ts');
const scratchReclaim = loadTs('src/main/scratchReclaim.ts');
const { scanForStandup, runStandupScanOffMain } = loadTs('src/main/standupScan.ts');

const AGENT = 'w1-low-disk';
const LOW = 200;
const KILL_AFTER_MS = 50;
const HOUR_MS = 3_600_000;

function replaceExport(t, mod, name, value) {
  const real = mod[name];
  mod[name] = value;
  t.after(() => { mod[name] = real; });
}

/** A hive and a scratch root of Unity checkouts, each idle for its number of hours. The rest of the standup is stubbed. */
function drive(t, idleHours, { agents = {}, cited = () => [] } = {}) {
  const base = makeTempDir(t, 'md-low-disk-pass-');
  const scratch = path.join(base, 'scratch');
  const hiveRoot = path.join(base, 'hive');
  const at = (name) => path.join(scratch, AGENT, name);
  for (const [name, hours] of Object.entries(idleHours)) {
    const dir = at(name);
    put(dir, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6\n');
    put(dir, 'ProjectSettings/ProjectSettings.asset', 'PlayerSettings:\n  productName: Game\n');
    put(dir, 'Assets/a.cs');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', 'Assets', 'ProjectSettings');
    const when = new Date(Date.now() - hours * HOUR_MS).toISOString();
    childProcess.execFileSync('git', ['-C', dir, 'commit', '-qm', 'unity'], { env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
    put(dir, 'Library/big.bin');
    age(dir, hours / 24);
  }
  const rows = Object.fromEntries(Object.entries({ [AGENT]: base, ...agents }).map(([id, cwd]) => [id, { name: id, cwd: cwd.startsWith('/') ? cwd : at(cwd) }]));
  put(hiveRoot, 'registry.json', JSON.stringify({ agents: rows }));
  put(hiveRoot, 'tasks.json', JSON.stringify({ tasks: [] }));
  const scans = [];
  replaceExport(t, leftovers, 'scanLeftovers', async () => { scans.push('leftovers'); return []; });
  replaceExport(t, tmpSweep, 'sweepTmpWorktrees', () => { scans.push('tmp'); });
  replaceExport(t, scratchReclaim, 'vaultCitedScratchPaths', () => cited(at));
  const freed = [];
  return {
    at, hiveRoot, scans, freed,
    has: (name) => fs.existsSync(path.join(at(name), 'Library')),
    scan: (input = {}, free = LOW) => scanForStandup(
      { hiveRoot, registeredRepos: [], scratchRoot: scratch, home: base, strayDirs: [], ...input },
      (r) => { if (r.kind === 'leftover-cache-reclaimed') freed.push(path.basename(r.path)); },
      () => {},
      typeof free === 'function' ? free : () => free * GB
    )
  };
}

test('below the first limit one cache pass runs with the short wait, oldest first', async (t) => {
  // The names sort the other way round from the ages.
  const d = drive(t, { a: 1, b: 5, c: 3, fresh: 0.1 });
  await d.scan({ cachesOnly: true });
  assert.deepEqual(d.freed, ['b', 'c', 'a']);
  assert.ok(d.has('fresh'), 'a checkout inside the short wait keeps its Library');
  assert.ok(fs.existsSync(path.join(d.at('a'), 'Assets', 'a.cs')), 'the source stays');
  assert.deepEqual(d.scans, [], 'the pass runs the cache step alone');
});

test('the guard pass uses the shorter of cacheWaitHours and scratchCleanup.unityCacheHours', async (t) => {
  const d = drive(t, { idle: 1 });
  await d.scan({ cachesOnly: true, lowDisk: { cacheWaitHours: 1.5 } });
  assert.ok(d.has('idle'), 'cacheWaitHours is read');
  await d.scan({ cachesOnly: true, lowDisk: { cacheWaitHours: 3 }, scratchCleanup: { unityCacheHours: 0.75 } });
  assert.equal(d.has('idle'), false, 'the guard never lengthens a wait');
  assert.deepEqual(d.scans, [], 'the pass runs the cache step alone');
});

test('the guard pass keeps cited, in-use and Unity-queued checkouts', async (t) => {
  const d = drive(t, { cited: 5, used: 5, queued: 5, idle: 5 }, { agents: { 'w2-in-it': 'used' }, cited: (at) => [at('cited')] });
  put(d.hiveRoot, 'agents/a1/unity-requests/r1.json', JSON.stringify({ project: d.at('queued') }));
  await d.scan({ cachesOnly: true });
  assert.deepEqual(d.freed, ['idle']);
  for (const name of ['cited', 'used', 'queued']) assert.ok(d.has(name), name);
  assert.deepEqual(d.scans, [], 'the pass runs the cache step alone');
});

test('an unreadable vault skips the guard pass', async (t) => {
  const d = drive(t, { idle: 5 }, { cited: () => { throw new Error('EACCES'); } });
  const r = await d.scan({ cachesOnly: true });
  assert.ok(d.has('idle'));
  assert.match(r.head, /vault could not be read/);
  assert.deepEqual(d.scans, []);
});

test('the standup cache step uses the short wait below the first limit', async (t) => {
  const d = drive(t, { idle: 1 });
  await d.scan({}, LOW);
  assert.equal(d.has('idle'), false);
  assert.ok(d.scans.includes('leftovers'), 'the standup still runs its whole scan');
});

test('the standup cache step uses the normal wait above the limit or when unreadable', async (t) => {
  const d = drive(t, { idle: 1, old: 5 });
  await d.scan({}, 500);
  assert.deepEqual(d.freed, ['old']);
  for (const [name, free] of UNREADABLE) {
    await d.scan({}, free);
    assert.ok(d.has('idle'), name);
  }
  await d.scan({ lowDisk: { cacheBelowGb: 600 } }, 500);
  assert.equal(d.has('idle'), false, 'the limit comes from lowDisk.cacheBelowGb');
});

// Design review round 2 leftover.
test('the standup cache step uses the normal wait while lowDisk is disabled', async (t) => {
  const d = drive(t, { idle: 1 });
  await d.scan({ lowDisk: { enabled: false } }, LOW);
  assert.ok(d.has('idle'));
  await d.scan({ lowDisk: { enabled: true } }, LOW);
  assert.equal(d.has('idle'), false);
});

/** Scan children that end when told to, and a count of the ones started. */
function children(t) {
  const dir = makeTempDir(t, 'md-low-disk-slot-');
  const script = path.join(dir, 'child.js');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const { go } = JSON.parse(process.argv[2]);
    const wait = setInterval(() => {
      if (!fs.existsSync(go)) return;
      clearInterval(wait);
      process.send({ type: 'result', result: { leftovers: null, cleanup: false, head: go, killed: null } }, () => process.exit(0));
    }, 20);
  `);
  const kids = [];
  const spawn = childProcess.spawn;
  replaceExport(t, childProcess, 'spawn', (...a) => { const kid = spawn(...a); kids.push(kid); return kid; });
  t.after(() => { for (const kid of kids) kid.kill(); }); // a failed assertion leaves children waiting for their go
  const go = (name) => path.join(dir, name);
  return {
    started: () => kids.length,
    run: (name, opts = {}) => runStandupScanOffMain({ go: go(name) }, () => {}, { script, ...opts }),
    release: (name) => fs.writeFileSync(go(name), ''),
    head: go
  };
}

test('the guard skips its pass while the standup scan runs', async (t) => {
  const c = children(t);
  const standup = c.run('standup');
  await until(() => c.started() === 1);
  c.release('guard'); // a child started by mistake ends at once
  assert.equal(await c.run('guard', { ifBusy: 'skip' }), null);
  assert.equal(c.started(), 1);
  c.release('standup');
  assert.equal((await standup).head, c.head('standup'));
  assert.equal((await c.run('guard', { ifBusy: 'skip' })).head, c.head('guard'), 'the slot is free again');
});

test('the standup scan waits for a running guard pass', async (t) => {
  const c = children(t);
  const guard = c.run('guard', { ifBusy: 'skip' });
  await until(() => c.started() === 1);
  c.release('standup');
  const standup = c.run('standup');
  await new Promise((r) => setImmediate(r));
  assert.equal(c.started(), 1, 'the standup starts no child beside the pass');
  c.release('guard');
  await guard;
  assert.equal((await standup).head, c.head('standup'));
  assert.equal(c.started(), 2);
});

test('a killed scan child frees the scan slot', async (t) => {
  const c = children(t);
  c.release('guard');
  const hung = c.run('hung', { timeoutMs: KILL_AFTER_MS });
  assert.equal(await c.run('guard', { ifBusy: 'skip' }), null, 'the hung child holds the slot');
  assert.ok((await hung).killed);
  await assert.rejects(c.run('unstartable', { execPath: '/nonexistent/node' }));
  assert.equal((await c.run('guard', { ifBusy: 'skip' }))?.head, c.head('guard'));
});
