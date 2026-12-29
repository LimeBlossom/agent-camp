'use strict';

// Card deflake-camp-helper-fallback: a runMcpSession that used up its file's time reached the gate as an ordinary
// assertion red, so an overloaded run filed a deflake card. Real node --test run, the gate's own reporter.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { REPORTER, parseRun, runCampMergeSuite } = loadTs('src/main/campMergeSuite.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const RUNNER = path.join(__dirname, '..', 'test-support', 'mcp-session.cjs');
const SESSION_FILE = 'test/session.test.cjs';
const SEEN = 'MCP server hung until the test file deadline: no reply to id 1';

/** Runs one real session that is out of time, on a machine reporting load1, beside an assertion red that quotes it. */
async function deadlineRun(t, load1, FILE = SESSION_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-session-deadline-'));
  t.after(() => rmTree(dir));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, FILE), `
const test = require('node:test');
const assert = require('node:assert/strict');
require('node:os').loadavg = () => [${load1}, 0, 0];
// No time left for the session, without waiting for one: node's own limit on this file stays the CLI's.
process.execArgv = ['--test-timeout=1'];
const { runMcpSession } = require(${JSON.stringify(RUNNER)});
test('silent server', () => runMcpSession(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.env, [{ id: 1 }], { cwd: __dirname }));
test('plain red', () => assert.equal('${SEEN}', 'a reply'));
`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const stdout = await new Promise((resolve) => execFile(process.execPath,
    ['--test', '--test-timeout=60000', `--test-reporter=${REPORTER}`, FILE], { cwd: dir, env }, (_error, out) => resolve(out)));
  return parseRun(dir, stdout, 1);
}

/** The run as the gate judges it, green on the rerun, with its excused flakes filed by a real hive. */
async function gate(t, run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-session-deadline-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const silent = { ...run, failed: 1, failures: run.failures.filter((f) => f.label.endsWith('silent server')) };
  await runCampMergeSuite({ repo: '/camp', base: 'a'.repeat(40), candidate: 'b'.repeat(40) }, {
    runSnapshot: async () => silent,
    rerunFiles: async () => ({ tests: 2, failed: 0, failures: [], passed: silent.failures.map((f) => f.key) }),
    onSuiteFlake: (flake) => hive.suiteFlakeSeen('task-merging', flake)
  });
  hive.appends.flushSync();
  const kinds = logText(hive).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l).kind);
  return { kinds, cards: hive.tasks().tasks.filter((c) => c.title === `Deflake ${SESSION_FILE}`) };
}

for (const [name, load1, overloaded] of [['overloaded', 100_000, true], ['calm', 0, false]]) {
  test(`a session out of file time is a timeout carrying the load (${name})`, async (t) => {
    const run = await deadlineRun(t, load1);
    const [silent, plain] = ['silent server', 'plain red'].map((n) => run.failures.find((f) => f.label.endsWith(n)));
    assert.equal(silent.timeout, true, JSON.stringify(run.failures));
    assert.equal(silent.load.load1, load1);
    assert.ok(silent.message.startsWith(SEEN), silent.message);
    assert.equal(plain.timeout, undefined, 'an assertion red that quotes the message stays a red');

    const { kinds, cards } = await gate(t, run);
    assert.equal(kinds.includes('gate-load'), overloaded);
    assert.equal(cards.length, overloaded ? 0 : 1);
  });
}

test('a silent MCP server in a must-pass file is declined, not held as a timeout', async (t) => {
  const run = await deadlineRun(t, 100_000, 'test/camp-mcp-server-load.test.cjs');
  const silent = run.failures.find((f) => f.label.endsWith('silent server'));
  assert.equal(silent.mustPass, true, JSON.stringify(run.failures));
  assert.equal(silent.timeout, undefined);
  const result = await runCampMergeSuite({ repo: '/camp', base: 'a'.repeat(40), candidate: 'b'.repeat(40) }, {
    runSnapshot: async () => ({ ...run, failed: 1, failures: [silent] })
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [silent.label]);
  assert.ok(!result.unverified, result.reason);
});
