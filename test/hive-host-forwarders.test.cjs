// Main-side forwarders and host->main router (card task-20261213-hive-utility-process).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { installHostForwarders, hostMessageRouter } = loadTs('src/main/hostForwarders.ts');
const { HOST_CHANNELS, HOST_EVENT_CHANNELS } = loadTs('src/shared/hostChannels.ts');

test('every host channel gets exactly one forwarder; invokes carry channel, args and sender data', async () => {
  const handles = new Map(); const ons = new Map(); const calls = []; const sends = [];
  const ipcMain = { handle: (ch, fn) => { assert.ok(!handles.has(ch), ch); handles.set(ch, fn); }, on: (ch, fn) => { ons.set(ch, fn); } };
  const sup = { invoke: async (ch, args, sender) => { calls.push({ ch, args, sender }); return 'v'; }, send: (ch, args, sender) => sends.push({ ch, args, sender }), post: () => true };
  const n = installHostForwarders({ ipcMain, sup, senderOf: (e) => ({ id: e.sender.id }), deliver() {}, rpc() {} });
  assert.equal(n.invoke + n.events, HOST_CHANNELS.length + HOST_EVENT_CHANNELS.filter((c) => !HOST_CHANNELS.includes(c)).length);
  assert.equal(await handles.get('hive:cardClose')({ sender: { id: 7 } }, 'c1', { x: 1 }), 'v');
  assert.deepEqual(calls, [{ ch: 'hive:cardClose', args: ['c1', { x: 1 }], sender: { id: 7 } }]);
  ons.get('perf:lag')({ sender: { id: 3 } }, { ms: 9 });
  assert.deepEqual(sends, [{ ch: 'perf:lag', args: [{ ms: 9 }], sender: { id: 3 } }]);
});

test('router delivers host updates and answers rpcs, errors included', async () => {
  const delivered = []; const posted = [];
  const route = hostMessageRouter({
    deliver: (to, ch, args) => delivered.push({ to, ch, args }),
    rpc: (api, fn, args) => { if (fn === 'boom') throw new Error('no'); return api + '.' + fn + ':' + args.join(','); },
  });
  const h = { postMessage: (m) => posted.push(m) };
  route({ t: 'send', to: 4, ch: 'hive:update', args: [{ a: 1 }] }, h);
  route({ t: 'rpc', id: 1, api: 'shell', fn: 'openPath', args: ['/x'] }, h);
  route({ t: 'rpc', id: 2, api: 'shell', fn: 'boom', args: [] }, h);
  route({ t: 'rpc', id: 0, api: 'shell', fn: 'beep', args: [] }, h);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(delivered, [{ to: 4, ch: 'hive:update', args: [{ a: 1 }] }]);
  assert.deepEqual(posted.sort((a, b) => a.id - b.id), [
    { t: 'rpc-reply', id: 1, ok: true, value: 'shell.openPath:/x' },
    { t: 'rpc-reply', id: 2, ok: false, error: 'no' },
  ]);
});
