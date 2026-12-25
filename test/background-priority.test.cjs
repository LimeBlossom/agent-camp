'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const {
  AGENT_PRIORITY,
  BACKGROUND_PRIORITY,
  backgroundPriorityPrefix,
  wrapForBackgroundPriority,
  wrapAgentCommand,
  backgroundPriorityTools,
  inAgentScope
} = loadTs('src/main/agentScope.ts');

const TOOLS = { nice: '/usr/bin/nice', ionice: '/usr/bin/ionice' };
const IO_CLASS_IDLE = 3;
const MAX_NICE = 19;

test('the background setting is low priority only: non-negative nice of at least 10, idle IO class', () => {
  assert.ok(Number.isInteger(BACKGROUND_PRIORITY.nice));
  assert.ok(BACKGROUND_PRIORITY.nice >= 10 && BACKGROUND_PRIORITY.nice <= MAX_NICE);
  // mq-deadline tells classes apart but not best-effort levels, so best-effort 7 competes equally with Camp.
  assert.equal(BACKGROUND_PRIORITY.ioClass, IO_CLASS_IDLE);
});

test('the prefix is nice then ionice, both read from the one setting', () => {
  assert.deepEqual(backgroundPriorityPrefix(TOOLS), [
    '/usr/bin/nice', '-n', String(BACKGROUND_PRIORITY.nice),
    '/usr/bin/ionice', '-c', String(BACKGROUND_PRIORITY.ioClass)
  ]);
});

test('ionice missing: CPU nice still applies; nice missing: IO class still applies; neither: untouched', () => {
  assert.deepEqual(
    wrapForBackgroundPriority('/bin/x', ['a'], { nice: '/usr/bin/nice', ionice: null }),
    { file: '/usr/bin/nice', args: ['-n', String(BACKGROUND_PRIORITY.nice), '/bin/x', 'a'] }
  );
  assert.deepEqual(
    wrapForBackgroundPriority('/bin/x', ['a'], { nice: null, ionice: '/usr/bin/ionice' }),
    { file: '/usr/bin/ionice', args: ['-c', String(BACKGROUND_PRIORITY.ioClass), '/bin/x', 'a'] }
  );
  const args = ['a'];
  const r = wrapForBackgroundPriority('/bin/x', args, { nice: null, ionice: null });
  assert.equal(r.file, '/bin/x');
  assert.equal(r.args, args);
});

test('agent command: systemd scope outermost, then priority, then the command with argv intact', () => {
  const r = wrapAgentCommand('/usr/bin/claude', ['--x', 'multi\nline'], { scope: true, tools: TOOLS });
  assert.equal(r.file, 'systemd-run');
  const dash = r.args.indexOf('--');
  assert.deepEqual(r.args.slice(dash + 1), [...backgroundPriorityPrefix(TOOLS), '/usr/bin/claude', '--x', 'multi\nline']);
  const noScope = wrapAgentCommand('/usr/bin/claude', ['--x'], { scope: false, tools: TOOLS });
  assert.equal(noScope.file, '/usr/bin/nice');
});

test('MD_NO_BACKGROUND_PRIORITY=1 turns the wrap off', () => {
  const prev = process.env.MD_NO_BACKGROUND_PRIORITY;
  process.env.MD_NO_BACKGROUND_PRIORITY = '1';
  try {
    assert.deepEqual(backgroundPriorityTools(), { nice: null, ionice: null });
  } finally {
    if (prev === undefined) delete process.env.MD_NO_BACKGROUND_PRIORITY; else process.env.MD_NO_BACKGROUND_PRIORITY = prev;
  }
});

function niceOf(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[16]);
}

// Waits for the exec chain (scope, nice, ionice, sleep) to land with no wall-clock deadline:
// the only failure is the child exiting first, so load cannot make this red.
const LONG_SLEEP_SECONDS = '3600';
async function waitForComm(child, comm) {
  let exited = false;
  child.once('exit', () => { exited = true; });
  while (!exited) {
    try { if (fs.readFileSync(`/proc/${child.pid}/comm`, 'utf8').trim() === comm) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`pid ${child.pid} exited before becoming ${comm}`);
}

for (const [name, priority, io] of [['a hive job', BACKGROUND_PRIORITY, /^idle/], ['an agent', AGENT_PRIORITY, /^best-effort/]]) test(`${name} spawned through inAgentScope runs at its own nice and IO class, same pid`, { skip: process.platform !== 'linux' }, async (t) => {
  const child = spawn(...(() => { const r = inAgentScope('sleep', [LONG_SLEEP_SECONDS], priority); return [r.file, r.args]; })(), { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  await waitForComm(child, 'sleep');
  // Same pid: the spawned process itself became sleep, it did not hand off to a different one.
  assert.equal(child.exitCode, null);
  assert.equal(niceOf(child.pid), Math.min(MAX_NICE, niceOf(process.pid) + priority.nice));
  if (backgroundPriorityTools().ionice === null) { t.diagnostic('ionice unavailable; IO class not checked'); return; }
  assert.match(execFileSync('ionice', ['-p', String(child.pid)], { encoding: 'utf8' }).trim(), io);
});

test('every agent CLI Camp starts gets the normal disk class: the idle class starved the start on a busy disk', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src/main', f), 'utf8');
  for (const f of ['agentSession.ts', 'hiveDocs.ts']) assert.match(read(f), /inAgentScope\(.*, AGENT_PRIORITY\)/, f);
  assert.match(read('agentSession.ts'), /wrapForBackgroundPriority\(.*, AGENT_PRIORITY\)/);
  for (const f of ['pty.ts', 'hiddenClaude.ts', 'creditsJob.ts']) assert.match(read(f), /\.prepare\(/, f + ' starts its sessions through agentSession.ts');
  assert.match(read('memory.ts'), /inAgentScope\(.*, BACKGROUND_PRIORITY\)/);
});

test('the Camp autobuild runs at build priority: low CPU, normal disk class', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/campBuildQueue.ts'), 'utf8');
  assert.match(src, /inBuildPriority\('bash'/);
  const { inBuildPriority, BUILD_PRIORITY } = loadTs('src/main/agentScope.ts');
  assert.equal(BUILD_PRIORITY.nice, BACKGROUND_PRIORITY.nice);
  const tools = backgroundPriorityTools();
  if (!tools.nice || !tools.ionice) return;
  const io = inBuildPriority('ionice', []);
  assert.match(execFileSync(io.file, io.args, { encoding: 'utf8' }).trim(), /^best-effort/);
});

test('inBackgroundPriority carries the nice and ionice prefix and keeps the command argv intact', () => {
  const { inBackgroundPriority } = loadTs('src/main/agentScope.ts');
  const r = inBackgroundPriority('/bin/x', ['a', 'b c']);
  const tools = backgroundPriorityTools();
  if (!tools.nice && !tools.ionice) return;
  const nice = r.file === tools.nice ? r : null;
  assert.deepEqual(r, wrapForBackgroundPriority('/bin/x', ['a', 'b c'], tools));
  if (nice) assert.deepEqual(r.args.slice(0, 2), ['-n', String(BACKGROUND_PRIORITY.nice)]);
  assert.deepEqual(r.args.slice(-3), ['/bin/x', 'a', 'b c']);
});

test('every merge gate step (both suites, preflight node suite, typecheck, test command) runs at build priority; Codex inspection stays in the background', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const suite = read('src/main/campMergeSuite.ts');
  assert.match(suite, /inGateScope\(node, args, currentGateCpuWeight\(\)\)/);
  assert.doesNotMatch(suite, /exec\(node,/);
  const pre = read('src/main/mergePreflight.ts');
  assert.match(pre, /inBuildPriority\(node, \[script/);
  assert.match(pre, /inBuildPriority\('sh', \['-c', 'npm run typecheck'\]\)/);
  assert.match(pre, /inBuildPriority\('sh', \['-c', testCommand\]\)/);
  assert.doesNotMatch(pre, /spawnSync\(node,|spawnSync\('sh'/);
  assert.match(read('src/main/gtMergeSuite.ts'), /inGateScope\('dotnet', .*, cpuWeight\)/);
  assert.match(read('src/main/agentScope.ts'), /function inGateScope\(.*\n.*backgroundPriorityTools\(\), BUILD_PRIORITY\)/);
  assert.match(read('src/main/codexHelperInspection.ts'), /inBackgroundPriority\(o\.command, o\.args\)/);
});
