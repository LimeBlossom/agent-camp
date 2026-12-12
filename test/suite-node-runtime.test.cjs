'use strict';

/** The Node suite runners (merge preflight and the auto-merge full Camp suite) run under a Node that
 *  meets the repo's minimum, found the way a terminal would find it: the login-shell PATH (nvm, fnm,
 *  asdf), the process PATH, and the fixed install dirs resolveCommand checks. Camp's own runtime is
 *  Electron Node 20.18.1, which cannot require pixi.js (its earcut dependency is ESM-only), so a suite
 *  run under it must fail loudly and name the version it found. It must never fall back to
 *  process.execPath.
 *
 *  Each scenario runs in a fresh process: the login-shell PATH and the chosen node are cached per
 *  process, so an in-process test would see whatever an earlier test cached. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { SUITE_NODE_MIN, parseNodeVersion } = loadTs('src/main/suiteNode.ts');
const { fallbackCommandDirs } = loadTs('src/main/shellEnv.ts');

const REPO_ROOT = path.join(__dirname, '..');
const LOAD_TS = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');
const REAL_NODE = process.execPath;
const realNodeVersion = spawnSync(REAL_NODE, ['-p', 'process.versions.node'], { encoding: 'utf8' }).stdout.trim();
/** The fence resolveCommand's login-shell capture looks for (shellEnv.ts). */
const SHELL_FENCE = '__MD_SHELL_FENCE__';

const toolDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-node-'));
  t.after(() => rmTree(dir));
  return dir;
};
/** A dir holding a `node` that is the real Node: a good one. */
function realNodeDir(t) {
  const dir = toolDir(t);
  fs.symlinkSync(REAL_NODE, path.join(dir, 'node'));
  return dir;
}
/** A fake `node` that reports `version` for `-p process.versions.node`, and runs the real node otherwise. */
function fakeNode(t, version) {
  const dir = toolDir(t);
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\nif [ "$1" = -p ]; then echo ${version}; exit 0; fi\nexec "${REAL_NODE}" "$@"\n`, { mode: 0o755 });
  return dir;
}
const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
const realSh = spawnSync('which', ['sh'], { encoding: 'utf8' }).stdout.trim();
/** A dir with only git and sh linked in, so the process PATH reaches no node of its own. */
const plainToolsDir = (t) => {
  const dir = toolDir(t);
  fs.symlinkSync(realGit, path.join(dir, 'git'));
  fs.symlinkSync(realSh, path.join(dir, 'sh'));
  return dir;
};

/** Driver for one scenario. It counts the `-p` version probes the chooser spawns, so the cache case
 *  can see whether a second call probed again. */
const DRIVER_SOURCE = `'use strict';
const cp = require('node:child_process');
const fs = require('node:fs');
const realSpawn = cp.spawnSync;
let probes = 0;
cp.spawnSync = (cmd, args, opts) => {
  if (Array.isArray(args) && args[0] === '-p') probes++;
  return realSpawn(cmd, args, opts);
};
const suiteHome = process.env.SUITE_HOME;
const loadTs = require(process.env.LOAD_TS);
// load-ts swaps HOME for a throwaway home (and checks at exit that HOME was not left at the launch
// home); put back the home this scenario was given, since the default fixed dirs are built from HOME.
if (suiteHome !== undefined) process.env.HOME = suiteHome;
const { suiteNode } = loadTs('src/main/suiteNode.ts');
const out = {};
// FIXED_DIRS unset means no injection: suiteNode() takes its default, fallbackCommandDirs().
const fixedDirs = process.env.FIXED_DIRS === undefined ? undefined : JSON.parse(process.env.FIXED_DIRS);
try {
  switch (process.env.SCENARIO) {
    case 'pick':
      out.picked = suiteNode(fixedDirs);
      break;
    case 'pick-twice':
      out.first = suiteNode(fixedDirs);
      out.probesAfterFirst = probes;
      out.second = suiteNode(fixedDirs);
      out.probesAfterSecond = probes;
      break;
    case 'vanish':
      out.first = suiteNode(fixedDirs);
      fs.rmSync(out.first);
      out.second = suiteNode(fixedDirs);
      break;
    case 'preflight': {
      const { runNodeSuite } = loadTs('src/main/mergePreflight.ts');
      out.check = runNodeSuite(process.env.WORKTREE, undefined, fixedDirs);
      break;
    }
    default:
      throw new Error('unknown scenario ' + process.env.SCENARIO);
  }
} catch (e) {
  out.error = e instanceof Error ? e.message : String(e);
}
process.stdout.write(JSON.stringify(out));
`;

/** Runs one scenario in a fresh process with the given process PATH and login-shell PATH. The login
 *  shell is a fake that prints the fenced PATH and nothing else. fixedDirs: null leaves the fixed dirs
 *  to suiteNode's default; home, when given, is the HOME the default dirs are built from. */
function runScenario(t, scenario, { procPath, loginPath = '', worktree = '', fixedDirs = [toolDir(t)], home }) {
  const dir = toolDir(t);
  const shell = path.join(dir, 'fake-login-shell');
  fs.writeFileSync(shell, `#!/bin/sh\nprintf '%s' "${SHELL_FENCE}\${FAKE_LOGIN_PATH}${SHELL_FENCE}"\n`, { mode: 0o755 });
  const driver = path.join(dir, 'driver.cjs');
  fs.writeFileSync(driver, DRIVER_SOURCE);
  const env = { PATH: procPath, SHELL: shell, FAKE_LOGIN_PATH: loginPath, SCENARIO: scenario, LOAD_TS, WORKTREE: worktree };
  if (fixedDirs !== null) env.FIXED_DIRS = JSON.stringify(fixedDirs);
  if (home !== undefined) env.SUITE_HOME = home;
  const res = spawnSync(REAL_NODE, [driver], { encoding: 'utf8', cwd: REPO_ROOT, env });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

const meetsMinimum = (version) => version[0] > SUITE_NODE_MIN[0] || (version[0] === SUITE_NODE_MIN[0] && version[1] >= SUITE_NODE_MIN[1]);

test('the suite runner needs Node 22.12 or newer', () => {
  assert.deepEqual(SUITE_NODE_MIN, [22, 12]);
  const { parseNodeVersion } = loadTs('src/main/suiteNode.ts');
  const version = parseNodeVersion(realNodeVersion);
  assert.ok(version, `this test expects a parseable real node, found ${realNodeVersion}`);
  assert.ok(meetsMinimum(version), `this test expects a real node that meets ${SUITE_NODE_MIN.join('.')}, found ${realNodeVersion}`);
});

/** The first dir in `dirs` whose node meets the minimum, or null. Probes with the same version call the chooser makes. */
function firstQualifyingNode(dirs) {
  for (const dir of dirs) {
    const bin = path.join(dir, 'node');
    if (!fs.existsSync(bin)) continue;
    const probe = spawnSync(bin, ['-p', 'process.versions.node'], { encoding: 'utf8' });
    const version = probe.status === 0 ? parseNodeVersion(probe.stdout ?? '') : null;
    if (version && meetsMinimum(version)) return bin;
  }
  return null;
}

test('with no injected dirs, the search covers fallbackCommandDirs() under HOME (~/.local/bin)', (t) => {
  const home = toolDir(t);
  const localBin = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  fs.symlinkSync(REAL_NODE, path.join(localBin, 'node'));
  // fallbackCommandDirs() reads HOME at call time, so this is the list the default search walks.
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  let defaults;
  try {
    defaults = fallbackCommandDirs();
  } finally {
    process.env.HOME = savedHome;
  }
  assert.ok(defaults.includes(localBin), `the default dirs include ${localBin}, found ${defaults.join(', ')}`);
  // The first default dir that holds a qualifying node wins. A machine with one in /usr/local/bin or
  // /opt/homebrew/bin picks that one, so the expectation follows the same order rather than assuming HOME.
  const expected = firstQualifyingNode(defaults);
  assert.ok(expected, 'a qualifying node is reachable through the default dirs');
  const got = runScenario(t, 'pick', { procPath: plainToolsDir(t), fixedDirs: null, home });
  assert.equal(got.error, undefined, got.error);
  assert.equal(got.picked, expected);
});

test('a minimal process PATH still finds a node the login-shell PATH carries (nvm, fnm)', (t) => {
  const login = realNodeDir(t);
  const got = runScenario(t, 'pick', { procPath: plainToolsDir(t), loginPath: login });
  assert.equal(got.error, undefined, got.error);
  assert.equal(got.picked, path.join(login, 'node'));
});

test('a login-shell PATH with only Node 20.18.1 is refused, naming the version found', (t) => {
  const old = fakeNode(t, '20.18.1');
  const got = runScenario(t, 'pick', { procPath: plainToolsDir(t), loginPath: old });
  assert.match(got.error ?? '', /20\.18\.1/);
  assert.match(got.error ?? '', /22\.12/);
});

test('the chooser skips an old node on PATH and uses the first one that meets the minimum', (t) => {
  const old = fakeNode(t, '20.18.1');
  const good = realNodeDir(t);
  const got = runScenario(t, 'pick', { procPath: [old, good, plainToolsDir(t)].join(path.delimiter) });
  assert.equal(got.error, undefined, got.error);
  assert.equal(got.picked, path.join(good, 'node'));
});

test('the chosen node is cached: a second call does not probe again', (t) => {
  const good = realNodeDir(t);
  const got = runScenario(t, 'pick-twice', { procPath: [good, plainToolsDir(t)].join(path.delimiter) });
  assert.equal(got.error, undefined, got.error);
  assert.ok(got.probesAfterFirst >= 1, 'the first call probes the candidates');
  assert.equal(got.probesAfterSecond, got.probesAfterFirst, 'the second call reuses the cached choice');
  assert.equal(got.second, got.first);
});

test('a cached node that disappears is dropped and the next qualifying node is chosen', (t) => {
  const first = realNodeDir(t);
  const second = realNodeDir(t);
  const got = runScenario(t, 'vanish', { procPath: [first, second, plainToolsDir(t)].join(path.delimiter) });
  assert.equal(got.error, undefined, got.error);
  assert.equal(got.first, path.join(first, 'node'));
  assert.equal(got.second, path.join(second, 'node'));
});

test('merge preflight fails loudly under an old node, and runs nothing', (t) => {
  const old = fakeNode(t, '20.18.1');
  const wt = toolDir(t);
  fs.mkdirSync(path.join(wt, 'test'));
  fs.writeFileSync(path.join(wt, 'test', 'a.test.cjs'), "require('node:test')('ok', () => {});\n");
  const got = runScenario(t, 'preflight', { procPath: [old, plainToolsDir(t)].join(path.delimiter), worktree: wt });
  assert.equal(got.error, undefined, got.error);
  assert.equal(got.check.status, 'fail');
  assert.match(got.check.detail, /20\.18\.1/);
  assert.match(got.check.detail, /22\.12/);
  assert.doesNotMatch(got.check.detail, /TAP:/, 'no suite ran, so no TAP was written');
});

test('an old node in an injected fixed install dir is refused, naming the version found', (t) => {
  const old = fakeNode(t, '20.18.1');
  const got = runScenario(t, 'pick', { procPath: plainToolsDir(t), fixedDirs: [old] });
  assert.match(got.error ?? '', /20\.18\.1/);
  assert.match(got.error ?? '', /22\.12/);
});

test('merge preflight refuses an old node in an injected fixed install dir, and runs nothing', (t) => {
  const old = fakeNode(t, '20.18.1');
  const wt = toolDir(t);
  fs.mkdirSync(path.join(wt, 'test'));
  fs.writeFileSync(path.join(wt, 'test', 'a.test.cjs'), "require('node:test')('ok', () => {});\n");
  const got = runScenario(t, 'preflight', { procPath: plainToolsDir(t), worktree: wt, fixedDirs: [old] });
  assert.equal(got.error, undefined, got.error);
  assert.equal(got.check.status, 'fail');
  assert.match(got.check.detail, /20\.18\.1/);
  assert.doesNotMatch(got.check.detail, /TAP:/, 'no suite ran, so no TAP was written');
});
