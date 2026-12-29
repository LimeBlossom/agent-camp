'use strict';

// Card task-20261220191056-448: the harness merge ask on an art card embeds the card's review image, and is refused with none.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { approvalHoldMail, approvalReviewMedia } = loadTs('src/main/bossHoldRouting.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { isVisualAskText } = loadTs('src/shared/visualAsk.ts');

function makeRepo(t, branch = 'wally/a1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-448-repo-'));
  t.after(() => rmTree(dir));
  const g = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } }).trim();
  g(['init', '-b', 'lime/local']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'base']);
  g(['checkout', '-b', branch]);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'branch\n');
  g(['add', 'a.txt']);
  g(['commit', '-m', 'work']);
  return { repo: dir, worktree: dir, branch, target: 'lime/local', head: g(['rev-parse', 'HEAD']) };
}

function passFor(head, imagePath) {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(imagePath)).digest('hex');
  return { verdict: 'PASS', by: 'snivy', head, imagePath, imageSha256: sha, at: new Date().toISOString(), question: 'review', depicts: 'none: flame effect' };
}

async function floor(t, card, source) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-448-'));
  t.after(() => rmTree(home));
  const hiveDir = path.join(home, 'hive');
  fs.mkdirSync(path.join(hiveDir, 'research', 'a1'), { recursive: true });
  const img = path.join(hiveDir, 'research', 'a1', 'review.png');
  fs.writeFileSync(img, 'png');
  const finalCard = typeof card === 'function' ? card(img) : card;
  const ledger = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [finalCard] }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.stopRouter?.();
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [finalCard] }));
  return { hive, hiveDir, img, source, card: () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks[0] };
}
/** The Boss mails that handed an approval over. */
const mails = (f) => fs.readdirSync(path.join(f.hiveDir, 'agents', 'god', 'inbox')).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(f.hiveDir, 'agents', 'god', 'inbox', n), 'utf8'))).filter((m) => m.bossKind === 'approval-hold');
const base = (extra) => ({ id: 'a1', title: 'Splat felt', status: 'doing', assignee: 'wally', assignment: 'direct', priority: 'medium', project: 'PokeCamp', ...extra });

test('approvalReviewMedia keeps every existing image and video, markdown or bare path', () => {
  const root = '/h';
  const brief = '![a](research/a1/review.png) ![b](research/other/x.png) ![c](research/a1/gone.png) still /w/sweep_1920x1080.png and clip `/w/run.mp4`';
  const got = approvalReviewMedia({ id: 'a1', brief }, root, (p) => !p.endsWith('gone.png'));
  assert.deepEqual(got.images, [path.resolve(root, 'research/a1/review.png'), path.resolve(root, 'research/other/x.png'), '/w/sweep_1920x1080.png']);
  assert.deepEqual(got.videos, ['/w/run.mp4']);
  const body = approvalHoldMail({ id: 'a1' }, { reason: 'r', images: got.images, videos: got.videos }).body;
  assert.match(body, /- \/h\/research\/a1\/review\.png[\s\S]*- \/w\/run\.mp4/);
  assert.doesNotMatch(approvalHoldMail({ id: 'a1' }, { reason: 'r' }).body, /Media:/);
});

test('approvalReviewMedia counts a hive-relative path, backticked or bare, only when it exists under the hive root', () => {
  const root = '/w/hive';
  const onDisk = new Set(['/w/hive/research/a1/still.png', '/w/hive/research/a1/clip.mp4', '/w/hive/agents/x/look.png', '/w/outside.png']);
  const of = (brief) => {
    const got = approvalReviewMedia({ id: 'a1', brief }, root, (p) => onDisk.has(p));
    return [...got.images, ...got.videos];
  };
  for (const prefix of ['research/', 'hive/research/', './hive/research/']) {
    for (const name of ['a1/still.png', 'a1/clip.mp4']) {
      const want = [`/w/hive/research/${name}`];
      assert.deepEqual(of(`Look: ${prefix}${name}.`), want, `bare ${prefix}${name}`);
      assert.deepEqual(of(`Look: \`${prefix}${name}\``), want, `backticked ${prefix}${name}`);
    }
  }
  assert.deepEqual(of('hive/agents/x/look.png'), ['/w/hive/agents/x/look.png']);
  assert.deepEqual(of('Look: agents/x/look.png.'), ['/w/hive/agents/x/look.png'], 'any path that exists under the hive root');
  for (const ext of ['m4v', 'mov', 'gif', 'webp']) {
    onDisk.add(`/w/hive/card-attachments/a1/look.${ext}`);
    assert.deepEqual(of(`Look: card-attachments/a1/look.${ext}`), [`/w/hive/card-attachments/a1/look.${ext}`], ext);
    assert.deepEqual(of(`![l](card-attachments/a1/look.${ext})`), [`/w/hive/card-attachments/a1/look.${ext}`], `linked ${ext}`);
  }
  assert.deepEqual(of('![r](hive/research/a1/still.png) and `research/a1/still.png`'), ['/w/hive/research/a1/still.png'], 'one file, once');
  assert.deepEqual(of('research/a1/gone.png `hive/research/a1/gone.mp4`'), [], 'missing file');
  assert.deepEqual(of('Assets/icon.png `Assets/icon.png` Assets/research/a1/still.png'), [], 'repo path');
  assert.deepEqual(of('research/../../outside.png `hive/../outside.png`'), [], 'path out of the hive');
});

test('a held merge hand-off on a splat card names the review image from its brief', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, (img) => base({ kind: 'splat', brief: 'Done. ![review](research/a1/review.png)', visualVerdict: passFor(source.head, img) }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  assert.ok(!f.card().humanQA?.length, 'no Lime ask');
  assert.equal(mails(f).length, 1);
  assert.ok(mails(f)[0].body.includes('- ' + path.join(f.hiveDir, 'agents/harness/shots/review.png')), mails(f)[0].body);
});

test('a splat card with no image or verdict is refused: no ask, the worker is told to capture one', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ kind: 'splat', brief: 'no image here' }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  const c = f.card();
  assert.ok(!c.humanQA?.length, 'no ask issued');
  assert.match(JSON.stringify(c), /visual PASS|no review image/);
});

test('a code card hand-off carries no image and writes Lime no ask', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ title: 'Plain logic', brief: 'plain' }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!f.card().humanQA?.length, 'no Lime ask');
  assert.equal(mails(f).length, 1);
  assert.doesNotMatch(mails(f)[0].body, /Media:/);
});

test('the link the worker instruction spells out is accepted', async (t) => {
  const f = await floor(t, base({ kind: 'splat', brief: 'x' }));
  const { noReviewImageInstruction } = loadTs('src/main/bossHoldRouting.ts');
  const link = noReviewImageInstruction('a1').match(/!\[review\]\(([^)]*)\)/)[1].replace('<file>', 'review');
  const got = approvalReviewMedia({ id: 'a1', brief: `![review](${link})` }, f.hiveDir, (p) => p.endsWith('review.png')).images;
  assert.deepEqual(got, [path.join(f.hiveDir, 'research/a1/review.png')]);
});

test('an ownerless art card refused twice carries the instruction once', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ kind: 'splat', brief: 'no image here', assignee: undefined, bossTriage: 'held' }), source);
  for (let i = 0; i < 2; i++) assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  const hits = JSON.stringify(f.card()).match(/no valid Snivy visual PASS/g) || [];
  assert.equal(hits.length, 1);
});

test('an owned art card refused twice moves to its owner both times', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ kind: 'splat', brief: 'no image here' }), source);
  let moves = 0;
  const orig = f.hive.cardMove;
  f.hive.cardMove = function (...a) { moves++; return orig.apply(this, a); };
  for (let i = 0; i < 2; i++) assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'art needs approval', source }), true);
  assert.equal(moves, 2);
});

test('a bare absolute image path in the brief on a visual card is embedded (1952 shape)', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ kind: 'image-making', brief: 'Still: ' + path.join(os.tmpdir(), 'x-nonexistent.png') }), source);
  const g = await floor(t, (real) => base({ kind: 'image-making', brief: 'Still: ' + real, visualVerdict: passFor(source.head, real) }), source);
  assert.equal(g.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!g.card().humanQA?.length, 'no Lime ask');
  assert.match(mails(g)[0].body, /- .*shots\/review\.png/);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!f.card().humanQA?.length, 'missing file: no ask');
});

// Card 656's shape: kind code, steps code + video, a branch with no asset file, review videos named in the brief.
const STEPS_656 = [{ title: 'tests', kind: 'code' }, { title: 'fix', kind: 'code' }, { title: 'video', kind: 'video' }];
const card656 = (extra) => base({ title: 'Switch Teleport visual', kind: 'code', steps: STEPS_656, ...extra });
function clip(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-656-clips-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, name);
  // Its own bytes: two clips with the same bytes are one clip.
  fs.writeFileSync(file, `mp4 ${name}`);
  return file;
}

test('656 shape with no verdict: no ask, the worker gets the Snivy instruction', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, card656({ brief: `Looks: \`${clip(t, 'look-a.mp4')}\`, ${clip(t, 'look-b.mp4')}` }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!f.card().humanQA?.length, 'no ask issued');
  assert.match(JSON.stringify(f.card()), /no valid Snivy visual PASS/);
});

test('656 shape with a FAIL, or a PASS at another head: no ask', async (t) => {
  const source = makeRepo(t);
  const brief = `Look: ${clip(t, 'look.mp4')}`;
  const failed = await floor(t, (img) => card656({ brief, visualVerdict: { ...passFor(source.head, img), verdict: 'FAIL' } }), source);
  failed.hive.routeBossHold('a1', 'approval', { reason: 'r', source });
  assert.ok(!failed.card().humanQA?.length, 'FAIL: no ask');
  const stale = await floor(t, (img) => card656({ brief, visualVerdict: passFor('b'.repeat(40), img) }), source);
  stale.hive.routeBossHold('a1', 'approval', { reason: 'r', source });
  assert.ok(!stale.card().humanQA?.length, 'PASS at another head: no ask');
});

test('656 shape with a PASS at the head: one ask with the judged still and the videos', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, (img) => card656({ brief: `Look: ${clip(t, 'look.mp4')}`, visualVerdict: passFor(source.head, img) }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.equal(mails(f).length, 1, JSON.stringify(f.card()));
  assert.match(mails(f)[0].body, /- .*harness\/shots\/review\.png/);
  assert.match(mails(f)[0].body, /- .*harness\/shots\/look\.mp4/);
});

test('a PASS judged on a video embeds that video once', async (t) => {
  const source = makeRepo(t);
  const video = clip(t, 'look.mp4');
  const f = await floor(t, card656({ brief: `Look: ${video}`, visualVerdict: passFor(source.head, video) }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.equal(mails(f).length, 1, JSON.stringify(f.card()));
  assert.equal(mails(f)[0].body.split('Media:')[1].match(/look\.mp4/g).length, 1);
});

test('each signal alone makes the ask visual: a video step, or existing media in the brief or result', async (t) => {
  const source = makeRepo(t);
  const file = clip(t, 'look.mp4');
  const shapes = {
    'video step': card656({ brief: 'no media named' }),
    'video in the brief': base({ kind: 'code', brief: `Look: ${file}` }),
    'video in the result': base({ kind: 'code', brief: 'x', result: `Look: ${file}` }),
    'hive image in the brief': base({ kind: 'code', brief: '![review](research/a1/review.png)' })
  };
  for (const [name, card] of Object.entries(shapes)) {
    const f = await floor(t, card, source);
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true, name);
    assert.ok(!f.card().humanQA?.length, `${name}: no ask`);
    assert.match(JSON.stringify(f.card()), /no valid Snivy visual PASS/, name);
  }
});

test('a hive-relative path alone makes the ask visual: refused with no PASS, sent with the file on a PASS', async (t) => {
  const source = makeRepo(t);
  const brief = 'Before and after: `research/a1/review.png`';
  const bare = await floor(t, base({ kind: 'code', brief }), source);
  assert.match(bossAsks(bare, source).error ?? '', /no valid Snivy visual PASS/);
  assert.equal(bare.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.equal(mails(bare).length, 0);
  assert.match(JSON.stringify(bare.card()), /no valid Snivy visual PASS/);
  const passed = await floor(t, (img) => base({ kind: 'code', brief, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(passed, source);
  assert.equal(res.ok, true, res.error);
  assert.match(askText(passed), /god\/shots\/review\.png/);
  assert.doesNotMatch(askText(passed), /Nothing to look at/);
  const repoName = await floor(t, base({ kind: 'code', brief: 'Uses Assets/UI/icon.png' }), source);
  assert.equal(bossAsks(repoName, source).ok, true, 'a repo asset name owes no look');
});

/** The Boss's merge ask on the card, as ask_lime on_approve makes it. */
const bossAsks = (f, source, extra = {}) => askLime({
  hiveRoot: f.hiveDir, agentId: 'god', cardId: 'a1', kind: 'decision', questionMd: '**Fix crash: merge?**',
  onApprove: { type: 'merge', repo: source.repo, worktree: source.worktree, branch: source.branch, target: source.target, head: source.head },
  resolveHeadFn: () => source.head,
  ...extra
});

test('a bugFix card naming a video, with no verdict: the harness hands nothing over and ask_lime refuses', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ title: 'Fix crash', kind: 'code', bugFix: true, brief: `Look: ${clip(t, 'fix.mp4')}` }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.equal(mails(f).length, 0);
  assert.match(JSON.stringify(f.card()), /no valid Snivy visual PASS/);
  const res = bossAsks(f, source);
  assert.equal(res.ok, false);
  assert.match(res.error, /no valid Snivy visual PASS/);
});

test('ask_lime refuses a video-step card with no verdict, and lets it through with a PASS at the head', async (t) => {
  const source = makeRepo(t);
  const bare = await floor(t, card656({ brief: 'no media named' }), source);
  assert.match(bossAsks(bare, source).error, /no valid Snivy visual PASS/);
  const passed = await floor(t, (img) => card656({ bugFix: true, brief: `Look: ${clip(t, 'fix.mp4')}`, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(passed, source);
  assert.equal(res.ok, true, res.error);
});

test('a bugFix card with no media asks freely, and the ask says there is nothing to look at', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ title: 'Fix crash', kind: 'code', bugFix: true, brief: 'Log only. /nonexistent/md-656/gone.mp4' }), source);
  const res = bossAsks(f, source);
  assert.equal(res.ok, true, res.error);
  const [out] = fs.readdirSync(path.join(f.hiveDir, 'agents', 'god', 'outbox')).filter((n) => n.endsWith('.json'));
  assert.match(fs.readFileSync(path.join(f.hiveDir, 'agents', 'god', 'outbox', out), 'utf8'), /Nothing to look at: no sign of a visible change/);
});

test('a bugFix code card with no image is sent back, not asked', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, base({ title: 'Fix crash', bugFix: true, brief: 'fixed' }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.ok(!f.card().humanQA?.length);
  assert.match(JSON.stringify(f.card()), /no review image/);
});

function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0);
  return Buffer.concat([len, t, data, crc]);
}
/** RGB 8-bit PNG; pixel(x, y) -> [r, g, b]. */
function png(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1) + 1 + x * 3;
    const [r, g, b] = pixel(x, y);
    raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const noise = (x, y) => [(x * 37 + y * 11) % 256, (x * 5 + y * 91) % 256, (x * y) % 256];

const upscale5 = () => png(1200, 800, (x, y) => noise(Math.floor(x / 5), Math.floor(y / 5)));
for (const [name, extra] of [['a branchless document', {}], ['a merge:false code', { merge: false, branch: 'wally/a1' }]]) {
  test(`${name} hold that owes no picture reaches the Boss despite an unreadable named one`, async (t) => {
    const f = await floor(t, (img) => base({ approvalRequired: true, brief: `Notes ![shot](${img})`, ...extra }));
    fs.writeFileSync(f.img, upscale5());
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r' }), true);
    assert.equal(mails(f).length, 1, JSON.stringify(f.card()));
    assert.doesNotMatch(JSON.stringify(f.card()), /no review image/);
  });
}

const askText = (f) => {
  const dir = path.join(f.hiveDir, 'agents', 'god', 'outbox');
  const [out] = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  return JSON.parse(fs.readFileSync(path.join(dir, out), 'utf8')).body.humanQAAppend.q;
};

test('ask_lime on a 656 shape with a PASS on a still carries the still and every clip the card names', async (t) => {
  const source = makeRepo(t);
  const brief = `Looks: \`${clip(t, 'look-a.mp4')}\`, ${clip(t, 'look-b.mp4')}`;
  const f = await floor(t, (img) => card656({ brief, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(f, source);
  assert.equal(res.ok, true, res.error);
  const q = askText(f);
  assert.match(q, /!\[review\]\(.*god\/shots\/review\.png\)/);
  assert.match(q, /god\/shots\/look-a\.mp4/);
  assert.match(q, /god\/shots\/look-b\.mp4/);
});

test('ask_lime with a PASS judged on a video carries it as a video, once', async (t) => {
  const source = makeRepo(t);
  const video = clip(t, 'look.mp4');
  const f = await floor(t, card656({ brief: `Look: ${video}`, visualVerdict: passFor(source.head, video) }), source);
  const res = bossAsks(f, source);
  assert.equal(res.ok, true, res.error);
  const q = askText(f);
  assert.equal(q.match(/look\.mp4/g).length, 1, q);
  assert.doesNotMatch(q, /Nothing to look at/);
});

for (const [name, extra] of [['merge:false', { merge: false, branch: 'wally/a1' }], ['no branch', {}]]) {
  test(`a hold with a video step, no media and no merge to judge (${name}) reaches the Boss`, async (t) => {
    const f = await floor(t, card656({ approvalRequired: true, brief: 'no media named', ...extra }));
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r' }), true);
    assert.equal(mails(f).length, 1, JSON.stringify(f.card()));
    assert.doesNotMatch(JSON.stringify(f.card()), /no review image/);
  });
}

test('ask_lime with the judged video also passed in videos carries it once', async (t) => {
  const source = makeRepo(t);
  const video = clip(t, 'look.mp4');
  const f = await floor(t, card656({ brief: `Look: ${video}`, visualVerdict: passFor(source.head, video) }), source);
  const res = bossAsks(f, source, { videos: [video] });
  assert.equal(res.ok, true, res.error);
  assert.equal(askText(f).match(/look\.mp4/g).length, 1);
});

/** A second readable review image, with bytes unlike the judged still. */
function otherLook(t) {
  const file = clip(t, 'look-b.png');
  fs.writeFileSync(file, png(1600, 1200, noise));
  return file;
}

test('ask_lime with a PASS on a still carries the other review images the card names', async (t) => {
  const source = makeRepo(t);
  const other = otherLook(t);
  const f = await floor(t, (img) => card656({ brief: `Looks: ${img} ${other}`, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(f, source);
  assert.equal(res.ok, true, res.error);
  const q = askText(f);
  assert.equal(q.match(/!\[review\]/g).length, 1, q);
  assert.equal(q.match(/!\[look-b\]\(.*god\/shots\/look-b\.png\)/g).length, 1, q);
});

test('ask_lime does not attach a card image again when the ask carries a copy of it', async (t) => {
  const source = makeRepo(t);
  const other = otherLook(t);
  const copy = clip(t, 'look-b.png');
  fs.copyFileSync(other, copy);
  const f = await floor(t, (img) => card656({ brief: `Looks: ${img} ${other}`, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(f, source, { images: [copy] });
  assert.equal(res.ok, true, res.error);
  assert.equal(askText(f).match(/!\[look-b\]/g).length, 1);
});

test('ask_lime leaves out an unreadable image only the card names, and says so', async (t) => {
  const source = makeRepo(t);
  const other = otherLook(t);
  const bad = clip(t, 'upscaled.png');
  fs.writeFileSync(bad, upscale5());
  const f = await floor(t, (img) => card656({ brief: `Looks: ${img} ${bad} ${other}`, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(f, source);
  assert.equal(res.ok, true, res.error);
  const q = askText(f);
  assert.match(q, /!\[review\]/);
  assert.match(q, /!\[look-b\]/);
  assert.doesNotMatch(q, /upscaled/);
  assert.match(res.warning, /left out.*card names.*upscaled\.png is 1200x800/s);
});

test('ask_lime still refuses an unreadable image the Boss passed or Snivy judged', async (t) => {
  const source = makeRepo(t);
  const bad = clip(t, 'upscaled.png');
  fs.writeFileSync(bad, upscale5());
  const passed = await floor(t, (img) => card656({ brief: `Looks: ${img} ${bad}`, visualVerdict: passFor(source.head, img) }), source);
  assert.match(bossAsks(passed, source, { images: [bad] }).error ?? '', /upscaled\.png is 1200x800/);
  const judged = await floor(t, card656({ brief: `Look: ${bad}`, visualVerdict: passFor(source.head, bad) }), source);
  assert.match(bossAsks(judged, source).error ?? '', /ask_lime added .*upscaled\.png/);
});

test('ask_lime gives a card image its own label when the ask already uses its file name', async (t) => {
  const source = makeRepo(t);
  const other = path.join(path.dirname(otherLook(t)), 'review.png');
  fs.writeFileSync(other, png(1600, 1200, noise));
  const f = await floor(t, (img) => card656({ brief: `Looks: ${img} ${other}`, visualVerdict: passFor(source.head, img) }), source);
  const res = bossAsks(f, source);
  assert.equal(res.ok, true, res.error);
  assert.match(askText(f), /!\[review\]\(/);
  assert.match(askText(f), /!\[review 2\]\(/);
});

for (const [name, extra] of [['a look step', () => ({ steps: STEPS_656, brief: 'no media named' })], ['named media', (t) => ({ brief: `Look: ${clip(t, 'look.mp4')}` })]]) {
  test(`ask_lime never says there is nothing to look at on a card with ${name}`, async (t) => {
    const source = makeRepo(t);
    const f = await floor(t, base({ title: 'Fix', kind: 'code', merge: false, ...extra(t) }), source);
    const res = bossAsks(f, source);
    assert.equal(res.ok, true, res.error);
    assert.doesNotMatch(askText(f), /Nothing to look at/);
  });
}

/** A second commit on the target, so the branch the source names has nothing left to merge. */
function landed(source) {
  execFileSync('git', ['branch', '-f', source.target, source.head], { cwd: source.repo, stdio: 'ignore' });
  return source;
}

test('a code card whose branch is already on target reaches the Boss as a document hold, with no PASS', async (t) => {
  const source = landed(makeRepo(t));
  const looks = { 'a look step': { steps: STEPS_656, brief: 'no media named' }, 'named media': { brief: `Look: ${clip(t, 'look.mp4')}` } };
  for (const [name, extra] of Object.entries(looks)) {
    const f = await floor(t, base({ kind: 'code', approvalRequired: true, branch: source.branch, reviewPassed: source, ...extra }), source);
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true, name);
    assert.equal(mails(f).length, 1, `${name}: ${JSON.stringify(f.card())}`);
    assert.match(mails(f)[0].body, /there is no branch/, name);
  }
});

test('at Camp start, an open ask on a merge that already landed is not withdrawn for want of a PASS', async (t) => {
  const source = landed(makeRepo(t));
  const q = '**Fix crash: approve the merge?**\n\nThe harness held it: approval required.\n\nAnswer yes to approve.';
  const f = await floor(t, base({ kind: 'code', status: 'blocked', approvalRequired: true, brief: `Look: ${clip(t, 'look.mp4')}`, humanQA: [{ q, askedBy: 'harness', askedAt: new Date().toISOString() }], approveAction: { type: 'merge', ...source, q } }), source);
  assert.deepEqual(f.hive.recheckOpenMergeAsks(), []);
  assert.equal(mails(f).length, 1, 'the Boss gets the hold');
  assert.doesNotMatch(JSON.stringify(f.card()), /no valid Snivy visual PASS/);
});

function upscaled(t) {
  const file = clip(t, 'upscaled.png');
  fs.writeFileSync(file, upscale5());
  return file;
}

test('the hand-off leaves out an unreadable image only the card names, and the mail names it', async (t) => {
  const source = makeRepo(t);
  const [bad, good, video] = [upscaled(t), otherLook(t), clip(t, 'look.mp4')];
  const f = await floor(t, (img) => card656({ brief: `Looks: ${bad} ${img} ${good} ${video}`, visualVerdict: passFor(source.head, img) }), source);
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  assert.equal(mails(f).length, 1, JSON.stringify(f.card()));
  const { body } = mails(f)[0];
  for (const name of ['review.png', 'look-b.png', 'look.mp4']) assert.match(body, new RegExp(`- .*shots/${name}`), name);
  assert.doesNotMatch(body, /shots\/upscaled\.png/);
  assert.match(body, /Left out.*upscaled\.png is 1200x800/);
});

test('the hand-off is still refused when no readable media is left, or the judged image is unreadable', async (t) => {
  const source = makeRepo(t);
  const bad = upscaled(t);
  const shapes = {
    'nothing readable': base({ kind: 'code', bugFix: true, merge: false, brief: `Look: ${bad}` }),
    'judged unreadable': card656({ brief: `Looks: ${bad} ${otherLook(t)}`, visualVerdict: passFor(source.head, bad) })
  };
  for (const [name, card] of Object.entries(shapes)) {
    const f = await floor(t, card, source);
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true, name);
    assert.equal(mails(f).length, 0, name);
    assert.match(JSON.stringify(f.card()), /upscaled\.png is 1200x800.*Fix the image named/, name);
  }
});

// The Boss's table (12-28): ask_lime and the hand-off agree on every row.
const MERGES = ['left', 'nothing left', 'merge:false'];
const SIGNALS = { 'look step': () => ({ steps: STEPS_656 }), 'named media': (t) => ({ brief: `Look: ${clip(t, 'look.mp4')}` }), neither: () => ({}) };
const EXTRAS = { 'no extra': () => '', 'readable extra': otherLook, 'unreadable extra': upscaled };
for (const merge of MERGES) for (const signal of Object.keys(SIGNALS)) for (const extra of Object.keys(EXTRAS)) for (const verdict of ['no PASS', 'PASS']) {
  test(`ask_lime and the hand-off agree: ${merge}, ${signal}, ${extra}, ${verdict}`, async (t) => {
    const source = makeRepo(t);
    if (merge === 'nothing left') landed(source);
    const own = SIGNALS[signal](t);
    const named = EXTRAS[extra](t);
    const f = await floor(t, (img) => base({
      kind: 'code', approvalRequired: true, branch: source.branch, ...own, brief: `${own.brief ?? 'Done.'} ${named}`,
      ...(merge === 'merge:false' ? { merge: false } : {}), ...(verdict === 'PASS' ? { visualVerdict: passFor(source.head, img) } : {})
    }), source);
    // With nothing left to merge the Boss asks with no on_approve: ask_lime refuses one by name.
    const res = bossAsks(f, source, merge === 'nothing left' ? { onApprove: undefined, questionMd: '**Keep the crash fix that already landed in Camp?** Yes or No.', answers: ['Yes', 'No'] } : {});
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
    const [mail] = mails(f);
    const looks = merge === 'left' && (signal !== 'neither' || !!named);
    const attaches = looks || merge === 'merge:false';
    const sent = !looks || verdict === 'PASS';
    assert.equal(res.ok, sent, `ask_lime: ${res.error}`);
    assert.equal(!!mail, sent, `hand-off: ${JSON.stringify(f.card())}`);
    if (!sent) {
      assert.match(res.error, /no valid Snivy visual PASS/);
      assert.match(JSON.stringify(f.card()), /no valid Snivy visual PASS/);
      return;
    }
    const shows = (text) => ['review.png', 'look.mp4', 'look-b.png', 'upscaled.png'].filter((n) => text.includes(`shots/${n}`));
    const want = attaches ? [...(looks ? ['review.png'] : []), ...(signal === 'named media' ? ['look.mp4'] : []), ...(extra === 'readable extra' ? ['look-b.png'] : [])] : [];
    assert.deepEqual(shows(askText(f)), want, 'ask_lime');
    assert.deepEqual(shows(mail.body), want, 'hand-off');
    const leftOut = attaches && extra === 'unreadable extra';
    // A merge:false ask with no picture says why.
    if (merge === 'merge:false' && !want.length) {
      const why = extra === 'unreadable extra' ? /No picture: every image the card names failed the readability check/
        : signal === 'look step' ? /No picture: the card has an art or video step/ : /Nothing to look at/;
      assert.match(askText(f), why);
    } else assert.doesNotMatch(askText(f), /No picture:/);
    assert.equal(/left out.*upscaled\.png/i.test(res.warning ?? ''), leftOut, 'ask_lime warning');
    assert.equal(/left out.*upscaled\.png/i.test(mail.body), leftOut, 'hold mail');
  });
}

// File types and hive paths, through both routes.
const attachment = (f, name, bytes = 'clip') => {
  const file = path.join(f.hiveDir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
};
const NAMED = ['card-attachments/a1/look.gif', 'card-attachments/a1/look.webp', 'card-attachments/a1/look.m4v', 'agents/a1/shots/look.mp4', 'card-attachments/a1/look.mov'];
for (const merge of ['left', 'merge:false']) for (const name of NAMED) {
  test(`ask_lime and the hand-off agree on ${name}: ${merge}`, async (t) => {
    const source = makeRepo(t);
    const f = await floor(t, (img) => base({
      kind: 'code', approvalRequired: true, branch: source.branch, brief: `Look: ${name}`, visualVerdict: passFor(source.head, img),
      ...(merge === 'merge:false' ? { merge: false } : {})
    }), source);
    attachment(f, name);
    const res = bossAsks(f, source);
    assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
    const [mail] = mails(f);
    const file = path.basename(name);
    if (name.endsWith('.mov')) {
      assert.equal(res.ok, false);
      assert.match(res.error, /phone view cannot play .*look\.mov/);
      assert.equal(mail, undefined);
      assert.match(JSON.stringify(f.card()), /phone view cannot play .*look\.mov/);
      return;
    }
    assert.equal(res.ok, true, res.error);
    assert.ok(askText(f).includes(`shots/${file}`), askText(f));
    assert.ok(isVisualAskText(askText(f).split('\n').filter((line) => line.includes(`shots/${file}`)).join('\n')), 'the ask counts as showing it');
    assert.ok(mail.body.includes(`shots/${file}`), mail.body);
  });
}

test('a byte-identical copy of the judged image is listed once', async (t) => {
  const source = makeRepo(t);
  const f = await floor(t, (img) => card656({ brief: 'Looks: research/a1/review.png research/a1/copy.png', visualVerdict: passFor(source.head, img) }), source);
  attachment(f, 'research/a1/copy.png', fs.readFileSync(f.img));
  assert.equal(f.hive.routeBossHold('a1', 'approval', { reason: 'r', source }), true);
  const [mail] = mails(f);
  assert.match(mail.body, /shots\/review\.png/);
  assert.doesNotMatch(mail.body, /copy\.png/);
});
