'use strict';
/**
 * A stand-in for the process that owns Camp's PTYs. Takes one JSON argument:
 *   { hiveRoot, ledgerFile, logFile, realSystemd, bystander, spawns: [{ agentId, out, unbound, sdk }] }
 * Starts each session through AgentSessions as the real spawn sites do, prints one JSON line per session
 * ({ ok, pid, error, file, args }), then lives until it is killed or its stdin closes.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const opts = JSON.parse(process.argv[2]);
if (opts.midExec) require('./mid-exec.cjs').midExec(opts.midExec);
if (opts.realSystemd) delete process.env.MD_NO_AGENT_SCOPE;
const { AgentSessions, configureAgentSessions } = loadTs('src/main/agentSession.ts');
const deps = {
  hiveRoot: opts.hiveRoot,
  ledgerFile: opts.ledgerFile,
  log: (row) => fs.appendFileSync(opts.logFile, JSON.stringify(row) + '\n')
};
// What the tests start inherits the cgroup they run in. The merge gate's is a camp-job scope, which the sweep spares,
// so processes in this one are reported in a plain app scope: the result does not depend on where the suite runs.
const reader = new AgentSessions({ ...deps });
const runnerCgroup = reader.procs([process.pid])[0]?.cgroup;
deps.procs = (pids) => reader.procs(pids).map((p) => (p.cgroup === runnerCgroup ? { ...p, cgroup: '/app.slice/test-runner.scope' } : p));
const sessions = new AgentSessions(deps);
const FAKE = path.join(__dirname, 'fake-session.sh');

/** An SDK wake through the real broker and runner. The fake SDK starts a fake session as its claude child and never ends. */
function sdkWake(s) {
  configureAgentSessions(sessions);
  const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
  const base = path.dirname(s.out);
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
export async function* query({ options }) {
  writeFileSync(${JSON.stringify(s.out + '.runner')}, String(process.pid));
  const child = spawn(${JSON.stringify(FAKE)}, [], { env: { ...options.env, FAKE_SESSION_OUT: ${JSON.stringify(s.out)} }, stdio: 'ignore' });
  await new Promise((resolve) => child.on('exit', resolve));
}`);
  const payload = path.join(base, 'payload.json');
  fs.writeFileSync(payload, JSON.stringify({ agentId: s.agentId, wake: 'todo', cwd: base, homeDir: path.join(base, 'sdk-home'), prompt: 'go' }));
  const broker = new CreditsJobBroker({
    hiveRoot: () => opts.hiveRoot, agent: () => ({ cwd: base, extraDirs: [] }), allowed: () => true, getKey: () => 'sk-ant-test-0123456789',
    notify: () => {}, log: () => {}, resultsRoot: () => path.join(base, 'results'), parentEnv: () => ({ PATH: process.env.PATH, HOME: base })
  });
  void broker.runCamp(path.join(__dirname, '..', 'resources', 'agent-sdk-worker-runner.mjs'), [payload, sdkDir], 3600, 'wake-1', { agentId: s.agentId });
}
// A second child of the owner must not hold the lifeline pipe open.
const bystander = opts.bystander ? spawn('tail', ['-f', '/dev/null'], { detached: true, stdio: 'ignore' }) : null;
for (const s of opts.spawns) {
  if (s.sdk) { sdkWake(s); console.log(JSON.stringify({ ok: true })); continue; }
  const env = { ...process.env, FAKE_SESSION_OUT: s.out };
  const p = s.unbound
    ? { ok: true, file: 'systemd-run', args: ['--user', '--scope', '--quiet', '--collect', '--slice=agents.slice', '--', FAKE], env }
    : sessions.prepare({ agentId: s.agentId, file: FAKE, args: [], env });
  if (!p.ok) { console.log(JSON.stringify({ ok: false, error: p.error })); continue; }
  const child = spawn(p.file, p.args, { env: p.env, detached: true, stdio: 'ignore' });
  if (!s.unbound) sessions.started({ agentId: s.agentId, pid: child.pid, unit: p.unit });
  console.log(JSON.stringify({ ok: true, pid: child.pid, file: p.file, args: p.args, bystander: bystander?.pid }));
}
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
