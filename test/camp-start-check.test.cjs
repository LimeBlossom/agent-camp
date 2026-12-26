'use strict';
// The autobuild starts a packaged image once before the launcher moves (tools/camp-start-check.cjs). These run the
// real checker under the real bwrap, with shell scripts standing in for the image.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { nestedSandboxSkip } = require('../test-support/jail-test-env.cjs');

const checker = path.resolve(__dirname, '../tools/camp-start-check.cjs');
// The checker is Linux only. Asked once for the whole file.
const skip = process.platform !== 'linux' ? 'camp-start-check is Linux only' : nestedSandboxSkip();
// Only a hang may run out of time, so every other case gets a bound no loaded box reaches.
const boundMs = 600_000;
const hangBoundMs = 1500;

function check(t, script, { timeoutMs = boundMs, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-start-check-'));
  t.after(() => rmTree(root));
  const image = path.join(root, 'image.AppImage');
  const work = path.join(root, 'work');
  fs.writeFileSync(image, '#!/bin/bash\n' + script.replaceAll('@ROOT@', root) + '\n', { mode: 0o755 });
  const child = spawn(process.execPath, [checker, image, work, String(timeoutMs)], { env: { ...process.env, ...env } });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  return new Promise(resolve => child.on('close', code => resolve({ code, out, root })));
}

const ok = 'echo ok > "$CAMP_START_CHECK"; exec sleep infinity';

test('an image that reports the host up and the window loaded passes', { skip }, async t => {
  const r = await check(t, ok);
  assert.equal(r.code, 0, r.out);
});

for (const [name, script, error] of [
  ['reports a boot error', 'echo "fail Error: hive boot threw" > "$CAMP_START_CHECK"; exec sleep infinity', /hive boot threw/],
  ['throws in main before it can report', 'echo "A JavaScript error occurred in the main process: boom-at-load" >&2; exec sleep infinity', /boom-at-load/],
  ['exits without reporting', 'echo "died-early" >&2; exit 3', /died-early/]
]) {
  test('an image that ' + name + ' fails the check with its error', { skip }, async t => {
    const r = await check(t, script);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, error);
  });
}

test('a start that does not finish in time is not checked, never a pass or a failure', { skip }, async t => {
  const r = await check(t, 'exec sleep infinity', { timeoutMs: hangBoundMs });
  assert.equal(r.code, 77, r.out);
  assert.match(r.out, /not checked/);
});

test('a start killed from outside is not checked', { skip }, async t => {
  const r = await check(t, 'kill -KILL $$');
  assert.equal(r.code, 77, r.out);
});

test('the started image cannot reach the live Camp: env, home, network, processes, files', { skip }, async t => {
  const server = net.createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const r = await check(t, [
    'bad() { echo "fail $1" > "$CAMP_START_CHECK"; exec sleep infinity; }',
    '[ -z "${HIVE_ROOT:-}${AGENT_ID:-}${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || bad env',
    '[ "$HOME" != "' + os.homedir() + '" ] || bad home',
    '(exec 3<>/dev/tcp/127.0.0.1/' + server.address().port + ') 2>/dev/null && bad network',
    '(echo x > "@ROOT@/escaped") 2>/dev/null',
    '[ ! -e /proc/' + process.pid + '/environ ] || [ "$(tr "\\0" " " < /proc/' + process.pid + '/cmdline)" != "' + process.argv.join(' ') + ' " ] || bad processes',
    '[ -f "$HOME/.config/PokeCamp-start-check/config.json" ] || true',
    ok
  ].join('\n'), { env: { HIVE_ROOT: '/live/hive', AGENT_ID: 'live-agent', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' } });
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(path.join(r.root, 'escaped')), false, 'wrote outside its work folder');
});

test('the app reports once: the first answer wins', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-start-report-'));
  t.after(() => rmTree(dir));
  const { createStartCheck } = loadTs('src/main/startCheck.ts');
  const failed = path.join(dir, 'failed');
  const early = createStartCheck(failed);
  early.pageLoaded();
  assert.equal(fs.existsSync(failed), false, 'the window alone is not a pass');
  early.fail('boom');
  early.hostReady();
  assert.equal(fs.readFileSync(failed, 'utf8'), 'fail boom\n');
  const passed = path.join(dir, 'passed');
  const late = createStartCheck(passed);
  late.hostReady();
  assert.equal(fs.existsSync(passed), false, 'the host alone is not a pass');
  late.pageLoaded();
  late.fail('after the fact');
  assert.equal(fs.readFileSync(passed, 'utf8'), 'ok\n');
});
