'use strict';

// Card loww9d: hive-shot keeps Chrome's fontconfig cache outside the per-attempt profile.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HIVE_SHOT_CJS } = loadTs('src/main/hiveShot.ts');

test('two launches share one cache directory that is not their profile', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-shot-'));
  t.after(() => rmTree(dir));
  const seen = path.join(dir, 'seen.txt');
  const fake = path.join(dir, 'fake-chrome.cjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs');
const png = Buffer.alloc(32); Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png);
const profile = process.argv.find((a) => a.startsWith('--user-data-dir=')).slice(16);
fs.appendFileSync(${JSON.stringify(seen)}, process.env.XDG_CACHE_HOME + ' ' + profile + '\\n');
fs.writeFileSync(process.argv.find((a) => a.startsWith('--screenshot=')).slice(13), png);
console.error('bytes written to file');
`, { mode: 0o755 });
  const script = path.join(dir, 'hive-shot.cjs');
  fs.writeFileSync(script, HIVE_SHOT_CJS);
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(dir, 'p.html'), '<p>x</p>');
  for (let i = 0; i < 2; i++) {
    const r = spawnSync(process.execPath, [script, path.join(dir, 'p.html'), path.join(dir, 'o' + i + '.png')], { env: { ...process.env, TMPDIR: tmp, HIVE_SHOT_BROWSER: fake }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  const rows = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => l.split(' '));
  assert.equal(rows.length, 2);
  assert.equal(rows[0][0], rows[1][0], 'same cache dir both launches');
  assert.notEqual(rows[0][1], rows[1][1]);
  assert.notEqual(rows[0][0], rows[0][1], 'the cache is not the profile');
});
