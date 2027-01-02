'use strict';

// A child that a test keeps alive must end with the test process, SIGKILL included, where no t.after runs. Its stdin is a
// pipe only that process holds, so end of file means the parent is gone.

const { spawn } = require('node:child_process');

const IDLE = 'setInterval(() => {}, 1000);';
// unref: the watch must not keep alive a child whose own work is done.
const WATCH = "process.stdin.on('end', () => process.exit()).resume(); process.stdin.unref();";

/** `node -e script ...args`. `stdio` is for stdout and stderr. */
function spawnHeld({ script = IDLE, args = [], stdio = ['ignore', 'ignore'], ...options } = {}) {
  return spawn(process.execPath, ['-e', `${WATCH}\n${script}`, ...args], { ...options, stdio: ['pipe', ...stdio] });
}

/** An idle `sh` whose command line ends in `args` (the first is $0), for code that reads command lines. `before` runs first. */
function spawnHeldShell(args, { before = '', ...options } = {}) {
  return spawn('/bin/sh', ['-c', `${before}while read -r _; do :; done`, ...args], { ...options, stdio: ['pipe', 'ignore', 'ignore'] });
}

module.exports = { spawnHeld, spawnHeldShell };
