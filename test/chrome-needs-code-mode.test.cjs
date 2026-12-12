'use strict';

// Card camp-chrome-under-code-mode: Claude in Chrome is unavailable in a Code Mode session, and the user's
// settings turn Code Mode on. The Boss and an agent holding an open needs:["chrome"] card launch with
// CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 and --chrome; everyone else is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { CARD_NEEDS, isCardNeeds, cardNeedsOf, chromeLaunch } = loadTs('src/shared/cardNeeds.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');

const MODE = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE';

async function launch(meta, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-chrome-'));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ provider: 'claude', cwd: home, ...meta }, {});
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: cards }), 'utf8');
  const inj = await hive.ensureAgent({ provider: 'claude', cwd: home, ...meta }, {});
  const i = inj.args.indexOf('--settings');
  return { inj, settings: JSON.parse(fs.readFileSync(inj.args[i + 1], 'utf8')) };
}

const card = (over) => ({ id: 'c1', title: 'T', status: 'doing', assignee: 'jim-1', project: 'Studio', dependsOn: [], ...over });

test('chrome is a card need beside unity and network', () => {
  assert.ok(CARD_NEEDS.includes('chrome'));
  assert.equal(isCardNeeds(['chrome', 'unity']), true);
  assert.deepEqual(cardNeedsOf([card({ needs: ['chrome'] })], 'jim-1').needs, ['chrome']);
  assert.deepEqual(cardNeedsOf([card({ needs: ['chrome'], status: 'done' })], 'jim-1').needs, []);
});

test('a worker with an open needs-chrome card launches with Code Mode off and --chrome', async () => {
  const { inj, settings } = await launch({ id: 'jim-1', name: 'Jim' }, [card({ needs: ['chrome'] })]);
  assert.equal(inj.env[MODE], '0');
  assert.ok(inj.args.includes('--chrome'));
  assert.ok(inj.args.includes('--strict-mcp-config'), 'still strict: only Chrome is added');
  assert.equal(settings.env[MODE], '0', 'the flag-layer settings beat the user settings env that turns Code Mode on');
});

test('a worker without the tag, or whose chrome card is done, is unchanged', async () => {
  for (const cards of [[card()], [card({ needs: ['unity'] })], [card({ needs: ['chrome'], status: 'done' })], [card({ needs: ['chrome'], assignee: 'other' })]]) {
    const { inj, settings } = await launch({ id: 'jim-1', name: 'Jim' }, cards);
    assert.equal(MODE in inj.env, false);
    assert.equal(inj.args.includes('--chrome'), false);
    assert.equal(settings.env === undefined || !(MODE in settings.env), true);
  }
});

test('the Boss launch keeps --chrome and gets Code Mode off', async () => {
  const { inj, settings } = await launch({ id: 'god-1', name: 'Michael', isGod: true }, []);
  assert.equal(inj.env[MODE], '0');
  assert.equal(inj.args.filter((a) => a === '--chrome').length, 1);
  assert.equal(settings.env[MODE], '0');
});

test('chromeLaunch is the one place that decides', () => {
  assert.deepEqual(chromeLaunch(false, false), { flag: false, env: {} });
  assert.equal(chromeLaunch(true, false).env[MODE], '0');
  assert.equal(chromeLaunch(false, true).flag, true);
});

test('the per-agent value survives the PTY env build even though the parent carries CLAUDE_CODE markers', () => {
  const env = buildPtyEnv({ [MODE]: '1', PATH: '/x' }, '/x', { [MODE]: '0' }, 'linux');
  assert.equal(env[MODE], '0');
  assert.equal(MODE in buildPtyEnv({ [MODE]: '1', PATH: '/x' }, '/x', {}, 'linux'), false, 'unchanged: the inherited marker is stripped as before');
});
