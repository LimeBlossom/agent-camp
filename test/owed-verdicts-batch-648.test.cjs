'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card task-20261221132824-648: every merged card whose close is refused for owed merge-review verdicts goes onto ONE open
 * card for a reviewer, and one review-verdicts message closes them all. Seeded from the nine cards stuck on the live ledger
 * on 2026-12-21; the published scorecard had already dropped the findings of eight of them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { finishCard, reviewVerdictTool } = loadTs('src/main/workerTools.ts');
const { reviewWait } = loadTs('src/shared/reviewWait.ts');

const STUCK = fs.readFileSync(path.join(__dirname, 'fixtures', 'owed-verdicts-stuck-648.json'), 'utf8');
const ON_SCORECARD = 'task-20261221010415-564';
const REVIEWER = 'rowlet';
const SECOND = 'sprigatito';
const GONE = { caller: 'card-close', reason: 'test fixture' };

async function floor(t, { reviewers = [REVIEWER] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owed-batch-648-'));
  t.after(() => rmTree(home));
  const repo = path.join(home, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'lime/local', repo]);
  const hive = new HiveManager(() => home);
  hive.stopRouter?.();
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  for (const id of reviewers) await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: home, role: 'Code Reviewer' });
  const mails = [];
  const send = hive.send.bind(hive);
  hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
  const f = { hive, home, repo, mails };
  f.real = JSON.parse(STUCK.replaceAll('{{REPO}}', repo));
  f.clone = (n) => {
    const src = JSON.parse(JSON.stringify(f.real.find((c) => c.id === 'deflake-worktree-closeout-mxq54isk')));
    const sha = String(n).repeat(40);
    const id = 'deflake-worktree-closeout-clone' + n;
    return { ...src, id, merges: [{ ...src.merges[0], sha }], replayedHead: sha, reviewPassed: { ...src.reviewPassed, head: sha }, review: { ...src.review, head: sha }, mergeReview: { findings: [{ id: sha.slice(0, 9) + '#1', text: 'finding on clone ' + n }] } };
  };
  f.seed = (cards) => { hive.writeTasks([...hive.tasks().tasks, ...cards]); hive.flushWritesSync(); };
  const scored = f.real.find((c) => c.id === ON_SCORECARD);
  const onCard = scored.mergeReview.findings.find((x) => scored.merges.some((m) => m.sha.startsWith(x.id.split('#')[0])));
  fs.writeFileSync(path.join(hive.root(), 'merge-review-scorecard.json'), JSON.stringify([{ id: onCard.id, head: scored.merges.at(-1).sha, repo, text: onCard.text }]));
  f.cards = () => hive.tasks().tasks;
  f.card = (id) => f.cards().find((c) => c.id === id);
  f.batches = () => f.cards().filter((c) => Array.isArray(c.owedVerdictsFor));
  f.restart = async () => { await hive.resumeReviewWaits(); hive.flushWritesSync(); };
  f.refuse = (id) => { const r = hive.closeReplayedReviewDone(id, f.card(id).merges.at(-1).sha, 'lime/local', true); hive.flushWritesSync(); return r; };
  f.owed = (c) => c.mergeReview.findings.map((x) => x.id).filter((id) => c.merges.some((m) => m.sha.startsWith(id.split('#')[0])));
  f.judge = (verdicts, by = REVIEWER) => { hive.applyReviewVerdictsMessage(by, { verdicts }); hive.flushWritesSync(); };
  f.log = () => logText(hive).trim().split('\n').map((l) => JSON.parse(l));
  f.bossMails = () => mails.filter((m) => m.to === 'god-1' || m.to === 'god' || m.to === 'boss');
  f.route = (from, msg) => {
    fs.writeFileSync(path.join(hive.root(), 'agents', from, 'outbox', 'm-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
    hive.routeOnce();
    hive.flushWritesSync();
  };
  return f;
}

const verdictsFor = (f, cards, v = 'fixed') => Object.fromEntries(cards.flatMap((c) => f.owed(c).map((id) => [id, v])));

test('ten stranded cards make one card, an eleventh joins it, and one verdicts message closes every card', async (t) => {
  const f = await floor(t);
  const ten = [...f.real, f.clone(1)];
  f.seed(ten);
  await f.restart();
  assert.equal(f.batches().length, 1);
  const batch = f.batches()[0];
  assert.equal(batch.title, 'Merge review: owed verdicts on 10 merged cards');
  assert.equal(batch.assignee, REVIEWER);
  assert.deepEqual([...batch.owedVerdictsFor].sort(), ten.map((c) => c.id).sort());
  for (const c of ten) {
    assert.ok(batch.description.includes(c.id) && batch.description.includes(c.merges.at(-1).sha), c.id);
    for (const id of f.owed(c)) assert.ok(batch.description.includes(id + ' '), id);
  }

  const eleventh = f.clone(2);
  f.seed([eleventh]);
  assert.equal(f.refuse(eleventh.id), 'refused');
  assert.equal(f.batches().length, 1);
  assert.equal(f.batches()[0].id, batch.id);
  assert.ok(f.batches()[0].owedVerdictsFor.includes(eleventh.id));
  assert.match(f.batches()[0].title, /11 merged cards/);
  assert.ok(f.batches()[0].description.includes(f.owed(eleventh)[0]));

  const all = [...ten, eleventh];
  f.route(REVIEWER, { to: 'harness', act: 'review-verdicts', subject: 'verdicts', body: { verdicts: verdictsFor(f, all) } });
  assert.deepEqual(all.filter((c) => f.card(c.id).status !== 'done').map((c) => c.id), []);
  assert.equal(f.card(batch.id).status, 'done');
  assert.deepEqual(f.bossMails(), []);
});

test('a second refusal and a second restart leave the one card as it was', async (t) => {
  const f = await floor(t);
  f.seed(f.real);
  await f.restart();
  const before = JSON.stringify(f.batches());
  for (const c of f.real) f.refuse(c.id);
  await f.restart();
  assert.equal(f.batches().length, 1);
  assert.equal(JSON.stringify(f.batches()), before);
});

test('findings the scorecard dropped still gate the close and still take a verdict', async (t) => {
  const f = await floor(t);
  const card = f.real.find((c) => c.id === 'task-20261216130633-814');
  f.seed([card]);
  assert.equal(f.refuse(card.id), 'refused');
  const [first, ...rest] = f.owed(card);
  assert.ok(rest.length > 0);
  f.judge({ [first]: 'false' });
  assert.equal(f.card(card.id).reviewVerdicts[first], 'false');
  assert.notEqual(f.card(card.id).status, 'done');
  assert.equal(f.batches()[0].status, 'todo');
  f.judge(Object.fromEntries(rest.map((id) => [id, 'fixed'])));
  assert.equal(f.card(card.id).status, 'done');
  assert.equal(f.batches()[0].status, 'done');
});

test('review_verdict takes a finding only the card holds, and still refuses an unknown one', async (t) => {
  const f = await floor(t);
  const card = f.real.find((c) => c.id === 'task-20261216130633-814');
  f.seed([card]);
  const ctx = { hiveRoot: f.hive.root(), agentId: REVIEWER, sessionCwd: f.home };
  const opts = { timeoutMs: 5000, pollMs: 5 };
  const unknown = await reviewVerdictTool({ finding: 'abcdef123#9', verdict: 'fixed' }, ctx, opts);
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown finding/);
  const [first] = f.owed(card);
  const asked = reviewVerdictTool({ finding: first, verdict: 'fixed' }, ctx, opts);
  f.hive.routeOnce();
  const landed = await asked;
  assert.ok(!landed.isError, landed.content[0].text);
  f.hive.flushWritesSync();
  assert.equal(f.card(card.id).reviewVerdicts[first], 'fixed');
});

test('a second reviewer finishing the list keeps the verdicts the first one recorded', async (t) => {
  const f = await floor(t, { reviewers: [REVIEWER, SECOND] });
  const card = f.real.find((c) => c.id === 'task-20261216130633-814');
  f.seed([card]);
  f.refuse(card.id);
  const [first, ...rest] = f.owed(card);
  f.judge({ [first]: 'false' }, REVIEWER);
  f.judge(Object.fromEntries(rest.map((id) => [id, 'fixed'])), SECOND);
  assert.equal(f.card(card.id).status, 'done');
});

test('a real verdict naming a follow-up card that does not exist keeps both cards open', async (t) => {
  const f = await floor(t);
  const card = f.real.find((c) => c.id === 'deflake-worktree-closeout-mxq54isk');
  f.seed([card]);
  f.refuse(card.id);
  const [id] = f.owed(card);
  f.judge({ [id]: { verdict: 'real', card: 'no-such-card', outOfScope: 'merged code' } });
  assert.equal(f.batches()[0].status, 'todo');
  f.seed([{ id: 'follow-up', title: 'Follow up', status: 'todo', assignee: '', dependsOn: [], createdAt: '2026-12-21T00:00:00Z' }]);
  f.judge({ [id]: { verdict: 'real', card: 'follow-up', outOfScope: 'merged code' } });
  assert.equal(f.card(card.id).status, 'done');
  assert.equal(f.batches()[0].status, 'done');
});

test('a card waiting on an approval stays open once its verdicts are in, is logged, and the owed card closes', async (t) => {
  const f = await floor(t);
  const card = { ...f.real.find((c) => c.id === 'deflake-worktree-closeout-mxq54isk') };
  f.seed([card]);
  f.refuse(card.id);
  f.hive.patchTask(card.id, { approvalRequired: true });
  f.judge(verdictsFor(f, [card]));
  assert.notEqual(f.card(card.id).status, 'done');
  assert.equal(f.batches()[0].status, 'done');
  const row = f.log().find((e) => e.kind === 'owed-verdicts-card-still-open');
  assert.equal(row?.id, card.id);
  assert.match(row.reason, /Lime's approval/);
});

test('nothing is filed for a card held after send-backs, a card owing nothing, or a floor with no reviewer seat', async (t) => {
  const f = await floor(t);
  const [a, b] = f.real;
  f.seed([{ ...a, bossTriage: { at: '2026-12-21T00:00:00Z', reason: 'held after 3 send-backs' } }, { ...b, mergeReview: { findings: [] } }]);
  await f.restart();
  f.refuse(a.id);
  assert.equal(f.batches().length, 0);

  const bare = await floor(t, { reviewers: [] });
  bare.seed([bare.real[0]]);
  bare.refuse(bare.real[0].id);
  await bare.restart();
  assert.equal(bare.batches().length, 0);
});

test('with every reviewer archived the card waits on a seat and moves to the reviewer that comes back', async (t) => {
  const f = await floor(t, { reviewers: [REVIEWER, SECOND] });
  await f.hive.setArchived(REVIEWER, true, GONE);
  await f.hive.setArchived(SECOND, true, GONE);
  f.seed([f.real[0]]);
  f.refuse(f.real[0].id);
  assert.equal(f.batches().length, 1);
  const holder = f.batches()[0].assignee;
  const other = holder === REVIEWER ? SECOND : REVIEWER;
  await f.hive.setArchived(other, false, { caller: 'act:unarchive-agent', reason: 'test fixture' });
  f.hive.requeueReviewCards();
  assert.equal(f.batches()[0].assignee, other);
  assert.equal(f.hive.reviewerLoad(other), 1);
});

test('a card added while the reviewer works on the list is mailed to that reviewer', async (t) => {
  const f = await floor(t);
  const extra = f.clone(3);
  f.seed([f.real[0]]);
  f.refuse(f.real[0].id);
  f.hive.patchTask(f.batches()[0].id, { status: 'doing' });
  f.seed([extra]);
  f.refuse(extra.id);
  const mail = f.mails.filter((m) => m.to === REVIEWER);
  assert.equal(mail.length, 1);
  assert.ok(mail[0].body.includes(extra.id));
});

test('a reviewer done on the owed card answers with what is still owed and never reaches the Boss', async (t) => {
  const f = await floor(t);
  f.seed([f.real[0]]);
  f.refuse(f.real[0].id);
  const batch = f.batches()[0];
  f.route(REVIEWER, { to: 'god', act: 'done', cardId: batch.id, subject: batch.id + ': done', body: 'all judged' });
  assert.equal(f.card(batch.id).status, 'todo');
  assert.deepEqual(f.bossMails(), []);
  const reply = f.mails.filter((m) => m.to === REVIEWER);
  assert.equal(reply.length, 1);
  for (const id of f.owed(f.real[0])) assert.ok(reply[0].body.includes(id), id);
  assert.deepEqual(fs.readdirSync(path.join(f.hive.root(), 'agents', 'god-1', 'inbox')).filter((n) => n.endsWith('.json')), []);

  const r = await finishCard({ cardId: batch.id, brief: 'b', summary: 's' }, { hiveRoot: f.hive.root(), agentId: REVIEWER, sessionCwd: f.home });
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r), /Camp closes it/);
});

test('the Boss sees a covered card as with the reviewer, and the board does not call it stranded', async (t) => {
  const f = await floor(t);
  const { renderBossDecisionView } = loadTs('src/main/taskViews.ts');
  f.seed(f.real);
  const card = f.card(f.real[0].id);
  assert.equal(reviewWait(card, f.cards(), []).kind, 'stranded');
  await f.restart();
  const batch = f.batches()[0];
  const view = renderBossDecisionView({ tasks: f.cards(), tasksPath: 'tasks.json' });
  const waiting = view.split('## In progress')[0];
  for (const c of f.real) {
    assert.ok(view.includes('`' + c.id + '` verdicts with ' + batch.id), c.id);
    assert.ok(!waiting.includes(c.id), c.id);
  }
  assert.deepEqual(reviewWait(f.card(card.id), f.cards(), []), { kind: 'reviewer', agent: REVIEWER, reviewCard: batch.id });
});
