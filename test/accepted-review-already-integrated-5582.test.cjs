'use strict';

// Card 5582: a card whose reviewer accepted worker A's branch is finished by worker B's done on a branch already on the
// target. The done closes the card; it must not open another review (task-20261211182128-lotemd looped 189 reviews).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'loop5582';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'accepted-integrated-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  // Worker A's branch landed on the target; worker B's branch sits at the same commit.
  git(repo, 'checkout', '-q', '-b', `tepig/${CARD}`);
  fs.writeFileSync(path.join(repo, 'fix.txt'), 'fix\n');
  git(repo, 'add', 'fix.txt');
  git(repo, 'commit', '-qm', 'fix: the thing');
  const tip = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'lime/local');
  git(repo, 'merge', '-q', '--ff-only', `tepig/${CARD}`);
  git(repo, 'branch', `bulbasaur/${CARD}`, tip);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
  await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'tepig', name: 'Tepig', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Accepted', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-12T10:00:00.000Z', steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }], stepsDone: [{ step: 1, summary: 'tests', at: '2026-12-12T10:30:00.000Z' }], branch: `tepig/${CARD}`,
    reviewPassed: { repo, worktree: '', branch: `tepig/${CARD}`, target: 'lime/local', head: tip }
  }]);
  const opened = [];
  hive.openReviewCard = (...args) => { opened.push(args[0]); return undefined; };
  const done = () => {
    const msg = hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${tip}.` }, 'bulbasaur');
    return hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false);
  };
  // A routed done: the way the loop re-entered, one worker outbox file per cycle.
  const route = async () => {
    const outbox = path.join(hive.root(), 'agents', 'bulbasaur', 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    const file = path.join(outbox, `done-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${tip}.` }));
    // The router waits out a file still being written; back-date it past that window.
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file, old, old);
    // The done's git reads run as children and the file waits for later passes; pass until it is consumed.
    for (let i = 0; i < 100 && fs.existsSync(file); i++) {
      hive.routeOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    await hive.campSuiteQueue;
  };
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, home, repo, tip, done, route, card, opened };
}

test('a done on an already-integrated branch closes a card holding another worker\'s accept', async (t) => {
  const f = await floor(t);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(f.card().reviewPassed, undefined);
});

test('the routed done closes the card and opens no review', async (t) => {
  const f = await floor(t);
  await f.route();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.deepEqual(f.opened, []);
});

test('an accept for content the merged head does not contain does not close the card', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, head: 'a'.repeat(40) } }]);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an accept whose head is an ancestor of the merged head closes the card', async (t) => {
  const f = await floor(t);
  const parent = git(f.repo, 'rev-parse', `${f.tip}~1`);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, head: parent } }]);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an accept for the same head on a different target does not close the card', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, target: 'other/target' } }]);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a fresh Hive read from the ledger closes the card and opens no review', async (t) => {
  const f = await floor(t);
  // Camp restart: a new manager over the same home holds nothing but the ledger.
  const hive = new HiveManager(() => f.home);
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: f.repo } });
  const opened = [];
  hive.openReviewCard = (...args) => { opened.push(args[0]); return undefined; };
  const msg = hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${f.tip}.` }, 'bulbasaur');
  hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false);
  assert.equal(hive.tasks().tasks.find((x) => x.id === CARD).status, 'done');
  assert.deepEqual(opened, []);
});

test('an alreadyMerged result without a head does not close a card holding an accept', async (t) => {
  const f = await floor(t);
  const msg = f.hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${f.tip}.` }, 'bulbasaur');
  f.hive.presetFfResult = { result: { ok: false, skipped: true, repo: f.repo, branch: `bulbasaur/${CARD}`, target: 'lime/local', reason: 'already on lime/local', cardId: CARD, alreadyMerged: true } };
  f.hive.autoFfMergeOnDone('bulbasaur', msg, undefined, false);
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an integrated branch with no accept still opens a review', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: undefined, branch: `bulbasaur/${CARD}` }]);
  await f.route();
  assert.deepEqual(f.opened, [CARD]);
});

// The backstop: the same card at the same head cannot open reviews without end (189 in one night).

const { REVIEW_LOOP_LIMIT } = loadTs('src/main/hive.ts');

test('review opens on one card at one head stop at the limit and mail the Boss once', async (t) => {
  const f = await floor(t);
  delete f.hive.openReviewCard;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch: undefined, reviewPassed: undefined }]);
  const mails = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
  assert.equal(typeof REVIEW_LOOP_LIMIT, 'number');
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 3; i++) {
    f.hive.openReviewCard(CARD, { head: f.tip });
    for (const rc of f.hive.readLedger().filter((c) => c.kind === 'review' && c.status !== 'done')) f.hive.patchTask(rc.id, { status: 'done' });
  }
  const opens = f.hive.readLedger().filter((c) => c.kind === 'review').length;
  assert.equal(opens, REVIEW_LOOP_LIMIT);
  assert.equal(mails.filter((m) => m.to !== undefined && /loop/i.test(m.subject)).length, 1, JSON.stringify(mails.map((m) => m.subject)));
});

test('the limit counts one head: a new head opens a review again', async (t) => {
  assert.equal(typeof REVIEW_LOOP_LIMIT, 'number');
  const f = await floor(t);
  delete f.hive.openReviewCard;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch: undefined, reviewPassed: undefined }]);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 1; i++) {
    f.hive.openReviewCard(CARD, { head: f.tip });
    for (const rc of f.hive.readLedger().filter((c) => c.kind === 'review' && c.status !== 'done')) f.hive.patchTask(rc.id, { status: 'done' });
  }
  const before = f.hive.readLedger().filter((c) => c.kind === 'review').length;
  f.hive.openReviewCard(CARD, { head: 'f'.repeat(40) });
  assert.equal(f.hive.readLedger().filter((c) => c.kind === 'review').length, before + 1);
});

const KINDS = {
  declined: { ok: false, declined: true, reason: 'declined: needs review' },
  failed: { ok: false, failed: true, reason: 'merge failed: pre-flight' },
  conflict: { ok: false, conflict: true, reason: 'conflict in fix.txt' },
  escalated: { ok: false, escalated: true, reason: 'escalated to the Boss' },
  closed: { ok: false, closed: true, reason: 'branch closed' },
  'infra-unknown': { ok: false, infra: true, reason: 'unknown infra error: EIO' },
};
for (const [kind, extra] of Object.entries(KINDS)) {
  test('a ' + kind + ' merge result with a held accept does not close the card', async (t) => {
    const f = await floor(t);
    const msg = f.hive.normalize({ to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Branch bulbasaur/' + CARD + ' @ ' + f.tip + '.' }, 'bulbasaur');
    f.hive.presetFfResult = { result: { skipped: false, repo: f.repo, branch: 'bulbasaur/' + CARD, target: 'lime/local', cardId: CARD, head: f.tip, ...extra } };
    f.hive.autoFfMergeOnDone('bulbasaur', msg, undefined, false);
    assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  });
}

function seedReviews(f, n, createdAt) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({ id: 'rv-old-' + i, title: 'review', kind: 'review', status: 'done', assignee: 'sprig', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt, reviewOf: { card: CARD, head: f.tip } });
  }
  f.hive.writeTasks([...f.hive.tasks().tasks.map((x) => (x.id === CARD ? { ...x, status: 'doing', branch: undefined, reviewPassed: undefined } : x)), ...rows]);
}

test('a fresh Hive over a ledger of limit review cards refuses and mails the Boss once', async (t) => {
  const f = await floor(t);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date().toISOString());
  for (let round = 0; round < 2; round++) {
    const hive = new HiveManager(() => f.home);
    hive.stopRouter?.();
    const mails = [];
    const send = hive.send.bind(hive);
    hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
    hive.openReviewCard(CARD, { head: f.tip });
    hive.openReviewCard(CARD, { head: f.tip });
    assert.equal(hive.readLedger().filter((c) => c.kind === 'review').length, REVIEW_LOOP_LIMIT);
    assert.equal(mails.filter((m) => /loop/i.test(m.subject)).length, round === 0 ? 1 : 0, JSON.stringify(mails.map((m) => m.subject)));
  }
});

test('review cards older than the window are not counted', async (t) => {
  const f = await floor(t);
  delete f.hive.openReviewCard;
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(Date.now() - 2 * 3600 * 1000).toISOString());
  const before = f.hive.readLedger().filter((c) => c.kind === 'review').length;
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(f.hive.readLedger().filter((c) => c.kind === 'review').length, before + 1);
});

// Round 2 of the design table (tables 3-5): tip guard, idempotence, limit edges, per-card dedupe.

function addCommit(repo, branch, name) {
  git(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, name), name + '\n');
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', name);
  const h = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'lime/local');
  return h;
}

test('an accept held while the card branch has newer commits does not close the card', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), branch: `bulbasaur/${CARD}`, reviewPassed: { ...f.card().reviewPassed, branch: `bulbasaur/${CARD}` } }]);
  addCommit(f.repo, `bulbasaur/${CARD}`, 'newer.txt');
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a reassigned card whose original branch has newer commits outside the merged head does not close', async (t) => {
  const f = await floor(t);
  addCommit(f.repo, `tepig/${CARD}`, 'a-newer.txt');
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a reassigned card with both tips contained in the merged head closes', async (t) => {
  const f = await floor(t);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an alreadyMerged result on a card already done writes no second close', async (t) => {
  const f = await floor(t);
  f.done();
  assert.equal(f.card().status, 'done');
  const before = JSON.stringify(f.card());
  f.done();
  assert.equal(JSON.stringify(f.card()), before);
});

test('an alreadyMerged result on an escalated-tier card closes it once', async (t) => {
  const f = await floor(t);
  const esc = { reason: 'tier', by: 'boss', at: '2026-12-12T11:00:00.000Z' };
  f.hive.writeTasks([{ ...f.card(), escalation: esc }]);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.deepEqual(f.card().escalation, esc);
  const before = JSON.stringify(f.card());
  f.done();
  assert.equal(JSON.stringify(f.card()), before);
});

function floorOpen(f) {
  delete f.hive.openReviewCard;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch: undefined, reviewPassed: undefined }]);
  const mails = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
  return mails;
}
const loopMails = (mails) => mails.filter((m) => /loop/i.test(String(m.subject)));
const reviewCount = (f) => f.hive.readLedger().filter((c) => c.kind === 'review').length;
function closeReviews(f) {
  for (const rc of f.hive.readLedger().filter((c) => c.kind === 'review' && c.status !== 'done')) f.hive.patchTask(rc.id, { status: 'done' });
}

test('a Boss mail that throws at the limit is not repeated and the refusal still holds', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  let attempts = 0;
  f.hive.send = (m) => { if (/loop/i.test(String(m.subject))) { attempts++; throw new Error('mail down'); } mails.push(m); };
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 4; i++) {
    assert.doesNotThrow(() => f.hive.openReviewCard(CARD, { head: f.tip }));
    closeReviews(f);
  }
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT);
  assert.equal(attempts, 1);
});

test('review opens on a card with no head stop at the limit', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 3; i++) {
    f.hive.openReviewCard(CARD, {});
    closeReviews(f);
  }
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT);
  assert.equal(loopMails(mails).length, 1, JSON.stringify(mails.map((m) => m.subject)));
});

test('a kept or reused review is not refused at the limit', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date().toISOString());
  const rows = f.hive.tasks().tasks;
  const open = { id: 'rv-open', title: 'review', kind: 'review', status: 'todo', assignee: 'sprig', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: new Date().toISOString(), reviewOf: { card: CARD, head: f.tip } };
  f.hive.writeTasks([...rows, open]);
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(loopMails(mails).length, 0, JSON.stringify(mails.map((m) => m.subject)));
  assert.equal(f.hive.readLedger().find((c) => c.id === 'rv-open').status, 'todo');
});

test('a review card with an unparseable createdAt is not counted', async (t) => {
  const f = await floor(t);
  floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, 'not a date');
  const before = reviewCount(f);
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(reviewCount(f), before + 1);
});

// Age the first n seeded review cards of a card out of the window.
function ageOut(f, ids, createdAt) {
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (ids.includes(x.id) ? { ...x, createdAt } : x)));
}

test('a continuous loop across window expiry mails the Boss once', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(Date.now() - 600000).toISOString());
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(loopMails(mails).length, 1);
  ageOut(f, ['rv-old-0', 'rv-old-1'], new Date(Date.now() - 2 * 3600 * 1000).toISOString());
  for (let i = 0; i < 4; i++) { f.hive.openReviewCard(CARD, { head: f.tip }); closeReviews(f); }
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT + 2);
  assert.equal(loopMails(mails).length, 1, JSON.stringify(mails.map((m) => m.subject)));
});

test('a second limit hit after a quiet window mails the Boss again', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(Date.now() - 600000).toISOString());
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(loopMails(mails).length, 1);
  const old = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  ageOut(f, Array.from({ length: REVIEW_LOOP_LIMIT }, (_, i) => 'rv-old-' + i), old);
  f.hive.openReviewCard(CARD, { head: f.tip });
  closeReviews(f);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 2; i++) { f.hive.openReviewCard(CARD, { head: f.tip }); closeReviews(f); }
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});

function seedTwo(f, headX, headY, createdAtY) {
  const mk = (card, i, createdAt, head) => ({ id: `rv-${card}-${i}`, title: 'review', kind: 'review', status: 'done', assignee: 'sprig', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt, reviewOf: { card, head } });
  const cardY = { ...f.card(), id: 'loopY5582', status: 'doing', branch: undefined, reviewPassed: undefined };
  const rows = [];
  for (let i = 0; i < REVIEW_LOOP_LIMIT; i++) rows.push(mk(CARD, i, new Date(Date.now() - 600000).toISOString(), headX));
  for (let i = 0; i < REVIEW_LOOP_LIMIT; i++) rows.push(mk('loopY5582', i, createdAtY, headY));
  f.hive.writeTasks([...f.hive.tasks().tasks.map((x) => (x.id === CARD ? { ...x, status: 'doing', branch: undefined, reviewPassed: undefined } : x)), cardY, ...rows]);
}

test('two cards at one head each mail the Boss once at the limit', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  seedTwo(f, f.tip, f.tip, new Date(Date.now() - 600000).toISOString());
  f.hive.openReviewCard(CARD, { head: f.tip });
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  f.hive.openReviewCard(CARD, { head: f.tip });
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});

test("one card's in-window reviews do not keep another card's mark", async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  seedTwo(f, f.tip, f.tip, new Date(Date.now() - 600000).toISOString());
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  assert.equal(loopMails(mails).length, 1);
  // Y's reviews go quiet while X keeps reviews in the window at the same head.
  ageOut(f, Array.from({ length: REVIEW_LOOP_LIMIT }, (_, i) => 'rv-loopY5582-' + i), new Date(Date.now() - 2 * 3600 * 1000).toISOString());
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  closeReviews(f);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 2; i++) { f.hive.openReviewCard('loopY5582', { head: f.tip }); closeReviews(f); }
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});

test('two cards with no head mail the Boss once each', async (t) => {
  const f = await floor(t);
  const mails = floorOpen(f);
  seedTwo(f, undefined, undefined, new Date(Date.now() - 600000).toISOString());
  f.hive.openReviewCard(CARD, {});
  f.hive.openReviewCard('loopY5582', {});
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});
