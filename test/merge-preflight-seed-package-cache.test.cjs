'use strict';

/** The preflight compile project starts with an empty Library and the jail has no network, so every downloaded
 *  package (git or registry) is copied from the host's Library/PackageCache; builtin and local ones are not. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { seedPackageCache } = loadTs('src/main/mergePreflight.ts');

test('seedPackageCache copies git and registry entries, skips builtin and unlocked ones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-pkg-'));
  try {
    const repo = path.join(root, 'repo');
    const proj = path.join(root, 'proj');
    fs.mkdirSync(path.join(proj, 'Packages'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'Packages', 'packages-lock.json'), JSON.stringify({ dependencies: {
      'com.unity.2d.pixel-perfect': { source: 'registry' },
      'com.example.gitpkg': { source: 'git' },
      'com.unity.modules.ui': { source: 'builtin' }
    } }));
    const cache = path.join(repo, 'Library', 'PackageCache');
    for (const e of ['com.unity.2d.pixel-perfect@5.0.3', 'com.example.gitpkg@abc123', 'com.unity.modules.ui@1.0.0', 'com.other@1.0.0']) {
      fs.mkdirSync(path.join(cache, e), { recursive: true });
      fs.writeFileSync(path.join(cache, e, 'package.json'), '{}');
    }
    const seeded = seedPackageCache(repo, proj).sort();
    assert.deepEqual(seeded, ['com.example.gitpkg@abc123', 'com.unity.2d.pixel-perfect@5.0.3']);
    assert.ok(fs.existsSync(path.join(proj, 'Library', 'PackageCache', 'com.unity.2d.pixel-perfect@5.0.3', 'package.json')));
    assert.ok(!fs.existsSync(path.join(proj, 'Library', 'PackageCache', 'com.other@1.0.0')));
    assert.deepEqual(seedPackageCache(repo, proj), []);
  } finally { rmTree(root); }
});

test('seedPackageCache leaves no partial entry when a copy fails, and a later run repairs it', { skip: process.getuid && process.getuid() === 0 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-pkg-'));
  const bad = path.join(root, 'repo', 'Library', 'PackageCache', 'com.example.gitpkg@abc123', 'locked.txt');
  try {
    const proj = path.join(root, 'proj');
    fs.mkdirSync(path.join(proj, 'Packages'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'Packages', 'packages-lock.json'), JSON.stringify({ dependencies: { 'com.example.gitpkg': { source: 'git' } } }));
    fs.mkdirSync(path.dirname(bad), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(bad), 'package.json'), '{}');
    fs.writeFileSync(bad, 'x');
    fs.chmodSync(bad, 0);
    const wtCache = path.join(proj, 'Library', 'PackageCache');
    assert.deepEqual(seedPackageCache(path.join(root, 'repo'), proj), []);
    assert.deepEqual(fs.readdirSync(wtCache), []);
    fs.chmodSync(bad, 0o644);
    assert.deepEqual(seedPackageCache(path.join(root, 'repo'), proj), ['com.example.gitpkg@abc123']);
    assert.ok(fs.existsSync(path.join(wtCache, 'com.example.gitpkg@abc123', 'locked.txt')));
  } finally { try { fs.chmodSync(bad, 0o644); } catch {} rmTree(root); }
});
