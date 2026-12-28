'use strict';

// The hourly clean-up frees idle Unity caches before the leftover scan starts, and a scan that is killed is logged
// and named in the standup. A scan that outlived its 15 minutes used to free nothing and say nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { put, age, ageWorktree, fixture, AGENT: OWNER } = require('../test-support/scratch-reclaim-fixture.cjs');

const leftovers = loadTs('src/main/leftovers.ts');
const tmpSweep = loadTs('src/main/tmpWorktreeSweep.ts');
const scratchReclaim = loadTs('src/main/scratchReclaim.ts');
const { scanForStandup,runStandupScanOffMain } = loadTs('src/main/standupScan.ts');

const IDLE_DAYS = 2;
const AGENT = 'w1-standup-cache';

/** A Unity checkout whose commit, index and Library are all IDLE_DAYS old. */
function idleUnityCheckout(dir) {
  put(dir, 'Assets/a.cs');
  put(dir, 'ProjectSettings/ProjectSettings.asset', 'PlayerSettings:\n  productName: Game\n');
  const when = new Date(Date.now() - IDLE_DAYS * 86_400_000).toISOString();
  const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', dir, ...args], { env, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', 'Assets', 'ProjectSettings');
  git('commit', '-qm', 'unity');
  put(dir, 'Library/big.bin');
  age(dir, IDLE_DAYS);
}

function replaceExport(t, mod, name, value) {
  const real = mod[name];
  mod[name] = value;
  t.after(() => { mod[name] = real; });
}

test('a leftover scan that never finishes does not stop the cache step clearing an idle Library', async (t) => {
  const base = makeTempDir(t, 'md-standup-cache-');
  const scratch = path.join(base, 'scratch');
  const game = path.join(scratch, AGENT, 'game');
  const hiveRoot = path.join(base, 'hive');
  idleUnityCheckout(game);
  put(hiveRoot, 'registry.json', JSON.stringify({ agents: { [AGENT]: { name: 'Tester', cwd: base } } }));
  put(hiveRoot, 'tasks.json', JSON.stringify({ tasks: [] }));

  replaceExport(t, tmpSweep, 'sweepTmpWorktrees', () => {});
  let scanStarted;
  const started = new Promise((resolve) => { scanStarted = resolve; });
  replaceExport(t, leftovers, 'scanLeftovers', (_roots, _names, opts) => {
    opts.onPhase?.('finding projects');
    scanStarted();
    return new Promise(() => {});
  });

  const progress = [];
  const row = await new Promise((resolve, reject) => {
    scanForStandup(
      { hiveRoot, registeredRepos: [], scratchRoot: scratch, home: base, strayDirs: [] },
      (r) => { if (r.kind === 'leftover-cache-reclaimed') resolve(r); },
      (p) => progress.push(p)
    ).then(() => reject(new Error('the hung scan finished')), reject);
  });
  assert.equal(row.path, game);
  assert.equal(fs.existsSync(path.join(game, 'Library')), false, 'the idle Library is gone');
  assert.ok(fs.existsSync(path.join(game, 'Assets', 'a.cs')), 'the source stays');

  await started;
  const last = progress.at(-1);
  assert.equal(last.step, 'finding projects', 'progress names the part of the scan it is in');
  assert.match(last.head ?? '', /Reclaimed Unity caches in 1 idle worktree/, 'what was freed is reported before the scan ends');
});

function runChild(t, source, opts = {}) {
  const dir = makeTempDir(t, 'md-standup-killed-');
  const script = path.join(dir, 'child.cjs');
  fs.writeFileSync(script, source);
  const rows = [];
  return runStandupScanOffMain(
    { hiveRoot: dir, registeredRepos: [], scratchRoot: dir, home: dir, strayDirs: [] },
    (row) => rows.push(row),
    { script, execPath: process.execPath, ...opts }
  ).then((result) => ({ result, rows }));
}

/** The standup head when the vault reads listed in `failing` (1 = before the cache step, 2 = before the removals) throw. */
async function headWithFailedReads(t, failing, throwing = {}) {
  const base = makeTempDir(t, 'md-standup-cited-');
  const scratch = path.join(base, 'scratch');
  const hiveRoot = path.join(base, 'hive');
  fs.mkdirSync(scratch, { recursive: true });
  put(hiveRoot, 'registry.json', JSON.stringify({ agents: {} }));
  put(hiveRoot, 'tasks.json', JSON.stringify({ tasks: [] }));
  replaceExport(t, tmpSweep, 'sweepTmpWorktrees', () => {});
  replaceExport(t, leftovers, 'scanLeftovers', async () => []);
  const ran = [];
  let reads = 0;
  replaceExport(t, scratchReclaim, 'vaultCitedScratchPaths', () => {
    reads++;
    if (failing.includes(reads)) throw new Error('ENOENT: note.md');
    return [];
  });
  for (const name of ['reclaimUnityCaches', 'runReclaim', 'runScratchHolding']) {
    replaceExport(t, scratchReclaim, name, async () => {
      if (throwing[name]) throw throwing[name];
      ran.push(name);
      return null;
    });
  }
  const { head } = await scanForStandup({ hiveRoot, registeredRepos: [], scratchRoot: scratch, home: base, strayDirs: [] }, () => {});
  return { head: head ?? '', ran };
}

test('a cache step that throws is named in the head and the later steps still run', async (t) => {
  const { head, ran } = await headWithFailedReads(t, [], { reclaimUnityCaches: new Error('EACCES: Library') });
  assert.deepEqual(ran, ['runReclaim', 'runScratchHolding']);
  assert.match(head, /^Unity cache clean-up failed: EACCES: Library\./);
});

test('a vault read that fails only before the cache step reports only the cache step as skipped', async (t) => {
  const { head, ran } = await headWithFailedReads(t, [1]);
  assert.deepEqual(ran, ['runReclaim', 'runScratchHolding']);
  assert.match(head, /^Unity cache clean-up skipped: the vault could not be read .*ENOENT/);
  assert.equal(head.match(/ skipped: /g).length, 1, 'the steps that ran are not called skipped');
});

test('a vault read that fails only after the scan reports only the removal steps as skipped', async (t) => {
  const { head, ran } = await headWithFailedReads(t, [2]);
  assert.deepEqual(ran, ['reclaimUnityCaches']);
  assert.match(head, /^Finished worktree and idle scratch clean-up skipped: /);
  assert.equal(head.match(/ skipped: /g).length, 1);
});

/** Runs the real removal passes over a real scan until `until` says stop, and returns every progress message. */
function progressUntil(f, t, until) {
  put(path.join(f.root, 'hive'), 'registry.json', JSON.stringify({ agents: { [OWNER]: { name: 'Tester', cwd: f.repo } } }));
  put(path.join(f.root, 'hive'), 'tasks.json', JSON.stringify({ tasks: [] }));
  replaceExport(t, tmpSweep, 'sweepTmpWorktrees', () => {});
  const progress = [];
  return new Promise((resolve, reject) => {
    scanForStandup(
      { hiveRoot: path.join(f.root, 'hive'), registeredRepos: [f.repo], scratchRoot: f.scratch, home: f.root, strayDirs: [] },
      () => {},
      (p) => { progress.push(p); if (until(p)) resolve(progress); }
    ).then(() => resolve(progress), reject);
  });
}

/** An idle worktree with uncommitted work, so the clean-up archives it before removing it. */
function dirtyIdleWorktree(f, name) {
  const p = f.wt(name);
  put(p, 'notes.txt');
  // The scan lists unlanded work only once nothing has touched it for this long.
  const days = leftovers.LEFTOVER_IDLE_DAYS + 1;
  const when = new Date(Date.now() - days * 86_400_000).toISOString();
  const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', p, ...args], { env, stdio: 'ignore' });
  git('add', 'notes.txt');
  git('commit', '-qm', 'notes');
  // Uncommitted work is what gets archived; a clean tree only loses its folder and keeps its branch.
  put(p, 'wip.txt');
  age(p, days);
  ageWorktree(p, days);
  return p;
}

test('a holding pass that hangs still reports the worktree archived before it', async (t) => {
  const f = fixture(t);
  const wt = dirtyIdleWorktree(f, 'dirty');
  replaceExport(t, scratchReclaim, 'runScratchHolding', () => new Promise(() => {}));
  const progress = await progressUntil(f, t, (p) => p.step === 'holding idle scratch');
  assert.equal(fs.existsSync(wt), false, 'the worktree is gone, so no later standup can list it');
  assert.match(progress.at(-1).head, /Archived 1 checkout/);
  assert.ok(progress.at(-1).head.includes('dirty'), progress.at(-1).head);
});

test('each removal reaches the progress head before its pass ends', async (t) => {
  const f = fixture(t);
  const game = path.join(f.own, 'game');
  idleUnityCheckout(game);
  dirtyIdleWorktree(f, 'dirty');
  const idle = path.join(f.own, 'old-output');
  put(idle, 'out.bin');
  age(idle, scratchReclaim.HOLD_IDLE_DAYS + 1);

  const progress = await progressUntil(f, t, () => false);
  const during = (step) => progress.filter((p) => p.step === step).map((p) => p.head ?? '').join('\n');
  assert.match(during('freeing Unity caches'), /Reclaimed Unity caches in 1 idle worktree/);
  assert.match(during('removing finished worktrees'), /Archived 1 checkout/);
  assert.match(during('holding idle scratch'), /Moved 1 idle scratch item/);
});

test('a killed scan logs its step and the standup problem says so, with what was done first in the head', async (t) => {
  const progress = { step: 'checking worktrees', head: 'Reclaimed Unity caches in 3 idle worktrees' };
  const { result, rows } = await runChild(t,
    `process.send({ type: 'progress', progress: ${JSON.stringify(progress)} }, () => process.kill(process.pid, 'SIGKILL'));\n`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'standup-scan-killed');
  assert.equal(rows[0].step, 'checking worktrees');
  assert.equal(rows[0].signal, 'SIGKILL');
  assert.equal(rows[0].timedOut, false);
  assert.equal(typeof rows[0].afterMs, 'number');
  assert.match(result.killed, /cut short at .+: it was killed after \d+ min while checking worktrees/);
  assert.equal(result.head, 'Reclaimed Unity caches in 3 idle worktrees');
  assert.equal(result.leftovers, null);
});

test('a scan that outlives its timeout is killed, logged and named as a standup problem', async (t) => {
  // The listener holds the ipc channel open, so only the timeout ends this child.
  const { result, rows } = await runChild(t, "process.on('message', () => {});\n", { timeoutMs: 1 });
  assert.deepEqual(rows.map((r) => [r.kind, r.timedOut]), [['standup-scan-killed', true]]);
  assert.match(result.killed, /cut short/);
});
