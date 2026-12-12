'use strict';

/**
 * test-support/load-ts.cjs gives every test process a throwaway home, so a test that
 * registers a codex agent cannot create folders under the user's ~/.codex/sessions.
 * Each case runs a child whose starting home is a stand-in folder, never the real one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const LOADER = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');

function runChild(t, body) {
  const launchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-launch-home-'));
  t.after(() => rmTree(launchHome));
  const script = `
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const launchHome = os.homedir();
    const loadTs = require(${JSON.stringify(LOADER)});
    (async () => { ${body} })().catch((e) => { console.error(e); process.exit(70); });
  `;
  const r = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, HOME: launchHome, USERPROFILE: launchHome }
  });
  return { launchHome, r };
}

const REGISTER_CODEX_AGENT = `
  const electron = require.resolve('electron');
  require.cache[electron] = { id: electron, filename: electron, loaded: true,
    exports: { Notification: class { show() {} static isSupported() { return false; } } } };
  const { HiveManager } = loadTs('src/main/hive.ts');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-home-isolation-'));
  const hive = new HiveManager(() => userData);
  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'codex', cwd: userData });
  const link = path.join(userData, 'hive', 'agents', 'a1', '.codex', 'sessions');
  const target = fs.realpathSync(link);
  try { await hive.flushCommits(); } finally { fs.rmSync(userData, { recursive: true, force: true }); }
  console.log(JSON.stringify({ home: os.homedir(), target }));
`;

test('registering a codex agent leaves the starting home untouched', (t) => {
  const { launchHome, r } = runChild(t, REGISTER_CODEX_AGENT);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.notEqual(out.home, launchHome, 'the loader moved the home');
  assert.ok(out.target.startsWith(fs.realpathSync(os.tmpdir()) + path.sep) || out.target.startsWith(os.tmpdir() + path.sep));
  assert.ok(!out.target.startsWith(launchHome + path.sep), `sessions landed in the starting home: ${out.target}`);
  assert.deepEqual(fs.readdirSync(launchHome), [], 'nothing was created in the starting home');
  assert.equal(fs.existsSync(out.home), false, 'the throwaway home is removed when the process ends');
});

test('a test process that puts its home back where it started fails', (t) => {
  const { launchHome, r } = runChild(t, 'process.env.HOME = launchHome; process.env.USERPROFILE = launchHome;');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(`home set back to ${launchHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('the loader does not hand out the starting home', () => {
  const loader = require(LOADER);
  for (const key of Object.keys(loader)) assert.doesNotMatch(key, /home/i);
});
