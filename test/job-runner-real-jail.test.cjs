'use strict';

// Jobs run through the wrap mainServices.ts really builds, not a pass-through jail. That wrap once handed bwrap's
// arguments over without bwrap, so every job died with "ionice: unrecognized option '--ro-bind'".
// The fixtures sit under /var/tmp because the jail's own /tmp is a private tmpfs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { liftConstructorArg } = require('../test-support/index-chunks.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const jail = loadTs('src/main/agentJail.ts');
const { inJobScope } = loadTs('src/main/agentScope.ts');
const { JobRunner } = loadTs('src/main/jobRunner.ts');

const LINUX = { skip: process.platform !== 'linux' };
const LIVE = { skip: process.platform !== 'linux' ? 'Linux only' : liveJailSkip(JAILED, fs.existsSync(jail.JAIL_BWRAP)) };
const ID = 'a1';
const PLAN = { writable: [], readOnly: [], gitOver: [], hidden: [], cwd: '/', env: {} };

/** The deps mainServices.ts constructs its JobRunner with, over a fake hive and the given agentJail. */
function wiredDeps({ root = null, cwd = '/', agentJail, mail = [], log = [] }) {
  return liftConstructorArg('jobRunner', {
    ...jail,
    agentJail,
    inJobScope,
    killJobScope: () => {},
    expandTilde: (p) => p,
    homedir: () => cwd,
    readConfig: () => ({}),
    hive: {
      root: () => root,
      workspaceOf: () => ({ cwd }),
      agentProvider: () => 'claude',
      isReviewerAgent: () => false,
      cardRecord: () => null,
      activeCardsOf: () => [],
      send: (m) => { mail.push(m); },
      appendLog: (e) => { log.push(e); }
    }
  });
}

/** One agent's folders, a stand-in systemd-run that runs what it is given, and a run() that puts a command through the wired JobRunner. */
function floor(t, agentJail) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(jailFixtureRoot(), 'job-real-jail-')));
  t.after(() => rmTree(base));
  const root = path.join(base, 'hive');
  const agentDir = path.join(root, 'agents', ID);
  const scratchRoot = path.join(base, 'scratch');
  const netDir = path.join(scratchRoot, '.jail-net', ID);
  const bin = path.join(base, 'bin');
  const requests = path.join(agentDir, 'job-requests');
  for (const d of [path.join(base, 'home'), path.join(root, 'bin'), requests, path.join(scratchRoot, ID), netDir, bin]) fs.mkdirSync(d, { recursive: true });
  jail.installJailNet(netDir);
  const scopeLog = path.join(base, 'scopes.log');
  fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/sh\necho "$*" >> '${scopeLog}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldOff = process.env.MD_NO_AGENT_SCOPE;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  delete process.env.MD_NO_AGENT_SCOPE;
  t.after(() => { process.env.PATH = oldPath; process.env.MD_NO_AGENT_SCOPE = oldOff; });
  const plan = (id, provider, cwd) => jail.jailPlan({
    provider, agentId: id, home: path.join(base, 'home'), agentDir, hiveRoot: root, scratchRoot, cwd,
    extraWritable: [], runtimeDirs: [], mainTrees: [],
    net: { dir: netDir, node: process.execPath, proxyPort: jail.JAIL_PROXY_PORT, loopbackPorts: [], privateRelay: true }
  });
  const mail = [];
  const runner = new JobRunner(wiredDeps({ root, cwd: agentDir, agentJail: agentJail ?? plan, mail }));
  const run = async (command) => {
    fs.writeFileSync(path.join(requests, 'j1.json'), JSON.stringify({ kind: 'command', command }));
    await runner.tick();
    await runner.settled();
    const dir = path.join(agentDir, 'job-results', 'j1');
    const log = path.join(dir, 'output.log');
    return {
      result: JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')),
      output: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
    };
  };
  return { run, mail, agentDir, scopes: () => (fs.existsSync(scopeLog) ? fs.readFileSync(scopeLog, 'utf8') : '') };
}

test('the job runner Camp builds starts bwrap, with the job after the jail arguments', () => {
  const deps = wiredDeps({ agentJail: () => ({ ok: true, plan: PLAN }) });
  const wrapped = deps.wrap(ID, ['/bin/echo', '-n', 'hi'], '/');
  assert.equal(wrapped.file, jail.JAIL_BWRAP);
  assert.equal(wrapped.args[0], '--ro-bind', 'no jail argument is lost');
  assert.deepEqual(wrapped.args.slice(-4), ['--', '/bin/echo', '-n', 'hi']);
});

test('live: a command job passes inside the jail and its scope, and its output is kept', LIVE, async (t) => {
  const f = floor(t);
  const { result, output } = await f.run(['/bin/sh', '-c', 'echo "jail=$HIVE_JAIL"']);
  assert.equal(result.ok, true, `${result.reason}\n${output}`);
  assert.equal(result.exitCode, 0);
  assert.match(output, /^jail=1$/m, 'the job ran inside the jail');
  assert.match(f.scopes(), /--unit=camp-job-a1-j1 .*\/usr\/bin\/bwrap --ro-bind/, 'the job scope started bwrap');
});

test('live: a failing job reports its own exit code and output', LIVE, async (t) => {
  const f = floor(t);
  const { result, output } = await f.run(['/bin/sh', '-c', 'echo "suite broke"; exit 7']);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7, output);
  assert.match(result.failures, /suite broke/);
  assert.match(f.mail.at(-1).body, /suite broke/, 'the output reaches the worker');
});

test('a jail that cannot be planned fails the job and never runs it', LINUX, async (t) => {
  const f = floor(t, () => ({ ok: false, error: 'no bwrap here' }));
  const marker = path.join(f.agentDir, 'ran');
  const { result } = await f.run(['/bin/sh', '-c', `touch '${marker}'`]);
  assert.equal(result.ok, false);
  assert.match(result.reason, /jail could not be planned: no bwrap here/);
  assert.equal(fs.existsSync(marker), false, 'the job ran unjailed');
  assert.equal(f.scopes(), '', 'nothing was started');
});
