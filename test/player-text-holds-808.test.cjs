'use strict';
// Card 808: the player-text holds are cleared when their card is closed, deleted or reassigned, and an unknown
// game-writing load combined with an infra failure or no engine resolves to one defined outcome.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const gate = loadTs('src/main/playerTextGate.ts');

const CSD = '/repos/ChillSeekersDemake';
const DIFF = 'diff --git a/src/screens.rs b/src/screens.rs\n--- a/src/screens.rs\n+++ b/src/screens.rs\n@@ -1 +1 @@\n+    draw_text("A thawing puzzle", x, y, 24.0, WHITE);\n';
const CITE = 'Inspired by: Celeste, the chapter subtitle under the title';
const NO_DEFECTS = 'REVIEW_BEGIN\nNo defects found.\n```json\n{"findings":[]}\n```\nREVIEW_END\n';

function reviewer({ runReview, creditRefusal } = {}) {
  let stored = {};
  return new MergeReviewer({
    repos: () => [CSD], enabled: () => true, now: () => 1,
    git: (_cwd, args) => args.includes('--name-only') ? 'src/screens.rs\0'
      : args[0] === 'log' && args.includes('--reverse') ? 'aaaaaaa1 1765713600\n'
      : args[0] === 'log' ? CITE
      : DIFF,
    runReview: runReview ?? (async () => ({ ok: true, stdout: NO_DEFECTS })),
    ...(creditRefusal ? { creditRefusal: () => true } : {}),
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
}

const writing = (state) => ({ approved: [], cut: [], loadOf: (sha) => ({ state, key: `s1:${sha.slice(0, 7)}` }) });
const brief = '# c1: menu visuals\nMake the title screen look good.';
const card = { id: 'c1', title: 'menu visuals', description: 'Make the title screen look good.', status: 'doing', assignee: 'w1' };
const done = { sender: 'w1', msg: { id: 'm' }, initial: { repo: CSD, branch: 'b', head: 'h1', target: 'main', testLine: '', cardId: 'c1' } };
const loadHold = { keys: ['s1:aaaaaaa'], head: 'h1', done };
const askHold = { strings: ['A thawing puzzle'], head: 'h1', done };
// --- the gate on a fake HiveManager ---
function floor(cards) {
  const ledger = cards.map((c) => ({ ...c }));
  const f = {
    ledger, log: [], bossHolds: [], reworks: [], redrives: [], driven: [],
    readLedger: () => ledger,
    patchTask: (id, p) => { const c = ledger.find((x) => x.id === id); for (const [k, v] of Object.entries(p)) { if (v === undefined) delete c[k]; else c[k] = v; } },
    appendLog: (e) => f.log.push(e),
    holdForBoss: (...a) => f.bossHolds.push(a),
    applyRework: (_s, m) => { f.reworks.push(m); return { ok: true }; },
    registry: () => ({ godId: 'god', agents: { w1: { name: 'W1' } } }),
    runPreMergeReviewAndFinish: async (...a) => { f.redrives.push(a); },
    driveHeldAsk: async (id) => { f.driven.push(id); },
    playerTextSweptAt: 0
  };
  f.sweepPlayerTextHolds = (gap) => gate.sweepPlayerTextHolds.call(f, gap);
  f.hold = (rev, msg = { id: 'm1' }) => gate.holdPlayerText.call(f, 'w1', 'god', msg, { repo: CSD, branch: 'b', head: 'h1', target: 'main', testLine: '', cardId: 'c1' }, 'h1', { blocking: [], ...rev });
  f.answerPlayerTextHold = (c, v) => gate.answerPlayerTextHold.call(f, c, v);
  f.answer = (a) => { ledger[0].playerTextHold.answer = a; return f.sweepPlayerTextHolds(0); };
  return f;
}


function reviewer({ runReview, creditRefusal } = {}) {
  let stored = {};
  return new MergeReviewer({
    repos: () => [CSD], enabled: () => true, now: () => 1,
    git: (_cwd, args) => args.includes('--name-only') ? 'src/screens.rs\0'
      : args[0] === 'log' && args.includes('--reverse') ? 'aaaaaaa1 1765713600\n'
      : args[0] === 'log' ? CITE
      : DIFF,
    runReview: runReview ?? (async () => ({ ok: true, stdout: NO_DEFECTS })),
    ...(creditRefusal ? { creditRefusal: () => true } : {}),
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
}
const INFRA = async () => ({ ok: false, stdout: 'credit balance is too low (billing_error)' });
const input = (head, state) => ({ repo: CSD, branch: 'b', head, base: 'base', card: brief, writing: writing(state) });

// --- gap 1: the holds go with the card ---
for (const [name, hold] of [['load hold', { writingLoadHold: loadHold }], ['ask hold', { playerTextHold: askHold }], ['redrive', { playerTextRedrive: done }]]) {
  test(`closing a card drops its ${name}`, async () => {
    const f = floor([{ ...card, status: 'done', ...hold }]);
    await f.sweepPlayerTextHolds(0);
    const c = f.ledger[0];
    assert.equal(c.writingLoadHold, undefined);
    assert.equal(c.playerTextHold, undefined);
    assert.equal(c.playerTextRedrive, undefined);
    assert.equal(f.redrives.length, 0);
    assert.equal(f.bossHolds.length, 0, 'no new mail');
    for (const e of c.humanQA ?? []) assert.ok(e.dismissedAt, 'the open ask is dismissed');
  });

  test(`reassigning a card drops its ${name}, with no redrive under the old owner`, async () => {
    const f = floor([{ ...card, assignee: 'w2', ...hold }]);
    await f.sweepPlayerTextHolds(0);
    const c = f.ledger[0];
    assert.equal(c.writingLoadHold, undefined);
    assert.equal(c.playerTextHold, undefined);
    assert.equal(c.playerTextRedrive, undefined);
    assert.equal(f.redrives.length, 0);
    assert.equal(f.bossHolds.length, 0);
    for (const e of c.humanQA ?? []) assert.ok(e.dismissedAt, 'the open ask is dismissed');
  });

  test(`the same owner keeps its ${name}`, async () => {
    const f = floor([{ ...card, ...hold }]);
    await f.sweepPlayerTextHolds(0);
    const c = f.ledger[0];
    assert.ok(c.writingLoadHold || c.playerTextHold || f.redrives.length === 1);
    for (const e of c.humanQA ?? []) assert.equal(e.dismissedAt, undefined);
  });
}

test('a hold made by the gate records its owner, so a no-done hold is dropped on reassign too', async () => {
  const f = floor([card]);
  assert.equal(f.hold({ unknownLoads: ['s1:aaaaaaa'] }, undefined), true);
  assert.equal(f.ledger[0].writingLoadHold.owner, 'w1');
  f.ledger[0].assignee = 'w2';
  await f.sweepPlayerTextHolds(0);
  assert.equal(f.ledger[0].writingLoadHold, undefined);
});

test('a deleted card leaves nothing for the sweep to re-drive or mail', async () => {
  const f = floor([{ ...card, writingLoadHold: loadHold }, { ...card, id: 'c2', title: 'other' }]);
  f.ledger.splice(0, 1);
  await f.sweepPlayerTextHolds(0);
  assert.equal(f.redrives.length, 0);
  assert.equal(f.bossHolds.length, 0);
  assert.deepEqual(f.ledger.map((c) => c.id), ['c2']);
});

test('the source deletes through the ledger only, so a deleted card takes its holds with it', () => {
  const s = fs.readFileSync(path.join(__dirname, '../src/main/hiveContext.ts'), 'utf8');
  const body = s.slice(s.indexOf('export function deleteTask'), s.indexOf('export function memory'));
  assert.match(body, /filter\(\(task\) => task\?\.id !== id\)/);
});

// --- gap 2: unknown load with infra or no engine ---
test('infra + unknown load: one defined result, the hold keys ride it, and the gate holds for the Boss once', async () => {
  const r = await reviewer({ runReview: INFRA }).reviewBranch(input('h6', 'unknown'));
  assert.deepEqual(r.unknownLoads, ['s1:aaaaaaa']);
  assert.deepEqual(r.blocking, []);
  const f = floor([card]);
  assert.equal(f.hold(r), true);
  assert.equal(f.hold(r), true);
  assert.equal(f.bossHolds.length, 1, 'no double mail');
  assert.match(f.bossHolds[0][4], /game-writing load could not be verified/);
});

test('no-engine + unknown load: the skip carries the keys and the gate holds for the Boss once', async () => {
  const r = await reviewer({ creditRefusal: true }).reviewBranch(input('h7', 'unknown'));
  assert.equal(r.skipped, true);
  assert.deepEqual(r.unknownLoads, ['s1:aaaaaaa']);
  const f = floor([card]);
  assert.equal(f.hold(r), true);
  assert.equal(f.hold(r), true);
  assert.equal(f.bossHolds.length, 1);
});

test('infra + unknown load + unrequested string: the Boss load hold comes first, the ask waits', async () => {
  const r = await reviewer({ runReview: INFRA }).reviewBranch(input('h8', 'unknown'));
  const f = floor([card]);
  f.hold({ ...r, textAsk: ['A thawing puzzle'] });
  assert.equal(f.bossHolds.length, 1);
  assert.equal(f.ledger[0].playerTextHold, undefined);
});

test('infra + a known load (no unknown key) still takes the plain infra path', async () => {
  const r = await reviewer({ runReview: INFRA }).reviewBranch(input('h9', true));
  assert.equal(r.unknownLoads, undefined);
});

test('infra + accepted unknown load: the gate does not hold, so the infra hold below it applies', async () => {
  const r = await reviewer({ runReview: INFRA }).reviewBranch(input('h10', 'unknown'));
  const f = floor([{ ...card, writingLoadAccepted: ['s1:aaaaaaa'] }]);
  assert.equal(f.hold(r), false);
  assert.equal(f.bossHolds.length, 0);
});

// --- a stop between saving a hold and mailing it ---
const stop = () => { throw new Error('stopped'); };
const ASK = { blocking: [], textAsk: ['A thawing puzzle'] };
const LOAD = { blocking: [], unknownLoads: ['s1:aaaaaaa'] };

for (const [name, rev] of [['wording', ASK], ['load', LOAD]]) {
  test(`a ${name} hold saved before a stop is mailed once by the sweep`, async () => {
    const f = floor([card]);
    const mail = f.holdForBoss;
    f.holdForBoss = stop;
    assert.throws(() => gate.holdPlayerText.call(f, 'w1', 'god', done.msg, done.initial, 'h1', rev));
    f.holdForBoss = mail;
    await f.sweepPlayerTextHolds(0);
    await f.sweepPlayerTextHolds(0);
    assert.equal(f.bossHolds.length, 1);
  });
}

test('the same done sent again after a stop mails the hold once', () => {
  const f = floor([card]);
  const mail = f.holdForBoss;
  f.holdForBoss = stop;
  assert.throws(() => gate.holdPlayerText.call(f, 'w1', 'god', done.msg, done.initial, 'h1', ASK));
  f.holdForBoss = mail;
  assert.equal(gate.holdPlayerText.call(f, 'w1', 'god', done.msg, done.initial, 'h1', ASK), true);
  assert.equal(gate.holdPlayerText.call(f, 'w1', 'god', done.msg, done.initial, 'h1', ASK), true);
  assert.equal(f.bossHolds.length, 1);
});

test('a hold on an approved merge saved before a stop reaches the Boss as that merge, with no new ask', async () => {
  const approveAction = { type: 'merge', repo: CSD, worktree: CSD, branch: 'b', target: 'main', head: 'h1', q: 'Merge?' };
  const f = floor([{ ...card, approveAction, humanQA: [{ q: 'Merge?', a: 'Approve', answeredAt: '2026-12-23T16:00:00.000Z' }] }]);
  const sent = [];
  f.mailBossAnswer = (...a) => sent.push(a);
  assert.throws(() => gate.holdPlayerText.call(f, 'w1', 'god', undefined, { branch: 'b', cardId: 'c1' }, 'h1', ASK, 'h1', stop));
  await f.sweepPlayerTextHolds(0);
  await f.sweepPlayerTextHolds(0);
  assert.equal(f.bossHolds.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0][3], /Lime approved b, but the merge is held/);
});
