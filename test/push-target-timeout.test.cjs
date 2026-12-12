'use strict';

// Card 2225: a hanging remote must end the push within the timeout, never freeze the Camp main process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { pushTarget, PUSH_TIMEOUT_MS } = loadTs('src/main/pushTarget.ts');

const TARGET = 'master';
const SHORT_TIMEOUT_MS = 800;
const SLOW_BOUND_MS = 10_000;

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('the default push timeout is bounded', () => {
  assert.ok(PUSH_TIMEOUT_MS > 0 && PUSH_TIMEOUT_MS <= 120_000);
});

test('a remote that accepts the connection and never answers returns a push failure within the timeout', async (t) => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-push-timeout-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'main');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', TARGET);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', `git://127.0.0.1:${server.address().port}/hang.git`);
  git(repo, 'config', `branch.${TARGET}.remote`, 'origin');
  git(repo, 'config', `branch.${TARGET}.merge`, `refs/heads/${TARGET}`);
  const started = Date.now();
  const out = pushTarget(repo, TARGET, SHORT_TIMEOUT_MS);
  const elapsed = Date.now() - started;
  assert.equal(out.push, 'failed');
  assert.ok(out.pushError && out.pushError.length > 0);
  assert.ok(elapsed < SLOW_BOUND_MS, `push returned after ${elapsed} ms`);
});
