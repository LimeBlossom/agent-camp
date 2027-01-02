'use strict';

// camp-win11-sign-in: the libvirt broker takes a picture of the win11 screen and signs Windows in with the
// password from Camp's encrypted store. virsh is faked by a small model of the lock screen; no test reaches a VM.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const loadTs = require('../test-support/load-ts.cjs');

const { LibvirtBroker, runVirsh } = loadTs('src/main/libvirtBroker.ts');
const keys = loadTs('src/main/backendKeys.ts');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// Made up for this file, never a real password.
const PASSWORD = 'Fake-Pw_7!xQ';
const SLOT = 'apikey:win11-password';
const PRINTABLE = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join('');

// The US layout, written out here so the broker's own table is checked against a second one.
const PLAIN = { KEY_SPACE: ' ', KEY_MINUS: '-', KEY_EQUAL: '=', KEY_LEFTBRACE: '[', KEY_RIGHTBRACE: ']', KEY_BACKSLASH: '\\', KEY_SEMICOLON: ';', KEY_APOSTROPHE: "'", KEY_GRAVE: '`', KEY_COMMA: ',', KEY_DOT: '.', KEY_SLASH: '/' };
const SHIFTED = { KEY_SPACE: ' ', KEY_MINUS: '_', KEY_EQUAL: '+', KEY_LEFTBRACE: '{', KEY_RIGHTBRACE: '}', KEY_BACKSLASH: '|', KEY_SEMICOLON: ':', KEY_APOSTROPHE: '"', KEY_GRAVE: '~', KEY_COMMA: '<', KEY_DOT: '>', KEY_SLASH: '?' };
for (const c of 'abcdefghijklmnopqrstuvwxyz') { PLAIN['KEY_' + c.toUpperCase()] = c; SHIFTED['KEY_' + c.toUpperCase()] = c.toUpperCase(); }
[...'1234567890'].forEach((c, i) => { PLAIN['KEY_' + c] = c; SHIFTED['KEY_' + c] = '!@#$%^&*()'[i]; });

// A 2x1 picture, one red and one blue pixel, in the two formats virsh can write.
const PIXELS = Buffer.from([255, 0, 0, 0, 0, 255]);
const PPM = Buffer.concat([Buffer.from('P6\n2 1\n255\n'), PIXELS]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG = Buffer.concat([PNG_MAGIC, Buffer.from('a png from virsh')]);

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const reply = (value) => ok(JSON.stringify({ return: value }));

/** win11 as virsh shows it: a lock screen curtain, a password field, and a desktop once the right password is entered. */
function guest({ state = 'locked', password = PASSWORD, field = '', picture = PNG } = {}) {
  const vm = { state, password, field, picture, curtain: true, entered: [], onDesktop: '', sent: [], shots: 0, shotWithText: false, agentUp: true, intercept: null, active: 0, overlapped: false };
  const chord = (names) => {
    if (vm.state === 'unlocked') { vm.onDesktop += names.join('+') + ' '; return; }
    if (vm.curtain) { vm.curtain = false; return; }
    const shift = names.includes('KEY_LEFTSHIFT');
    const main = names.filter((n) => n !== 'KEY_LEFTSHIFT' && n !== 'KEY_LEFTCTRL');
    if (names.includes('KEY_LEFTCTRL')) { vm.selected = main[0] === 'KEY_A'; return; }
    if (!main.length) return;
    assert.equal(main.length, 1, 'one key with its modifier per send-key call');
    if (main[0] === 'KEY_ESC') { vm.curtain = true; vm.field = ''; return; }
    if (main[0] === 'KEY_BACKSPACE') { vm.field = vm.selected ? '' : vm.field.slice(0, -1); vm.selected = false; return; }
    if (main[0] === 'KEY_ENTER') {
      vm.entered.push(vm.field);
      if (vm.field === vm.password) vm.state = 'unlocked';
      vm.field = '';
      return;
    }
    const c = (shift ? SHIFTED : PLAIN)[main[0]];
    assert.ok(c !== undefined, 'a key the test layout knows');
    vm.field = (vm.selected ? '' : vm.field) + c;
    vm.selected = false;
  };
  vm.run = async (given, _timeoutMs, stdin) => {
    assert.ok(!given.some((a) => /KEY_|send-key/.test(a)), 'no key is in an argv, which any process of this user can read');
    if (stdin !== undefined) assert.deepEqual(given, ['-q', '-c', 'qemu:///system']);
    const argv = stdin === undefined ? given : ['-c', 'qemu:///system', ...stdin.trimEnd().split(' ')];
    assert.deepEqual(argv.slice(0, 2), ['-c', 'qemu:///system']);
    const [cmd, domain, ...rest] = argv.slice(2);
    assert.equal(domain, 'win11');
    if (cmd === 'send-key') {
      vm.overlapped = vm.overlapped || vm.active > 0;
      vm.active++;
      try {
        vm.sent.push(argv);
        await null;
        const early = vm.intercept && await vm.intercept(cmd, argv, vm);
        if (early) return early;
        const names = [];
        for (let i = 0; i < rest.length; i++) { if (rest[i] === '--codeset' || rest[i] === '--holdtime') i++; else names.push(rest[i]); }
        chord(names);
        return ok();
      } finally { vm.active--; }
    }
    const early = vm.intercept && await vm.intercept(cmd, argv, vm);
    if (early) return early;
    if (cmd === 'screenshot') {
      vm.shots++;
      vm.shotWithText = vm.shotWithText || vm.field !== '';
      fs.writeFileSync(rest.find((a) => path.isAbsolute(a)), vm.picture);
      return ok('Screenshot saved\n');
    }
    if (cmd === 'qemu-agent-command') {
      if (!vm.agentUp) return { code: 1, stdout: '', stderr: 'error: Guest agent is not responding' };
      const q = JSON.parse(rest[0]);
      if (q.execute === 'guest-exec') return reply({ pid: 7 });
      // The broker's one fixed probe prints unlocked, locked or signed-out.
      if (q.execute === 'guest-exec-status') return reply({ exited: true, exitcode: 0, 'out-data': Buffer.from(vm.state + '\r\n').toString('base64') });
    }
    return ok();
  };
  return vm;
}

function setup(t, vm, over = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-win11-signin-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = path.join(home, 'hive');
  const stateFile = path.join(home, 'camp', 'libvirt-signin.json');
  fs.mkdirSync(path.dirname(stateFile));
  for (const id of ['a1', 'a2', 'boss', 'other']) fs.mkdirSync(path.join(hive, 'agents', id, 'libvirt-requests'), { recursive: true });
  const logs = [];
  const store = { password: PASSWORD };
  const newBroker = () => new LibvirtBroker({
    hiveRoot: () => hive,
    allowed: (id) => id === 'a1' || id === 'a2',
    isBoss: (id) => id === 'boss',
    run: vm.run,
    log: (e) => logs.push(e),
    password: () => store.password,
    signInState: () => stateFile,
    wait: async () => {},
    ...over
  });
  let broker = newBroker();
  const results = (id) => path.join(hive, 'agents', id, 'libvirt-results');
  const put = (id, job, req) => fs.writeFileSync(path.join(hive, 'agents', id, 'libvirt-requests', job + '.json'), JSON.stringify(req));
  const answer = (id, job) => JSON.parse(fs.readFileSync(path.join(results(id), job + '.json'), 'utf8'));
  const submit = async (job, req, id = 'a1') => { put(id, job, req); await broker.tick(); return answer(id, job); };
  return { home, hive, logs, store, results, put, answer, submit, stateFile, tick: () => broker.tick(), restart: () => { broker = newBroker(); } };
}

function textsUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? textsUnder(path.join(dir, d.name)) : [fs.readFileSync(path.join(dir, d.name), 'latin1')]);
}
/** Nothing Camp wrote or logged holds the password, a key name or a command line. */
function assertSecret(s) {
  for (const text of [...textsUnder(s.home), JSON.stringify(s.logs)]) {
    assert.ok(!text.includes(PASSWORD), 'the password is in no file or log row');
    assert.doesNotMatch(text, /KEY_|send-key|keycode/i, 'no key code and no send-key command line is in a file or log row');
  }
}

// ── screenshot ────────────────────────────────────────────────────────────────

test('win11 screenshot: a PNG lands in the job folder', async (t) => {
  const s = setup(t, guest());
  const r = await s.submit('shot', { op: 'screenshot' });
  assert.equal(r.ok, true, r.error);
  assert.equal(path.dirname(r.file), path.join(s.results('a1'), 'shot.out'));
  assert.equal(path.basename(r.file), 'screen.png');
  assert.deepEqual(fs.readFileSync(r.file), PNG);
});

test('win11 screenshot: a PPM from virsh is saved as a PNG of the same pixels', async (t) => {
  const s = setup(t, guest({ picture: PPM }));
  const r = await s.submit('shot', { op: 'screenshot' });
  assert.equal(r.ok, true, r.error);
  const png = fs.readFileSync(r.file);
  assert.deepEqual(png.subarray(0, 8), PNG_MAGIC);
  const data = [];
  let size = null;
  for (let at = 8; at < png.length;) {
    const len = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') size = [body.readUInt32BE(0), body.readUInt32BE(4), body[8], body[9]];
    if (type === 'IDAT') data.push(body);
    at += len + 12;
  }
  assert.deepEqual(size, [2, 1, 8, 2], 'two by one, eight bits, RGB');
  assert.deepEqual(zlib.inflateSync(Buffer.concat(data)), Buffer.concat([Buffer.from([0]), PIXELS]));
});

test('win11 screenshot: output that is no picture, and a virsh failure, leave no file', async (t) => {
  const vm = guest({ picture: Buffer.from('not a picture') });
  const s = setup(t, vm);
  const bad = await s.submit('bad', { op: 'screenshot' });
  assert.equal(bad.ok, false);
  vm.intercept = (cmd) => cmd === 'screenshot' ? { code: 1, stdout: '', stderr: 'error: domain is not running' } : null;
  const off = await s.submit('off', { op: 'screenshot' });
  assert.equal(off.ok, false);
  assert.match(off.error, /not running/);
  for (const job of ['bad', 'off']) assert.equal(fs.existsSync(path.join(s.results('a1'), job + '.out', 'screen.png')), false);
});

test('win11 screenshot: virsh never writes into the worker folder, and a link there is not followed', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  const victim = path.join(s.home, 'victim');
  fs.mkdirSync(victim);
  fs.mkdirSync(s.results('a1'));
  fs.symlinkSync(victim, path.join(s.results('a1'), 'shot.out'));
  let wrote = '';
  vm.intercept = (cmd, argv) => { if (cmd === 'screenshot') wrote = argv.slice(4).find((a) => path.isAbsolute(a)); return null; };
  const r = await s.submit('shot', { op: 'screenshot' });
  assert.equal(r.ok, true, r.error);
  assert.ok(wrote && !wrote.startsWith(s.hive), 'virsh writes to a folder of its own');
  assert.equal(fs.existsSync(wrote), false, 'and that copy is removed');
  assert.deepEqual(fs.readdirSync(victim), []);
});

// ── signin ────────────────────────────────────────────────────────────────────

test('win11 signin: types the stored password once, sees the session and returns a picture', async (t) => {
  for (const state of ['locked', 'signed-out']) {
    const vm = guest({ state });
    const s = setup(t, vm);
    const r = await s.submit('in', { op: 'signin' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, 'ok');
    assert.deepEqual(vm.entered, [PASSWORD]);
    assert.equal(vm.overlapped, false, 'each key waits for the one before it');
    assert.equal(vm.onDesktop, '');
    assert.deepEqual(fs.readFileSync(r.screenshot), PNG);
    assertSecret(s);
  }
});

test('win11 signin: every printable ASCII character is typed as itself', async (t) => {
  const vm = guest({ password: PRINTABLE });
  const s = setup(t, vm);
  s.store.password = PRINTABLE;
  assert.equal((await s.submit('in', { op: 'signin' })).status, 'ok');
  assert.deepEqual(vm.entered, [PRINTABLE]);
});

test('win11 signin: text already in the field is cleared first', async (t) => {
  const vm = guest({ field: 'left over' });
  const s = setup(t, vm);
  assert.equal((await s.submit('in', { op: 'signin' })).status, 'ok');
  assert.deepEqual(vm.entered, [PASSWORD]);
});

test('win11 signin: an unlocked session types nothing', async (t) => {
  const vm = guest({ state: 'unlocked' });
  const s = setup(t, vm);
  const r = await s.submit('in', { op: 'signin' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.status, 'already-signed-in');
  assert.ok(fs.existsSync(r.screenshot));
  assert.deepEqual(vm.sent, []);
});

test('win11 signin: a session that unlocks while the screen wakes gets no password', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  vm.intercept = (cmd) => { if (cmd === 'send-key') vm.state = 'unlocked'; return cmd === 'send-key' ? ok() : null; };
  const r = await s.submit('in', { op: 'signin' });
  assert.equal(r.status, 'already-signed-in');
  assert.equal(vm.sent.length, 1, 'only the key that woke the screen');
});

test('win11 signin: with no stored password it refuses and sends no key', async (t) => {
  for (const password of [undefined, '']) {
    const vm = guest();
    const s = setup(t, vm);
    s.store.password = password;
    const r = await s.submit('in', { op: 'signin' });
    assert.equal(r.ok, false);
    assert.match(r.error, /refused: no-password-stored/);
    assert.deepEqual(vm.sent, []);
  }
});

test('win11 signin: a character no US key types is refused before any key, and does not block', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  s.store.password = 'caf\u00e9';
  const r = await s.submit('in', { op: 'signin' });
  assert.match(r.error, /refused: password-not-typable/);
  assert.ok(!r.error.includes('\u00e9'));
  assert.deepEqual(vm.sent, []);
  s.store.password = PASSWORD;
  assert.equal((await s.submit('again', { op: 'signin' })).status, 'ok');
});

test('win11 signin: a guest agent that is down fails it with nothing typed and no block', async (t) => {
  const vm = guest();
  vm.agentUp = false;
  const s = setup(t, vm);
  const r = await s.submit('in', { op: 'signin' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'failed');
  assert.deepEqual(vm.sent, []);
  vm.agentUp = true;
  assert.equal((await s.submit('again', { op: 'signin' })).status, 'ok');
});

test('win11 signin: a failed attempt blocks every later one, across agents and a restart, until the Boss clears it', async (t) => {
  const vm = guest({ password: 'something else' });
  const s = setup(t, vm);
  const r = await s.submit('in', { op: 'signin' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'failed');
  assert.ok(fs.existsSync(r.screenshot));
  assert.equal(vm.entered.length, 1, 'one attempt per request');
  const sent = vm.sent.length;
  vm.password = PASSWORD;
  assert.match((await s.submit('two', { op: 'signin' })).error, /refused: .*Boss/);
  assert.match((await s.submit('three', { op: 'signin' }, 'a2')).error, /refused: .*Boss/);
  s.restart();
  assert.match((await s.submit('four', { op: 'signin' })).error, /refused: .*Boss/);
  assert.equal((await s.submit('mine', { op: 'signin-clear' })).ok, false, 'a worker cannot clear it');
  assert.match((await s.submit('five', { op: 'signin' })).error, /refused: .*Boss/);
  assert.equal(vm.sent.length, sent, 'no key was sent while blocked');
  assert.equal((await s.submit('clear', { op: 'signin-clear' }, 'boss')).ok, true);
  assert.equal((await s.submit('six', { op: 'signin' })).status, 'ok');
});

test('win11 signin: the Boss gains only the clear op', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  for (const op of ['signin', 'screenshot', 'start', 'exec']) assert.match((await s.submit('b-' + op, { op }, 'boss')).error, /no open libvirt card/);
  assert.deepEqual(vm.sent, []);
  assert.equal(vm.shots, 0);
});

test('win11 signin: Camp closing in the middle of an attempt leaves it blocked', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  let reached;
  const typing = new Promise((resolve) => { reached = resolve; });
  vm.intercept = (cmd, argv) => cmd === 'send-key' && argv.includes('KEY_LEFTSHIFT') ? new Promise(() => { reached(); }) : null;
  s.put('a1', 'in', { op: 'signin' });
  await Promise.race([typing, s.tick().then(() => assert.fail('the attempt ended before it typed the password'))]);
  vm.intercept = null;
  s.restart();
  assert.match((await s.submit('two', { op: 'signin' }, 'a2')).error, /refused: .*Boss/);
  assert.deepEqual(vm.entered, []);
});

test('win11 signin: a block that cannot be written types no password', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  fs.rmSync(path.dirname(s.stateFile), { recursive: true });
  fs.writeFileSync(path.dirname(s.stateFile), 'a file where the folder belongs');
  assert.equal((await s.submit('in', { op: 'signin' })).ok, false);
  assert.deepEqual(vm.entered, []);
  assert.equal(vm.field, '');
});

test('win11 signin: while one runs, every other op is refused, so nothing sees or changes the field', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  const during = [];
  vm.intercept = async (cmd, argv) => {
    if (cmd !== 'send-key' || !argv.includes('KEY_LEFTSHIFT') || during.length) return null;
    during.push(null);
    for (const op of ['signin', 'screenshot', 'exec', 'pull', 'destroy']) s.put('a2', 'busy-' + op, { op, path: 'cmd.exe', guestPath: 'C:\\x' });
    await s.tick();
    for (const op of ['signin', 'screenshot', 'exec', 'pull', 'destroy']) during.push(s.answer('a2', 'busy-' + op));
    return null;
  };
  assert.equal((await s.submit('in', { op: 'signin' })).status, 'ok');
  assert.equal(during.length, 6);
  for (const r of during.slice(1)) assert.match(r.error, /refused: .*sign-in/);
  assert.deepEqual(vm.entered, [PASSWORD]);
  assert.equal(vm.shotWithText, false);
});

test('win11 signin: two requests in one tick type the password once', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  s.put('a1', 'one', { op: 'signin' });
  s.put('a2', 'two', { op: 'signin' });
  await s.tick();
  assert.deepEqual(vm.entered, [PASSWORD]);
  assert.deepEqual([s.answer('a1', 'one').ok, s.answer('a2', 'two').ok].sort(), [false, true]);
});

test('win11 signin: a card without the libvirt need gets neither op', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  for (const op of ['signin', 'screenshot', 'signin-clear']) assert.match((await s.submit('n-' + op, { op }, 'other')).error, /no open libvirt card/);
  assert.deepEqual(vm.sent, []);
  assert.equal(vm.shots, 0);
});

test('win11 signin: a worker cannot choose text or keys', async (t) => {
  const vm = guest();
  const s = setup(t, vm);
  for (const op of ['type', 'send-key', 'sendkey', 'keys']) assert.match((await s.submit('k-' + op, { op, text: 'x', keys: ['KEY_X'] })).error, /refused/);
  assert.deepEqual(vm.sent, []);
  await s.submit('in', { op: 'signin', password: 'chosen', text: 'chosen', keys: ['KEY_X'] });
  assert.deepEqual(vm.entered, [PASSWORD]);
});

test('win11 signin: a virsh failure while typing repeats no key, tells no position and takes no picture of typed text', async (t) => {
  const repeats = {
    stderr: (argv) => ({ code: 1, stdout: argv.join(' '), stderr: 'error: invalid keycode: ' + argv.join(' ') }),
    throws: (argv) => { throw new Error('Command failed: virsh ' + argv.join(' ')); }
  };
  const seen = new Set();
  for (const fail of Object.values(repeats)) {
    for (const nth of [1, 4, PASSWORD.length]) {
      const vm = guest();
      const s = setup(t, vm);
      let typed = 0;
      vm.intercept = (cmd, argv) => {
        if (cmd !== 'send-key' || vm.curtain || argv.includes('KEY_LEFTCTRL') || argv.includes('KEY_BACKSPACE')) return null;
        return ++typed >= nth ? fail(argv) : null;
      };
      const r = await s.submit('in', { op: 'signin' });
      assert.equal(r.ok, false);
      assert.equal(r.status, 'failed');
      assert.equal(vm.shotWithText, false);
      assert.deepEqual(vm.entered, []);
      assertSecret(s);
      seen.add(r.error);
      vm.intercept = null;
      assert.match((await s.submit('two', { op: 'signin' })).error, /refused: .*Boss/);
    }
  }
  assert.equal(seen.size, 1, 'the same words wherever it failed');
});

test('win11 signin: a wrong password leaves it in no file or log row', async (t) => {
  const s = setup(t, guest({ password: 'something else' }));
  assert.equal((await s.submit('in', { op: 'signin' })).status, 'failed');
  await s.submit('two', { op: 'signin' });
  assertSecret(s);
});

/** Puts a shell script in front of the real virsh. */
function fakeVirsh(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fake-virsh-'));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });
  process.env.PATH = bin + path.delimiter + before;
  return { bin, body: (text) => fs.writeFileSync(path.join(bin, 'virsh'), '#!/bin/sh\n' + text + '\n', { mode: 0o755 }) };
}
const KEY_LINE = 'send-key win11 KEY_Q\n';
const onStdin = () => runVirsh(['-q', '-c', 'qemu:///system'], 10_000, KEY_LINE);

test('runVirsh: a virsh that dies without a word never has its arguments or its stdin repeated', async (t) => {
  const virsh = fakeVirsh(t);
  for (const body of ['exit 1', 'kill -9 $$']) {
    virsh.body(body);
    for (const r of [await runVirsh(['-c', 'qemu:///system', 'send-key', 'win11', 'KEY_Q']), await onStdin()]) {
      assert.notEqual(r.code, 0);
      assert.ok(r.stderr, 'it still says that virsh failed');
      assert.doesNotMatch(r.stderr + r.stdout, /KEY_Q|send-key/);
    }
  }
});

test('runVirsh: a command on stdin is in no argv, keeps no history and leaves the user\'s own history alone', async (t) => {
  const virsh = fakeVirsh(t);
  virsh.body(`cd '${virsh.bin}'; printf '%s\\n' "$@" > argv; cat > stdin; printf '%s' "$VIRSH_HISTSIZE" > histsize; printf '%s' "$XDG_CACHE_HOME" > cache; cat stdin`);
  const r = await onStdin();
  const saw = (name) => fs.readFileSync(path.join(virsh.bin, name), 'utf8');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(saw('stdin'), KEY_LINE);
  assert.deepEqual(saw('argv').trim().split('\n'), ['-q', '-c', 'qemu:///system']);
  assert.equal(saw('histsize'), '0');
  assert.ok(saw('cache') && saw('cache') !== (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')), 'virsh empties the history file it finds, so it gets a folder of its own');
  assert.equal(fs.existsSync(saw('cache')), false, 'and that folder is removed');
  assert.equal(r.stdout, '', 'the echoed command is dropped');
});

test('runVirsh: a command on stdin that failed counts as failed though virsh exits 0, and its words are dropped', async (t) => {
  const virsh = fakeVirsh(t);
  virsh.body('cat > /dev/null; echo "error: invalid keycode: KEY_Q" >&2; exit 0');
  const r = await onStdin();
  assert.deepEqual(r, { code: 1, stdout: '', stderr: 'virsh reported an error' });
});

// ── the stored password ───────────────────────────────────────────────────────

test('win11 password: it uses the Backend keys store and is kept exactly as typed', () => {
  const stored = {};
  const set = (ref, v) => { stored[ref] = v; return { ok: true }; };
  assert.equal(keys.setBackendKey(set, 'win11-password', '  two spaces  ').ok, true);
  assert.deepEqual(stored, { [SLOT]: '  two spaces  ' });
  assert.equal(keys.setBackendKey(set, 'win11-password', '').ok, false);
  assert.equal(keys.secretSlotBackend(SLOT), 'win11-password', 'ask_lime can ask for it');
});

test('win11 password: no agent environment ever carries it', () => {
  assert.equal('win11-password' in keys.BACKEND_KEY_ENV, false);
  const get = (ref) => ref === SLOT ? PASSWORD : undefined;
  for (const model of ['win11-password/x', 'anthropic/x', 'openai/x', 'google/x', 'x']) assert.deepEqual(keys.backendKeyEnvFor(model, get), {});
});

test('win11 password: Settings has its masked field, and Camp hands the broker that slot', () => {
  assert.match(read('src/renderer/src/components/AiEnginesSettings.tsx'), /id: 'win11-password'/);
  const wiring = /new LibvirtBroker\(\{([\s\S]*?)\n  \}\);/.exec(read('src/main/mainBrokers.ts'))[1];
  assert.match(wiring, /password:.*getSecret/);
  assert.match(wiring, /isBoss:/);
  assert.match(wiring, /signInState:.*(userData|libvirtSignInPath)/, 'the block lives outside the hive, where no worker writes');
});

test('win11 signin: the worker prompt names both ops', () => {
  const text = /const LIBVIRT_PROMPT = ([\s\S]*?);\n/.exec(read('src/main/hivePrompts.ts'))[1];
  assert.match(text, /screenshot/);
  assert.match(text, /signin/);
  assert.doesNotMatch(text, /password/i);
});
