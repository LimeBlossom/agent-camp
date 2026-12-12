'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-agent-time-cfg-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userDataDir } } };

const { writeConfig, startConfigWatcher } = loadTs('src/main/config.ts');
const { agentStamp } = loadTs('src/main/agentTime.ts');

const INSTANT = '2026-12-05T15:24:00.000Z';
const CONFIG = path.join(userDataDir, 'config.json');
test.after(() => rmTree(userDataDir));

function countConfigReads(fn) {
  const real = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...rest) { if (String(p) === CONFIG) reads++; return real.call(this, p, ...rest); };
  try { fn(); } finally { fs.readFileSync = real; }
  return reads;
}

test('config.json is read once across many stamps, and a config write changes the zone at once', () => {
  writeConfig({ timeZone: 'America/Chicago' });
  assert.equal(agentStamp(INSTANT), '2026-12-05 09:24 CST');
  const reads = countConfigReads(() => { for (let i = 0; i < 100; i++) agentStamp(INSTANT); });
  assert.equal(reads, 0, 'a hundred stamps after the first read nothing from disk');
  writeConfig({ timeZone: 'America/Los_Angeles' });
  assert.equal(agentStamp(INSTANT), '2026-12-05 07:24 PST', 'writeConfig invalidates the cached zone');
});

test('the config watcher reload invalidates the cached zone', async () => {
  writeConfig({ timeZone: 'America/Chicago' });
  assert.equal(agentStamp(INSTANT), '2026-12-05 09:24 CST');
  const reloaded = new Promise((resolve) => {
    const w = startConfigWatcher({ debounceMs: 20, onReload: () => { w.close(); resolve(); } });
    setTimeout(() => fs.writeFileSync(CONFIG, JSON.stringify({ timeZone: 'America/Los_Angeles' })), 100);
  });
  await reloaded;
  assert.equal(agentStamp(INSTANT), '2026-12-05 07:24 PST');
});
