'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { playerTextFinding, PLAYER_TEXT_FINDING } = loadTs('src/main/playerTextInspiration.ts');

const GT = '/repos/GravityTactics';
const diffOf = (file, line) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n+${line}\n`;
const TEXT = diffOf('Assets/Scripts/Core/AbilityRegistry.cs', 'Description = "Throws a molten spear that lingers";');

test('a text change with no Inspired-by line is a blocking finding', () => {
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, card: '# c1: Spear', commits: 'add spear' }), PLAYER_TEXT_FINDING);
});

test('an Inspired-by line in a commit or the card result passes', () => {
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, commits: 'add spear\n\nInspired by: Hades, the lingering Flame Wheel burn' }), undefined);
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, card: '## Result\nInspired by: Slay the Spire, Burn status' }), undefined);
});

test('an Inspired-by line with no specific detail does not count', () => {
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, commits: 'Inspired by: Hades' }), PLAYER_TEXT_FINDING);
});

test('a card quoting the Inspired-by template literally does not count', () => {
  const quoted = 'Merge review holds a diff with no "Inspired by: <work>, <specific detail taken>" line';
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, card: quoted }), PLAYER_TEXT_FINDING);
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, card: '- Inspired by: <work>, <detail>' }), PLAYER_TEXT_FINDING);
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, commits: 'x\n- Inspired by: Hades, the burn' }), undefined);
});

test('a card quoting the added wording verbatim (Lime dictated it) passes', () => {
  assert.equal(playerTextFinding({ repo: GT, diff: TEXT, card: 'Lime: call it "Throws a molten spear that lingers"' }), undefined);
});

test('a non-text code change raises nothing', () => {
  assert.equal(playerTextFinding({ repo: GT, diff: diffOf('Assets/Scripts/Core/Grid.cs', 'var x = "some key";') }), undefined);
  assert.equal(playerTextFinding({ repo: GT, diff: diffOf('Assets/Scripts/Core/FireLogic.cs', 'int damage = 4 + "abc".Length;') }), undefined);
});

test('a Logic.cs Description line and a localization data line are text', () => {
  assert.equal(playerTextFinding({ repo: GT, diff: diffOf('Assets/Scripts/Core/FireLogic.cs', 'Description = "Burns the target";') }), PLAYER_TEXT_FINDING);
  assert.equal(playerTextFinding({ repo: GT, diff: diffOf('Assets/Localization/en.json', '"fire": "Burns the target"') }), PLAYER_TEXT_FINDING);
});

test('ChillSeekers: only text folders count, not every json/csv', () => {
  const CS = '/repos/ChillSeekers';
  assert.equal(playerTextFinding({ repo: CS, diff: diffOf('ProjectSettings/BurstAotSettings_Android.json', '"name": "some setting"') }), undefined);
  assert.equal(playerTextFinding({ repo: CS, diff: diffOf('Assets/Data/levels.csv', 'forest,Mossy Hollow,3') }), undefined);
  assert.equal(playerTextFinding({ repo: CS, diff: diffOf('Assets/Localization/en.json', '"hi": "Welcome back"') }), PLAYER_TEXT_FINDING);
  assert.equal(playerTextFinding({ repo: CS, diff: diffOf('Assets/Resources/Dialogue/npc.json', '"line": "Welcome back"') }), PLAYER_TEXT_FINDING);
});

test('a repo that is not a game repo is ignored', () => {
  assert.equal(playerTextFinding({ repo: '/repos/munder-difflin', diff: TEXT }), undefined);
});

test('merge review wires the finding in before the run is stored', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/mergeReview.ts'), 'utf8');
  assert.match(src, /playerTextFinding\(/);
});
