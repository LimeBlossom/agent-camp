'use strict';

// Credits jobs: a Camp-side runner that runs an agent's node script (never the claude CLI)
// with only the stored Console key in its env, captures stdout, and logs usage.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { CreditsJobBroker, CREDITS_JOB_KEY_ENV } = loadTs('src/main/creditsJob.ts');

const KEY = 'sk-ant-test-0123456789';

function setup(t, over = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-credits-job-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = path.join(home, 'hive');
  const cwd = path.join(home, 'work');
  const reqDir = path.join(hive, 'agents', 'a1', 'credits-requests');
  fs.mkdirSync(reqDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const notes = [];
  const logs = [];
  const broker = new CreditsJobBroker({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { cwd, extraDirs: [] } : null),
    allowed: (id) => id === 'a1',
    getKey: () => KEY,
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sub-secret', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret', OPENAI_API_KEY: 'other', HOME: '/home/someone' }),
    ...over
  });
  const submit = (id, script, extra = {}) => {
    const file = path.join(cwd, `${id}.mjs`);
    fs.writeFileSync(file, script);
    fs.writeFileSync(path.join(reqDir, `${id}.json`), JSON.stringify({ script: file, ...extra }));
    return file;
  };
  const result = (id) => JSON.parse(fs.readFileSync(path.join(home, 'results', 'a1', id, 'result.json'), 'utf8'));
  const stdout = (id) => fs.readFileSync(path.join(home, 'results', 'a1', id, 'stdout.txt'), 'utf8');
  return { broker, submit, notes, logs, result, stdout, home, cwd, reqDir };
}

test('runs the script with the Console key and no other credential', async (t) => {
  const s = setup(t);
  s.submit('j1', 'console.log(JSON.stringify(Object.keys(process.env).sort()));\nconsole.log(process.env.CAMP_CONSOLE_KEY === ' + JSON.stringify(KEY) + ');');
  await s.broker.tick();
  const out = s.stdout('j1');
  const keys = JSON.parse(out.split('\n')[0]);
  assert.ok(keys.includes(CREDITS_JOB_KEY_ENV));
  assert.equal(CREDITS_JOB_KEY_ENV, 'CAMP_CONSOLE_KEY');
  for (const bad of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) assert.ok(!keys.includes(bad), bad);
  assert.match(out, /true/);
  assert.equal(s.result('j1').ok, true);
  assert.equal(s.result('j1').exitCode, 0);
});

test('a script that echoes the key has it redacted in stdout, result and notice', async (t) => {
  const s = setup(t);
  s.submit('j2', 'console.log("key=" + process.env.CAMP_CONSOLE_KEY); console.error("err " + process.env.CAMP_CONSOLE_KEY);');
  await s.broker.tick();
  assert.ok(!s.stdout('j2').includes(KEY));
  assert.ok(!JSON.stringify(s.result('j2')).includes(KEY));
  assert.ok(!JSON.stringify(s.notes).includes(KEY));
  assert.ok(!JSON.stringify(s.logs).includes(KEY));
});

test('CREDITS_USAGE lines are logged to log.jsonl per call', async (t) => {
  const s = setup(t);
  s.submit('j3', 'console.log("CREDITS_USAGE " + JSON.stringify({ model: "claude-haiku-5-5", input_tokens: 9, output_tokens: 4, status: 200 }));\nconsole.log("CREDITS_USAGE " + JSON.stringify({ model: "claude-haiku-5-5", input_tokens: 5, output_tokens: 2, status: 200 }));');
  await s.broker.tick();
  const usage = s.logs.filter((e) => e.kind === 'credits-usage');
  assert.equal(usage.length, 2);
  assert.equal(usage[0].agentId, 'a1');
  assert.equal(usage[0].jobId, 'j3');
  assert.equal(usage[0].input_tokens, 9);
  assert.ok(s.logs.some((e) => e.kind === 'credits-job' && e.jobId === 'j3' && e.ok === true));
});

test('a request file is consumed once', async (t) => {
  const s = setup(t);
  s.submit('j4', 'console.log("hi")');
  await s.broker.tick();
  await s.broker.tick();
  assert.equal(s.logs.filter((e) => e.kind === 'credits-job').length, 1);
  assert.ok(!fs.existsSync(path.join(s.reqDir, 'j4.json')));
});

test('refused with a reason when no Console key is stored (no fallback)', async (t) => {
  const s = setup(t, { getKey: () => undefined });
  s.submit('j5', 'console.log("should not run")');
  await s.broker.tick();
  assert.equal(s.result('j5').ok, false);
  assert.match(s.result('j5').reason, /no Console key/i);
  assert.equal(s.notes.length, 1);
  assert.ok(!fs.existsSync(path.join(s.home, 'results', 'a1', 'j5', 'stdout.txt')));
});

test('refused for an agent not allowed to run credits jobs', async (t) => {
  const s = setup(t, { allowed: () => false });
  s.submit('j6', 'console.log("nope")');
  await s.broker.tick();
  assert.equal(s.result('j6').ok, false);
  assert.match(s.result('j6').reason, /not allowed/i);
});

test('refused when the script sits outside the agent folders', async (t) => {
  const s = setup(t);
  const other = path.join(s.home, 'elsewhere.mjs');
  fs.writeFileSync(other, 'console.log("x")');
  fs.writeFileSync(path.join(s.reqDir, 'j7.json'), JSON.stringify({ script: other }));
  await s.broker.tick();
  assert.equal(s.result('j7').ok, false);
  assert.match(s.result('j7').reason, /outside/i);
});

test('a job past timeoutSec is killed and reported', async (t) => {
  const s = setup(t);
  s.submit('j8', 'setInterval(() => {}, 1000);', { timeoutSec: 1 });
  await s.broker.tick();
  const r = s.result('j8');
  assert.equal(r.ok, false);
  assert.match(r.reason, /timed out/i);
});

test('the requester gets one notice naming the result folder', async (t) => {
  const s = setup(t);
  s.submit('j9', 'console.log("done")');
  await s.broker.tick();
  assert.equal(s.notes.length, 1);
  assert.equal(s.notes[0].id, 'a1');
  assert.match(s.notes[0].body, /results[\\/]a1[\\/]j9/);
});

test('runCamp runs a Camp-owned script on the key, redacts it and logs usage', async (t) => {
  const s = setup(t);
  const file = path.join(s.home, 'camp-owned.mjs');
  fs.writeFileSync(file, 'console.log("k=" + process.env.CAMP_CONSOLE_KEY);\nconsole.log(\'CREDITS_USAGE {"cost_usd":0.05}\');');
  const r = await s.broker.runCamp(file, [], 30, 'mr1');
  assert.equal(r.ok, true);
  assert.ok(!r.stdout.includes(KEY));
  assert.ok(s.logs.some((e) => e.kind === 'credits-usage' && e.jobId === 'mr1' && e.cost_usd === 0.05));
});
