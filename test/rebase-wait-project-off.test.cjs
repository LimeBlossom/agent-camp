'use strict';

// Camp card camp-rebase-wait-pauses-while-project-off: an approved merge waiting for its worker's rebase keeps its
// wait while its project is off. No mail goes out and the merge is untouched; when the project comes back on the
// worker gets a full wait from then.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const {
  test, BRANCH, TARGET, TIMER_NEVER_FIRES_MS, expireHeldRebase, git, commit, makeRepos, floor
} = require('../test-support/approved-merge-fixture.cjs');
const { restart } = require('../test-support/approved-merge-resume-fixture.cjs');
const { until } = require('../test-support/wait.cjs');
const { readProjectSwitches, writeProjectSwitches, PROJECT_SWITCHES_FILE } = loadTs('src/main/projectSwitches.ts');
const os = require('node:os');
const Module = require('node:module');

// setProjectSwitchByLime and the sync under it live in mainPool.ts, which loads with electron stubbed.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rebase-switch-user-'));
const noop = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
const loadModule = Module._load;
Module._load = function (req, ...rest) {
  if (req !== 'electron') return loadModule.call(this, req, ...rest);
  return new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => userData, isPackaged: false } : noop) });
};
const { APPROVED_REBASE_TIMEOUT_MS } = loadTs('src/main/approvedMerge.ts');

const PROJECT = 'PokeCamp';
const PROJECTS = [PROJECT, 'Rulings'];
const SHORT_WAIT_MS = 300;
// Timer slack: the armed delay is the wait minus the time spent arming, so a slow run is a few ms short of the full wait.
const MOST_OF_WAIT = 0.75;

/** Lime said yes, the cherry-pick tests went red on the moved target, and the worker was asked to rebase. */
async function asked(t, { rebaseTimeoutMs = TIMER_NEVER_FIRES_MS } = {}) {
  const repos = makeRepos(t, { campSuite: true });
  const green = path.join(repos.tmp, 'green');
  commit(repos.wt, 'test/feature.test.cjs', `const fs = require('node:fs');
require('node:test')('no other file', () => require('node:assert/strict').ok(fs.existsSync(${JSON.stringify(green)}) || !fs.existsSync('other.txt')));
`);
  const f = await floor(t, repos, { camp: true, rebaseTimeoutMs, card: { branch: BRANCH } });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase, 'the rebase was asked for');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  fs.writeFileSync(green, '');
  return { repos, f };
}

/** A switch change the way syncProjectSwitches sees it: the readings before and after it. */
function setSwitch(f, change) {
  const root = f.hive.root();
  const before = readProjectSwitches(root);
  const set = writeProjectSwitches(root, change, PROJECTS, 'lime');
  assert.equal(set.error, undefined);
  f.hive.rebaseWaitsOnSwitchChange(before, readProjectSwitches(root));
}

/** Hold all: the saved file does not read and there is no earlier reading. */
function holdAll(f) {
  const root = f.hive.root();
  const before = readProjectSwitches(root);
  const file = path.join(root, PROJECT_SWITCHES_FILE);
  fs.rmSync(file, { force: true });
  readProjectSwitches(root);
  fs.writeFileSync(file, '{ broken');
  const now = readProjectSwitches(root);
  assert.equal(now.holdAll, true);
  f.hive.rebaseWaitsOnSwitchChange(before, now);
}

function assertStillHeld(f, mails) {
  assert.ok(f.get().approveAction?.pendingRebase, 'the held merge stays on the card');
  assert.ok(f.get().limeApproval, "Lime's approval stays on the card");
  assert.equal(f.bossMail().length, mails, 'the Boss hears nothing new');
  assert.ok(f.hive.rebaseTimers.has('c'), 'the wait starts over while the project is off');
}

const OFF = { project: PROJECT, on: false };
const ON = { project: PROJECT, on: true };

test('project off at the timeout keeps the merge and sends no mail', async (t) => {
  const { f } = await asked(t);
  const mails = f.bossMail().length;
  setSwitch(f, OFF);
  expireHeldRebase(f);
  assertStillHeld(f, mails);
});

test('hold all at the timeout keeps the merge and sends no mail', async (t) => {
  const { f } = await asked(t);
  const mails = f.bossMail().length;
  holdAll(f);
  expireHeldRebase(f);
  assertStillHeld(f, mails);
});

test('a Camp restart while the project is off keeps the merge and sends no mail', async (t) => {
  const { f, repos } = await asked(t);
  setSwitch(f, OFF);
  const mails = f.bossMail().length;
  const g = await restart(f, repos);
  g.hive.resumeApprovedRebaseTimers();
  assert.ok(g.hive.rebaseTimers.has('c'), 'a restart arms the wait from now for an off project');
  expireHeldRebase(g);
  assertStillHeld(g, mails);
});

test('after switching on, a full wait passes before the Boss is mailed', async (t) => {
  const { f } = await asked(t, { rebaseTimeoutMs: SHORT_WAIT_MS });
  const mails = f.bossMail().length;
  setSwitch(f, OFF);
  // Timed out while off: the wait starts over, so the Boss is still not mailed.
  expireHeldRebase(f);
  assertStillHeld(f, mails);
  setSwitch(f, ON);
  const timer = f.hive.rebaseTimers.get('c');
  assert.ok(timer, 'the wait starts when the project is on');
  assert.ok(timer._idleTimeout > SHORT_WAIT_MS * MOST_OF_WAIT, 'the worker gets the whole wait from the switch on');
  assert.equal(f.bossMail().length, mails, 'nobody is mailed at the switch on');
  await until(() => f.bossMail().length > mails);
  await f.idle();
  assert.equal(f.bossMail().length, mails + 1, 'the Boss hears once the full wait has passed');
});

test('a Camp restart after switching on keeps the full wait from the switch on', async (t) => {
  const { repos, f } = await asked(t, { rebaseTimeoutMs: SHORT_WAIT_MS });
  const mails = f.bossMail().length;
  // The request is old, as it is when the project was off for a long time: a restart that counted from it would fire at once.
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const action = f.get().approveAction;
  f.hive.patchTask('c', { approveAction: { ...action, pendingRebase: { ...action.pendingRebase, requestedAt: old } } });
  setSwitch(f, OFF);
  setSwitch(f, ON);
  const r = await restart(f, repos);
  r.hive.resumeApprovedRebaseTimers();
  const timer = r.hive.rebaseTimers.get('c');
  assert.ok(timer, 'the restarted Camp runs the wait');
  assert.ok(timer._idleTimeout > APPROVED_REBASE_TIMEOUT_MS * MOST_OF_WAIT, 'the wait is a full one from the switch on, not from the old request');
  assert.equal(r.bossMail().length, mails, 'nobody is mailed at the restart');
});

test('with the project on, the timeout still hands the merge to the Boss', async (t) => {
  const { f } = await asked(t);
  const mails = f.bossMail().length;
  expireHeldRebase(f);
  assert.ok(f.bossMail().length > mails, 'the Boss is mailed as today');
});


/** Lime's own switch through mainPool, and the sync under it, on this fixture's hive. The singletons the sync reaches
 *  after the wait are unset in a test, so they get no-op stubs for the length of the test. */
function switchThroughPool(t, f) {
  const mainBoot = loadTs('src/main/mainBoot.ts');
  const mainEngine = loadTs('src/main/mainEngine.ts');
  const mainServices = loadTs('src/main/mainServices.ts');
  const pool = loadTs('src/main/mainPool.ts');
  const savedBoot = { hive: mainBoot.hive, todoNudger: mainBoot.todoNudger };
  const savedEngine = { testsCheckpoint: mainEngine.testsCheckpoint };
  const savedServices = { designReview: mainServices.designReview };
  const routeOnce = f.hive.routeOnce;
  Object.assign(mainBoot, { hive: f.hive, todoNudger: { cardsChanged() {} } });
  Object.assign(mainEngine, { testsCheckpoint: { resumeHeld: async () => {} } });
  Object.assign(mainServices, { designReview: { resumePending: async () => [] } });
  f.hive.routeOnce = () => {};
  t.after(() => {
    Object.assign(mainBoot, savedBoot);
    Object.assign(mainEngine, savedEngine);
    Object.assign(mainServices, savedServices);
    f.hive.routeOnce = routeOnce;
  });
  return pool;
}

test('Lime switching the project through the pool holds and restarts the paused wait', async (t) => {
  const { f } = await asked(t);
  const pool = switchThroughPool(t, f);
  const mails = f.bossMail().length;
  assert.equal(pool.setProjectSwitchByLime(OFF).ok, true);
  const offTimer = f.hive.rebaseTimers.get('c');
  assert.ok(offTimer, 'the real sync starts the wait over when the project goes off');
  assert.ok(f.get().approveAction?.pendingRebase, 'the held merge stays on the card');
  assert.equal(f.bossMail().length, mails, 'the Boss hears nothing while off');
  assert.equal(pool.setProjectSwitchByLime(ON).ok, true);
  const timer = f.hive.rebaseTimers.get('c');
  assert.ok(timer && timer !== offTimer, 'the real sync re-arms the wait when the project comes back on');
  assert.ok(timer._idleTimeout > APPROVED_REBASE_TIMEOUT_MS * MOST_OF_WAIT, 'the wait is a full one from the switch on');
  assert.equal(f.bossMail().length, mails, 'nobody is mailed at the switch on');
});

test('a held card freed without a switch change keeps a running wait and mails only after it', async (t) => {
  const { f } = await asked(t, { rebaseTimeoutMs: SHORT_WAIT_MS });
  const mails = f.bossMail().length;
  setSwitch(f, OFF);
  // Timed out while off: the wait starts over from now.
  expireHeldRebase(f);
  // The card no longer waits on its off project: blocksMergesOf names one that is on.
  f.hive.patchTask('c', { blocksMergesOf: 'Rulings' });
  const timer = f.hive.rebaseTimers.get('c');
  assert.ok(timer, 'the freed card still runs its wait');
  assert.ok(timer._idleTimeout > SHORT_WAIT_MS * MOST_OF_WAIT, 'the wait is a full one from the timeout');
  assert.equal(f.bossMail().length, mails, 'nobody is mailed when the card is freed');
  await until(() => f.bossMail().length > mails);
  await f.idle();
  assert.equal(f.bossMail().length, mails + 1, 'the Boss hears once the wait has passed');
});
