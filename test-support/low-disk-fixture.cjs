'use strict';

/** The floor the low-disk tests stand on (card camp-low-disk-guard). Modules load inside the helpers, so each test
 *  fails on its own while a module is missing. Sizes are GB of 1024^3 bytes, as df -h shows them. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { makeTempDir } = require('./temp-dir.cjs');

const GB = 1024 ** 3;
const STATE_FILE = 'low-disk.json';
const COMMAND = ['post', '{message}'];
const guardModule = () => loadTs('src/main/lowDiskGuard.ts');

/** A guard over a temp hive. `w.free` is the next reading in GB (or a function), `w.lowDisk` config.json's lowDisk,
 *  `w.sends` every alert command run; with `w.manual` a send stays in flight until its exit(ok) is called. */
function guardRig(t, over = {}) {
  const w = {
    free: 500, lowDisk: { alertCommand: COMMAND }, manual: false,
    sends: [], passes: 0, lifts: 0, notices: 0, informs: [], rows: [], timers: [],
    hiveRoot: makeTempDir(t, 'md-low-disk-'), ...over
  };
  const { LowDiskGuard } = guardModule();
  w.deps = {
    hiveRoot: () => w.hiveRoot,
    settings: () => w.lowDisk,
    readFree: () => (typeof w.free === 'function' ? w.free() : w.free * GB),
    runCaches: () => { w.passes++; return Promise.resolve(); },
    runCommand: (argv, timeoutMs) => new Promise((resolve, reject) => {
      const exit = (ok) => (ok ? resolve() : reject(new Error('exit 1')));
      w.sends.push({ argv, timeoutMs, exit });
      if (!w.manual) exit(true);
    }),
    notify: () => { w.notices++; },
    informBoss: (subject, body) => { w.informs.push({ subject, body }); },
    liftWaits: async () => { w.lifts++; },
    log: (row) => { w.rows.push(row); },
    setTimer: (fn, ms) => { w.timers.push({ fn, ms }); return w.timers.length; },
    ...over.deps
  };
  w.guard = new LowDiskGuard(w.deps);
  /** One check at `gb` free that does not wait for a send still in flight. */
  w.check = async (gb) => { if (gb !== undefined) w.free = gb; await w.guard.check(); };
  /** One check, then every send and cache pass it started has ended. */
  w.settle = async (gb) => { await w.check(gb); await w.guard.settled(); };
  w.restart = () => { w.guard = new LowDiskGuard(w.deps); };
  w.file = path.join(w.hiveRoot, STATE_FILE);
  w.raw = () => (fs.existsSync(w.file) ? fs.readFileSync(w.file, 'utf8') : null);
  w.stored = () => JSON.parse(w.raw());
  w.kinds = (kind) => w.rows.filter((r) => r.kind === kind).length;
  w.hold = (gb) => guardModule().lowDiskHold({ hiveRoot: w.hiveRoot, settings: w.lowDisk, readFree: () => gb * GB });
  return w;
}

/** Points a pool-start floor's hive at a drive with `gb` free; change `disk.free` or `disk.lowDisk` later. */
function diskFor(hive, gb, level) {
  assert.ok(hive.lowDiskDeps, 'the hive reads free space through lowDiskDeps');
  const disk = { free: gb, lowDisk: {} };
  hive.lowDiskDeps = { settings: () => disk.lowDisk, readFree: () => (typeof disk.free === 'function' ? disk.free() : disk.free * GB) };
  if (level) storeLevel(hive.root(), level);
  return disk;
}
function storeLevel(hiveRoot, level) {
  fs.writeFileSync(path.join(hiveRoot, STATE_FILE), JSON.stringify({ level, ...(level === 'hold' ? { crossing: 'c1', alerted: true, fallbackSent: false } : {}), since: '2026-12-28T06:00:00Z' }));
}

/** Every reading that is no reading. */
const UNREADABLE = [['a throw', () => { throw new Error('EIO'); }], ['NaN', () => NaN], ['a negative', () => -1]];

module.exports = { GB, COMMAND, UNREADABLE, guardModule, guardRig, diskFor, storeLevel };
