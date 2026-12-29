'use strict';

// Card 2409 (Lime 2026-12-08: "let's make reviews go back to the worker, or we'll never finish"). A real
// merge-review or Boss-review finding inside the card's scope goes back to the same worker on the same card and
// closes as "fixed". A follow-up card is only for a finding outside the card's scope, and then carries a typed
// outOfScope reason. Camp's own review send-backs move the card up one model from the third one on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { reviewVerdictOf } = loadTs('src/shared/closeFields.ts');
const { reviewVerdictsRequest, writeReviewVerdicts } = loadTs('src/main/reviewVerdicts.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { HiveManager, REVIEW_ESCALATE_AT } = loadTs('src/main/hive.ts');
const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const NOW = '2026-12-08T15:00:00.000Z';
const REASON = 'the flake is in the GT build script, a repo this card never touches';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no new turns' };

/** The description a tool schema gives one property, wherever it sits in the tool list. */
function schemaDescription(tools, prop) {
  const stack = [tools];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    const p = o.properties && o.properties[prop];
    if (p && typeof p.description === 'string') return p.description;
    stack.push(...Object.values(o));
  }
  return undefined;
}

// ---- step 1: a real finding closes as fixed; {verdict:"real", card} also needs a typed outOfScope reason ----

const merged = { id: 'c1', status: 'blocked', project: 'PokeCamp', merges: [{ sha: 'abcdef1234567890', repo: '/r', target: 'lime/local' }], assignee: 'w', tokens: TOKENS };
const closeWith = (verdict, extra = [{ id: 'c2', status: 'todo' }]) => planTaskMessage({
  act: 'task-patch', sender: 'boss', isBoss: true, tasks: [merged, ...extra], now: 'n',
  body: { id: 'c1', status: 'done', reviewVerdicts: { 'abcdef123#1': 'fixed', 'abcdef123#2': verdict } },
  reviewFindingIds: () => ['abcdef123#1', 'abcdef123#2']
});

test('a close refuses {verdict:"real", card} with no outOfScope reason and names the send-back instead', () => {
  const p = closeWith({ verdict: 'real', card: 'c2' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /abcdef123#2/);
  assert.match(p.reason, /outOfScope/);
  assert.match(p.reason, /fixed/);
  assert.equal(closeWith({ verdict: 'real', card: 'c2', outOfScope: '   ' }).ok, false, 'a blank reason is no reason');
});

test('a close accepts {verdict:"real", card, outOfScope} for a finding outside the card and keeps the reason', () => {
  const p = closeWith({ verdict: 'real', card: 'c2', outOfScope: REASON });
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.reviewVerdicts['abcdef123#2'], { verdict: 'real', card: 'c2', outOfScope: REASON });
  assert.match(closeWith({ verdict: 'real', card: 'nope', outOfScope: REASON }, []).reason, /does not exist/);
});

test('a plain "real" cannot close: the refusal names fixed and the outOfScope form', () => {
  const p = closeWith('real');
  assert.equal(p.ok, false);
  assert.match(p.reason, /fixed/);
  assert.match(p.reason, /outOfScope/);
});

test('reviewVerdictOf carries the trimmed outOfScope reason, so the harness writes it to the verdicts file', (t) => {
  assert.deepEqual(reviewVerdictOf({ verdict: 'real', card: ' c2 ', outOfScope: ` ${REASON} ` }), { verdict: 'real', card: 'c2', outOfScope: REASON });
  assert.deepEqual(reviewVerdictOf('fixed'), { verdict: 'fixed' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-2409-'));
  t.after(() => rmTree(root));
  writeReviewVerdicts(root, { 'abcdef123#1': { verdict: 'real', card: 'c2', outOfScope: REASON } });
  const got = JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8'));
  assert.deepEqual(got['abcdef123#1'], { verdict: 'real', card: 'c2', outOfScope: REASON });
});

test('the review-verdicts act refuses a follow-up card without outOfScope; missed:true alone stays a score', () => {
  const ids = ['abcdef123#1'];
  const bare = reviewVerdictsRequest({ verdicts: { 'abcdef123#1': { verdict: 'real', card: 'c2' } } }, ids);
  assert.equal(bare.ok, false);
  assert.match(bare.error, /outOfScope/);
  assert.equal(reviewVerdictsRequest({ verdicts: { 'abcdef123#1': { verdict: 'real', card: 'c2', outOfScope: REASON } } }, ids).ok, true);
  assert.equal(reviewVerdictsRequest({ verdicts: { 'abcdef123#1': { verdict: 'real', missed: true } } }, ids).ok, true);
});

test('a blocking finding judged real with a follow-up card holds the merge until the verdict names outOfScope', () => {
  const head = 'h1aaaaaaaaaaaa';
  const id = 'h1aaaaaaa#1';
  const state = { reviews: [{ repo: '/r', head, at: 0, ok: true, findings: 1, costUsd: 0, turns: 1 }], findingList: [{ id, repo: '/r', head, text: 'null deref', severity: 'blocking' }] };
  let verdicts = {};
  const r = new MergeReviewer({ loadState: () => state, verdicts: () => verdicts });
  verdicts = { [id]: { verdict: 'real', card: 'c2' } };
  assert.equal(r.reviewStatus('/r', head).state, 'blocking', 'an in-scope real finding is fixed on the card, not filed away');
  verdicts = { [id]: { verdict: 'real', card: 'c2', outOfScope: REASON } };
  assert.equal(r.reviewStatus('/r', head).state, 'clean');
  verdicts = { [id]: { verdict: 'fixed' } };
  assert.equal(r.reviewStatus('/r', head).state, 'clean');
});

test('the close tool teaches the outOfScope form for reviewVerdicts and coverage', () => {
  assert.match(schemaDescription(CAMP_MCP_TOOLS, 'reviewVerdicts'), /outOfScope/);
  assert.match(schemaDescription(CAMP_MCP_TOOLS, 'coverage'), /outOfScope/);
});

// ---- step 2 and 4: blocking findings landing on a merged card in review send it back to its worker ----

const SHA = 'db47eaf72aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const finding = (n, severity, text) => ({ id: `db47eaf72#${n}`, repo: '/r', head: SHA, text, severity });
const BLOCKING = [finding(1, 'blocking', 'src/main/hive.ts:4606 the reopen patch falls through'), finding(2, 'blocking', 'the new guard never runs for pool cards')];
const NON_BLOCKING = [finding(3, 'non-blocking', 'a comment repeats the code')];

async function floor(t, over = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2409-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{
    id: 'c1', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', difficulty: 'hard', dependsOn: [],
    createdAt: NOW, merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }], brief: 'earlier handoff', notes: 'ff-merged w1/x', ...over
  }]);
  const hiveRoot = path.join(home, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'merge-review-scorecard.json'), JSON.stringify([...BLOCKING, ...NON_BLOCKING]));
  return { hive, home, card: () => hive.tasks().tasks.find((c) => c.id === 'c1'), all: () => hive.tasks().tasks };
}

test('blocking findings landing on a merged card still in review send it back to the same worker with the findings in its brief', async (t) => {
  const f = await floor(t);
  f.hive.recordLandedFindings(BLOCKING);
  const c = f.card();
  assert.equal(c.assignee, 'w1');
  assert.ok(['todo', 'doing'].includes(c.status), `reopened for its worker, got ${c.status}`);
  assert.equal(c.sendBacks, 1, 'one send-back for the whole review, not one per finding');
  assert.equal(c.reviewSendBacks, 1);
  assert.match(c.notes, /rework from harness/);
  assert.match(c.brief, /earlier handoff/, 'the earlier handoff stays');
  for (const x of BLOCKING) {
    assert.ok(c.brief.includes(x.id), `brief names ${x.id}`);
    assert.ok(c.brief.includes(x.text), `brief carries "${x.text}"`);
  }
  assert.equal(f.all().length, 1, 'no follow-up card');
});

test('landed findings that no commit settles send the card back with noCodeChange; one that needs a commit does not', async (t) => {
  const allEvidence = await floor(t);
  allEvidence.hive.recordLandedFindings(BLOCKING.map((f) => ({ ...f, noCodeChange: true })));
  assert.equal(allEvidence.card().sentBackHead?.noCodeChange, true, allEvidence.card().notes);

  const mixed = await floor(t);
  mixed.hive.recordLandedFindings(BLOCKING.map((f, i) => (i === 0 ? { ...f, noCodeChange: true } : f)));
  assert.ok(mixed.card().sentBackHead, mixed.card().notes);
  assert.equal(mixed.card().sentBackHead.noCodeChange, undefined);
});

test('non-blocking findings stay verdicts the Boss owes; the card is not sent back', async (t) => {
  const f = await floor(t);
  f.hive.recordLandedFindings(NON_BLOCKING);
  const c = f.card();
  assert.equal(c.status, 'blocked');
  assert.equal(c.sendBacks, undefined);
  assert.deepEqual(c.mergeReview.findings.map((x) => x.id), ['db47eaf72#3']);
});

test('a card the Boss already closed is never reopened by a later review', async (t) => {
  const f = await floor(t, { status: 'done' });
  f.hive.recordLandedFindings(BLOCKING);
  const c = f.card();
  assert.equal(c.status, 'done');
  assert.equal(c.sendBacks, undefined);
});

test('review send-backs count apart from the Boss send-backs: the first review send-back does not escalate', async (t) => {
  const f = await floor(t, { sendBacks: 2, sendBackCapBase: 2 });
  f.hive.recordLandedFindings(BLOCKING);
  const c = f.card();
  assert.equal(c.sendBacks, 3);
  assert.equal(c.reviewSendBacks, 1);
  assert.ok(!c.escalation, `no escalation yet, got ${JSON.stringify(c.escalation)}`);
});

test(`review send-back ${REVIEW_ESCALATE_AT} moves the card up one model and files no follow-up card`, async (t) => {
  const f = await floor(t, { sendBacks: REVIEW_ESCALATE_AT - 1, sendBackCapBase: REVIEW_ESCALATE_AT - 1, reviewSendBacks: REVIEW_ESCALATE_AT - 1 });
  f.hive.recordLandedFindings(BLOCKING);
  const c = f.card();
  assert.equal(c.reviewSendBacks, REVIEW_ESCALATE_AT);
  assert.equal(c.escalation?.by, 'harness');
  assert.equal(c.escalation?.source, 'send-back');
  assert.match(c.escalation.reason, new RegExp(`review send-back ${REVIEW_ESCALATE_AT}`));
  assert.equal(f.all().length, 1, 'no follow-up card');
});

/** w1 live and free, its fresh starts recorded as [agentId, cardId, repick]. */
function liveWorker(f) {
  const fresh = [];
  f.hive.setLiveAgentSource(() => ['w1']);
  f.hive.setFreshStartHook((agentId, cardId, repick) => { fresh.push([agentId, cardId, repick]); });
  return fresh;
}
const reworkRows = (f) => (f.hive.flushWritesSync(), logText(f.hive).trim().split('\n')
  .map((l) => JSON.parse(l)).filter((r) => r.kind === 'rework' && r.id === 'c1'));

test(`review send-back ${REVIEW_ESCALATE_AT} restarts a live worker with a model repick and logs the escalation`, async (t) => {
  const f = await floor(t, { sendBacks: REVIEW_ESCALATE_AT - 1, sendBackCapBase: REVIEW_ESCALATE_AT - 1, reviewSendBacks: REVIEW_ESCALATE_AT - 1 });
  const fresh = liveWorker(f);
  f.hive.recordLandedFindings(BLOCKING);
  assert.deepEqual(fresh, [['w1', 'c1', true]], 'the escalated card must not restart on the model that failed it');
  assert.deepEqual(reworkRows(f).map((r) => r.escalate), [true]);
});

test('an earlier review send-back restarts a live worker on its own model', async (t) => {
  const f = await floor(t);
  const fresh = liveWorker(f);
  f.hive.recordLandedFindings(BLOCKING);
  assert.deepEqual(fresh, [['w1', 'c1', false]]);
  assert.deepEqual(reworkRows(f).map((r) => r.escalate), [false]);
});

// ---- step 3: an uncovered tests-first step goes back by default; a follow-up card needs outOfScope ----

const tfCard = (over = {}) => ({
  id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW,
  testsReady: { branch: 'w1/red', worktree: '/wt/red', head: 'a'.repeat(40), then: 'implement', uncovered: [{ step: 2, why: 'needs a Unity GPU run' }], declaredAt: NOW },
  ...over
});
const linked = { id: 'f1', title: 'F', status: 'todo', dependsOn: ['c1'], createdAt: NOW };
const closeTf = (body, cards) => planTaskMessage({
  act: 'task-patch', sender: 'god', isBoss: true, now: NOW, tasks: cards,
  body: { id: 'c1', status: 'done', tokens: TOKENS, ...body }
});
const coverTwo = (two) => ({ coverage: [{ step: 1, evidence: 'abc1234 test t1' }, { step: 2, ...two }] });

test('an uncovered step with a follow-up card but no outOfScope reason is refused, and the refusal says send it back', () => {
  const p = closeTf({ result: 'shipped' }, [tfCard(), linked]);
  assert.equal(p.ok, false);
  assert.match(p.reason, /step 2/);
  assert.match(p.reason, /send it back/i);
  assert.match(p.reason, /outOfScope/);
  assert.doesNotMatch(p.reason, /create a visible follow-up card/);
});

test('a step handed to a follow-up card closes only as a coverage entry {step, card, outOfScope}', () => {
  const cards = [tfCard(), linked];
  assert.equal(closeTf(coverTwo({ card: 'f1', outOfScope: REASON }), cards).ok, true);
  const noReason = closeTf(coverTwo({ card: 'f1' }), cards);
  assert.equal(noReason.ok, false);
  assert.match(noReason.reason, /outOfScope/);
  assert.equal(closeTf(coverTwo({ card: 'f1', outOfScope: ' ' }), cards).ok, false, 'a blank reason is no reason');
  assert.match(closeTf(coverTwo({ card: 'nope', outOfScope: REASON }), cards).reason, /does not exist/);
  const unlinked = { id: 'f2', title: 'F', status: 'todo', dependsOn: [], createdAt: NOW };
  assert.equal(closeTf(coverTwo({ card: 'f2', outOfScope: REASON }), [tfCard(), unlinked]).ok, false, 'the follow-up names the card it came from');
  assert.equal(closeTf(coverTwo({ evidence: 'def5678 test t2' }), cards).ok, true, 'shipped evidence still covers a step');
});

test('the Boss prompt and PROTOCOL-BOSS.md send an in-scope gap back and keep follow-up cards for outOfScope', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2409-prompt-'));
  const hive = new HiveManager(() => dir);
  t.after(async () => { try { await hive.flushCommits(); } finally { rmTree(dir); } });
  hive.ensureHive();
  const root = hive.root();
  const prompt = hive.injectedPrompt({ id: 'god', name: 'Boss', provider: 'claude', cwd: root, isGod: true }, path.join(root, 'agents', 'god'), root, false, false, undefined, '');
  const at = prompt.indexOf('REVIEW AND CLOSE');
  assert.ok(at >= 0);
  const closing = prompt.slice(at, at + 3000);
  assert.doesNotMatch(prompt, /gets its own visible follow-up card/);
  assert.doesNotMatch(prompt, /no "Coverage:" line in your result or notesAppend/);
  assert.match(closing, /outOfScope/);
  const proto = fs.readFileSync(path.join(root, 'PROTOCOL-BOSS.md'), 'utf8');
  const section = proto.slice(proto.indexOf('## Closing a card'));
  assert.doesNotMatch(proto, /unless a follow-up card depends on the card/);
  assert.match(section.slice(0, 4000), /outOfScope/);
});
