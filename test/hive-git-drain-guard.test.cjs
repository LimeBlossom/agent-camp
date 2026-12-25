'use strict';
// Guard for test-support/hive-git-drain.cjs: removing a hive folder ends the hive git still working in it, and no test
// hive is built or removed in a way that goes around that.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { until } = require('../test-support/wait.cjs');

const ROOT = path.join(__dirname, '..');
const alive = (pid) => {
  try { return !/^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};

test('removing a hive folder first ends the commit running in it', { skip: process.platform !== 'linux' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-git-drain-'));
  const marker = path.join(home, 'hook-pid');
  let hookPid;
  t.after(() => {
    if (hookPid && alive(hookPid)) process.kill(hookPid, 'SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  // A commit that never finishes by itself: its hook records its pid and waits.
  const hook = path.join(hive.root(), '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\necho $$ > '${marker}.part'\nmv '${marker}.part' '${marker}'\nexec tail -f /dev/null\n`, { mode: 0o755 });
  const flushed = hive.flushCommits();
  await until(() => fs.existsSync(marker));
  hookPid = Number(fs.readFileSync(marker, 'utf8'));

  fs.rmSync(hive.root(), { recursive: true, force: true });

  assert.equal(alive(hookPid), false, 'the hive git was still running when its folder was removed');
  await flushed;
});

// The hook replaces fs.rmSync when load-ts is first required, so these go around it.
const BYPASSES = [
  ['rmSync taken out of fs by name (call fs.rmSync)', /\{[^{}]*\brm(Sync)?\b[^{}]*\}\s*=\s*(require\(['"](node:)?fs|fs\b)|import\s*\{[^{}]*\brm(Sync)?\b[^{}]*\}\s*from\s*['"](node:)?fs/],
  ['an async rm, during which a queued commit can start (call fs.rmSync)', /\.rm\(|\bawait rm\(/],
  ['removal by another process (call fs.rmSync)', /\b(exec|execFile|spawn)(Sync)?\(\s*['"`]rm\b/]
];

const BUILDS = /new HiveManager\b/;
const sources = ['test', 'test-support'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir))
  .filter((n) => n.endsWith('.cjs')).map((n) => ({ name: `${dir}/${n}`, base: n, text: fs.readFileSync(path.join(ROOT, dir, n), 'utf8') })));

/** The test-support modules a source requires, itself included. */
const reach = (file, pool, seen = new Set()) => {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const dep of pool) {
    if (dep.name.startsWith('test-support/') && new RegExp(`/${dep.base.replace('.cjs', '')}(\\.cjs)?['"]`).test(file.text)) reach(dep, pool, seen);
  }
  return seen;
};

/** A helper can remove the folder for the test that builds the hive, so every module reached is scanned. */
const problems = (file, pool = sources) => {
  const used = [...reach(file, pool)];
  if (!used.some((f) => BUILDS.test(f.text))) return [];
  const found = used.flatMap((f) => BYPASSES.filter(([, re]) => re.test(f.text)).map(([why]) => `${f.name}: ${why}`));
  if (!used.some((f) => /load-ts|loadTs/i.test(f.text))) found.push(`${file.name}: builds a HiveManager without test-support/load-ts.cjs`);
  return found;
};

test('no test hive goes around the drain', () => {
  // This file names the patterns it looks for.
  const found = sources.filter((f) => f.name !== 'test/hive-git-drain-guard.test.cjs').flatMap((f) => problems(f));
  assert.deepEqual([...new Set(found)], []);
});

test('the scan sees each way around', () => {
  const load = "require('../test-support/load-ts.cjs'); new HiveManager();";
  for (const bad of [
    `const { rmSync } = require('node:fs'); ${load}`,
    `await fs.promises.rm(dir); ${load}`,
    `await fs.rm(dir); ${load}`,
    `fsPromises.rm(dir); ${load}`,
    `require('node:fs/promises').rm(dir); ${load}`,
    `execFileSync('rm', ['-rf', dir]); ${load}`,
    'const { HiveManager } = require("../out/hive.js"); new HiveManager();'
  ]) assert.equal(problems({ name: 'x', text: bad }).length, 1, bad);
  for (const bad of ["const { rmSync } = require('node:fs');", 'await fs.promises.rm(dir);']) {
    const helper = { name: 'test-support/x.cjs', base: 'x.cjs', text: bad };
    const found = problems({ name: 'y', text: `require('../test-support/x.cjs'); ${load}` }, [...sources, helper]);
    assert.equal(found.length, 1, bad);
    assert.match(found[0], /^test-support\/x\.cjs: /, bad);
  }
});
