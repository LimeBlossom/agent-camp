'use strict';
// The broker's timer and spawn boundaries are injectable (BrokerIo): the private display's start, timeout and stop
// run on virtual time and scripted children. The real boundary is covered by unity-display-handoff-2417.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');

const { startPrivateDisplay } = loadTs('src/main/unityBroker.ts');
const SOCKET_DIR = '/x11';

test('the display is ready once the helper reports a display whose socket exists', async () => {
  const f = fakeBrokerIo({ sockets: [SOCKET_DIR + '/X7'] });
  const p = startPrivateDisplay('/h.py', 'Xvfb', {}, 30, SOCKET_DIR, f.io);
  f.children[0].stdout.emit('data', Buffer.from('DISPLAY 7 4242\n'));
  const d = await p;
  assert.equal(d.display, 7);
  assert.equal(d.socket, SOCKET_DIR + '/X7');
  assert.equal(f.children[0].file, 'python3');
  assert.equal(f.pending(), 0, 'the ready timer is cleared');
});

test('a reported display with no socket is an error', async () => {
  const f = fakeBrokerIo();
  const p = startPrivateDisplay('/h.py', 'Xvfb', {}, 30, SOCKET_DIR, f.io);
  f.children[0].stdout.emit('data', Buffer.from('DISPLAY 7 4242\n'));
  f.advance(5000);
  f.children[0].emit('exit');
  const d = await p;
  assert.match(d.error, /no socket at \/x11\/X7/);
});

test('silence past the ready timeout fails the start, then stop escalates TERM at 5s and KILL at 8s', async () => {
  const f = fakeBrokerIo();
  const p = startPrivateDisplay('/h.py', 'Xvfb', {}, 30, SOCKET_DIR, f.io);
  f.advance(29_999);
  assert.deepEqual(f.kills, []);
  f.advance(1);
  f.advance(5000);
  assert.deepEqual(f.kills, [{ pid: 1000, sig: 'SIGTERM' }]);
  f.advance(3000);
  assert.deepEqual(f.kills, [{ pid: 1000, sig: 'SIGTERM' }, { pid: 1000, sig: 'SIGKILL' }]);
  f.children[0].emit('exit');
  const d = await p;
  assert.match(d.error, /did not start within 30s/);
});

test('a helper that exits at once reports its first line as the error', async () => {
  const f = fakeBrokerIo();
  const p = startPrivateDisplay('/h.py', 'Xvfb', {}, 30, SOCKET_DIR, f.io);
  f.children[0].emit('exit');
  const d = await p;
  assert.ok(d.error);
  assert.equal(f.kills.length, 0, 'an exited helper is not signalled');
});

test('a spawn that throws is an error, and nothing is left on the clock', async () => {
  const f = fakeBrokerIo({ spawnThrows: new Error('ENOENT') });
  const d = await startPrivateDisplay('/h.py', 'Xvfb', {}, 30, SOCKET_DIR, f.io);
  assert.match(d.error, /could not start the display helper \(Error: ENOENT\)/);
  assert.equal(f.pending(), 0);
});
