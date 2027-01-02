'use strict';
// Preload for every test process (node --require): any directory a test makes with fs.mkdtemp under the temp
// root is removed when the process exits, so a test that forgets its own teardown cannot leave it behind.
// The suite runners point TMPDIR at a per-run folder and fail the run if anything is still in it afterwards.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = new Set();
// Set by load-ts.cjs when it loads this in a helper that had no preload. Such a helper only records what it makes:
// the test file's process removes it, so a helper killed before its own cleanup is not a leak.
const HELPER = globalThis.campTmpHelper === true;
const LEDGER = process.env.CAMP_SUITE_TMP_LEDGER;
const SHORT_ROOT = process.env.CAMP_SUITE_SHORT_ROOT || '/tmp';
const roots = () => [os.tmpdir(), '/tmp', SHORT_ROOT].map((r) => path.resolve(r));
const track = (dir) => {
  const abs = path.resolve(dir);
  if (roots().some((r) => abs === r || abs.startsWith(r + path.sep))) {
    made.add(abs);
    // A SIGKILLed process cannot run the exit handler below, so the run's owner removes what is recorded here.
    if (LEDGER) { try { fs.appendFileSync(LEDGER, abs + '\n'); } catch { /* the leak check still reports it */ } }
  }
  return dir;
};

const { mkdtempSync, mkdtemp } = fs;
fs.mkdtempSync = function (...args) { return track(mkdtempSync.apply(this, args)); };
fs.mkdtemp = function (...args) {
  const cb = args[args.length - 1];
  if (typeof cb !== 'function') return mkdtemp.apply(this, args);
  return mkdtemp.apply(this, [...args.slice(0, -1), (err, dir) => { if (!err) track(dir); cb(err, dir); }]);
};
const promisesMkdtemp = fs.promises.mkdtemp;
fs.promises.mkdtemp = async function (...args) { return track(await promisesMkdtemp.apply(this, args)); };

// Every test file's process is tagged; tools/run-suite.cjs finds, kills and fails what a file left running (see orphan-guard.cjs).
// The check cannot run here: a helper that exits when its parent does (an IPC child) is still alive until this process is gone.
// node --test marks its file processes with NODE_TEST_CONTEXT; the runner itself and direct node runs are not guarded.
const fileTag = !HELPER && process.env.NODE_TEST_CONTEXT && process.argv[1]
  ? `${process.env.CAMP_TEST_RUN_ROOT || 'adhoc'}/${path.basename(process.argv[1])}#${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  : null;
if (fileTag) process.env.CAMP_TEST_RUN = fileTag;
// Each test file gets its own temp root (tracked above, so it is removed at exit or by the ledger), so one file's
// tmp prune or sweep can never delete another file's dirs.
const runTmp = os.tmpdir();
// A unix socket path holds 107 bytes and a longer one is cut short without an error, so two sockets collide or one lands
// as a stray file (the gate's "md" leak). A run folder too deep to leave a test SOCKET_ROOM gets its file roots
// right in SHORT_ROOT (Camp's temp root, off a slow /tmp), or in /tmp when that is too deep too. src/main/suiteTmp.ts reads the names.
const SOCKET_PATH_MAX = 107;
const SOCKET_ROOM = 60;
const roomy = (prefix) => Buffer.byteLength(prefix + 'XXXXXX') <= SOCKET_PATH_MAX - SOCKET_ROOM;
const makeFileRoot = () => {
  const inRun = path.join(runTmp, 'file-');
  if (roomy(inRun)) return fs.mkdtempSync(inRun);
  const short = path.join(SHORT_ROOT, '_' + process.pid.toString(36) + '-');
  if (SHORT_ROOT !== '/tmp' && roomy(short)) { try { return fs.mkdtempSync(short); } catch { /* not writable here */ } }
  return fs.mkdtempSync('/tmp/camp-file-');
};
const fileRoot = fileTag ? makeFileRoot() : null;
if (fileRoot) process.env.TMPDIR = fileRoot;
// Names this test file as the maker of a run-folder entry, so the leak check can say who left it. The file root is named
// too: a child that outlives this process can make it again. `name` is what the test called the folder, before any rename.
const own = (dir, name) => {
  if (LEDGER) { try { fs.appendFileSync(LEDGER + '-owners', JSON.stringify({ dir, file: process.argv[1], name }) + '\n'); } catch { /* reported without an owner */ } }
};
if (fileRoot) own(fileRoot, 'file-');

// The merge-eval child finishes its rebase after its parent is gone, and it has no preload to record its scratch
// folder. Renaming that folder away below would strand it, so wait while its live owner still has it.
const REBASE_SCRATCH = /^camp-tmp-rebase-(\d+)\./;
const running = (pid) => {
  try { return !/^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};
const awaitRebases = (root) => {
  const busy = () => fs.readdirSync(root).some((name) => {
    const pid = Number(REBASE_SCRATCH.exec(name)?.[1]);
    return pid && pid !== process.pid && !made.has(path.join(root, name)) && running(pid);
  });
  // Required only here: fixtures copy this preload on its own.
  if (busy()) require('./wait.cjs').untilSync(() => !busy());
};

// Creating the name fails if it is taken, so two files exiting at once cannot both get it. Looking first and then
// renaming lost a leak: rename silently replaces an empty folder or a file.
const claim = (to, folder) => (folder ? fs.mkdirSync(to) : fs.writeFileSync(to, '', { flag: 'wx' }));

const helperMade = () => {
  try { return new Set(fs.readFileSync(LEDGER, 'utf8').split('\n')); } catch { return new Set(); }
};

if (!HELPER) process.on('exit', () => {
  // Anything made in the file root without mkdtemp (a plain mkdir under os.tmpdir()) is a leak: hand it to the run's folder so the leak check sees it.
  if (fileRoot) {
    try {
      awaitRebases(fileRoot);
      const recorded = helperMade();
      for (const name of fs.readdirSync(fileRoot)) {
        const abs = path.join(fileRoot, name);
        if (made.has(abs) || recorded.has(abs)) continue;
        try {
          const folder = fs.lstatSync(abs).isDirectory();
          // A same-named leak from another file holds the plain name: take a pid-unique one.
          let to = path.join(runTmp, name);
          try { claim(to, folder); } catch { to += '-' + process.pid; claim(to, folder); }
          // A file root outside the run folder can be on another filesystem than the run folder: the claimed name alone reports the leak.
          try { fs.renameSync(abs, to); } catch { /* the claim stays as the report */ }
          own(to, name);
        } catch { made.delete(fileRoot); /* keep the file root so the leak check still sees it */ }
      }
    } catch { /* nothing to hand over */ }
  }
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch { /* the run's leak check reports what is left */ }
  }
});
