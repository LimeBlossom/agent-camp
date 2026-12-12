'use strict';

// task-20261208221307-2467: every non-Boss worker's protocol ends a turn with one short line
// (what it sent or did, card id, sha7); the Boss's prompt does not carry it.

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

const CACHE = JSON.stringify({ fetched_at: '2026-12-08T00:00:00Z', models: [{ slug: 'gpt-6.2-astra', context_window: 1 }] });
const END_LINE = /^END OF TURN[^\n]*$/m;

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-end-of-turn-'));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), CACHE);
  const prev = process.env.HOME;
  process.env.HOME = home;
  try { return await fn(home); } finally { process.env.HOME = prev; rmTree(home); }
}

function assertEndLine(prompt) {
  const line = (prompt.match(END_LINE) ?? [])[0];
  assert.ok(line, 'the protocol carries an END OF TURN line');
  assert.match(line, /one short line/);
  assert.match(line, /card id/);
  assert.match(line, /sha7/);
  assert.match(line, /Do not restate/);
  assert.match(line, /terminal/);
}

test('a Claude worker is told to end a turn with one short line', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    const inj = await hive.ensureAgent({ id: 'cl1', name: 'L', provider: 'claude', cwd: home });
    const prompt = inj.args.join('\n');
    assert.ok(prompt.includes('HIVE PROTOCOL'), 'the protocol is in the args');
    assertEndLine(prompt);
  });
});

test('a Codex worker carries the end-of-turn line in its AGENTS.md', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'cw1', name: 'C', provider: 'codex', cwd: home });
    const pack = fs.readFileSync(path.join(home, 'hive', 'agents', 'cw1', '.codex', 'AGENTS.md'), 'utf8');
    assertEndLine(pack);
  });
});

test('a non-Claude, non-Codex worker (grok) carries the end-of-turn line', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    const dir = path.join(home, 'hive', 'agents', 'gk1');
    const prompt = hive.injectedPrompt({ id: 'gk1', name: 'G', provider: 'grok', cwd: home }, dir, home, false, false, undefined, '');
    assert.ok(prompt.includes('HIVE PROTOCOL'), 'the protocol is in the prompt');
    assertEndLine(prompt);
  });
});

test('the Boss prompt carries no end-of-turn line', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    const dir = path.join(home, 'hive', 'agents', 'god');
    const prompt = hive.injectedPrompt({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true }, dir, home, false, false, undefined, '');
    assert.ok(prompt.includes('HIVE PROTOCOL'), 'the protocol is in the prompt');
    assert.doesNotMatch(prompt, /END OF TURN/);
  });
});
