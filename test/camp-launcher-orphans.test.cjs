'use strict';

// Card 1146: a startup check logs loudly when more than one pokecamp launcher has ppid 1.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const NOOP = { kill() {}, sleep: async () => {}, readCmdline: () => '', mountUse: () => null, ownPids: [], graceMs: 0 };
const LIVE = { packaged: true, appImage: '/x/current.AppImage', defaultProfile: true };
const L = (pid, ppid, rest) => ({ pid, ppid, args: '/home/x/pokecamp/' + rest });

test('one live launcher is fine, extra ppid-1 launchers log an error', () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  const events = [];
  const procs = [L(10, 1, 'current.AppImage'), L(11, 1, 'builds/PokeCamp-aaa.AppImage --camp-restart-token t'), L(12, 99, 'builds/x'), { pid: 13, ppid: 1, args: 'sshd' }];
  checkOrphanLaunchers((e) => events.push(e), LIVE, () => procs.slice(0, 1), 5, NOOP);
  assert.equal(events.length, 0);
  checkOrphanLaunchers((e) => events.push(e), LIVE, () => procs, 5, NOOP);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'launcher-orphans-error');
  assert.equal(events[0].count, 2);
});

test('a throwing process scan never breaks startup', () => {
  const { checkOrphanLaunchers } = loadTs('src/main/campLauncherOrphans.ts');
  checkOrphanLaunchers(() => {}, LIVE, () => { throw new Error('x'); });
});
