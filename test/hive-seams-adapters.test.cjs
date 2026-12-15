'use strict';

// Card camp-suite-unit-seam-hive-merge: one thin integration test per real adapter (disk store, git runner),
// so the fakes in hiveSeams.ts cannot drift from what node:fs and git do.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { nodeHiveStore, nodeGitRunner, nodeAsyncGit, memoryHiveStore } = loadTs('src/main/hiveSeams.ts');

test('nodeHiveStore and memoryHiveStore agree on the same operation sequence', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-seam-store-'));
  t.after(() => rmTree(dir));
  for (const [name, s, root] of [['node', nodeHiveStore, dir], ['memory', memoryHiveStore(), '/mem']]) {
    const f = path.join(root, 'sub', 'a.json');
    s.mkdirp(path.dirname(f));
    assert.equal(s.exists(f), false, name);
    assert.equal(s.stat(f), null, name);
    assert.throws(() => s.readText(f), { code: 'ENOENT' }, name);
    s.writeText(f + '.tmp', '{"a":1}');
    s.rename(f + '.tmp', f);
    assert.equal(s.readText(f), '{"a":1}', name);
    assert.equal(s.stat(f).size, 7, name);
    s.append(path.join(root, 'sub', 'log.txt'), 'x\n');
    s.append(path.join(root, 'sub', 'log.txt'), 'y\n');
    assert.equal(s.readText(path.join(root, 'sub', 'log.txt')), 'x\ny\n', name);
    s.remove(path.join(root, 'sub', 'log.txt'));
    s.copy(f, path.join(root, 'sub', 'b.json'));
    assert.deepEqual(s.readdir(path.join(root, 'sub')).sort(), ['a.json', 'b.json'], name);
    assert.deepEqual(s.readdir(path.join(root, 'none')), [], name);
    s.remove(path.join(root, 'sub'));
    assert.equal(s.exists(f), false, name);
  }
});

test('nodeGitRunner reports status, stdout and stderr like the scripted fake shape', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-seam-git-'));
  t.after(() => rmTree(dir));
  assert.equal(nodeGitRunner(dir, ['init', '-q']).status, 0);
  const ok = nodeGitRunner(dir, ['rev-parse', '--git-dir']);
  assert.deepEqual(Object.keys(ok).sort(), ['status', 'stderr', 'stdout']);
  assert.equal(ok.stdout.trim(), '.git');
  const bad = nodeGitRunner(dir, ['rev-parse', '--verify', '-q', 'nope^{tree}']);
  assert.notEqual(bad.status, 0);
  assert.equal(typeof bad.stderr, 'string');
});

test('nodeAsyncGit runs real git and resolves {status, stdout, stderr} without rejecting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-seam-agit-'));
  t.after(() => rmTree(dir));
  assert.equal((await nodeAsyncGit(dir, ['init', '-q'])).status, 0);
  const ok = await nodeAsyncGit(dir, ['rev-parse', '--git-dir']);
  assert.equal(ok.stdout.trim(), '.git');
  const bad = await nodeAsyncGit(dir, ['rev-parse', '--verify', '-q', 'nope^{commit}']);
  assert.notEqual(bad.status, 0);
});
