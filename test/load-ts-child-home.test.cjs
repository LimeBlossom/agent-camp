'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
require('../test-support/load-ts.cjs');

const LOAD_TS = path.resolve(__dirname, '..', 'test-support', 'load-ts.cjs');

function startChild(tmp, home) {
  const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(LOAD_TS)});process.stdout.write(process.env.HOME+'\\n');setInterval(()=>{},1000)`], { env: { ...process.env, TMPDIR: tmp, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => child.stdout.once('data', (d) => resolve({ child, home: String(d).trim() })));
}
const ended = (child) => new Promise((resolve) => child.once('exit', resolve));

for (const signal of ['SIGKILL', 'SIGTERM']) {
  test(`a child ended by ${signal} leaves no md-test-home behind and shares the parent's`, async () => {
    // A private TMPDIR per case: other test files create md-test-home-* in the shared one at the same time.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-child-home-case-'));
    const parentHome = path.join(tmp, 'md-test-home-parent');
    fs.mkdirSync(parentHome);
    const { child, home } = await startChild(tmp, parentHome);
    assert.equal(home, parentHome);
    child.kill(signal);
    await ended(child);
    assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('md-test-home-')), ['md-test-home-parent']);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) test(`a top-level process removes its own home on ${signal}`, async () => {
  const env = { ...process.env, HOME: '/nonexistent-launch-home' };
  const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(LOAD_TS)});process.stdout.write(process.env.HOME+'\\n');setInterval(()=>{},1000)`], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const home = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(String(d).trim())));
  assert.ok(fs.existsSync(home));
  child.kill(signal);
  await ended(child);
  assert.equal(fs.existsSync(home), false);
});
