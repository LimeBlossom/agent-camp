'use strict';

/**
 * Video gate on closing a game card (card 1872, after 364fbc651). Lime's rule: a required value is a typed field,
 * never a pattern in free text. A close of a game-project code card that changes visible gameplay needs the typed
 * `videoEvidence` (an existing .mp4/.webm file) or a video-kind attachment; `noVideoReason` is the typed exemption.
 * Which cards need it comes from typed card data: the `bugFix` flag set at create, or a snip origin. Never from words.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-05T09:00:00.000Z';
const SNIP_ID = 'snip-20261202-173551';
const MP4 = '/tmp/hive/videos/strike-after.mp4';
const exists = (...paths) => (p) => paths.includes(p);

// Card 930: a fix card also needs a verified symptom check; these cards carry one so the video gate is tested alone.
const HEAD = '41b6f8d0000000000000000000000000000000aa';
const SYMPTOM = { symptomCheck: { command: 'mgba-timer2 strike.lua', parentSha: '48ba9c5', branchSha: '41b6f8d', parentOutput: 'struck caster', branchOutput: 'struck FuzzClaw', branchExit: 0, symptom: 'caster', fixed: 'FuzzClaw' },
  symptomCheckVerified: { head: HEAD, at: NOW }, reviewPassed: { head: HEAD } };

function card(over = {}) {
  return { ...SYMPTOM,
    id: SNIP_ID, title: 'WWR Lightning Strike: target the FuzzClaw', description: 'Strike hits the caster.',
    assignee: 'charmander-mv1d931e', project: 'WWR', status: 'blocked', kind: 'code', dependsOn: [], priority: 'high',
    attachments: [{ kind: 'snip', path: '/snips/snip.png' }], ...over
  };
}

function close(c, body, extra = {}) {
  return planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [c], now: NOW, fileExists: exists(MP4),
    body: { id: c.id, status: 'done', ...body }, ...extra });
}

const REFUSED = /video evidence/;

test('a snip card closed with no typed evidence is refused, naming the typed fields', () => {
  const plan = close(card(), { result: 'struck=FuzzClaw in the log' });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, REFUSED);
  assert.match(plan.reason, /videoEvidence/);
  assert.match(plan.reason, /noVideoReason/);
  assert.match(plan.reason, /merge: false/);
  assert.match(plan.reason, /videoEvidence: the path of an existing \.mp4 or \.webm/);
  assert.match(plan.reason, /noVideoReason: the reason/);
  assert.match(plan.reason, /snip/);
  assert.match(plan.reason, /bugFix: true/);
});

test('videoEvidence naming an existing video file closes; a missing file or a non-video name is refused', () => {
  assert.equal(close(card(), { videoEvidence: MP4 }).ok, true);
  assert.equal(close(card(), { videoEvidence: '/tmp/hive/videos/gone.mp4' }).ok, false, 'the file must exist');
  assert.equal(close(card(), { videoEvidence: '/tmp/hive/notes.txt' }, { fileExists: () => true }).ok, false, 'the name must be .mp4 or .webm');
  assert.equal(close(card(), { videoEvidence: 42 }).ok, false, 'a path is text');
});

test('free text no longer counts: a .mp4 in result or notes, "no .mp4 captured", a "No video:" line', () => {
  assert.equal(close(card(), { result: `Video: \`${MP4}\`` }).ok, false);
  assert.equal(close(card(), { notesAppend: 'no .mp4 captured' }).ok, false);
  assert.equal(close(card(), { result: 'No video: headless only' }).ok, false);
  assert.equal(close(card({ result: `see ${MP4}` }), { result: 'done' }).ok, false, 'a result already on the card does not count');
});

test('noVideoReason is the typed exemption and must be text', () => {
  assert.equal(close(card(), { noVideoReason: 'headless-only scoring logic' }).ok, true);
  assert.equal(close(card(), { noVideoReason: '  ' }).ok, false);
});

test('only a video-kind attachment counts; a video-like name on another kind does not', () => {
  assert.equal(close(card({ attachments: [{ kind: 'video', path: '/v/a.bin' }] }), {}).ok, true);
  assert.equal(close(card({ attachments: [{ kind: 'snip', path: '/snips/a.png' }, { kind: 'image', path: '/x/clip.mp4' }] }), {}).ok, false);
});

test('which cards are gated comes from typed data: the bugFix flag, not words in the title or description', () => {
  const feature = card({ id: 'feat-1', attachments: undefined, title: 'Add a fixed 5s duration to Lightning', description: 'bugfix hotfix fixing fix bug words only' });
  assert.equal(close(feature, {}).ok, true, 'words alone do not gate a feature card');
  const flagged = card({ id: 'fix-1', attachments: undefined, title: 'Add duration', bugFix: true });
  assert.equal(close(flagged, {}).ok, false, 'the typed flag gates it');
  assert.equal(close(flagged, { videoEvidence: MP4 }).ok, true);
});

test('a snip follow-up gates; a follow-up of a non-snip card does not', () => {
  assert.equal(close(card({ id: 'f-1', attachments: undefined, followUpOf: SNIP_ID }), {}).ok, false);
  assert.equal(close(card({ id: 'f-2', attachments: undefined, followUpOf: 'task-123-1' }), {}).ok, true);
});

test('the patch\'s own project and kind decide the gate', () => {
  const pokeCamp = card({ id: 'p-1', project: 'PokeCamp', attachments: undefined, bugFix: true, tokens: { net: 'same', adds: 'x', removes: 'x', payer: 'x', reason: 'x' } });
  assert.equal(close(pokeCamp, {}).ok, true, 'a PokeCamp card is not a game card');
  assert.equal(close(pokeCamp, { project: 'WWR' }).ok, false, 'moved into a game project in the same patch');
  assert.equal(close(card({ bugFix: true }), { kind: 'writing' }).ok, true, 'a kind override out of code');
});

test('merge false, the harness sender and a card already done are not gated', () => {
  assert.equal(close(card(), { merge: false }).ok, true);
  assert.equal(close(card(), {}, { sender: 'harness' }).ok, true);
  assert.equal(close(card({ status: 'done' }), { notesAppend: 'late note' }).ok, true, 're-patching a done card');
});

test('create-as-done is gated the same way', () => {
  const create = (body, extra = {}) => planTaskMessage({ act: 'task-create', sender: 'god-1', isBoss: true, tasks: [], now: NOW, fileExists: exists(MP4),
    body: { title: 'WWR fix strike', project: 'WWR', kind: 'code', status: 'done', bugFix: true, ...body }, ...extra });
  assert.equal(create({}).ok, false);
  assert.match(create({}).reason, REFUSED);
  assert.match(create({}).reason, /symptomCheck/, 'one refusal names both fix-card gates (card 930)');
  for (const body of [{ videoEvidence: MP4 }, { noVideoReason: 'headless' }]) {
    const plan = create(body);
    assert.equal(plan.ok, false, 'a fix card created as done has no verified symptom check (card 930)');
    assert.doesNotMatch(plan.reason, REFUSED, 'but the video gate is met');
  }
  assert.equal(create({ bugFix: undefined }).ok, true, 'no flag, no snip origin, not gated');
  assert.equal(create({ status: 'todo' }).ok, true, 'a card created open is not closing');
});

test('the Boss tools carry the typed fields: create_card takes bugFix, patch_card takes videoEvidence and noVideoReason', () => {
  const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
  const props = (name) => Object.keys(CAMP_MCP_TOOLS.find((t) => t.name === name).inputSchema.properties);
  assert.ok(props('create_card').includes('bugFix'));
  for (const f of ['videoEvidence', 'noVideoReason']) assert.ok(props('patch_card').includes(f), f);
  const desc = (name, f) => CAMP_MCP_TOOLS.find((t) => t.name === name).inputSchema.properties[f].description;
  const total = desc('create_card', 'bugFix').length + ['bugFix', 'videoEvidence', 'noVideoReason'].reduce((n, f) => n + desc('patch_card', f).length, 0);
  assert.ok(total < 150, `the new tool-description text is ${total} chars; the rules live in the refusal`);
  const { BOSS_PATCH_FIELDS } = loadTs('src/main/taskPatch.ts');
  for (const f of ['bugFix', 'videoEvidence', 'noVideoReason']) assert.ok(BOSS_PATCH_FIELDS.includes(f), f);
});

test('workers cannot set videoEvidence or noVideoReason: the Boss alone sets the video gate fields (cards 2161, 2231)', () => {
  const worker = (body) => planTaskMessage({ act: 'task-patch', sender: 'charmander-mv1d931e', isBoss: false, tasks: [card({ status: 'doing' })], now: NOW,
    fileExists: exists(MP4), body: { id: SNIP_ID, ...body } });
  for (const body of [{ noVideoReason: 'headless-only scoring logic' }, { videoEvidence: MP4 }]) {
    const plan = worker(body);
    assert.equal(plan.ok, false, JSON.stringify(body));
    assert.match(plan.reason, /not allowed/);
  }
  const boss = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [card({ status: 'doing' })], now: NOW,
    fileExists: exists(MP4), body: { id: SNIP_ID, noVideoReason: 'headless-only scoring logic' } });
  assert.equal(boss.ok, true, 'the Boss may still set it');
});

test('an invalid videoEvidence does not hide a valid noVideoReason, and the reverse, in either key order (card 2161)', () => {
  const bad = '/tmp/hive/videos/gone.mp4';
  const reason = 'headless-only scoring logic';
  assert.equal(close(card(), { videoEvidence: bad, noVideoReason: reason }).ok, true, 'bad evidence, good reason');
  assert.equal(close(card(), { noVideoReason: reason, videoEvidence: bad }).ok, true, 'good reason, bad evidence');
  assert.equal(close(card(), { videoEvidence: MP4, noVideoReason: '  ' }).ok, true, 'good evidence, blank reason');
  assert.equal(close(card(), { noVideoReason: '  ', videoEvidence: MP4 }).ok, true, 'blank reason, good evidence');
  assert.match(close(card(), { videoEvidence: bad, noVideoReason: '  ' }).reason, /videoEvidence \/tmp\/hive\/videos\/gone\.mp4 is not an existing file/);
  assert.match(close(card(), { noVideoReason: '  ', videoEvidence: bad }).reason, /videoEvidence/);
  assert.match(close(card(), { noVideoReason: '  ' }).reason, /noVideoReason must be non-empty text/);
});

test('a relative videoEvidence is refused before the filesystem is asked: the path must be absolute (card 2161)', () => {
  let asked = false;
  const fileExists = () => { asked = true; return true; };
  for (const p of ['videos/strike-after.mp4', './strike-after.mp4']) {
    const plan = close(card(), { videoEvidence: p }, { fileExists });
    assert.equal(plan.ok, false, p);
    assert.match(plan.reason, /absolute/, p);
  }
  assert.equal(asked, false, 'a relative path is never resolved against the process cwd');
  assert.equal(close(card(), { videoEvidence: MP4 }, { fileExists }).ok, true, 'an absolute path still closes');
});

test('a snip content card (bugFix false) closes with no video; a snip bug card or an unset flag still needs video (card 2218)', () => {
  const stills = { result: 'still: /tmp/hive/shots/level-8-3.png' };
  assert.equal(close(card({ bugFix: false }), stills).ok, true, 'flag already on the card');
  assert.equal(close(card(), { ...stills, bugFix: false }).ok, true, 'flag set by the closing patch');
  assert.equal(close(card({ followUpOf: SNIP_ID, id: 'task-1', attachments: [] , bugFix: false }), stills).ok, true);
  assert.equal(close(card({ bugFix: true }), stills).ok, false, 'a snip bug still needs video');
  assert.equal(close(card(), stills).ok, false, 'an unset flag keeps the snip gate');
  assert.equal(close(card({ bugFix: false }), { bugFix: true }).ok, false, 'the patch flag wins');
});
