'use strict';

// Inside a hive jail bwrap cannot nest and /var/tmp is read-only, so the live jail tests skip
// there and fixtures go under the jail's writable /tmp. Outside a jail nothing changes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

/** Parent folder for jail fixtures: /var/tmp outside a jail (its /tmp is a private tmpfs), /tmp inside one. */
function jailFixtureRoot(jailed = JAILED) {
  // Not os.tmpdir() when jailed: the suite nests TMPDIR too deep for a unix socket path (107 bytes).
  return jailed ? '/tmp' : (process.env.JAIL_TEST_TMP || '/var/tmp');
}

module.exports = { insideJail, JAILED, liveJailSkip, jailFixtureRoot };
