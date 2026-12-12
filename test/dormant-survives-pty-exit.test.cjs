'use strict';

/**
 * An agent the harness put dormant (limit hold, closed for a new card) stays dormant when
 * its PTY then exits on its own. Only an explicit retire archives it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const ROOT = path.join(__dirname, '..');

async function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dormant-exit-'));
  const hive = new HiveManager(() => home, () => true);
  t.after(async () => { try { await hive.flushCommits(); } finally { rmTree(home); } });
  await hive.ensureAgent({ id: 'boss', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'charm', name: 'Charm', provider: 'claude', cwd: home });
  const entry = () => hive.registry().agents.charm;
  return { hive, entry };
}

test('a dormant agent whose PTY exits naturally stays dormant', async (t) => {
  const { hive, entry } = await rig(t);
  hive.setDormancy({ dormant: ['charm'], archived: [] });
  assert.equal(entry().dormant, true);
  hive.archiveOnExit('charm');
  assert.equal(entry().dormant, true);
  assert.equal(entry().archived, false);
});

test('a live agent whose PTY exits naturally is archived as before', async (t) => {
  const { hive, entry } = await rig(t);
  hive.archiveOnExit('charm');
  assert.equal(entry().archived, true);
});

test('explicit retire paths still archive a dormant agent', async (t) => {
  const { hive, entry } = await rig(t);
  hive.setDormancy({ dormant: ['charm'], archived: [] });
  hive.setArchived('charm', true);
  assert.equal(entry().archived, true);
  assert.equal(entry().dormant, false);
  hive.setDormancy({ dormant: ['charm'], archived: [] });
  hive.setDormancy({ dormant: [], archived: ['charm'] });
  assert.equal(entry().archived, true);
});

test('the PTY exit handler tears down as an exit, not as an explicit stop', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8');
  assert.match(src, /teardownPty\(id, \{ exited: true \}\);\n\}\);\n\n\/\*\* Keep the system from suspending/);
  assert.match(src, /hive\.archiveOnExit\(agentId\)/);
});
