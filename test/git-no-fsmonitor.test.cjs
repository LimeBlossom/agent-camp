'use strict';

// An agent can set core.fsmonitor in a repo config it writes; Camp's own unfenced git must not run it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

// A suite started by a fixed Camp inherits the override, which would hide a regression.
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_CONFIG_')) delete process.env[k];

function repoWithFsmonitor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fsmonitor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const marker = path.join(root, 'ran');
  const script = path.join(root, 'hook.sh');
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  execFileSync('git', ['-C', repo, 'add', 'a.txt']);
  execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', script]);

  return { repo, marker, script };
}

test('git started by Camp ignores a repo core.fsmonitor', { skip: process.platform === 'win32' }, (t) => {
  const { repo, marker } = repoWithFsmonitor(t);
  execFileSync('git', ['-C', repo, 'status', '--porcelain']);
  assert.ok(fs.existsSync(marker), 'the fixture runs the script without the override');
  fs.rmSync(marker);

  loadTs('src/main/campTmpRoot.ts');
  const { dirtyPaths } = loadTs('src/main/cardRepoWork.ts');
  assert.deepEqual(dirtyPaths(repo), ['a.txt']);
  execFileSync('git', ['-C', repo, 'diff']);
  assert.equal(fs.existsSync(marker), false);
});

test('the old-value sweep, which drops GIT_* before git grep, does not run it either', { skip: process.platform === 'win32' }, (t) => {
  const { repo, marker } = repoWithFsmonitor(t);
  const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  // grep, like the sweep: a status would write fsmonitor data into the index, and the later grep would skip the script.
  execFileSync('git', ['-C', repo, 'grep', 'a'], { env: bare });
  assert.ok(fs.existsSync(marker), 'the fixture runs the script');
  fs.rmSync(marker);
  const { sweepOldValues } = loadTs('src/main/oldValueSweep.ts');
  const none = path.join(repo, '..', 'none');
  sweepOldValues({ harnessHome: none, home: none, userData: none, scratchRoot: none, campRepo: repo }, { values: ['one'] });
  assert.equal(fs.existsSync(marker), false);
});

test('every place that drops GIT_CONFIG_* from an environment puts the override back', () => {
  const root = path.join(__dirname, '..', 'src', 'main');
  const dropping = fs.readdirSync(root, { recursive: true }).filter((n) => n.endsWith('.ts'))
    .map((n) => [n, fs.readFileSync(path.join(root, n), 'utf8')])
    .filter(([, text]) => /startsWith\('GIT_'\)\) delete |'GIT_CONFIG_COUNT'\]\) delete /.test(text));
  assert.ok(dropping.length >= 3, 'the scan still finds the known sites');
  assert.deepEqual(dropping.filter(([, text]) => !text.includes('disableFsmonitor(env)')).map(([n]) => n), []);
});

test('the override is added after config already in the environment, once', () => {
  const { disableFsmonitor } = loadTs('src/main/gitNoFsmonitor.ts');
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' };
  disableFsmonitor(env);
  disableFsmonitor(env);
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c',
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false'
  });
});
