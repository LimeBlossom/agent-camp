'use strict';

// A worker inside a hive jail cannot nest bwrap and sees /var/tmp read-only. Its full suite
// must report the live jail tests as skipped, not failed, while an unjailed run still runs them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = join(__dirname, '..');
const envHelper = () => require('../test-support/jail-test-env.cjs');

test('insideJail: the HIVE_JAIL marker or a bwrap pid 1 means jailed; neither means not', () => {
  const { insideJail } = envHelper();
  assert.equal(insideJail({ HIVE_JAIL: '1' }, '/sbin/init'), true);
  assert.equal(insideJail({}, '/usr/bin/bwrap'), true);
  assert.equal(insideJail({}, '/sbin/init'), false);
  assert.equal(insideJail({}, '/lib/systemd/systemd'), false);
  assert.equal(insideJail({ HIVE_JAIL: '0' }, '/sbin/init'), false);
});

test('liveJailSkip: a jail skips with a reason, missing bwrap skips, otherwise the test runs', () => {
  const { liveJailSkip } = envHelper();
  assert.match(liveJailSkip(true, true), /inside a hive jail/);
  assert.equal(liveJailSkip(false, false), 'no bwrap');
  assert.equal(liveJailSkip(false, true), false);
});

test('nestedSandboxSkip: only a jail that cannot nest a sandbox skips; outside a jail a broken bwrap is never a skip', () => {
  const { nestedSandboxSkip } = envHelper();
  const refused = () => 'bwrap: No permissions to create new namespace';
  assert.equal(nestedSandboxSkip(true, refused), 'inside a hive jail, and a nested sandbox cannot start: ' + refused());
  assert.equal(nestedSandboxSkip(true, () => ''), false);
  assert.equal(nestedSandboxSkip(false, refused), false);
});

test('every jail sets HIVE_JAIL=1 for the process it runs', () => {
  const { jailArgv } = loadTs('src/main/agentJail.ts');
  const argv = jailArgv({ writable: [], readOnly: [], hidden: [], cwd: '/', env: {} }, ['/bin/true']);
  const at = argv.findIndex((x, i) => x === '--setenv' && argv[i + 1] === 'HIVE_JAIL');
  assert.ok(at > 0 && at < argv.indexOf('--'), 'HIVE_JAIL set before the command');
  assert.equal(argv[at + 2], '1');
});

const JAIL_FILES = ['agent-jail', 'agent-jail-claude', 'agent-jail-codex', 'jail-agy-ask-log',
  'jail-ledger-readonly', 'jail-main-tree-readonly', 'jail-provider-env', 'jail-hive-blender']
  .map((f) => join('test', `${f}.test.cjs`));

test('a jailed run reports every live jail test as skipped and fails none', { timeout: 300000 }, () => {
  // NODE_TEST_CONTEXT would make the child think it is a file of this run and skip its files.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...JAIL_FILES], {
    cwd: ROOT, encoding: 'utf8', env: { ...env, HIVE_JAIL: '1' }, timeout: 280000
  });
  const out = r.stdout + r.stderr;
  assert.match(out, /^# fail 0$/m, out.split('\n').filter((l) => /^\s*not ok/.test(l)).join('\n'));
  const live = out.split('\n').filter((l) => /^\s*ok \d+ - live/.test(l));
  assert.ok(live.length >= 15, `expected the live jail tests in the output, saw ${live.length}`);
  for (const l of live) assert.match(l, /# SKIP inside a hive jail/, l);
});
