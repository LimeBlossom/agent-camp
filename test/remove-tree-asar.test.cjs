'use strict';

// Two held scratch folders failed every purge with ENOTEMPTY on a folder holding only app.asar. Electron's patched fs
// shows an archive as a folder, so the deletes here run under the real Electron binary: plain node does not patch fs
// and would pass with the bug. This process (plain node) builds the trees and checks the disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const LOADER = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');
const ELECTRON = require('electron');
const RESULT = 'RESULT ';

/** A real archive holding one file: two size pickles, the JSON header, the content. Electron rejects anything less. */
function asarBytes() {
  const json = Buffer.from(JSON.stringify({ files: { 'a.txt': { size: 2, offset: '0' } } }));
  const padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4)]);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + padded.length, 4);
  head.writeUInt32LE(4 + padded.length, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, padded, Buffer.from('hi')]);
}

/** The shape of a packaged build, plus what else a walk can meet. */
function buildTree(t) {
  const base = makeTempDir(t, 'md-asar-');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const tree = path.join(base, 'bundled-x');
  const resources = path.join(tree, 'linux-unpacked', 'resources');
  fs.mkdirSync(path.join(resources, 'folder.asar', 'inner'), { recursive: true });
  fs.writeFileSync(path.join(resources, 'folder.asar', 'inner', 'f.txt'), 'x');
  fs.writeFileSync(path.join(resources, 'app.asar'), asarBytes());
  fs.writeFileSync(path.join(resources, 'broken.asar'), 'not an archive');
  fs.writeFileSync(path.join(tree, 'camp'), 'bin');
  fs.symlinkSync(outside, path.join(tree, 'link'));
  return { tree, outside, asar: path.join(resources, 'app.asar') };
}

/** Runs `body` (an async function body; `tree`, `asar`, `fs` and `loadTs` in scope) under Electron; its return value. */
function inElectron({ tree, asar }, body) {
  const script = `
    const fs = require('node:fs');
    const loadTs = require(${JSON.stringify(LOADER)});
    const tree = ${JSON.stringify(tree)}, asar = ${JSON.stringify(asar)};
    (async () => { ${body} })().then(
      (r) => { console.log(${JSON.stringify(RESULT)} + JSON.stringify(r ?? null)); },
      (e) => { console.error(e); process.exit(1); });
  `;
  const r = spawnSync(ELECTRON, ['-e', script], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  });
  assert.equal(r.status, 0, `${r.error ?? ''}${r.stderr}`);
  const line = r.stdout.split('\n').find((l) => l.startsWith(RESULT));
  assert.ok(line, r.stdout);
  return JSON.parse(line.slice(RESULT.length));
}

function assertDeleted({ tree, outside }) {
  assert.equal(fs.existsSync(tree), false, 'the whole tree is gone');
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep', 'the symlink was not followed');
}

test('the cause: Electron shows an .asar file as a folder, and its own recursive rm leaves it behind', (t) => {
  const base = makeTempDir(t, 'md-asar-cause-');
  const tree = path.join(base, 'resources');
  const asar = path.join(tree, 'app.asar');
  fs.mkdirSync(tree);
  fs.writeFileSync(asar, asarBytes());
  const seen = inElectron({ tree, asar }, `
    const isDirectory = fs.lstatSync(asar).isDirectory();
    let error = null;
    try { await fs.promises.rm(tree, { recursive: true }); } catch (e) { error = e.code; }
    return { isDirectory, error };
  `);
  assert.equal(seen.isDirectory, true);
  assert.ok(seen.error, 'the stock delete fails (if a newer Electron fixed this, removeTree is no longer needed)');
  assert.ok(fs.existsSync(asar), 'and the archive is still on disk');
});

test('the scratch clean-up deletes a folder holding an app.asar under Electron', (t) => {
  const w = buildTree(t);
  assert.equal(inElectron(w, `return loadTs('src/main/scratchReclaim.ts').realReclaimDeps.remove(tree);`), null);
  assertDeleted(w);
});

test('removeTreeSync deletes a folder holding an app.asar under Electron', (t) => {
  const w = buildTree(t);
  inElectron(w, `loadTs('src/main/removeTree.ts').removeTreeSync(tree);`);
  assertDeleted(w);
});

test('deleting an archive leaves asar handling on for the rest of the process', (t) => {
  const w = buildTree(t);
  const other = path.join(w.outside, 'other.asar');
  fs.writeFileSync(other, asarBytes());
  const text = inElectron(w, `
    await loadTs('src/main/removeTree.ts').removeTree(tree);
    return fs.readFileSync(${JSON.stringify(path.join(other, 'a.txt'))}, 'utf8');
  `);
  assert.equal(text, 'hi');
  assertDeleted(w);
});

// Loaded per call: a missing helper must not stop the Electron tests above from running.
const helper = () => loadTs('src/main/removeTree.ts');
for (const [name, remove] of [['removeTree', (p) => helper().removeTree(p)], ['removeTreeSync', async (p) => helper().removeTreeSync(p)]]) {
  test(`${name} in plain node: a tree, a lone file, a symlink and a missing path`, async (t) => {
    const w = buildTree(t);
    // More entries than one async batch.
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(w.tree, `f${i}`), '');
    await remove(w.tree);
    assertDeleted(w);

    const link = path.join(path.dirname(w.tree), 'root-link');
    fs.symlinkSync(w.outside, link);
    await remove(link);
    assertDeleted({ tree: link, outside: w.outside });

    await remove(path.join(w.outside, 'keep.txt'));
    assert.deepEqual(fs.readdirSync(w.outside), []);
    await remove(w.tree);
  });

  test(`${name} throws when an entry cannot be deleted`, { skip: process.platform === 'win32' || process.getuid() === 0 }, async (t) => {
    const w = buildTree(t);
    const locked = path.join(w.tree, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'f'), '');
    fs.chmodSync(locked, 0o500);
    try { await assert.rejects(remove(w.tree), { code: 'EACCES' }); } finally { fs.chmodSync(locked, 0o700); }
    assert.ok(fs.existsSync(path.join(locked, 'f')));
  });
}
