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
const { transpileCacheDirs } = require('../test-support/load-ts.cjs');

const fixture = (t, body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-ts-cache-'));
  const file = path.join(dir, 'fixture.ts');
  fs.writeFileSync(file, body);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
};
const loadInChild = (file) => spawnSync(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(loadTsPath)})(${JSON.stringify(file)}).value))`], { encoding: 'utf8' });
const entriesContaining = (marker) => transpileCacheDirs.flatMap((dir) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith('.js')).map((n) => path.join(dir, n)).filter((f) => {
    // The scan covers the shared cache: another suite's test removes its own entry between our readdir and read.
    try { return fs.readFileSync(f, 'utf8').includes(marker); } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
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
    const c = spawn(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(loadTsPath)})(${JSON.stringify(file)}).value))`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  }));
  for (const r of await Promise.all(runs)) assert.deepEqual(r, { code: 0, out: marker });
  assert.equal(entriesContaining(marker).length, 1);
  for (const dir of transpileCacheDirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* unused dir */ }
    assert.deepEqual(names.filter((n) => n.endsWith('.tmp')), [], 'no half-written entry is left behind');
  }
});
