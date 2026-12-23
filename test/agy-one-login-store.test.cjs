'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.join(__dirname, '..');
const parse = loadTs('src/main/agyQuotaParse.ts');

function sources(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(rel);
    return /\.(ts|tsx|cjs|mjs|js)$/.test(e.name) ? [rel] : [];
  });
}

// A keyring agy run that renews its login empties the file store, which signs out the probe and every jailed worker.
test('every agy launch uses the file login store', () => {
  const launch = /(?:resolveCommand|resolveCliCommand|run|spawn|spawnSync|execFile|execFileSync)\(\s*'agy'|AGY_CLI_DISABLE_AUTO_UPDATE/;
  const store = /AGY_CLI_FORCE_FILE_TOKEN_STORAGE|agyCliEnv\(|jailProviderEnv\('antigravity'\)|agyProbeEnv\(\)|agySignInHandler\(/;
  const seen = [];
  const bad = [];
  for (const f of [...sources('src/main'), ...sources('tools')]) {
    const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n');
    lines.forEach((l, i) => {
      if (!launch.test(l)) return;
      seen.push(f);
      // Looking up the binary to see whether agy is installed starts nothing.
      if (/existsSync\(bin\)/.test(lines[i + 1] ?? '')) return;
      if (!store.test(lines.slice(Math.max(0, i - 1), i + 8).join('\n'))) bad.push(`${f}:${i + 1}`);
    });
  }
  for (const f of ['src/main/agyQuota.ts', 'src/main/mainStall.ts', 'src/main/mainSpawn.ts', 'tools/camp-weekly-model-check.cjs']) {
    assert.ok(seen.includes(f), `${f} still launches agy, or this scan no longer sees it`);
  }
  assert.deepEqual(bad, []);
});

/** Plays [atMs, screen] steps on a fake clock. */
function play(steps, o = {}) {
  let t = 0;
  const read = () => steps.filter(([at]) => at <= t).at(-1)[1];
  return parse.firstAgyScreen(read, {
    startMs: 60_000, settleMs: 10_000, sleep: async (ms) => { t += ms; }, now: () => t, exited: () => t >= (o.exitAt ?? Infinity)
  }).then((kind) => ({ kind, t }));
}

test('signed-out text while the login loads is not a sign-out', async () => {
  assert.equal((await play([[0, 'unknown'], [400, 'signed-out'], [900, 'ready']])).kind, 'ready');
});

test('a login menu that stays is a sign-out, also after a slow start', async () => {
  const r = await play([[0, 'unknown'], [33_000, 'signed-out']]);
  assert.equal(r.kind, 'signed-out');
  assert.ok(r.t >= 43_000 && r.t < 45_000, String(r.t));
});

test('a redraw restarts the sign-out wait, and an exit or timeout ends it', async () => {
  assert.equal((await play([[0, 'signed-out'], [6000, 'unknown'], [7000, 'signed-out'], [12_000, 'trust']])).kind, 'trust');
  assert.equal((await play([[0, 'unknown']])).kind, 'unknown');
  assert.ok((await play([[0, 'unknown']], { exitAt: 1000 })).t <= 1200);
});
