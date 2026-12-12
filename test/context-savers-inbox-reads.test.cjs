'use strict';
// Card 2395 round 2: inbox reads stay narrow. A Unity broker notice used to list every output
// file (thousands of frame PNGs), so one inbox message ran to 90-256 KB. The notice now names
// top-level files, collapses each output folder to a count, and points at result.json for the
// full list, which still holds every file.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { unityOutputsLine, UNITY_NOTICE_OUTPUTS_SHOWN } = loadTs('src/main/unityBroker.ts');

const DIR = '/r/unity-results/req-1';
const RESULT = DIR + '/result.json';
const frames = (folder, n) => Array.from({ length: n }, (_, i) => `${folder}/f${String(i).padStart(4, '0')}.png`);

test('a few outputs are listed by name, as before', () => {
  assert.equal(unityOutputsLine(DIR, ['shot.png', 'cost.txt'], RESULT), `Outputs (${DIR}): shot.png, cost.txt`);
});

test('no outputs give no line', () => {
  assert.equal(unityOutputsLine(DIR, [], RESULT), '');
});

test('frame folders collapse to a count and the line points at result.json', () => {
  const outputs = ['cost.txt', ...frames('pool-large-held', 180), ...frames('pool-small-right', 180), 'player-prefs/meta.json'];
  const line = unityOutputsLine(DIR, outputs, RESULT);
  assert.match(line, /cost\.txt/);
  assert.match(line, /pool-large-held\/ \(180 files\)/);
  assert.match(line, /pool-small-right\/ \(180 files\)/);
  assert.match(line, /player-prefs\/meta\.json/, 'a folder with one file names the file');
  assert.ok(line.includes(RESULT), 'names result.json for the full list');
  assert.match(line, /362 files/);
  assert.doesNotMatch(line, /f0001\.png/);
  assert.ok(line.length < 600, `line is ${line.length} chars`);
});

test('many top-level files are cut to the shown count with how many more', () => {
  const outputs = Array.from({ length: 300 }, (_, i) => `shot-${i}.png`);
  const line = unityOutputsLine(DIR, outputs, RESULT);
  assert.ok(line.includes('shot-0.png'));
  assert.ok(line.includes(`shot-${UNITY_NOTICE_OUTPUTS_SHOWN - 1}.png`));
  assert.ok(!line.includes(`shot-${UNITY_NOTICE_OUTPUTS_SHOWN}.png`));
  assert.match(line, new RegExp(`and ${300 - UNITY_NOTICE_OUTPUTS_SHOWN} more`));
  assert.ok(line.includes(RESULT));
});
