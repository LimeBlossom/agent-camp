'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { runMcpSession } = require('../test-support/mcp-session.cjs');

const RUNNER = path.join(__dirname, '..', 'test-support', 'mcp-session.cjs');
const REQUESTS = [{ id: 1, method: 'initialize' }, { id: 2, method: 'tools/list' }];
// The runner keeps 10 s of this for the report; the rest is what a loaded host has to boot the fixture and its stub.
const FIXTURE_FILE_TIMEOUT_MS = 30_000;

/** A server that notes its pid, replies to the given ids and then stays alive or leaves. */
function stub(pidFile, ids, stays) {
  return [
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` +
    `for (const id of ${JSON.stringify(ids)}) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');` +
    (stays ? 'setInterval(() => {}, 1000);' : '')
  ];
}

function alive(pidFile) {
  if (!fs.existsSync(pidFile)) return false;
  try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); return true; } catch { return false; }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-session-'));
  t.after(() => {
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.pid'))) {
      if (alive(path.join(dir, name))) process.kill(Number(fs.readFileSync(path.join(dir, name), 'utf8')), 'SIGKILL');
    }
    rmTree(dir);
  });
  return dir;
}

test('resolves once every request has a reply, without waiting for the server to exit', async (t) => {
  const dir = tempDir(t);
  const pid = path.join(dir, 'server.pid');
  const res = await runMcpSession(process.execPath, stub(pid, [1, 2], true), process.env, REQUESTS, { cwd: dir });
  assert.deepEqual(res.responses.map((r) => r.id), [1, 2]);
  assert.equal(alive(pid), false, 'the runner leaves no server behind');
});

test('rejects with the missing ids when the server exits before answering', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(
    runMcpSession(process.execPath, stub(path.join(dir, 'server.pid'), [1], false), process.env, REQUESTS, { cwd: dir }),
    /closed \(code=0, signal=null\): no reply to id 2\nstdout:\n\{"jsonrpc":"2\.0","id":1/
  );
});

test('a hung session is reported and its server killed before the file timeout', async (t) => {
  const dir = tempDir(t);
  const silent = path.join(dir, 'silent.pid');
  const lingering = path.join(dir, 'lingering.pid');
  const fixture = path.join(dir, 'hang-fixture.cjs');
  const session = (args, options) =>
    `runMcpSession(process.execPath, ${JSON.stringify(args)}, process.env, ${JSON.stringify(REQUESTS)}, ${JSON.stringify(options)})`;
  // The file deadline is one budget for the whole file, so the two hangs must run side by side: a session that
  // starts after another has hung is killed before it can reply and never reaches the awaitExit path.
  fs.writeFileSync(fixture, [
    "const { describe, test } = require('node:test');",
    `const { runMcpSession } = require(${JSON.stringify(RUNNER)});`,
    "describe('hung sessions', { concurrency: true }, () => {",
    `test('silent server', () => ${session(stub(silent, [1], true), { cwd: dir })});`,
    `test('lingering server', () => ${session(stub(lingering, [1, 2], true), { cwd: dir, awaitExit: true })});`,
    '});'
  ].join('\n'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;

  const { code, output } = await new Promise((resolve) => {
    execFile(process.execPath, ['--test', `--test-timeout=${FIXTURE_FILE_TIMEOUT_MS}`, '--test-reporter=tap', fixture], { env },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }));
  });

  assert.equal(code, 1, output);
  assert.doesNotMatch(output, /test timed out/, output);
  assert.match(output, /# fail 2\b/, output);
  assert.match(output, /MCP server hung until the test file deadline: no reply to id 2\b/, output);
  assert.match(output, /MCP server hung until the test file deadline: did not exit/, output);
  assert.match(output, /"id":1/, output);
  assert.ok(fs.existsSync(silent) && fs.existsSync(lingering), 'both servers started');
  await until(() => !alive(silent) && !alive(lingering));
});

test('test files run MCP sessions only through test-support/mcp-session.cjs', () => {
  const second = fs.readdirSync(__dirname, { recursive: true })
    .filter((name) => /\.[cm]?[jt]s$/.test(name))
    .filter((name) => /function\s+runMcpSession\b|\brunMcpSession\s*=[^=]/.test(fs.readFileSync(path.join(__dirname, name), 'utf8')));
  assert.deepEqual(second, [], `use runMcpSession from ${path.relative(path.join(__dirname, '..'), RUNNER)}`);
});
