'use strict';

// Card 3122: an agent-sdk worker listed in sandboxedAgents runs its wake inside the same
// bubblewrap jail as a PTY worker. The engine asks for the jail before the run, refuses the
// wake when the jail cannot be built, hands the plan to runCamp (which spawns through bwrap)
// and releases the jail's proxy after the run. The runner keeps the jail's proxy env for the CLI.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const REPO = path.join(__dirname, '..');
const KEY = 'sk-ant-jail-test-0123456789';
const PLAN = { writable: [], readOnly: [], gitOver: [], hidden: [], cwd: '/wt', env: { DISABLE_AUTOUPDATER: '1' } };

function tmp(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-jail-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

const stdoutOk = [
  'WORKER_EVENT {"t":"session","sessionId":"s2"}',
  'WORKER_RESULT_BEGIN', 'all done', 'WORKER_RESULT_END',
  'CREDITS_USAGE {"route":"agent-sdk-worker","cost_usd":0.1,"num_turns":2,"session_id":"s2","is_error":false}'
].join('\n');

function engineWith(jail) {
  const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
  const calls = { runs: [], jails: [], released: [], exits: [], logs: [] };
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: (id) => `/homes/${id}`,
    scratchRoot: () => '/scratch',
    runCamp: async (script, args, timeout, jobId, opts) => {
      calls.runs.push({ jobId, jail: opts.jail, releasedBefore: calls.released.length });
      opts.onData(stdoutOk);
      return { ok: true, stdout: stdoutOk };
    },
    writePayload: () => {}, removePayload: () => {},
    getSession: () => undefined, recordSession: () => {},
    pane: () => {}, log: (e) => calls.logs.push(e), onExit: (id, r) => calls.exits.push([id, r]),
    ...(jail ? {
      jail: async (agentId, cwd) => {
        calls.jails.push({ agentId, cwd });
        const r = jail(agentId, cwd);
        return r.ok ? { ...r, release: () => calls.released.push(agentId) } : r;
      }
    } : {})
  });
  return { engine, calls };
}
const req = (over = {}) => ({ agentId: 'squirtle', wake: 'todo', cwd: '/wt', prompt: 'go', ...over });

test('a jailed agent-sdk wake runs its runner with the jail plan, then releases the jail', async () => {
  const { engine, calls } = engineWith(() => ({ ok: true, plan: PLAN }));
  const r = await engine.wake(req());
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(calls.jails, [{ agentId: 'squirtle', cwd: '/wt' }]);
  assert.equal(calls.runs.length, 1);
  assert.deepEqual(calls.runs[0].jail, PLAN);
  assert.equal(calls.runs[0].releasedBefore, 0, 'the proxy stays up for the whole run');
  assert.deepEqual(calls.released, ['squirtle']);
});

test('an unlisted agent gets no plan and runs as before', async () => {
  const { engine, calls } = engineWith(() => ({ ok: true }));
  const r = await engine.wake(req());
  assert.equal(r.ok, true, r.error);
  assert.equal(calls.runs[0].jail, undefined);
});

test('a jail that cannot be built refuses the wake; it never runs unjailed', async () => {
  const { engine, calls } = engineWith(() => ({ ok: false, error: 'bubblewrap (/usr/bin/bwrap) is not available' }));
  const r = await engine.wake(req());
  assert.equal(r.ok, false);
  assert.equal(r.exit, 'refused');
  assert.match(r.error, /sandbox.*bubblewrap/);
  assert.equal(calls.runs.length, 0);
  assert.equal(calls.exits.length, 1);
});

test('a headless Boss wake does not take the worker jail', async () => {
  const { engine, calls } = engineWith(() => ({ ok: true, plan: PLAN }));
  await engine.wake(req({ boss: true }));
  assert.equal(calls.jails.length, 0);
  assert.equal(calls.runs[0].jail, undefined);
});

test('the jail is released when the run throws', async () => {
  const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
  const released = [];
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: (id) => `/homes/${id}`,
    scratchRoot: () => '/scratch',
    runCamp: async () => { throw new Error('spawn failed'); },
    writePayload: () => {}, removePayload: () => {}, getSession: () => undefined, recordSession: () => {},
    pane: () => {}, log: () => {},
    jail: async () => ({ ok: true, plan: PLAN, release: () => released.push(1) })
  });
  const r = await engine.wake(req());
  assert.equal(r.ok, false);
  assert.deepEqual(released, [1]);
});

test('runCamp with a jail plan spawns the node runner through bwrap', async (t) => {
  const home = tmp(t);
  const argvFile = path.join(home, 'bwrap-argv.txt');
  const fakeBwrap = path.join(home, 'bwrap');
  // Records its argv, then runs the command after the final "--" the way bwrap would.
  fs.writeFileSync(fakeBwrap, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
  const broker = new CreditsJobBroker({
    hiveRoot: () => home, agent: () => null, allowed: () => false, getKey: () => KEY,
    notify: () => {}, log: () => {}, resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH }),
    jailBin: () => fakeBwrap
  });
  const script = path.join(home, 'runner.mjs');
  fs.writeFileSync(script, 'console.log("ran " + process.argv.slice(2).join(" "));');
  const r = await broker.runCamp(script, ['payload.json'], 30, 'j1', { jail: { ...PLAN, cwd: home } });
  assert.equal(r.ok, true, r.stdout);
  assert.match(r.stdout, /ran payload\.json/);
  const argv = fs.readFileSync(argvFile, 'utf8').trim().split('\n');
  assert.ok(argv.includes('--unshare-pid'), 'jailArgv was applied');
  assert.deepEqual(argv.slice(-2), [script, 'payload.json']);
  assert.equal(argv[argv.indexOf('--chdir') + 1], home);
});

test('runCamp without a plan spawns node directly (no bwrap)', async (t) => {
  const home = tmp(t);
  const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
  const broker = new CreditsJobBroker({
    hiveRoot: () => home, agent: () => null, allowed: () => false, getKey: () => KEY,
    notify: () => {}, log: () => {}, resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH }),
    jailBin: () => path.join(home, 'no-such-bwrap')
  });
  const script = path.join(home, 'runner.mjs');
  fs.writeFileSync(script, 'console.log("direct");');
  const r = await broker.runCamp(script, [], 30, 'j2');
  assert.equal(r.ok, true, r.stdout);
  assert.match(r.stdout, /direct/);
});

test('runner keeps the jail proxy env and HIVE_JAIL for the CLI it starts', (t) => {
  const base = tmp(t);
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  const cap = path.join(base, 'cap.json');
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `
import { writeFileSync } from 'node:fs';
export async function* query({ options }) {
  writeFileSync(${JSON.stringify(cap)}, JSON.stringify(options.env));
  yield { type: 'result', subtype: 'success', is_error: false, session_id: 's', result: 'ok', num_turns: 1, total_cost_usd: 0, usage: {} };
}
`);
  const file = path.join(base, 'payload.json');
  fs.writeFileSync(file, JSON.stringify({ agentId: 'squirtle', wake: 'todo', cwd: base, homeDir: path.join(base, 'home'), prompt: 'go' }));
  const proxy = 'http://127.0.0.1:18080';
  const jailEnv = {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, ALL_PROXY: proxy, all_proxy: proxy,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', HIVE_JAIL: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'branch.autoSetupMerge', GIT_CONFIG_VALUE_0: 'false'
  };
  const r = spawnSync(process.execPath, [path.join(REPO, 'resources', 'agent-sdk-worker-runner.mjs'), file, sdkDir], {
    encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH,
      ...(process.env.ELECTRON_RUN_AS_NODE === undefined ? {} : { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }),
      CAMP_CONSOLE_KEY: KEY, ...jailEnv
    }
  });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(fs.readFileSync(cap, 'utf8'));
  for (const [k, v] of Object.entries(jailEnv)) assert.equal(env[k], v, k);
});
