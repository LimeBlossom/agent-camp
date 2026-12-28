'use strict';

// Card task-20261222042653-582: a visual PASS on art that depicts a thing needs a blind naming the harness runs itself
// (the reviewer can neither lead it nor type it) and a real reference. Seeded from the Rusty Crowbar (card 2101).
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const zlib = require('node:zlib');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { hasValidVisualPass, blindNamingMatches } = loadTs('src/main/visualVerdict.ts');
const { BLIND_PROMPT } = loadTs('src/main/visualBlind.ts');

const COMMIT_AT = '2026-12-20T12:00:00Z';
const AFTER = '2026-12-20T12:30:00Z';

function git(cwd, args, date) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) }
  }).trim();
}

const thrice = (answer) => [answer, answer, answer];

/** An 8-bit grey PNG of `width` x `height`, each pixel from `luma(x, y)`. */
function pngOf(width, height, luma, { level = 9 } = {}) {
  const chunk = (type, body) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4);
    body.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, body.length + 8)), body.length + 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows[y * (width + 1) + 1 + x] = luma(x, y);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows, { level })), chunk('IEND', Buffer.alloc(0))]);
}

/** A one-level grain on every pixel: a real picture is never an exact block upscale, which Lime's readability check refuses. */
const grain = (v, x, y) => Math.min(255, v + ((x * 7 + y * 13) % 3));

/** A real PNG of 8 x 8 flat blocks picked by `seed`; `size` resizes the same picture, `level` re-encodes it. */
function png(seed, { size = 128, level = 9 } = {}) {
  const hash = require('node:crypto').createHash('sha512').update(seed).digest();
  return pngOf(size, size, (x, y) => grain(hash[Math.floor(y * 8 / size) * 8 + Math.floor(x * 8 / size)], x, y), { level });
}

/** A review sheet: a dark title bar over the top eighth, the picture as 8 x 8 flat blocks over the whole frame. Each
 *  block is an eighth of the frame wide and high, so a stretched copy samples the same blocks. */
function sheetLuma(seed) {
  const hash = require('node:crypto').createHash('sha512').update(seed).digest();
  return (u, v) => (v < 1 / 8 ? 32 : hash[Math.floor(v * 8) * 8 + Math.floor(u * 8)]);
}
const sheet = (seed, width = 512, height = 512) => {
  const luma = sheetLuma(seed);
  return pngOf(width, height, (x, y) => grain(luma(x / width, y / height), x, y));
};
/** The centre half of the same sheet at its own size: an object-only crop, which changes the framing. */
const sheetCrop = (seed) => {
  const luma = sheetLuma(seed);
  return pngOf(256, 256, (x, y) => grain(luma(0.25 + x / 512, 0.25 + y / 512), x, y));
};

function floor(t, answers) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-582-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  const commit = (name, date) => {
    fs.writeFileSync(path.join(repo, name), name);
    git(repo, ['add', name]);
    git(repo, ['commit', '-m', name], date);
    return git(repo, ['rev-parse', 'HEAD']);
  };
  commit('base', '2026-12-20T10:00:00Z');
  git(repo, ['checkout', '-b', 'wally/c582']);
  const head = commit('art', COMMIT_AT);

  const hiveDir = path.join(root, 'hive');
  const agents = {
    boss: { id: 'boss', name: 'Boss', role: 'orchestrator (boss)', isGod: true },
    snivy: { id: 'snivy', name: 'Snivy', role: 'Visual Taste Expert, Image Verification' },
    wally: { id: 'wally', name: 'Wally', role: 'Software Developer' }
  };
  for (const id of Object.keys(agents)) {
    for (const d of ['inbox', 'outbox/.sent', 'outbox/.receipts']) fs.mkdirSync(path.join(hiveDir, 'agents', id, d), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  const ledger = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [{ id: 'c582', title: 'Rusty Crowbar icon', status: 'doing', kind: 'splat', assignee: 'wally', branch: 'wally/c582',
    reviewPassed: { repo, worktree: repo, branch: 'wally/c582', target: 'master', head } }] }));
  const image = (name, bytes = name.endsWith('.png') ? png(name) : name, at = AFTER) => {
    const p = path.join(root, 'art', name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
    fs.utimesSync(p, new Date(at), new Date(at));
    return p;
  };
  const hive = new HiveManager(() => root);
  const calls = [];
  hive.blindRun = async (argv, cwd) => {
    calls.push({ argv, cwd, files: fs.readdirSync(cwd) });
    const next = answers.shift();
    if (typeof next === 'function') return next();
    return next === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', result: next }) };
  };
  const card = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks[0];
  const still = image('crowbar-review-sheet.png');
  const small = image('crowbar-icon-1080p.png');
  const photo = image('real-crowbar.jpg', 'photo', '2026-12-01T00:00:00Z');
  let n = 0;
  const send = async (body) => {
    const receiptId = 'r' + (++n);
    await hive.applyVisualVerdictMessage('snivy', { id: 'c582', verdict: 'PASS', head, imagePath: still, question: 'icon at 1080p', ...body }, receiptId);
    return JSON.parse(fs.readFileSync(path.join(hiveDir, 'agents', 'snivy', 'outbox', '.receipts', receiptId + '.json'), 'utf8'));
  };
  const object = (extra = {}) => ({ depicts: 'crowbar|pry bar', blindImagePath: small, referenceImagePath: photo, comparison: 'One bent bar with a flat claw, like the photo.', ...extra });
  return { hive, ledger, repo, head, commit, card, calls, send, object, image, still, small, photo };
}

const hold = (f, head = f.head) => hasValidVisualPass(f.card(), head);

/** A verdict queued in Snivy's outbox as the tool leaves it, and where the router moves it. */
function queueVerdict(f) {
  const outbox = path.join(path.dirname(f.ledger), 'agents', 'snivy', 'outbox');
  const file = '1-visual-verdict.json';
  fs.writeFileSync(path.join(outbox, file), JSON.stringify({ to: 'boss', act: 'visual-verdict', subject: 'visual-verdict', receiptId: 'q1',
    body: { id: 'c582', verdict: 'PASS', head: f.head, imagePath: f.still, question: 'icon at 1080p', ...f.object() } }));
  return { claimed: path.join(outbox, '.claimed', file), sent: path.join(outbox, '.sent', file) };
}

/** Each naming the router starts, so a test can wait for its verdict to be recorded. */
function namings(hive) {
  const started = [];
  const apply = hive.applyVisualVerdictMessage;
  hive.applyVisualVerdictMessage = function (...args) {
    const running = apply.apply(this, args);
    started.push(running);
    return running;
  };
  return started;
}

test('a queued verdict stays claimed while the naming runs, and a Camp that dies then records it at the next start', async (t) => {
  const f = floor(t, []);
  f.hive.blindRun = () => new Promise(() => {});
  const q = queueVerdict(f);
  f.hive.routeOnce();
  f.hive.routeOnce();
  assert.equal(fs.existsSync(q.claimed), true, 'archived before the verdict was saved');
  assert.equal(fs.existsSync(q.sent), false);
  assert.equal(f.card().visualVerdict, undefined);

  const next = new HiveManager(() => path.dirname(path.dirname(f.ledger)));
  next.blindRun = async () => ({ code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'a crowbar' }) });
  const started = namings(next);
  next.routeOnce();
  assert.equal(started.length, 1);
  await started[0];
  await next.flushWrites();

  assert.equal(f.card().visualVerdict.verdict, 'PASS');
  assert.equal(fs.existsSync(q.claimed), false);
  assert.equal(fs.existsSync(q.sent), true);
});

test('a PASS that does not say what the art depicts is refused', async (t) => {
  const f = floor(t, []);
  const r = await f.send({});
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /depicts/);
  assert.equal(f.card().visualVerdict, undefined);
});

test('a PASS on an object without a blind image, reference or comparison is refused before any session starts', async (t) => {
  const f = floor(t, ['A crowbar']);
  for (const missing of ['blindImagePath', 'referenceImagePath', 'comparison']) {
    const r = await f.send(f.object({ [missing]: undefined }));
    assert.equal(r.outcome, 'refused', missing);
    assert.match(r.reason, new RegExp(missing));
  }
  const same = await f.send(f.object({ referenceImagePath: f.still }));
  assert.equal(same.outcome, 'refused');
  assert.match(same.reason, /reference/);
  assert.equal(f.calls.length, 0);
});

test('the judged still sent as the blind image is refused by its bytes and no session runs', async (t) => {
  const f = floor(t, thrice('A rusty crowbar.'));
  for (const blindImagePath of [f.still, f.image('copy-of-the-sheet.png', png('crowbar-review-sheet.png'))]) {
    const r = await f.send(f.object({ blindImagePath }));
    assert.equal(r.outcome, 'refused', blindImagePath);
    assert.match(r.reason, /blind image must be a different image from the judged one/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.card().visualVerdict, undefined);
});

test('a resized or re-saved copy of the judged still is refused as the blind image and no session runs', async (t) => {
  const f = floor(t, thrice('A rusty crowbar.'));
  const sheet = 'crowbar-review-sheet.png';
  for (const blindImagePath of [
    f.image('half-size.png', png(sheet, { size: 64 })),
    f.image('double-size.png', png(sheet, { size: 256 })),
    f.image('re-saved.png', png(sheet, { level: 1 }))
  ]) {
    const r = await f.send(f.object({ blindImagePath }));
    assert.equal(r.outcome, 'refused', blindImagePath);
    assert.match(r.reason, /not a resized, stretched or re-saved copy/);
  }
  const unreadable = await f.send(f.object({ blindImagePath: f.image('icon.jpg', 'not a png') }));
  assert.match(unreadable.reason, /must both be 8-bit PNG/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.card().visualVerdict, undefined);
});

test('a stretched copy of the judged sheet is refused as the blind image and no session runs', async (t) => {
  const f = floor(t, thrice('A rusty crowbar.'));
  const judged = f.image('review-sheet-512.png', sheet('crowbar-review-sheet.png'));
  const stretched = f.image('stretched-512x384.png', sheet('crowbar-review-sheet.png', 512, 384));
  const r = await f.send(f.object({ imagePath: judged, blindImagePath: stretched }));
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /not a resized, stretched or re-saved copy/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.card().visualVerdict, undefined);
});

test('an object-only crop of the judged sheet is a different picture: the blind sessions run and the PASS is recorded', async (t) => {
  const f = floor(t, thrice('A rusty crowbar.'));
  const judged = f.image('review-sheet-512.png', sheet('crowbar-review-sheet.png'));
  const crop = f.image('crowbar-crop.png', sheetCrop('crowbar-review-sheet.png'));
  const r = await f.send(f.object({ imagePath: judged, blindImagePath: crop }));
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  assert.equal(f.calls.length, 3);
  assert.equal(f.card().visualVerdict.verdict, 'PASS');
});

test('a blind answer counts as a naming only when its first line has no negation and no question', () => {
  for (const answer of ['A crowbar? No, a cane.', 'Not a crowbar.', 'A crowbar, not a cane.', "It isn't a crowbar.", 'No crowbar here.']) {
    assert.equal(blindNamingMatches('crowbar|pry bar', answer), false, answer);
  }
  assert.equal(blindNamingMatches('crowbar|pry bar', 'A rusty crowbar.'), true);
  assert.equal(blindNamingMatches('crowbar|pry bar', 'Crowbars.'), true);
});

test('the blind prompt asks only for the name, in a few words, and names no candidate', () => {
  const prompt = BLIND_PROMPT('image.png');
  assert.match(prompt, /only the name/i);
  assert.doesNotMatch(prompt, /crow|pry|cane|bar/i);
});

test('a blind answer that negates the name is a FAIL', async (t) => {
  const f = floor(t, ['Not a crowbar.', "It isn't a pry bar.", 'A crowbar, not a cane.']);
  await f.send(f.object());
  assert.equal(f.card().visualVerdict.verdict, 'FAIL');
  assert.equal(hold(f).ok, false);
});

test('a matching blind naming is stored verbatim; the session saw only a neutrally named image', async (t) => {
  const f = floor(t, thrice('A rusty crowbar.'));
  const r = await f.send(f.object());
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  const v = f.card().visualVerdict;
  assert.equal(v.verdict, 'PASS');
  assert.deepEqual(v.blind.answers, thrice('A rusty crowbar.'));
  assert.equal(v.blind.head, f.head);
  assert.equal(v.reference.imagePath, f.photo);
  assert.equal(hold(f).ok, true, JSON.stringify(hold(f)));

  assert.equal(f.calls.length, 3);
  assert.equal(new Set(f.calls.map((c) => c.cwd)).size, 3, 'each viewer has its own folder');
  for (const call of f.calls) {
    assert.deepEqual(call.files, ['image.png']);
    const said = call.argv.args.join(' ') + ' ' + call.cwd;
    assert.doesNotMatch(said, /crow|pry|c582|review-sheet|icon-1080p/i);
    assert.ok(call.argv.args.includes('--safe-mode'));
    assert.equal(fs.existsSync(call.cwd), false, 'the viewing folder is removed');
  }
});

const CANE = 'A walking cane with two grey blocks.';

test('one matching viewer of three is a FAIL that stores every answer word for word', async (t) => {
  const answers = ['Candy cane', 'A rusty crowbar.', 'Candy cane'];
  const f = floor(t, [...answers]);
  const r = await f.send(f.object());
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /Candy cane/);
  const v = f.card().visualVerdict;
  assert.equal(v.verdict, 'FAIL');
  assert.deepEqual(v.blind.answers, answers);
  assert.equal(hold(f).ok, false);
  assert.equal(hasValidVisualPass({ visualVerdict: { ...v, verdict: 'PASS' } }, f.head).ok, false, 'the hold counts the answers itself');
});

test('two matching viewers of three is a PASS', async (t) => {
  const f = floor(t, ['A crowbar', 'Candy cane', 'Two crowbars']);
  const r = await f.send(f.object());
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  assert.equal(hold(f).ok, true, JSON.stringify(hold(f)));
});

test('the same image is never asked again: not on a resend, nor after the verdict is voided', async (t) => {
  const f = floor(t, thrice(CANE));
  await f.send(f.object());
  const again = await f.send(f.object());
  assert.equal(again.outcome, 'refused');
  assert.match(again.reason, /walking cane/);
  f.hive.voidVisualVerdict('c582', 'boss-rework');
  assert.equal(f.card().visualVerdict, undefined);
  assert.equal((await f.send(f.object())).outcome, 'refused');
  assert.equal(f.card().visualVerdict.verdict, 'FAIL');
  assert.equal(f.calls.length, 3);
});

test('a changed depicts re-reads the stored answers and the verdict says what was asked before', async (t) => {
  const f = floor(t, thrice(CANE));
  await f.send(f.object());
  const r = await f.send(f.object({ depicts: 'cane' }));
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  assert.deepEqual(f.card().visualVerdict.earlierDepicts, ['crowbar|pry bar']);
  assert.equal(f.calls.length, 3);
  await f.send({ depicts: 'none: a swirl' });
  assert.deepEqual(f.card().visualVerdict.earlierDepicts, ['crowbar|pry bar', 'cane'], 'calling it an effect shows too');
});

test('two requests for one image at once share one set of viewers', async (t) => {
  const f = floor(t, thrice('A crowbar'));
  const both = await Promise.all([f.send(f.object()), f.send(f.object())]);
  assert.deepEqual(both.map((r) => r.outcome), ['applied', 'applied']);
  assert.equal(f.calls.length, 3);
});

test('the viewer count and the matches needed come from config', async (t) => {
  const f = floor(t, ['A crowbar', 'Candy cane', 'Candy cane', 'Candy cane', 'A crowbar']);
  f.hive.blindVotesConfig = () => ({ count: 5, need: 2 });
  const r = await f.send(f.object());
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  assert.equal(f.calls.length, 5);
  assert.equal(hold(f).ok, true);
});

test('a re-gate on changed art runs fresh viewers, and a PASS whose naming is for another head does not hold', async (t) => {
  const f = floor(t, [...thrice('A crowbar'), ...thrice('A pry bar')]);
  await f.send(f.object());
  const first = f.card().visualVerdict;
  const head2 = f.commit('art2', '2026-12-20T14:00:00Z');
  const stale = await f.send(f.object({ head: head2 }));
  assert.equal(stale.outcome, 'refused', 'images older than the new head');
  const later = new Date('2026-12-20T15:00:00Z');
  fs.writeFileSync(f.small, png('redrawn icon'));
  for (const p of [f.still, f.small]) fs.utimesSync(p, later, later);
  assert.equal((await f.send(f.object({ head: head2 }))).outcome, 'applied');
  assert.equal(f.calls.length, 6);

  const carried = { visualVerdict: { ...f.card().visualVerdict, blind: first.blind } };
  assert.equal(hasValidVisualPass(carried, head2).ok, false);
  for (const drop of ['blind', 'reference', 'depicts']) {
    assert.equal(hasValidVisualPass({ visualVerdict: { ...f.card().visualVerdict, [drop]: undefined } }, head2).ok, false, drop);
  }
});

test('a FAIL on an object says what it was compared with, without pixel measurements', async (t) => {
  const f = floor(t, []);
  const bare = await f.send(f.object({ verdict: 'FAIL', referenceImagePath: undefined }));
  assert.equal(bare.outcome, 'refused');
  const px = await f.send(f.object({ verdict: 'FAIL', comparison: 'Square the chisel to a straight 6 px edge.' }));
  assert.equal(px.outcome, 'refused');
  assert.match(px.reason, /measurement/);
  const ok = await f.send(f.object({ verdict: 'FAIL', blindImagePath: undefined, comparison: 'Reads as a cane: the photo is one bent bar.' }));
  assert.equal(ok.outcome, 'applied', JSON.stringify(ok));
  assert.equal(f.card().visualVerdict.comparison, 'Reads as a cane: the photo is one bent bar.');
  assert.equal(f.calls.length, 0);
});

test('effects and layout art that depicts no object passes without a session', async (t) => {
  const f = floor(t, []);
  const r = await f.send({ depicts: 'none: screen layout' });
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  assert.equal(hold(f).ok, true);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.send({ depicts: 'none' })).outcome, 'refused', 'none needs what it shows');
});

test('one viewer with no answer records no PASS and says so; a head that moves under them records none', async (t) => {
  let move;
  const said = () => ({ code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'A crowbar' }) });
  const f = floor(t, ['A crowbar', undefined, 'A crowbar', () => { move(); return said(); }, 'A crowbar', 'A crowbar']);
  const down = await f.send(f.object());
  assert.equal(down.outcome, 'refused');
  assert.match(down.reason, /blind naming could not run: 1 of 3/);
  assert.equal(f.card().visualVerdict, undefined);
  move = () => f.commit('art2', '2026-12-20T14:00:00Z');
  const moved = await f.send(f.object());
  assert.equal(moved.outcome, 'refused');
  assert.match(moved.reason, /head/);
  assert.equal(f.card().visualVerdict, undefined);
});
