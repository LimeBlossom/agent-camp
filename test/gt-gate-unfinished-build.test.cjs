'use strict';

// A gate run cut off during its Core build left half-written output; every later run reused it and could not start a test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const GREEN_TRX = '<TestRun><Results><UnitTestResult testName="Core.Tests.Ok" outcome="Passed" /></Results><ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0" /></ResultSummary></TestRun>';
const NO_TESTS_TRX = '<TestRun><ResultSummary outcome="Failed"><Counters total="0" executed="0" passed="0" failed="0" /></ResultSummary></TestRun>';
const LINUX = { skip: process.platform !== 'linux', timeout: 30_000 };

/** A repo that ignores build output, and a stand-in dotnet that runs the given shell script in the gate worktree. */
function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-unfinished-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const dotnet = (script) => fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nfor a in "$@"; do case "$a" in "trx;LogFileName="*) trx="${'$'}{a#trx;LogFileName=}";; esac; done\n${script}\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldOff = process.env.MD_NO_AGENT_SCOPE;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  process.env.MD_NO_AGENT_SCOPE = '1';
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldOff === undefined) delete process.env.MD_NO_AGENT_SCOPE; else process.env.MD_NO_AGENT_SCOPE = oldOff;
  });
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, '.gitignore'), '**/bin/\n**/obj/\nLibrary/\nAssets/\n');
  for (const project of ['Core', 'Core.Tests']) {
    fs.mkdirSync(path.join(repo, project));
    fs.writeFileSync(path.join(repo, project, `${project}.csproj`), '<Project />');
  }
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  const { runGtSnapshot } = loadTs('src/main/gtMergeSuite.ts');
  const run = (lanes = 'core', runEditMode = () => Promise.reject(new Error('no Unity here'))) =>
    runGtSnapshot(repo, git('rev-parse', 'HEAD'), { scratchRoot: path.join(home, 'scratch'), runEditMode }, undefined, lanes);
  return { dotnet, run };
}

const BUILD = 'mkdir -p Core.Tests/bin Core/obj Library Assets/Art/bin; : > Assets/Art/bin/keep; : > Core.Tests/bin/partial; : > Core/obj/partial; : > Library/keep';

test('gt-gate-unfinished-build: output of a killed Core run is cleared before the next build', LINUX, async (t) => {
  const f = floor(t);
  f.dotnet(`${BUILD}; kill -9 $$`);
  await assert.rejects(f.run());
  f.dotnet(`if [ -e Core.Tests/bin/partial ] || [ -e Core/obj/partial ] || [ ! -e Library/keep ] || [ ! -e Assets/Art/bin/keep ]; then exit 1; fi; printf '%s' '${GREEN_TRX}' > "$trx"`);
  assert.equal((await f.run()).core.tests, 1);
});

test('build output of a finished Core run is kept for the next build', LINUX, async (t) => {
  const f = floor(t);
  f.dotnet(`${BUILD}; printf '%s' '${GREEN_TRX}' > "$trx"`);
  await f.run();
  f.dotnet(`[ -e Core.Tests/bin/partial ] && printf '%s' '${GREEN_TRX}' > "$trx"`);
  assert.equal((await f.run()).core.tests, 1);
});

test('a Core run with no results stops the Unity lane at once', LINUX, async (t) => {
  for (const [script, why] of [[':', /Core wrote no test results/], [`printf '%s' '${NO_TESTS_TRX}' > "$trx"; exit 1`, /Core ran no tests/]]) {
    const f = floor(t);
    f.dotnet(script);
    const unity = (_tree, _xml, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
    await assert.rejects(f.run('all', unity), why);
  }
});
