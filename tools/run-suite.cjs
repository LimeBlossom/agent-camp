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
const { SUITE_TEST_TIMEOUT_MS } = loadTs('src/main/campMergeSuite.ts');
const { acquireSuiteLock, suiteLockFile, SUITE_LOCK_NOTICE_MS, SUITE_LOCK_OFF } = loadTs('src/main/suiteLock.ts');
const { chooseCampTmpRoot } = loadTs('src/main/campTmpChoice.ts');
const TMPFS_MAGIC = 0x01021994;
/** Camp's own temp root when this run would land in a /tmp on disk, which a full suite saturates until tests time out. A /tmp in memory (an agent's jail) stays. */
function suiteBase() {
  const now = os.tmpdir();
  try {
    if (!process.env.CAMP_TMPDIR && fs.statfsSync(now).type === TMPFS_MAGIC) return now;
    const root = chooseCampTmpRoot({ env: process.env, platform: process.platform, home: launchHome, currentTmp: fs.realpathSync(now) });
    if (!root) return now;
    fs.mkdirSync(root, { recursive: true });
    fs.accessSync(root, fs.constants.W_OK);
    return root;
  } catch { return now; }
}
const base = suiteBase();
const KEPT_TAPS = 20;
const TAP_NAME = /^camp-suite-(\d+)\.tap$/;
// This folder is not cleared at boot as /tmp is: keep the newest failing TAPs, and any whose run is still going.
function pruneTaps() {
  const mtime = (f) => { try { return fs.statSync(path.join(base, f)).mtimeMs; } catch { return 0; } };
  const alive = (f) => { try { process.kill(Number(TAP_NAME.exec(f)[1]), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const old = fs.readdirSync(base).filter((f) => TAP_NAME.test(f)).sort((a, b) => mtime(b) - mtime(a)).slice(KEPT_TAPS);
  for (const f of old) if (!alive(f)) fs.rmSync(path.join(base, f), { force: true });
}
try { pruneTaps(); } catch { /* the run matters more */ }
const parent = fs.mkdtempSync(path.join(base, 'camp-suite-run-'));
const tapPath = path.join(base, `camp-suite-${process.pid}.tap`);
// A failing run keeps its TAP in the real temp root on purpose, so the leak note leaves it out.
const tmp = openSuiteTmp(parent, root, base, [path.basename(tapPath)]);
const files = process.argv.slice(2);
const orphanGuard = require('../test-support/orphan-guard.cjs');
// Names this run in every test file's CAMP_TEST_RUN tag, so a process one of them left behind is found after the run by its environment.
const ORPHAN_GRACE_MS = 1500;
// Under an outer run's root, so that run (src/main/gateJob.ts) still finds what this one leaves when it is killed.
const RUN_ROOT = `${process.env.CAMP_TEST_RUN_ROOT ? `${process.env.CAMP_TEST_RUN_ROOT}/` : ''}run-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tapPath}`];
// CAMP_SUITE_WATCHDOG_POLL_MS lets a test push the watchdog out of reach, to prove the wrapper's own signal handler does the cleanup.
const POLL_MS = Number(process.env.CAMP_SUITE_WATCHDOG_POLL_MS) || 500;
// A suite past this bound is killed (group SIGKILL, exit 124), so a hung or orphaned test cannot run for hours.
const SUITE_TIMEOUT_SEC = Number(process.env.CAMP_SUITE_TIMEOUT_SEC) || 1800;
// Per-test timeout: a test that never settles fails red in seconds. CAMP_SUITE_TEST_TIMEOUT_MS is a test seam; the default is the gate's constant.
const TEST_TIMEOUT_MS = Number(process.env.CAMP_SUITE_TEST_TIMEOUT_MS) || SUITE_TEST_TIMEOUT_MS;
// Tests run at background nice, never above the caller (Camp itself may run at a negative nice).
const BACKGROUND_NICE = 10;
try { os.setPriority(Math.max(os.getPriority(0), BACKGROUND_NICE)); } catch { /* cannot lower priority: run as is */ }
// The suite runs in its own process group, and a detached watchdog (its own session, so a group kill of the wrapper does not
// reach it) kills that group once the wrapper pid is gone. That is the only thing that reaps the suite after a SIGKILL.
const watchdog = `
const [wrapper, group, dir, tap, poll, root, runRoot] = process.argv.slice(1);
const alive = () => { try { process.kill(Number(wrapper), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const timer = setInterval(() => {
  if (alive()) return;
  clearInterval(timer);
  try { process.kill(-Number(group), 'SIGKILL'); } catch {}
  // A process that left the group: by its tag, then by the run's folders, read before they go.
  try { require(root + '/test-support/orphan-guard.cjs').reapSurvivors((t) => t.startsWith(runRoot + '/'), 0, Number(group)); } catch {}
  try { require(root + '/test-support/load-ts.cjs')('src/main/suiteTmp.ts').reapDeadRun(dir); } catch {}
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
// A signal during the wait aborts it: the wrapper cleans its folder and exits with the usual code instead of dying by signal.
// Prepended, because load-ts has its own exit-on-signal listener that would otherwise end the process before this cleanup.
const waitAbort = new AbortController();
const SIGNAL_CODES = [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]];
const waitHandlers = SIGNAL_CODES.map(([sig, code]) => [sig, () => { waitAbort.abort(); fs.rmSync(parent, { recursive: true, force: true }); process.exit(code); }]);
for (const [sig, handler] of waitHandlers) process.prependListener(sig, handler);
async function takeSuiteLock() {
  const env = { ...process.env, HOME: launchHome };
  if (files.length || !suiteLockFile(env)) return;
  const notice = setTimeout(() => console.error('waiting for the host suite lock: another full suite is running'), SUITE_LOCK_NOTICE_MS);
  const lock = await acquireSuiteLock({ env, signal: waitAbort.signal });
  clearTimeout(notice);
  if (!lock.held) console.error(`host suite lock not taken after ${Math.round(lock.waitedMs / 1000)} s: running beside another suite`);
}
takeSuiteLock().then(() => {
for (const [sig, handler] of waitHandlers) process.removeListener(sig, handler);
const child = spawn(process.execPath, [...tmp.nodeArgs, '--test', `--test-timeout=${TEST_TIMEOUT_MS}`, ...reporters, ...(files.length ? files : fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.cjs')).sort().map((f) => path.join('test', f)))],
  { cwd: root, stdio: 'inherit', detached: true, env: { ...process.env, TMPDIR: tmp.dir, CAMP_SUITE_LOCK: SUITE_LOCK_OFF, CAMP_TEST_RUN_ROOT: RUN_ROOT, ...tmp.env } });
spawn(process.execPath, ['-e', watchdog, String(process.pid), String(child.pid), parent, tapPath, String(POLL_MS), root, RUN_ROOT], { detached: true, stdio: 'ignore' }).unref();
function killGroup(sig) { try { process.kill(-child.pid, sig); } catch { /* group already gone */ } }
let timedOut = false;
function killAtBound() { timedOut = true; console.error(`\nrun-suite: killed after ${SUITE_TIMEOUT_SEC}s (CAMP_SUITE_TIMEOUT_SEC)`); killGroup('SIGKILL'); }
// Test seam: CAMP_SUITE_BOUND_START_FILE delays the clock until that file exists, so a test measures the bound from the moment its spec is running, not from process startup.
const boundStartFile = process.env.CAMP_SUITE_BOUND_START_FILE;
let bound = null;
let startPoll = null;
function armBound() { bound = setTimeout(killAtBound, SUITE_TIMEOUT_SEC * 1000); }
if (boundStartFile) startPoll = setInterval(() => { if (fs.existsSync(boundStartFile)) { clearInterval(startPoll); startPoll = null; armBound(); } }, 20);
else armBound();
// Ctrl-C and a plain kill reach only the wrapper (the suite is in another group), so pass them on and leave with the usual code.
// prependListener: load-ts already exits on these signals with the same codes, and would otherwise run first and skip this cleanup.
for (const [sig, code] of SIGNAL_CODES) process.prependListener(sig, () => {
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
  clearInterval(startPoll);
  // A file killed outright (timeout, SIGKILL) never ran its own check; what its descendants left behind is found here: by
  // tag, and by session (child.pid is the session id of every descendant that did not setsid), which catches one whose
  // environment was scrubbed. This runs before the group kill, which would otherwise end them unreported.
  // The grace lets a helper that exits when its parent does (an IPC child) finish dying before it counts as left behind.
  const orphans = orphanGuard.reapSurvivors((t) => t.startsWith(RUN_ROOT + '/'), ORPHAN_GRACE_MS, child.pid);
  killGroup('SIGKILL');
  if (orphans.length) {
    const byFile = new Map();
    for (const o of orphans) {
      const file = o.tag === null ? '(untagged: environment scrubbed)' : o.tag.slice(RUN_ROOT.length + 1).split('#')[0];
      byFile.set(file, [...(byFile.get(file) ?? []), o]);
    }
    for (const [file, list] of byFile) console.error(`\nFAILED: ${file} left ${list.length} process(es) running after the run, now killed:\n  ${orphanGuard.describe(list)}`);
  }
  const status = timedOut ? 124 : code;
  let failed = [];
  try { failed = failedTests(fs.readFileSync(tapPath, 'utf8')); } catch { /* no TAP written: the run died before reporting */ }
  if (failed.length) console.error(`\nFAILED TESTS (${failed.length}):\n${failed.join('\n')}`);
  if (failed.length || status !== 0) console.error(`full TAP: ${tapPath}`);
  else fs.rmSync(tapPath, { force: true });
  const finished = tmp.finish();
  fs.rmSync(parent, { recursive: true, force: true });
  const strays = finished.orphans ?? [];
  if (strays.length) console.error(`\nFAILED: the run left ${strays.length} process(es) running outside its session, now killed:\n  ${orphanGuard.describe(strays)}`);
  const leak = leakDetail(finished);
  const note = realLeakNote(finished);
  if (note) console.error(note);
  if (leak) console.error(leak);
  process.exit(status !== 0 ? (status ?? 1) : leak || orphans.length || strays.length ? 1 : 0);
});
});
