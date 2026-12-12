'use strict';
// npm run test:focused: the node suite with TMPDIR pointed at a per-run folder, the cleanup preload loaded, and the
// run failed when a test leaves anything in that folder. Extra args are test files (default test/*.test.cjs).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
// load-ts points this process at a throwaway home; the host suite lock lives under the one it was launched with.
const launchHome = os.homedir();
const loadTs = require('../test-support/load-ts.cjs');

const root = path.join(__dirname, '..');
const { openSuiteTmp, leakDetail, realLeakNote } = loadTs('src/main/suiteTmp.ts');
const { acquireSuiteLock, suiteLockFile, SUITE_LOCK_NOTICE_MS, SUITE_LOCK_OFF } = loadTs('src/main/suiteLock.ts');
const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-suite-run-'));
const tapPath = path.join(os.tmpdir(), `camp-suite-${process.pid}.tap`);
// A failing run keeps its TAP in the real temp root on purpose, so the leak note leaves it out.
const tmp = openSuiteTmp(parent, root, os.tmpdir(), [path.basename(tapPath)]);
const files = process.argv.slice(2);
const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tapPath}`];
const POLL_MS = 500;
// A suite past this bound is killed (group SIGKILL, exit 124), so a hung or orphaned test cannot run for hours.
const SUITE_TIMEOUT_SEC = Number(process.env.CAMP_SUITE_TIMEOUT_SEC) || 1800;
// Tests run at background nice, never above the caller (Camp itself may run at a negative nice).
const BACKGROUND_NICE = 10;
try { os.setPriority(Math.max(os.getPriority(0), BACKGROUND_NICE)); } catch { /* cannot lower priority: run as is */ }
// The suite runs in its own process group, and a detached watchdog (its own session, so a group kill of the wrapper does not
// reach it) kills that group once the wrapper pid is gone. That is the only thing that reaps the suite after a SIGKILL.
const watchdog = `
const [wrapper, group, dir, tap, poll] = process.argv.slice(1);
const alive = () => { try { process.kill(Number(wrapper), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const timer = setInterval(() => {
  if (alive()) return;
  clearInterval(timer);
  try { process.kill(-Number(group), 'SIGKILL'); } catch {}
  // The close handler removes dir before it exits and keeps a failing run's TAP, so a dir still here means the wrapper died
  // without reaching close, and only then is the TAP an orphan.
  const fs = require('node:fs');
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(tap, { force: true });
}, Number(poll));
`;
// A full run (no file args) takes the host suite lock the merge gate takes, so two full suites never overlap. A focused
// run does not wait. The suite itself gets the lock switched off: this wrapper is its holder.
async function takeSuiteLock() {
  const env = { ...process.env, HOME: launchHome };
  if (files.length || !suiteLockFile(env)) return;
  const notice = setTimeout(() => console.error('waiting for the host suite lock: another full suite is running'), SUITE_LOCK_NOTICE_MS);
  const lock = await acquireSuiteLock({ env });
  clearTimeout(notice);
  if (!lock.held) console.error(`host suite lock not taken after ${Math.round(lock.waitedMs / 1000)} s: running beside another suite`);
}
takeSuiteLock().then(() => {
const child = spawn(process.execPath, [...tmp.nodeArgs, '--test', '--test-timeout=300000', ...reporters, ...(files.length ? files : fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.cjs')).sort().map((f) => path.join('test', f)))],
  { cwd: root, stdio: 'inherit', detached: true, env: { ...process.env, TMPDIR: tmp.dir, CAMP_SUITE_LOCK: SUITE_LOCK_OFF } });
spawn(process.execPath, ['-e', watchdog, String(process.pid), String(child.pid), parent, tapPath, String(POLL_MS)], { detached: true, stdio: 'ignore' }).unref();
function killGroup(sig) { try { process.kill(-child.pid, sig); } catch { /* group already gone */ } }
let timedOut = false;
const bound = setTimeout(() => { timedOut = true; console.error(`\nrun-suite: killed after ${SUITE_TIMEOUT_SEC}s (CAMP_SUITE_TIMEOUT_SEC)`); killGroup('SIGKILL'); }, SUITE_TIMEOUT_SEC * 1000);
// Ctrl-C and a plain kill reach only the wrapper (the suite is in another group), so pass them on and leave with the usual code.
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.prependListener(sig, () => { // before load-ts's own SIGTERM exit, which would skip the note
  killGroup('SIGKILL');
  const finished = tmp.finish();
  fs.rmSync(parent, { recursive: true, force: true });
  fs.rmSync(tapPath, { force: true });
  const note = realLeakNote(finished);
  if (note) fs.writeSync(2, note + '\n');
  process.exit(code);
});
// Leaf failures from the TAP file: every `not ok` whose yaml block is not a parent reporting its children's failures.
function failedTests(tap) {
  const lines = tap.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*not ok \d+ - (.*)$/.exec(lines[i]);
    if (!m) continue;
    let location = '';
    let parent = false;
    for (let j = i + 1; j < lines.length && !/^\s*\.\.\.\s*$/.test(lines[j]) && !/^\s*(not )?ok \d+ /.test(lines[j]); j++) {
      const loc = /^\s*location: '(.*)'$/.exec(lines[j]);
      if (loc) location = loc[1];
      if (/failureType: 'subtestsFailed'/.test(lines[j])) parent = true;
    }
    if (!parent) out.push(`  ${m[1]}  (${location || 'no location'})`);
  }
  return out;
}
child.on('close', (code) => {
  clearTimeout(bound);
  killGroup('SIGKILL');
  const status = timedOut ? 124 : code;
  let failed = [];
  try { failed = failedTests(fs.readFileSync(tapPath, 'utf8')); } catch { /* no TAP written: the run died before reporting */ }
  if (failed.length) console.error(`\nFAILED TESTS (${failed.length}):\n${failed.join('\n')}`);
  if (failed.length || status !== 0) console.error(`full TAP: ${tapPath}`);
  else fs.rmSync(tapPath, { force: true });
  const finished = tmp.finish();
  fs.rmSync(parent, { recursive: true, force: true });
  const leak = leakDetail(finished);
  const note = realLeakNote(finished);
  if (note) console.error(note);
  if (leak) console.error(leak);
  process.exit(status !== 0 ? (status ?? 1) : leak ? 1 : 0);
});
});
