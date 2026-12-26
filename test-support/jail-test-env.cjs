'use strict';

// Inside a hive jail bwrap cannot nest and /var/tmp is read-only, so the live jail tests skip
// there and fixtures go under the jail's writable /tmp. Outside a jail nothing changes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function pid1() {
  try { return fs.readFileSync('/proc/1/cmdline', 'utf8').split('\0')[0]; } catch { return ''; }
}

/** The jail sets HIVE_JAIL=1; a jail started by an older build is still bwrap at pid 1 (--unshare-pid). */
function insideJail(env = process.env, init = pid1()) {
  return env.HIVE_JAIL === '1' || path.basename(init) === 'bwrap';
}

const JAILED = insideJail();

/** node:test `skip` value for a test that starts a real jail. */
function liveJailSkip(jailed = JAILED, haveBwrap = true) {
  if (jailed) return 'inside a hive jail: bwrap cannot nest';
  if (!haveBwrap) return 'no bwrap';
  return false;
}

/** Why bwrap cannot create a sandbox's namespaces here, or '' when it can. */
function nestedSandboxError() {
  const r = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--unshare-net', '--unshare-pid', '--unshare-ipc', 'true'], { encoding: 'utf8' });
  return r.status === 0 ? '' : (r.stderr || String(r.error || 'exit ' + r.status)).trim().split('\n')[0];
}

/** node:test `skip` value for a test whose code starts its own sandbox. Only a hive jail that cannot nest one skips
 *  it: outside a jail it always runs, so a box where bwrap stops working goes red. */
function nestedSandboxSkip(jailed = JAILED, probe = nestedSandboxError) {
  const error = jailed ? probe() : '';
  return error ? 'inside a hive jail, and a nested sandbox cannot start: ' + error : false;
}

/** Parent folder for jail fixtures: /var/tmp outside a jail (its /tmp is a private tmpfs), /tmp inside one. */
function jailFixtureRoot(jailed = JAILED) {
  // Not os.tmpdir() when jailed: the suite nests TMPDIR too deep for a unix socket path (107 bytes).
  return jailed ? '/tmp' : (process.env.JAIL_TEST_TMP || '/var/tmp');
}

module.exports = { insideJail, JAILED, liveJailSkip, nestedSandboxSkip, jailFixtureRoot };
