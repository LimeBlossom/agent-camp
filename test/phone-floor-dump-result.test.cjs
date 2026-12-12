'use strict';
// The narrow-width phone layout test reads its measurements from headless Chrome's --dump-dom output. Chrome's
// shutdown after that dump makes about 40 serial fsyncs on its profile, which the merge gate keeps on a disk
// shared with the suite; under that load the exit outlasted the 20 s attempt with the complete dump already on
// stdout ("browser hung for 20000ms (stdout=819)"), three attempts in a row. These run that test against a fake
// browser that dumps and then stalls or fails, so its verdict must come from the dump, not from the exit.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LAYOUT_FILE = 'test/phone-floor-model.test.cjs';
const LAYOUT_TEST = 'long model ID keeps name and status inside the phone row at narrow widths';
const WIDTHS = [320, 390];
// Above the layout test's three 20 s launch attempts, so a run that waits for the exit fails on its own
// assertion first; only a run that never ends (dump read, browser left alive) reaches this cap.
const CHILD_CAP_MS = 120000;
// A fake that nothing kills still ends after this, so a failing run leaves no process behind.
const FAKE_LIFETIME_MS = CHILD_CAP_MS + 30000;
const skip = process.platform === 'win32' && 'the fake browser is a POSIX shebang script';

const fits = { modelPresent: true, pageFits: true, rowFits: true, nameFits: true, statusFits: true, noOverlap: true };
const geometry = Object.fromEntries(WIDTHS.map((width) => [width, { viewport: width, ...fits }]));
const DUMP = `<html><head></head><body><pre id="geometry">${JSON.stringify(geometry)}</pre></body></html>\n`;

// FAKE_BROWSER_MODE: stall = dump, then stay up until killed; crash = dump, then exit 1; fail = exit 1, no dump.
function writeFakeBrowser(dir) {
  const file = path.join(dir, 'fake-chrome');
  fs.writeFileSync(file, `#!${process.execPath}
'use strict';
const fs = require('node:fs');
fs.writeFileSync(process.env.FAKE_BROWSER_PID, String(process.pid));
const mode = process.env.FAKE_BROWSER_MODE;
if (mode !== 'fail') fs.writeSync(1, ${JSON.stringify(DUMP)});
if (mode === 'stall') setTimeout(() => process.exit(0), ${FAKE_LIFETIME_MS});
else { fs.writeSync(2, 'fake browser ' + mode + '\\n'); process.exit(1); }
`, { mode: 0o755 });
  return file;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

function runLayoutTest(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-dump-'));
  const pidFile = path.join(dir, 'pid');
  let pid = null;
  try {
    // NODE_TEST_CONTEXT would make the child report as a file of this run instead of running its own test.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${LAYOUT_TEST}`, LAYOUT_FILE], {
      cwd: ROOT, encoding: 'utf8', timeout: CHILD_CAP_MS, killSignal: 'SIGKILL',
      env: { ...env, PHONE_TEST_BROWSER: writeFakeBrowser(dir), FAKE_BROWSER_MODE: mode, FAKE_BROWSER_PID: pidFile },
    });
    const output = `${run.stdout}${run.stderr}`;
    assert.ok(fs.existsSync(pidFile), `the layout test must launch the fake browser:\n${output}`);
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    return { run, pid, stillRunning: alive(pid), output };
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('narrow-width layout run takes the finished dump when the browser then never exits', { skip }, () => {
  const { run, stillRunning, output } = runLayoutTest('stall');
  assert.equal(run.error, undefined, `the layout run must end on its own, not at the ${CHILD_CAP_MS} ms cap`);
  assert.equal(run.status, 0, `a complete dump is the result; the exit after it must not decide the test:\n${output}`);
  assert.match(output, /^# pass 1$/m);
  assert.equal(stillRunning, false, 'the browser must be killed once its dump is read, not left running');
});

test('narrow-width layout run takes the finished dump when the browser then exits non-zero', { skip }, () => {
  const { run, output } = runLayoutTest('crash');
  assert.equal(run.status, 0, `a failure after a complete dump must not fail the layout test:\n${output}`);
  assert.match(output, /^# pass 1$/m);
});

test('narrow-width layout run still fails when the browser exits non-zero without a dump', { skip }, () => {
  const { run, output } = runLayoutTest('fail');
  assert.notEqual(run.status, 0, 'a browser that never dumped must fail the layout test');
  assert.match(output, /browser exit 1: fake browser fail/);
});
