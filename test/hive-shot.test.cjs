'use strict';
// Card jailshot: a jailed worker's one supported way to take a still of a Camp page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

const POSIX = process.platform !== 'win32';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function hiveIn(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-shot-test-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'w-1', name: 'W', provider: 'claude', cwd: home });
  return { home, root: path.join(home, 'hive'), bin: path.join(hive.runtimeBinDir(), 'hive-shot') };
}
// The shared font cache lives under TMPDIR; keep it inside the test's own home so the suite leaks nothing.
const ownTmp = (home) => { const d = path.join(home, 'tmp'); fs.mkdirSync(d, { recursive: true }); return d; };
const run = (bin, args, home) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, env: home ? { ...process.env, TMPDIR: ownTmp(home) } : process.env });

test('bootstrap writes an executable hive-shot', { skip: !POSIX && 'POSIX shim' }, async (t) => {
  const { bin } = await hiveIn(t);
  assert.equal(fs.existsSync(bin), true);
  assert.ok(fs.statSync(bin).mode & 0o111, 'must be executable');
});

// A fake browser stands in for Chrome: a real launch races cold font caches and machine load, which this test is not about.
// The fake reads the shim's own flags, so it checks the shim passes the asked viewport, scale and page through.
test('a worker call returns a non-empty PNG of an HTML page at the asked viewport and scale', { skip: !POSIX && 'POSIX shim' }, async (t) => {
  const { home, bin } = await hiveIn(t);
  const page = path.join(home, 'page.html');
  fs.writeFileSync(page, '<!doctype html><body style="margin:0;background:#2a6"><h1>ASK ME</h1></body>');
  const seen = path.join(home, 'seen-url');
  const fake = path.join(home, 'fake-chrome.cjs');
  fs.writeFileSync(fake, [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const flag = (n) => process.argv.find((a) => a.startsWith('--' + n + '=')).slice(n.length + 3);",
    'fs.writeFileSync(' + JSON.stringify(seen) + ', process.argv[process.argv.length - 1]);',
    "const [w, h] = flag('window-size').split(',').map(Number);",
    "const scale = Number(flag('force-device-scale-factor'));",
    "const out = flag('screenshot');",
    'const png = Buffer.alloc(64); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);',
    'png.writeUInt32BE(w * scale, 16); png.writeUInt32BE(h * scale, 20);',
    'fs.writeFileSync(out, png);',
    "process.stderr.write('64 bytes written to file ' + out + '\\n');",
    'setTimeout(() => {}, 60000);',
  ].join('\n'));
  fs.chmodSync(fake, 0o755);
  const out = path.join(home, 'shots', 'phone.png');
  const r = spawnSync(bin, [page, out, '--width', '320', '--height', '600', '--scale', '2'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: ownTmp(home), HIVE_SHOT_BROWSER: fake } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(report.ok, true);
  assert.equal(report.path, out);
  assert.match(fs.readFileSync(seen, 'utf8'), /page\.html$/);
  const png = fs.readFileSync(out);
  assert.ok(png.length > PNG_SIGNATURE.length, 'PNG must not be empty');
  assert.deepEqual(png.subarray(0, PNG_SIGNATURE.length), PNG_SIGNATURE);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [640, 1200], 'viewport x scale');
  assert.deepEqual([report.bytes, report.width, report.height], [png.length, 640, 1200]);
});

test('misuse exits 2 and a missing browser is a failure, not a silent success', { skip: !POSIX && 'POSIX shim' }, async (t) => {
  const { home, bin } = await hiveIn(t);
  assert.equal(run(bin, []).status, 2);
  assert.equal(run(bin, [path.join(home, 'nope.html'), path.join(home, 'o.png')]).status, 2);
  const page = path.join(home, 'p.html');
  fs.writeFileSync(page, '<p>x</p>');
  assert.equal(run(bin, [page, path.join(home, 'o.png'), '--width', 'wide']).status, 2);
  const none = spawnSync(bin, [page, path.join(home, 'o.png')], { encoding: 'utf8', env: { ...process.env, TMPDIR: ownTmp(home), HIVE_SHOT_BROWSER: path.join(home, 'no-browser') } });
  assert.equal(none.status, 1);
  assert.equal(JSON.parse(none.stdout).ok, false);
  assert.equal(fs.existsSync(path.join(home, 'o.png')), false);
});

test('PROTOCOL.md names hive-shot for page stills', async (t) => {
  const { root } = await hiveIn(t);
  assert.match(fs.readFileSync(path.join(root, 'PROTOCOL.md'), 'utf8'), /hive-shot <url\|file> <out\.png>/);
});

test('a browser that exits early with no PNG once is retried, not reported as a failure', { skip: !POSIX && 'POSIX shim' }, async (t) => {
  const { home, bin } = await hiveIn(t);
  const page = path.join(home, 'p.html');
  fs.writeFileSync(page, '<!doctype html><p>x</p>');
  const count = path.join(home, 'count');
  const fake = path.join(home, 'fake-chrome.cjs');
  fs.writeFileSync(fake, [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    'const count = ' + JSON.stringify(count) + ';',
    "const n = fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : 0;",
    'fs.writeFileSync(count, String(n + 1));',
    "if (n === 0) { process.stderr.write('simulated early crash\\n'); process.exit(1); }",
    "const out = process.argv.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length);",
    "const png = Buffer.alloc(32); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);",
    'png.writeUInt32BE(10, 16); png.writeUInt32BE(20, 20);',
    "fs.writeFileSync(out, png);",
    "process.stderr.write('32 bytes written to file ' + out + '\\n');",
    'setTimeout(() => {}, 60000);',
  ].join('\n'));
  fs.chmodSync(fake, 0o755);
  const r = spawnSync(bin, [page, path.join(home, 'o.png')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: ownTmp(home), HIVE_SHOT_BROWSER: fake } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(count, 'utf8'), '2');
});

test('a long TMPDIR still gets a short Chrome profile path (singleton socket limit)', { skip: !POSIX && 'POSIX shim' }, async (t) => {
  const { home, bin } = await hiveIn(t);
  const page = path.join(home, 'p.html');
  fs.writeFileSync(page, '<p>x</p>');
  const record = path.join(home, 'profile.txt');
  const fake = path.join(home, 'fake-chrome.cjs');
  fs.writeFileSync(fake, [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const dir = process.argv.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);",
    'fs.writeFileSync(' + JSON.stringify(record) + ', dir + "\\n" + process.env.TMPDIR);',
    "const out = process.argv.find((a) => a.startsWith('--screenshot=')).slice('--screenshot='.length);",
    "const png = Buffer.alloc(32); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);",
    'png.writeUInt32BE(10, 16); png.writeUInt32BE(20, 20);',
    'fs.writeFileSync(out, png);',
    "process.stderr.write('32 bytes written to file ' + out + '\\n');",
    'setTimeout(() => {}, 60000);',
  ].join('\n'));
  fs.chmodSync(fake, 0o755);
  const longTmp = path.join(home, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40));
  fs.mkdirSync(longTmp, { recursive: true });
  const r = spawnSync(bin, [page, path.join(home, 'o.png')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: longTmp, HIVE_SHOT_BROWSER: fake } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [profile, chromeTmp] = fs.readFileSync(record, 'utf8').split('\n');
  assert.ok(Buffer.byteLength(profile + '/SingletonSocket') < 90, 'profile path too long for a unix socket: ' + profile);
  // Chrome makes com.google.Chrome.*/SingletonSocket under its own TMPDIR, so that must be short too.
  assert.ok(Buffer.byteLength(chromeTmp + '/com.google.Chrome.XXXXXX/SingletonSocket') < 90, 'Chrome TMPDIR too long for a unix socket: ' + chromeTmp);
});
