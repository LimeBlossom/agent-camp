'use strict';
// Card 827 wiring: the merge review returns the text ask and load hold, both callers pass the writing opt, the gate
// holds once (Lime ask or Boss hold), keep re-drives, cut sends back, the sweep drops holds on closed cards, and
// writingLoadAccept is the Boss's alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const gate = loadTs('src/main/playerTextGate.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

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
const card = { id: 'c1', title: 'menu visuals', description: 'Make the title screen look good.' };
const brief = '# c1: menu visuals\nMake the title screen look good.';

test('review returns the ask for unrequested wording, with no blocking finding', async () => {
  const r = await reviewer().reviewBranch({ repo: CSD, branch: 'b', head: 'h1', base: 'base', card: brief, writing: writing(true) });
  assert.deepEqual(r.blocking, []);
  assert.deepEqual(r.textAsk, ['A thawing puzzle']);
});

test('no skill load: blocking finding naming game-writing, no ask', async () => {
  const r = await reviewer().reviewBranch({ repo: CSD, branch: 'b', head: 'h2', base: 'base', card: brief, writing: writing(false) });
  assert.ok(r.blocking.some((f) => /game-writing/.test(f.text)));
  assert.equal(r.textAsk, undefined);
});

test('unknown load comes back as session:sha hold keys', async () => {
  const r = await reviewer().reviewBranch({ repo: CSD, branch: 'b', head: 'h3', base: 'base', card: brief, writing: writing('unknown') });
  assert.deepEqual(r.unknownLoads, ['s1:aaaaaaa']);
});

test('infra-unknown + textAsk: the ask is returned, not the infra skip', async () => {
  const r = await reviewer({ runReview: async () => ({ ok: false, stdout: 'credit balance is too low (billing_error)' }) })
    .reviewBranch({ repo: CSD, branch: 'b', head: 'h4', base: 'base', card: brief, writing: writing(true) });
  assert.notEqual(r.infra, 'credit exhausted');
  assert.deepEqual(r.textAsk, ['A thawing puzzle']);
});

test('no-engine + unrequested string: the ask rides the skip result', async () => {
  const r = await reviewer({ creditRefusal: true }).reviewBranch({ repo: CSD, branch: 'b', head: 'h5', base: 'base', card: brief, writing: writing(true) });
  assert.deepEqual(r.textAsk, ['A thawing puzzle']);
});

test('both merge-review callers pass the writing opt, and the gate holds before any merge', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/hiveAutoMerge.ts'), 'utf8');
  const calls = src.match(/reviewer\.reviewBranch\(\{[^\n]*\}\)/g) ?? [];
  assert.equal(calls.length, 2);
  for (const c of calls) assert.match(c, /writing: writingReviewInput\(/);
  const loop = src.slice(src.indexOf('export async function runPreMergeReviewAndFinish'));
  assert.ok(loop.indexOf('this.holdPlayerText(') < loop.indexOf('ffMergeOffMain('), 'hold runs before the merge probe');
});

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
  f.hold = (rev, msg = { id: 'm1' }, head = 'h1', tip = head) => gate.holdPlayerText.call(f, 'w1', 'god', msg, { repo: CSD, branch: 'b', head, target: 'main', testLine: '', cardId: 'c1' }, head, { blocking: [], ...rev }, tip);
  f.answerPlayerTextHold = (c, v) => gate.answerPlayerTextHold.call(f, c, v);
  f.answer = (a) => { ledger[0].playerTextHold.answer = a; return f.sweepPlayerTextHolds(0); };
  return f;
}

test('textAsk: one Boss hold, no question on the card, no merge; one after two reviews', () => {
  const f = floor([card]);
  assert.equal(f.hold({ textAsk: ['A thawing puzzle'] }), true);
  assert.equal(f.hold({ textAsk: ['A thawing puzzle'] }), true);
  assert.equal(f.ledger[0].humanQA, undefined);
  assert.equal(f.bossHolds.length, 1);
  assert.match(f.bossHolds[0][4], /«A thawing puzzle».*playerTextAnswer.*keep.*cut/);
  assert.deepEqual(f.ledger[0].playerTextHold.strings, ['A thawing puzzle']);
});

for (const [kind, rev, field] of [
  ['wording', { textAsk: ['A thawing puzzle'] }, 'playerTextHold'],
  ['writing load', { unknownLoads: ['s1:d4e5f6a'] }, 'writingLoadHold']
]) {
  test(`a new done at a new head with the same ${kind} moves the hold to it and mails the Boss once`, () => {
    const f = floor([card]);
    f.hold(rev);
    // An ordinary send-back leaves the hold on the card.
    assert.equal(f.hold(rev, { id: 'm2' }, 'h2'), true);
    assert.equal(f.ledger[0][field].head, 'h2');
    assert.equal(f.ledger[0][field].done.msg.id, 'm2');
    assert.equal(f.bossHolds.length, 2);
  });

  test(`a scratch rebase of the held tip is the same ${kind} hold`, () => {
    const f = floor([card]);
    f.hold(rev);
    assert.equal(f.hold(rev, { id: 'm1' }, 'rebased', 'h1'), true);
    assert.equal(f.ledger[0][field].head, 'h1');
    assert.equal(f.bossHolds.length, 1);
  });
}

test('a keep not yet swept releases the new done, with no second mail', async () => {
  const f = floor([card]);
  f.hold({ textAsk: ['A thawing puzzle'] });
  f.ledger[0].playerTextHold.answer = 'keep';
  f.hold({ textAsk: ['A thawing puzzle'] }, { id: 'm2' }, 'h2');
  assert.equal(f.bossHolds.length, 1);
  await f.sweepPlayerTextHolds(0);
  assert.equal(f.redrives[0][2].id, 'm2');
  assert.equal(f.redrives[0][3].head, 'h2');
});

test('a blocking finding wins: no hold, no ask', () => {
  const f = floor([card]);
  assert.equal(f.hold({ blocking: [{ text: 'x' }], textAsk: ['A thawing puzzle'] }), false);
  assert.equal(f.ledger[0].humanQA, undefined);
});

test('unknown load: holdForBoss once, hold set, no rework; unknown plus ask holds for the Boss first', () => {
  const f = floor([card]);
  assert.equal(f.hold({ unknownLoads: ['s1:d4e5f6a'], textAsk: [] }), true);
  assert.equal(f.hold({ unknownLoads: ['s1:d4e5f6a'], textAsk: [] }), true);
  assert.equal(f.bossHolds.length, 1);
  assert.match(f.bossHolds[0][4], /game-writing load could not be verified: s1:d4e5f6a/);
  assert.deepEqual(f.ledger[0].writingLoadHold.keys, ['s1:d4e5f6a']);
  assert.equal(f.reworks.length, 0);
  assert.equal(f.ledger[0].humanQA, undefined);
});

test('keep approves the strings and re-drives the held done through the merge review', async () => {
  const f = floor([card]);
  f.hold({ textAsk: ['A thawing puzzle'] });
  await f.answer('keep');
  assert.deepEqual(f.ledger[0].playerTextApproved, ['A thawing puzzle']);
  assert.equal(f.ledger[0].playerTextHold, undefined);
  assert.equal(f.redrives.length, 1);
  assert.equal(f.redrives[0][0], 'w1');
  assert.equal(f.redrives[0][3].head, 'h1');
  assert.equal(f.ledger[0].playerTextRedrive, undefined, 'spent once');
});

test('cut records the string and sends the card back, escalate false', async () => {
  const f = floor([card]);
  f.hold({ textAsk: ['A thawing puzzle'] });
  await f.answer('cut');
  assert.deepEqual(f.ledger[0].playerTextCut, ['A thawing puzzle']);
  assert.equal(f.reworks.length, 1);
  assert.equal(f.reworks[0].rework, 'c1');
  assert.equal(f.reworks[0].escalate, false);
  assert.match(f.reworks[0].body, /«A thawing puzzle»/);
  assert.equal(f.redrives.length, 0);
});

test('closed held card: the sweep drops the hold and dismisses an old open ask, no merge attempt', async () => {
  const q = 'PLAYER TEXT: c1';
  const f = floor([{ ...card, status: 'done', humanQA: [{ q, askedAt: 't' }], playerTextHold: { strings: ['x y z w'], head: 'h1', q, askedAt: 't' } }]);
  await f.sweepPlayerTextHolds(0);
  assert.equal(f.ledger[0].playerTextHold, undefined);
  assert.ok(f.ledger[0].humanQA[0].dismissedAt);
  assert.equal(f.redrives.length, 0);
  assert.equal(f.bossHolds.length, 0);
});

test('restart sweep: an answered keep (redrive on the ledger) re-drives; an unanswered hold stays held', async () => {
  const f = floor([{ ...card, id: 'c1', playerTextRedrive: { sender: 'w1', msg: { id: 'm' }, initial: { repo: CSD, branch: 'b', head: 'h9', target: 'main', testLine: '', cardId: 'c1' } } },
    { ...card, id: 'c2', playerTextHold: { strings: ['x y z w'], head: 'h', q: 'PLAYER TEXT: c2', askedAt: 't', done: { sender: 'w1', msg: {}, initial: {} } } }]);
  await f.sweepPlayerTextHolds(0);
  assert.equal(f.redrives.length, 1);
  assert.equal(f.redrives[0][3].head, 'h9');
  assert.ok(f.ledger[1].playerTextHold);
});

test('writingReviewInput carries approved, cut and accepted keys into the review', () => {
  const w = gate.writingReviewInput({ playerTextApproved: ['a'], playerTextCut: ['b'], writingLoadAccepted: ['none:abcdef1'] }, () => undefined);
  assert.deepEqual(w.approved, ['a']);
  assert.deepEqual(w.cut, ['b']);
  assert.deepEqual(w.loadOf('abcdef1234', 5), { state: true, key: 'none:abcdef1' });
  assert.deepEqual(w.loadOf('fffffff000', 5), { state: 'unknown', key: 'none:fffffff' });
});

// --- writingLoadAccept task-patch ---
const held = { id: 'c1', title: 'T', status: 'todo', assignee: 'w1', dependsOn: [], createdAt: '2026-12-14T00:00:00Z', writingLoadHold: { keys: ['s1:d4e5f6a'], head: 'h', done: { sender: 'w1' } } };
const patch = (sender, isBoss) => planTaskMessage({ act: 'task-patch', sender, isBoss, tasks: [held], now: '2026-12-14T18:00:00Z', body: { id: 'c1', writingLoadAccept: true } });

test('Boss writingLoadAccept: keys accepted, hold cleared, done queued for the re-drive', () => {
  const r = patch('god', true);
  assert.equal(r.ok, true, r.reason);
  const p = r.patch ?? r.edit ?? r;
  const s = JSON.stringify(p);
  assert.match(s, /"writingLoadAccepted":\["s1:d4e5f6a"\]/);
  assert.match(s, /"playerTextRedrive"/);
  assert.doesNotMatch(s, /"writingLoadAccept":/);
});

test('worker writingLoadAccept is refused', () => {
  const r = patch('w1', false);
  assert.equal(r.ok, false);
  assert.match(r.reason, /writingLoadAccept/);
});

// Merge-review send-back: a head the reviewer accepted skips the model review, not the writing gate.
test('writingCheck on an accepted head: ask for unrequested wording, no model run', () => {
  let ran = 0;
  const r = reviewer({ runReview: async () => { ran++; return { ok: true, stdout: NO_DEFECTS }; } })
    .writingCheck({ repo: CSD, branch: 'b', head: 'h5', base: 'base', card: brief, writing: writing(true) });
  assert.equal(ran, 0);
  assert.deepEqual(r.textAsk, ['A thawing puzzle']);
  assert.deepEqual(r.blocking, []);
});

test('writingCheck on an accepted head: no skill load is a blocking finding naming game-writing', () => {
  const r = reviewer().writingCheck({ repo: CSD, branch: 'b', head: 'h6', base: 'base', card: brief, writing: writing(false) });
  assert.ok(r.blocking.some((f) => /game-writing/.test(f.text)));
  assert.equal(r.ok, true);
});

test('writingCheck on an accepted head: unknown load comes back as hold keys', () => {
  const r = reviewer().writingCheck({ repo: CSD, branch: 'b', head: 'h7', base: 'base', card: brief, writing: writing('unknown') });
  assert.deepEqual(r.unknownLoads, ['s1:aaaaaaa']);
});

// A setter more than git's default 3 context lines above the edit: the text check asks for wider context.
// One word with final punctuation: no sentence rule reads it, only the Description setter, and the gate does not exempt it.
const FAR_TEXT = 'Frostbitten.';
function farSetterReviewer({ commitText = CITE, jobs = [] } = {}) {
  const above = ['        Description =', ...[1, 2, 3, 4, 5, 6].map((n) => `            "part ${n} of the old story " +`)];
  const diffWith = (args) => {
    const context = Number(args.find((a) => /^-U\d+$/.test(a))?.slice(2) ?? 3);
    return ['diff --git a/Core/A.cs b/Core/A.cs', '--- a/Core/A.cs', '+++ b/Core/A.cs', '@@ -1 +1 @@',
      ...above.slice(-context).map((l) => ` ${l}`), '-            "and the ice forgets";', `+            "${FAR_TEXT}";`, ''].join('\n');
  };
  let stored = {};
  return new MergeReviewer({
    repos: () => ['/repos/GravityTactics'], enabled: () => true, now: () => 1,
    git: (_cwd, args) => args.includes('--name-only') ? 'Core/A.cs\0'
      : args[0] === 'log' && args.includes('--reverse') ? 'aaaaaaa1 1765713600\n'
      : args[0] === 'log' ? commitText
      : diffWith(args),
    runReview: async (job) => { jobs.push(job); return { ok: true, stdout: NO_DEFECTS }; },
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
}
const farInput = { repo: '/repos/GravityTactics', branch: 'b', head: 'h9', base: 'base', card: brief };

test('a setter 6 lines above the edit: the gate asks in both reviewBranch and writingCheck', async () => {
  const jobs = [];
  const r = await farSetterReviewer({ jobs }).reviewBranch({ ...farInput, writing: writing(true) });
  assert.deepEqual(r.textAsk, [FAR_TEXT]);
  assert.doesNotMatch(jobs[0].diff, /Description =/, 'the model review keeps the default context');
  assert.deepEqual(farSetterReviewer().writingCheck({ ...farInput, writing: writing(true) }).textAsk, [FAR_TEXT]);
});

test('a setter 6 lines above the edit: the plain finding sees it too', async () => {
  const r = await farSetterReviewer({ commitText: 'reword the story' }).reviewBranch(farInput);
  assert.ok(r.blocking.some((f) => /Inspired by/.test(f.text)));
});

test('reviewer-accepted head: the pre-merge path hands the writing result to holdPlayerText', async () => {
  const { runPreMergeReviewAndFinish } = loadTs('src/main/hiveAutoMerge.ts');
  let held;
  let modelReviews = 0;
  const self = {
    mergeReviewer: {
      reviewBranch: async () => { modelReviews++; return { ok: true, blocking: [], nonBlocking: [], findings: [] }; },
      writingCheck: (opts) => ({ ok: true, skipped: true, head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '', textAsk: ['A thawing puzzle'], writingSeen: !!opts.writing })
    },
    readLedger: () => [card],
    reviewerPassedAtTip: () => true,
    cancelMergeForSendBack: () => false,
    preMergeCloseRequested: new Set(),
    recordOwedFindings: () => {},
    holdPlayerText: (_s, _g, _m, _i, _h, rev) => { held = rev; return true; }
  };
  await runPreMergeReviewAndFinish.call(self, 'w', 'god', {}, { repo: CSD, branch: 'b', head: 'h8', target: 'base', testLine: '', cardId: 'c1' }, [], [], false);
  assert.equal(modelReviews, 0);
  assert.deepEqual(held.textAsk, ['A thawing puzzle']);
  assert.equal(held.writingSeen, true);
});
