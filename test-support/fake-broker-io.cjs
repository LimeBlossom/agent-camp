'use strict';
// A BrokerIo (src/main/unityBroker.ts) with virtual time and scripted children: nothing here forks, waits or touches disk.
const { EventEmitter } = require('node:events');

/** onSpawn(child, file, args, opts) scripts a child (write its log, emit exit); a child with no script stays alive until the test emits. */
function fakeBrokerIo({ sockets = [], spawnThrows = null, onSpawn = null } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const children = [];
  const kills = [];
  const io = {
    spawn: (file, args, opts) => {
      if (spawnThrows) throw spawnThrows;
      const child = new EventEmitter();
      child.pid = 1000 + children.length;
      child.stdout = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), { writes: [], ended: false, write(x) { this.writes.push(x); }, end() { this.ended = true; } });
      child.file = file; child.args = args; child.opts = opts;
      children.push(child);
      if (onSpawn) onSpawn(child, file, args, opts);
      return child;
    },
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn, every: 0 }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn, every: ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    killGroup: (pid, sig) => { kills.push({ pid, sig }); },
    existsSync: (p) => sockets.includes(p),
  };
  /** Runs every timer due within ms of virtual time, in order. */
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      let pick = null;
      for (const [id, t] of timers) if (t.at <= end && (!pick || t.at < pick.t.at)) pick = { id, t };
      if (!pick) break;
      now = pick.t.at;
      if (pick.t.every) pick.t.at += pick.t.every; else timers.delete(pick.id);
      pick.t.fn();
    }
    now = end;
  }
  return { io, children, kills, advance, pending: () => timers.size };
}

module.exports = { fakeBrokerIo };
