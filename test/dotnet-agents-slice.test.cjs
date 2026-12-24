'use strict';

// Camp's own dotnet jobs start in agents.slice. Run in Camp's cgroup, an out-of-memory kill there takes Camp with it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const SRC = path.join(__dirname, '..', 'src', 'main');
const GREEN_TRX = '<TestRun><Results><UnitTestResult testName="Core.Tests.Ok" outcome="Passed" /></Results><ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0" /></ResultSummary></TestRun>';

/** A repo with one commit, and stand-ins on PATH: systemd-run logs its argv and runs the command, dotnet runs `dotnetScript`. */
function floor(t, dotnetScript) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dotnet-slice-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, 'bin');
  const scopeLog = path.join(home, 'scopes.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(scopeLog, '');
  fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/sh\necho "$*" >> '${scopeLog}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nfor a in "$@"; do case "$a" in "trx;LogFileName="*) trx="${'$'}{a#trx;LogFileName=}";; esac; done\n${dotnetScript}\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldOff = process.env.MD_NO_AGENT_SCOPE;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  delete process.env.MD_NO_AGENT_SCOPE;
  t.after(() => { process.env.PATH = oldPath; process.env.MD_NO_AGENT_SCOPE = oldOff; });
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'master');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const { runGtSnapshot } = loadTs('src/main/gtMergeSuite.ts');
  const run = () => runGtSnapshot(repo, git('rev-parse', 'HEAD'), { scratchRoot: path.join(home, 'scratch'), runEditMode: () => Promise.reject(new Error('no Unity here')) }, undefined, 'core');
  return { run, scopes: () => fs.readFileSync(scopeLog, 'utf8').split('\n').filter((l) => / dotnet /.test(l)) };
}

test('the WWR gate runs its Core tests in agents.slice', { skip: process.platform !== 'linux' }, async (t) => {
  const f = floor(t, `printf '%s' '${GREEN_TRX}' > "$trx"`);
  assert.equal((await f.run()).core.tests, 1);
  assert.equal(f.scopes().length, 1, 'dotnet started through systemd-run once');
  assert.match(f.scopes()[0], /--slice=agents\.slice .*-- .*dotnet test /);
});

test('a Core run whose test host was killed is no verdict, though its TRX has green totals', { skip: process.platform !== 'linux' }, async (t) => {
  // The RunInfo dotnet test 8.0 wrote when the test host was sent SIGKILL part way through the suite.
  const aborted = GREEN_TRX.replace('</ResultSummary>', '<RunInfos><RunInfo computerName="x" outcome="Error" timestamp="2026-12-21T18:32:37-06:00">\n        <Text>The active test run was aborted. Reason: Test host process crashed</Text></RunInfo></RunInfos></ResultSummary>');
  const f = floor(t, `printf '%s' '${aborted}' > "$trx"; exit 1`);
  await assert.rejects(f.run(), /aborted before it finished/);
});

test('the reference regen runs every command it starts in an agent scope', () => {
  assert.match(fs.readFileSync(path.join(SRC, 'mainServices.ts'), 'utf8'), /run: execRunner\(\(file, args\) => inAgentScope\(file, args, \w+\)\)/);
});

test('no main-process code starts dotnet outside a scope', () => {
  const bare = [];
  for (const name of fs.readdirSync(SRC, { recursive: true })) {
    if (!name.endsWith('.ts')) continue;
    for (const m of fs.readFileSync(path.join(SRC, name), 'utf8').matchAll(/(\w+)\(\s*['"`]dotnet\b/g)) {
      if (!['inAgentScope', 'inGateScope', 'inJobScope', 'findOnPath'].includes(m[1].replace(/^.*\./, ''))) bare.push(`${name}: ${m[0]}`);
    }
  }
  assert.deepEqual(bare, []);
});
