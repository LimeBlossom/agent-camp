'use strict';

// A killed test run must leave no child processes: a holder spawned by done-archive-sweep-5368-b ran on for nine days.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { until } = require('../test-support/wait.cjs');
const { spawnHeld } = require('../test-support/held-child.cjs');

const HELPER = require.resolve('../test-support/held-child.cjs');
/** Signal 0 finds a zombie too, and an orphan waits for its new parent to reap it. */
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return process.platform !== 'linux'; }
};

test('held children end when the process that spawned them is SIGKILLed', async (t) => {
  const runner = spawnHeld({
    script: `const { spawnHeld, spawnHeldShell } = require(${JSON.stringify(HELPER)});
process.stdout.write(JSON.stringify([spawnHeld().pid, spawnHeldShell(['held']).pid]) + '\\n');
setInterval(() => {}, 1000);`,
    stdio: ['pipe', 'inherit']
  });
  let pids = [];
  t.after(() => { for (const pid of [runner.pid, ...pids]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });
  pids = JSON.parse(await new Promise((resolve) => runner.stdout.once('data', (d) => resolve(String(d)))));
  assert.ok(pids.every(alive));
  runner.kill('SIGKILL');
  await until(() => !pids.some(alive), `children outlived their parent: ${pids}`);
});

// An idle child spawned directly ends only when a t.after runs, and a killed run runs none. A sleep under 100 s ends on its own.
const IDLE_SPAWN = /\bspawn\([^\n]*(setInterval\(\) *=> *\{\}|\bsleep \d{3})/;
const MARK = '// outlives-parent:';

test('no test file spawns an idle child that can outlive it, unless the line above says why', () => {
  const found = [];
  for (const name of fs.readdirSync(__dirname).filter((n) => n.endsWith('.cjs') && n !== path.basename(__filename))) {
    const lines = fs.readFileSync(path.join(__dirname, name), 'utf8').split('\n');
    lines.forEach((line, i) => { if (IDLE_SPAWN.test(line) && !lines[i - 1]?.includes(MARK)) found.push(`${name}:${i + 1}`); });
  }
  assert.deepEqual(found, [], 'use spawnHeld or spawnHeldShell from test-support/held-child.cjs');
});
