'use strict';

// A jail with a read-only git config turns off git's implicit upstream tracking, which would fail writing the config.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { jailPlan } = loadTs('src/main/agentJail.ts');
const ID = 'grookey-test02';

test('a worker jail with a read-only git config sets branch.autoSetupMerge=false for its own git', () => {
  const base = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-no-autotrack-test-')));
  try {
    const home = join(base, 'home');
    const hive = join(base, 'hive');
    const agentDir = join(hive, 'agents', ID);
    const scratchRoot = join(base, 'scratch');
    for (const d of [join(hive, 'bin'), agentDir, join(scratchRoot, ID), home]) mkdirSync(d, { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q', hive]).status, 0);
    const r = jailPlan({ provider: 'claude', agentId: ID, home, agentDir, hiveRoot: hive, scratchRoot, cwd: base, extraWritable: [], runtimeDirs: [], mainTrees: [] });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.plan.gitMetaReadOnly && r.plan.gitMetaReadOnly.length, 'the fixture lays git config read-only');
    assert.equal(r.plan.env.GIT_CONFIG_COUNT, '1');
    assert.equal(r.plan.env.GIT_CONFIG_KEY_0, 'branch.autoSetupMerge');
    assert.equal(r.plan.env.GIT_CONFIG_VALUE_0, 'false');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
