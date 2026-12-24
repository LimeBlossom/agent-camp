'use strict';

// Holds chosen setTimeout delays so a test decides when a deadline fires, instead of racing the wall clock.
// In-process: holdDeadlines([ms]); fire(ms) runs only that delay. In a spawned script: node --require this file with HELD_DEADLINE_MS and an IPC
// channel; send { fire: true } to fire what is held (reply { fired: n }). It also reports { upstream: 'connect' }.

/** Replace the global timers for the given delays. fire() runs the held callbacks and returns how many ran. */
function holdDeadlines(delays) {
  const real = { set: global.setTimeout, clear: global.clearTimeout };
  const held = new Map();
  global.setTimeout = function (fn, ms, ...args) {
    if (!delays.includes(ms)) return real.set.call(this, fn, ms, ...args);
    const handle = { ref() { return this; }, unref() { return this; } };
    held.set(handle, { ms, run: () => fn(...args) });
    return handle;
  };
  global.clearTimeout = function (handle) {
    if (!held.delete(handle)) real.clear.call(this, handle);
  };
  return {
    get size() { return held.size; },
    fire(ms) {
      const due = [...held].filter(([, t]) => ms === undefined || t.ms === ms);
      for (const [handle] of due) held.delete(handle);
      for (const [, t] of due) t.run();
      return due.length;
    },
    restore() {
      global.setTimeout = real.set;
      global.clearTimeout = real.clear;
    }
  };
}

if (process.env.HELD_DEADLINE_MS && process.send) {
  const net = require('node:net');
  const held = holdDeadlines([Number(process.env.HELD_DEADLINE_MS)]);
  const connect = net.createConnection;
  net.createConnection = function (...args) {
    const s = connect.apply(this, args);
    if (typeof args[0] === 'string') s.once('connect', () => process.send({ upstream: 'connect' }));
    return s;
  };
  process.on('message', (m) => { if (m && m.fire) process.send({ fired: held.fire() }); });
}

/** A dial for startJailProxy whose upstream connects `ms` late: injected load, so a deadline left on the clock fires. */
function lateDial(ms) {
  const net = require('node:net');
  return (port, host) => {
    const s = new net.Socket();
    setTimeout(() => { if (!s.destroyed) s.connect(port, host); }, ms);
    return s;
  };
}

module.exports = { holdDeadlines, lateDial };
