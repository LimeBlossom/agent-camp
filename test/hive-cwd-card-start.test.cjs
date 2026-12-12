'use strict';
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

require('../test-support/fixture-identity.cjs');

/**
 * task-20261206005311-2004: a card start on an agent whose registry cwd is invalid points the registry at
 * the card clone the harness placed, and the Unity broker then accepts a request for that project.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-cwd-start-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
const { HiveManager } = loadTs('src/main/hive.ts');
const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const UNITY_VERSION = '6000.3.11f1';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function unityProject(dir) {
  fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), `m_EditorVersion: ${UNITY_VERSION}\n`);
  return dir;
}

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-cwd-start-')));
  t.after(() => rmTree(home));
  const hiveRoot = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  unityProject(repo);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{ id: 'card-1', title: 'Unity card', status: 'doing', project: 'TestProj', assignee: 'a1' }]
  }));
  return { home, hiveRoot, repo };
}

function brokerFor(t, hive, hiveRoot, home) {
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', UNITY_VERSION, 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho "fake unity $*" > "$6"\necho png > "$MD_UNITY_OUT/shot.png"\nexit 0\n', { mode: 0o755 });
  return new UnityBroker(withFixedMemory({
    hiveRoot: () => hiveRoot,
    agent: (id) => {
      const a = hive.registry().agents[id];
      return a ? { unity: true, cwd: a.cwd, extraDirs: a.extraDirs ?? [] } : null;
    },
    notify: () => {},
    log: () => {},
    editorRoot: () => path.join(home, 'Editor'),
    resultsRoot: () => scratchRoot,
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} })
  }));
}

test('a card start repoints an invalid registry cwd at the placed clone, and the broker then accepts its Unity project', { skip: process.platform !== 'linux' }, async (t) => {
  const { home, hiveRoot } = fixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  // The registry cwd does not exist. ensureAgent runs the card start (the card is assigned to a1), which
  // places the clone and must repoint the registry at it.
  const stale = path.join(home, 'gone');
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: stale });
  const entry = hive.registry().agents.a1;
  const clone = path.join(scratchRoot, 'a1', 'repo-card-1'); // cloneFolder(repo, card id)
  assert.equal(entry.cwd, clone, 'the registry cwd must follow the placed clone');
  assert.equal(entry.cwdValid, true);
  assert.equal(fs.existsSync(path.join(clone, 'ProjectSettings', 'ProjectVersion.txt')), true, 'the clone holds the Unity project');

  // The broker accepts a request for the clone's project.
  const broker = brokerFor(t, hive, hiveRoot, home);
  const queue = path.join(hiveRoot, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const req = path.join(queue, 'clone.json');
  fs.writeFileSync(req, JSON.stringify({ project: clone }));
  const out = await broker.handle('a1', req);
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
});
