'use strict';

// camp-codex-no-poll-waits: a Codex worker's protocol says how to wait (end the turn for the
// Unity broker's finished message, or one blocking exec cell); a Claude worker's is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');

const CACHE = JSON.stringify({ fetched_at: '2026-11-29T00:00:00Z', models: [{ slug: 'gpt-6.2-astra', context_window: 1 }] });

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-codex-waits-'));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), CACHE);
  const prev = process.env.HOME;
  process.env.HOME = home;
  try { return await fn(home); } finally { process.env.HOME = prev; rmTree(home); }
}


test('a Codex worker is told to end its turn after a Unity request (the result lands on its card) or use one blocking exec cell, never to poll', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'cw1', name: 'C', provider: 'codex', cwd: home });
    // A Codex worker's protocol lives in its AGENTS.md; argv carries only the work.
    const pack = fs.readFileSync(path.join(home, 'hive', 'agents', 'cw1', '.codex', 'AGENTS.md'), 'utf8');
    const line = (pack.match(/^CODEX WAITS[^\n]*$/m) ?? [])[0];
    assert.ok(line, 'the Codex protocol carries a CODEX WAITS line');
    assert.doesNotMatch(line, /\[unity\] <reqId> finished/, 'card 2493: the card, not a mail, brings the result');
    assert.match(line, /card/);
    assert.match(line, /end (your|the) turn/i);
    assert.match(line, /write_stdin/);
    assert.match(line, /one exec cell/i);
  });
});

test('a Claude worker gets no CODEX WAITS line', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    const inj = await hive.ensureAgent({ id: 'cl1', name: 'L', provider: 'claude', cwd: home });
    const prompt = inj.args.join('\n');
    assert.ok(prompt.includes('HIVE PROTOCOL'), 'the protocol is in the args');
    assert.doesNotMatch(prompt, /CODEX WAITS/);
  });
});
