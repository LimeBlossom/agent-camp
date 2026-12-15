'use strict';
// Stub hive host for hive-host tests: speaks the host protocol over the fork IPC channel with no Electron and no hive.
// invoke 'echo' replies its args; invoke 'block' [ms] busy-loops the whole event loop (a sync hive timer) then replies.
process.on('message', (m) => {
  if (m.t === 'init') { process.send({ t: 'roster', roster: [] }); process.send({ t: 'ready' }); }
  else if (m.t === 'ping') process.send({ t: 'pong' });
  else if (m.t === 'shutdown') { process.send({ t: 'shutdown-done' }); setTimeout(() => process.exit(0), 10); }
  else if (m.t === 'invoke') {
    if (m.ch === 'block') { const end = Date.now() + m.args[0]; while (Date.now() < end) { /* block */ } }
    process.send({ t: 'reply', id: m.id, ok: true, value: m.ch === 'echo' ? m.args : 'done' });
  }
});
