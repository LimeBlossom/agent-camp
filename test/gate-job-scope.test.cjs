'use strict';

// Every merge gate step gets a systemd scope of its own name, and that scope is killed however the step ends. systemd-run and
// systemctl are stand-ins on PATH that log their arguments; the scope probe is cached per process, so this has its own file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { ownerWaitShell } = require('../test-support/owner-watch.cjs');
const { until } = require('../test-support/wait.cjs');

const { inGateScope } = loadTs('src/main/agentScope.ts');
const { execGateJob } = loadTs('src/main/gateJob.ts');
const LINUX = { skip: process.platform !== 'linux' };
const CPU_WEIGHT = 500;

function floor(t) {
  const dir = makeTempDir(t, 'md-gate-scope-');
  const killLog = path.join(dir, 'kills.log');
  fs.writeFileSync(killLog, '');
  fs.writeFileSync(path.join(dir, 'systemd-run'), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'systemctl'), `#!/bin/sh\necho "$*" >> '${killLog}'\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldOff = process.env.MD_NO_AGENT_SCOPE;
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  delete process.env.MD_NO_AGENT_SCOPE;
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldOff === undefined) delete process.env.MD_NO_AGENT_SCOPE; else process.env.MD_NO_AGENT_SCOPE = oldOff;
  });
  return { dir, kills: () => fs.readFileSync(killLog, 'utf8').split('\n').filter(Boolean) };
}

const killOf = (command) => `--user kill --signal=SIGKILL ${command.unit}.scope`;

test('a gate step runs in a scope it alone names, with the agent caps and the gate weight', LINUX, (t) => {
  floor(t);
  const [a, b] = [1, 2].map(() => inGateScope('true', [], CPU_WEIGHT));
  assert.notEqual(a.unit, b.unit);
  const options = a.args.slice(0, a.args.indexOf('--'));
  for (const option of [`--unit=${a.unit}`, '--slice=agents.slice', `--property=CPUWeight=${CPU_WEIGHT}`]) assert.ok(options.includes(option), option);
  assert.ok(options.some((o) => o.startsWith('--property=MemoryMax=')));
});

for (const [name, script, settles] of [
  ['passes', 'exit 0', (run) => run],
  ['fails', 'exit 3', (run) => assert.rejects(run, (e) => e.code === 3)],
  ['times out', ownerWaitShell(), (run) => assert.rejects(run, (e) => e.killed === true)]
]) {
  test(`the scope is killed when the step ${name}`, LINUX, async (t) => {
    const f = floor(t);
    const command = inGateScope('sh', ['-c', script], CPU_WEIGHT);
    await settles(execGateJob(command, { timeoutMs: name === 'times out' ? 200 : 60_000 }));
    assert.deepEqual(f.kills(), [killOf(command)]);
  });
}

test('an abort kills the scope before it returns, so a Camp that exits next leaves nothing', LINUX, async (t) => {
  const f = floor(t);
  const started = path.join(f.dir, 'started');
  const gate = new AbortController();
  const command = inGateScope('sh', ['-c', `: > '${started}'; ${ownerWaitShell()}`], CPU_WEIGHT);
  const ended = assert.rejects(execGateJob(command, { timeoutMs: 60_000, signal: gate.signal }), (e) => e.aborted === true);
  await until(() => fs.existsSync(started));
  gate.abort();
  const atOnce = f.kills();
  await ended;
  assert.deepEqual(atOnce, [killOf(command)]);
});
