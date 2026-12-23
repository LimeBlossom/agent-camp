'use strict';

// load-ts keeps transpiled output on disk so each of the hundreds of test processes does not compile the same
// sources again. The entry is keyed by the source text, and many processes write it at once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const loadTsPath = require.resolve('../test-support/load-ts.cjs');
// Every child and every scan uses this private folder: no other suite writes, scans or sweeps it.
const PRIVATE_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'load-ts-cache-dir-'));
const transpileCacheDirs = [PRIVATE_CACHE];
const childEnv = { ...process.env, MD_LOAD_TS_CACHE_DIR: PRIVATE_CACHE };
test.after(() => fs.rmSync(PRIVATE_CACHE, { recursive: true, force: true }));

const fixture = (t, body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-ts-cache-'));
  const file = path.join(dir, 'fixture.ts');
  fs.writeFileSync(file, body);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
};
const loadInChild = (file) => spawnSync(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(loadTsPath)})(${JSON.stringify(file)}).value))`], { encoding: 'utf8', env: childEnv });
// writeCached names its temp file `<entry path>.<pid>.<hex>.tmp`, so only names starting with this entry's path count.
const tempFilesOf = (entry) => transpileCacheDirs.flatMap((dir) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.map((n) => path.join(dir, n)).filter((f) => f.startsWith(entry + '.') && f.endsWith('.tmp'));
});
const entriesContaining = (marker) => transpileCacheDirs.flatMap((dir) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith('.js')).map((n) => path.join(dir, n)).filter((f) => {
    return fs.readFileSync(f, 'utf8').includes(marker);
  });
});

test('a second process loads the cached output instead of transpiling again', (t) => {
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const file = fixture(t, `export const value: string = '${marker}';\n`);
  t.after(() => entriesContaining(marker).forEach((f) => fs.rmSync(f, { force: true })));
  const first = loadInChild(file);
  assert.equal(first.stdout, marker, first.stderr);
  const [entry, ...rest] = entriesContaining(marker);
  assert.ok(entry, 'the first load wrote a cache entry');
  assert.equal(rest.length, 0);
  fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8').replace(marker, 'served-from-cache'));
  t.after(() => fs.rmSync(entry, { force: true }));
  assert.equal(loadInChild(file).stdout, 'served-from-cache', 'the second load read the entry');
});

test('changed source text never reuses the old entry', (t) => {
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const file = fixture(t, `export const value: string = '${marker}-one';\n`);
  t.after(() => entriesContaining(marker).forEach((f) => fs.rmSync(f, { force: true })));
  assert.equal(loadInChild(file).stdout, marker + '-one');
  fs.writeFileSync(file, `export const value: string = '${marker}-two';\n`);
  assert.equal(loadInChild(file).stdout, marker + '-two');
});

test('processes writing the same new entry at once all load it and leave no temp files', async (t) => {
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const file = fixture(t, `export const value: string = '${marker}';\n`);
  t.after(() => entriesContaining(marker).forEach((f) => fs.rmSync(f, { force: true })));
  const runs = Array.from({ length: 8 }, () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(loadTsPath)})(${JSON.stringify(file)}).value))`], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  }));
  for (const r of await Promise.all(runs)) assert.deepEqual(r, { code: 0, out: marker });
  const entries = entriesContaining(marker);
  assert.equal(entries.length, 1);
  assert.deepEqual(tempFilesOf(entries[0]), [], 'no half-written entry is left behind');
});

// The flake: scans and temp-file checks read the folders every other suite writes and sweeps, so a neighbor's
// activity changed what this test saw. Isolation is provable: a load here must leave nothing in those shared folders.
const sharedDirs = [path.resolve(__dirname, '..', 'node_modules', '.cache', 'md-load-ts'), path.join(os.tmpdir(), `md-load-ts-${typeof process.getuid === 'function' ? process.getuid() : 'u'}`)];
// The repo cache is never pruned, so read only files written since the load; the slack covers the coarse file clock.
const MTIME_SLACK_MS = 2000;
const sharedEntriesContaining = (dirs, marker, since) => dirs.flatMap((dir) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.map((n) => path.join(dir, n)).filter((f) => {
    try { return fs.statSync(f).mtimeMs >= since - MTIME_SLACK_MS && fs.readFileSync(f, 'utf8').includes(marker); } catch { return false; }
  });
});
test('loads under the private cache dir leave nothing in the folders other suites share', (t) => {
  const since = Date.now();
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const file = fixture(t, `export const value: string = '${marker}';\n`);
  assert.equal(loadInChild(file).stdout, marker);
  assert.equal(entriesContaining(marker).length, 1);
  assert.deepEqual(sharedEntriesContaining(sharedDirs, marker, since), []);
});

test('the shared-folder scan reads only files written since the load began', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-ts-shared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const old = path.join(dir, 'old.js');
  fs.writeFileSync(old, marker);
  const past = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(old, past, past);
  const since = Date.now();
  const fresh = path.join(dir, 'fresh.js');
  fs.writeFileSync(fresh, marker);
  assert.deepEqual(sharedEntriesContaining([dir], marker, since), [fresh]);
});

test('without the override the cache dirs are the repo cache, then the per-user temp cache', () => {
  const env = { ...process.env };
  delete env.MD_LOAD_TS_CACHE_DIR;
  // Reads the export only: loading a .ts file here would write into the shared dirs.
  const r = spawnSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(loadTsPath)}).transpileCacheDirs))`], { encoding: 'utf8', env });
  assert.deepEqual(JSON.parse(r.stdout), sharedDirs, r.stderr);
});

test('the leftover check sees this entry\'s temp file and ignores another entry\'s', (t) => {
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const file = fixture(t, `export const value: string = '${marker}';\n`);
  t.after(() => entriesContaining(marker).forEach((f) => fs.rmSync(f, { force: true })));
  assert.equal(loadInChild(file).stdout, marker);
  const [entry] = entriesContaining(marker);
  const own = `${entry}.${process.pid}.deadbeef.tmp`;
  const other = `${path.join(path.dirname(entry), 'f'.repeat(64) + '.js')}.${process.pid}.deadbeef.tmp`;
  t.after(() => { fs.rmSync(own, { force: true }); fs.rmSync(other, { force: true }); });
  fs.writeFileSync(other, '');
  assert.deepEqual(tempFilesOf(entry), []);
  fs.writeFileSync(own, '');
  assert.deepEqual(tempFilesOf(entry), [own]);
});

test('a write that fails after creating its temp file leaves no temp file behind', (t) => {
  const marker = 'marker' + crypto.randomBytes(6).toString('hex');
  const file = fixture(t, `export const value: string = '${marker}';\n`);
  t.after(() => entriesContaining(marker).forEach((f) => fs.rmSync(f, { force: true })));
  // Stands in for ENOSPC: the temp file exists, then the write throws.
  const script = `
    const fs = require('node:fs');
    const real = fs.writeFileSync;
    fs.writeFileSync = (p, ...rest) => { if (String(p).endsWith('.tmp')) { real(p, ''); throw new Error('ENOSPC'); } return real(p, ...rest); };
    process.stdout.write(String(require(${JSON.stringify(loadTsPath)})(${JSON.stringify(file)}).value));
    process.stdout.write('|' + fs.readdirSync(${JSON.stringify(PRIVATE_CACHE)}).filter((n) => n.endsWith('.tmp')).join(','));`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: childEnv });
  assert.equal(r.stdout, marker + '|', r.stderr);
});
