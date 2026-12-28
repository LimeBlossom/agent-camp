'use strict';

// An agent ran a repo script that started batch Unity in its own shell, past the broker, and it hung for an hour.
// Inside the jail every installed editor is now a script that refuses at once and names the broker request to send.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { jailPlan, jailArgv, installJailNet, JAIL_BWRAP, JAIL_PROXY_PORT } = loadTs('src/main/agentJail.ts');
const { JAIL_UNITY_REFUSAL, JAIL_UNITY_REFUSED_EXIT } = loadTs('src/main/jailUnity.ts');

const LINUX = { skip: process.platform !== 'linux' };
const LIVE = { skip: process.platform !== 'linux' ? 'Linux only' : liveJailSkip(JAILED, fs.existsSync(JAIL_BWRAP)) };
const ID = 'charmander-t1';
const VERSION = '6000.3.11f1';

function installEditor(root, version) {
  const bin = path.join(root, version, 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho "real Unity ran"\n', { mode: 0o755 });
  return bin;
}

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(jailFixtureRoot(), 'jail-unity-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'home');
  const hive = path.join(base, 'hive');
  const agentDir = path.join(hive, 'agents', ID);
  const scratchRoot = path.join(base, 'scratch');
  const project = path.join(base, 'Game');
  const netDir = path.join(scratchRoot, '.jail-net', ID);
  for (const d of [home, agentDir, path.join(hive, 'bin'), path.join(scratchRoot, ID), project, netDir]) fs.mkdirSync(d, { recursive: true });
  installJailNet(netDir);
  const hub = path.join(home, 'Unity', 'Hub', 'Editor');
  const editor = installEditor(hub, VERSION);
  const plan = (over = {}) => {
    const r = jailPlan({
      provider: 'antigravity', agentId: ID, home, agentDir, hiveRoot: hive, scratchRoot, cwd: path.join(scratchRoot, ID),
      extraWritable: [], runtimeDirs: [], mainTrees: [],
      net: { dir: netDir, node: process.execPath, proxyPort: JAIL_PROXY_PORT, loopbackPorts: [], privateRelay: true }, ...over
    });
    assert.equal(r.ok, true, r.error);
    return r.plan;
  };
  return { base, hub, editor, agentDir, project, netDir, scratch: path.join(scratchRoot, ID), refusal: path.join(netDir, JAIL_UNITY_REFUSAL), plan };
}

/** What each file mounted over inside the jail shows, by path. */
function covers(plan) {
  const argv = jailArgv(plan, ['/bin/true']);
  const out = new Map();
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) if (argv[i] === '--ro-bind') out.set(argv[i + 2], argv[i + 1]);
  return out;
}

test('a worker, the Boss and the reviewer all see the refusal in place of every installed editor', LINUX, (t) => {
  const f = fixture(t);
  const second = installEditor(f.hub, '6000.4.0f1');
  for (const profile of ['worker', 'boss', 'reviewer']) {
    const seen = covers(f.plan({ profile }));
    for (const bin of [f.editor, second]) assert.equal(seen.get(bin), f.refusal, `${profile}: ${bin}`);
  }
});

test('editors at the configured root are covered as well as the Hub folder\'s, and a linked version by its real path', LINUX, (t) => {
  const f = fixture(t);
  const configured = path.join(f.base, 'editors');
  const elsewhere = installEditor(path.join(f.base, 'big-drive'), VERSION);
  fs.mkdirSync(configured);
  fs.symlinkSync(path.join(f.base, 'big-drive', VERSION), path.join(configured, VERSION));
  const seen = covers(f.plan({ unityEditorRoot: configured }));
  assert.equal(seen.get(elsewhere), f.refusal);
  assert.equal(seen.get(f.editor), f.refusal);
});

test('a plan with no refusal script still leaves no editor that runs', LINUX, (t) => {
  const f = fixture(t);
  assert.equal(covers(f.plan({ net: undefined })).get(f.editor), '/dev/null');
});

test('the refusal fails at once and names the broker request, on stderr and in the log the caller asked for', LINUX, (t) => {
  const f = fixture(t);
  const log = path.join(f.base, 'check.log');
  const r = spawnSync(f.refusal, ['-batchmode', '-quit', '-projectPath', f.project, '-logFile', log],
    { encoding: 'utf8', env: { ...process.env, AGENT_DIR: f.agentDir } });
  assert.equal(r.status, JAIL_UNITY_REFUSED_EXIT, r.stderr);
  assert.match(r.stderr, /^refused: Unity does not run from an agent's shell/);
  assert.match(r.stderr, /request_job with kind "unity"/);
  assert.ok(r.stderr.includes(`${f.agentDir}/unity-requests/`), r.stderr);
  const spec = JSON.parse(r.stderr.split('\n').find((l) => l.startsWith('{')));
  assert.equal(spec.project, f.project, 'the request is ready to send');
  assert.deepEqual(spec.args, ['-quit']);
  assert.equal(fs.readFileSync(log, 'utf8'), r.stderr);
});

test('reinstalling the refusal leaves an unchanged script alone, so a running jail never sees a partial one', LINUX, (t) => {
  const f = fixture(t);
  const before = fs.statSync(f.refusal);
  installJailNet(f.netDir);
  assert.equal(fs.statSync(f.refusal).ino, before.ino);
  fs.writeFileSync(f.refusal, '#!/bin/sh\n');
  installJailNet(f.netDir);
  assert.match(fs.readFileSync(f.refusal, 'utf8'), /refused: Unity/);
  assert.ok(fs.statSync(f.refusal).mode & 0o100, 'executable');
});

test('live: a repo script that starts Unity is refused inside the jail and still works outside it', LIVE, (t) => {
  const f = fixture(t);
  const script = path.join(f.project, 'check-unity-errors.sh');
  fs.writeFileSync(script, `#!/bin/bash\n"${f.editor}" -batchmode -quit -projectPath "${f.project}" -logFile "${path.join(f.scratch, 'check.log')}"\n`);
  const inside = spawnSync(JAIL_BWRAP, jailArgv(f.plan(), ['/bin/bash', script]), { encoding: 'utf8' });
  assert.equal(inside.status, JAIL_UNITY_REFUSED_EXIT, inside.stderr);
  assert.match(inside.stderr, /refused: Unity does not run from an agent's shell/);
  assert.doesNotMatch(inside.stdout, /real Unity ran/);
  const outside = spawnSync('/bin/bash', [script], { encoding: 'utf8' });
  assert.equal(outside.status, 0, outside.stderr);
  assert.match(outside.stdout, /real Unity ran/);
});
