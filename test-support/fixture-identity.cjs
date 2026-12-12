'use strict';

/**
 * Commit identity for test fixtures, carried in the environment so no test writes
 * `git config user.*`. A config write lands in whatever repo git resolves from the cwd, and a
 * mis-resolved cwd once stamped every worker commit in the Camp repo as Fixture.
 * Require it before the first git call; each test file runs in its own process.
 */

const FIXTURE_NAME = 'Fixture';
const FIXTURE_EMAIL = 'fx@example.com';

for (const role of ['AUTHOR', 'COMMITTER']) {
  process.env[`GIT_${role}_NAME`] = FIXTURE_NAME;
  process.env[`GIT_${role}_EMAIL`] = FIXTURE_EMAIL;
}

module.exports = { FIXTURE_NAME, FIXTURE_EMAIL };
