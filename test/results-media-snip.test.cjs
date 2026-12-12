'use strict';

// Card snip-20261206-202802: a result whose video is named in plain text showed no video,
// because a bare path in resultsAppend text embeds nothing. patch_card resultsAppend now takes
// images and videos, copied and embedded the way ask_lime does, and a bare media path is refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-07T09:00:00.000Z';
const CARD = { id: 'cs-penguin-ice-slide-rule', title: 'Penguin', status: 'doing', assignee: 'grookey', dependsOn: [], priority: 'medium', project: 'PokeCamp' };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'results-media-'));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const media = path.join(root, 'media');
  fs.mkdirSync(hive, { recursive: true });
  fs.mkdirSync(media, { recursive: true });
  const clip = path.join(media, 'penguin-slide.mp4');
  const still = path.join(media, 'penguin-still.png');
  fs.writeFileSync(clip, 'video-bytes');
  fs.writeFileSync(still, 'png-bytes');
  return { root, hive, clip, still };
}

/** Runs patch_card through the MCP handler and reads back the task-patch it wrote. */
function patchCard(hive, args) {
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-media-out-'));
  const res = handleCampMcpCall('patch_card', { id: CARD.id, ...args }, { hiveRoot: hive, agentId: 'boss', outboxDir });
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  const payload = files.length ? JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8')) : null;
  rmTree(outboxDir);
  return { res, payload };
}

/** The harness's own check of the payload the tool wrote. */
function harness(hive, body) {
  return planTaskMessage({ act: 'task-patch', body: { id: CARD.id, ...body }, sender: 'boss', isBoss: true, tasks: [CARD], now: NOW, closingTime: false });
}

test('the patch_card schema lists images and videos on resultsAppend', () => {
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'patch_card');
  const props = tool.inputSchema.properties.resultsAppend.properties;
  assert.ok(props && props.videos && props.images, 'resultsAppend declares images and videos');
});

test('resultsAppend with videos copies the clip and embeds it as a backticked path the Results tab plays', (t) => {
  const s = setup(t);
  const { res, payload } = patchCard(s.hive, { resultsAppend: { label: 'check', text: 'Slide rule works.', videos: [s.clip] } });
  assert.ok(!res.isError, res.content[0].text);
  const ra = payload.body.resultsAppend;
  assert.equal(ra.videos, undefined, 'the videos field is consumed, not written to the ledger');
  const shots = path.join(s.hive, 'agents', 'boss', 'shots');
  const m = /`(\/[^`]+\.mp4)`/.exec(ra.text);
  assert.ok(m, 'a backticked absolute .mp4 path is in the text: ' + ra.text);
  assert.equal(path.dirname(m[1]), shots, 'the clip is copied into the agent shots folder');
  assert.equal(fs.readFileSync(m[1], 'utf8'), 'video-bytes');
  assert.ok(ra.text.startsWith('Slide rule works.'));
  assert.equal(harness(s.hive, { resultsAppend: ra }).ok, true);
});

test('resultsAppend with images embeds the still as an image', (t) => {
  const s = setup(t);
  const { res, payload } = patchCard(s.hive, { resultsAppend: { label: 'answer', text: 'See still.', images: [s.still] } });
  assert.ok(!res.isError, res.content[0].text);
  const ra = payload.body.resultsAppend;
  assert.match(ra.text, /!\[penguin-still\]\(\/.*penguin-still\.png\)/);
  assert.equal(ra.images, undefined);
  assert.equal(harness(s.hive, { resultsAppend: ra }).ok, true);
});

test('a video that does not exist is refused by patch_card, not written', (t) => {
  const s = setup(t);
  const { res, payload } = patchCard(s.hive, { resultsAppend: { label: 'check', text: 'x', videos: [path.join(s.root, 'missing.mp4')] } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /missing\.mp4/);
  assert.equal(payload, null);
});

test('videos must be video files and images must be image files', (t) => {
  const s = setup(t);
  const wrongV = patchCard(s.hive, { resultsAppend: { label: 'check', text: 'x', videos: [s.still] } });
  assert.equal(wrongV.res.isError, true);
  assert.match(wrongV.res.content[0].text, /video/);
  const wrongI = patchCard(s.hive, { resultsAppend: { label: 'check', text: 'x', images: [s.clip] } });
  assert.equal(wrongI.res.isError, true);
  assert.match(wrongI.res.content[0].text, /image/);
});

test('the harness refuses a resultsAppend that names a video in plain text, and points at videos', (t) => {
  const s = setup(t);
  const plain = harness(s.hive, { resultsAppend: { label: 'check', text: 'Clip is at ' + s.clip + ' for review.' } });
  assert.equal(plain.ok, false);
  assert.match(plain.reason, /videos/);
  assert.match(plain.reason, /penguin-slide\.mp4/);
});

test('the harness refuses a plain image path too, and points at images', (t) => {
  const s = setup(t);
  const plain = harness(s.hive, { resultsAppend: { label: 'check', text: 'Still: ' + s.still } });
  assert.equal(plain.ok, false);
  assert.match(plain.reason, /images/);
});

test('a backticked path or an image embed in resultsAppend text is allowed', (t) => {
  const s = setup(t);
  const ok1 = harness(s.hive, { resultsAppend: { label: 'check', text: 'Clip: `' + s.clip + '`' } });
  assert.equal(ok1.ok, true, ok1.reason);
  const ok2 = harness(s.hive, { resultsAppend: { label: 'check', text: '![still](' + s.still + ')' } });
  assert.equal(ok2.ok, true, ok2.reason);
});

test('a raw task-patch cannot carry images or videos fields, which only patch_card copies', (t) => {
  const s = setup(t);
  const raw = harness(s.hive, { resultsAppend: { label: 'check', text: 'x', videos: [s.clip] } });
  assert.equal(raw.ok, false);
  assert.match(raw.reason, /patch_card/);
});

test('ask_lime keeps its own behaviour: its videos still embed as before', (t) => {
  const s = setup(t);
  const { askLime } = loadTs('src/main/campTools.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-media-ask-'));
  t.after(() => rmTree(dir));
  const res = askLime({ hiveRoot: s.hive, agentId: 'boss', cardId: CARD.id, kind: 'result', label: 'check', questionMd: '**Done.**', videos: [s.clip], outboxDir: dir, copyFn: undefined });
  assert.equal(res.ok, true, res.error);
  assert.match(res.patchPayload.body.resultsAppend.text, /`\/.*penguin-slide\.mp4`/);
});
