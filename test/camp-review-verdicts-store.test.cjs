'use strict';
// Card task-20261205150225-1903: the verdicts store (stale card link, empty sha prefix, corrupt file),
// the worker route (review-verdicts outbox act) and the HiveManager paths that record merges and verdicts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { findingIdsForCard, writeReviewVerdicts, reviewVerdictsRequest, REVIEW_VERDICTS_ACT } = loadTs('src/main/reviewVerdicts.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { run, FINDINGS_FILE, VERDICTS_FILE } = require('../tools/merge-review-score.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const NOW = '2026-12-05T12:00:00.000Z';
const SHA = 'abcdef1234567890';
const card = (id, extra = {}) => ({ id, title: id, status: 'todo', priority: 'medium', dependsOn: [], createdAt: NOW, assignee: 'worker-1', project: 'PokeCamp', ...extra });
const tokens = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'r' };
const scorecard = [{ id: 'abcdef123#1', head: SHA, repo: '/r', text: 'a' }, { id: 'ffff00000#1', head: 'ffff000001111', repo: '/r', text: 'b' }];

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---- verdicts store -------------------------------------------------------

test('a verdict rewritten without a follow-up card drops the stale card link', () => {
  const root = tmpDir('rv-store-');
  try {
    writeReviewVerdicts(root, { 'abcdef123#1': { verdict: 'real', card: 'c2' } });
    writeReviewVerdicts(root, { 'abcdef123#1': 'false' });
    const got = JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8'));
    assert.deepEqual(got['abcdef123#1'], { verdict: 'false' });
  } finally { rmTree(root); }
});

test('a rewrite keeps the scorer\'s missed flag but not a card the verdict no longer names', () => {
  const root = tmpDir('rv-store-');
  try {
    fs.writeFileSync(path.join(root, 'merge-review-verdicts.json'), JSON.stringify({ 'abcdef123#1': { verdict: 'real', missed: true, card: 'old' } }));
    writeReviewVerdicts(root, { 'abcdef123#1': 'fixed' });
    const got = JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8'));
    assert.deepEqual(got['abcdef123#1'], { verdict: 'fixed', missed: true });
  } finally { rmTree(root); }
});

test('a corrupt verdicts file is preserved byte for byte and the write fails loudly', () => {
  const root = tmpDir('rv-store-');
  try {
    const file = path.join(root, 'merge-review-verdicts.json');
    const corrupt = '{"abcdef123#1": {"verdict": "real"';
    fs.writeFileSync(file, corrupt);
    assert.throws(() => writeReviewVerdicts(root, { 'abcdef123#2': 'false' }), /unreadable/);
    assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
  } finally { rmTree(root); }
});

test('an unjudged verdict removes the entry; a missing file is a new file', () => {
  const root = tmpDir('rv-store-');
  try {
    writeReviewVerdicts(root, { 'abcdef123#1': 'real' });
    writeReviewVerdicts(root, { 'abcdef123#1': 'unjudged' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8')), {});
  } finally { rmTree(root); }
});

// ---- sha matching ----------------------------------------------------------

test('a card whose merge sha is empty matches no finding', () => {
  const root = tmpDir('rv-sha-');
  try {
    fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify(scorecard));
    assert.deepEqual(findingIdsForCard(root, { id: 'x', merges: [{ sha: '', repo: '/r', target: 't' }] }), []);
  } finally { rmTree(root); }
});

test('a finding whose head is empty matches no merge', () => {
  const root = tmpDir('rv-sha-');
  try {
    fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ id: 'empty#1', head: '', repo: '/r', text: 'a' }]));
    assert.deepEqual(findingIdsForCard(root, { id: 'x', merges: [{ sha: SHA, repo: '/r', target: 't' }] }), []);
  } finally { rmTree(root); }
});

test('a short sha prefix below the minimum length matches no finding', () => {
  const root = tmpDir('rv-sha-');
  try {
    fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify(scorecard));
    assert.deepEqual(findingIdsForCard(root, { id: 'x', merges: [{ sha: 'a', repo: '/r', target: 't' }] }), []);
    assert.deepEqual(findingIdsForCard(root, { id: 'x', merges: [{ sha: 'abc', repo: '/r', target: 't' }] }), []);
  } finally { rmTree(root); }
});

// ---- worker route ----------------------------------------------------------

test('the review-verdicts act validates ids and values before anything is written', () => {
  assert.equal(REVIEW_VERDICTS_ACT, 'review-verdicts');
  const ids = ['abcdef123#1', 'ffff00000#1'];
  const ok = reviewVerdictsRequest({ verdicts: { 'abcdef123#1': { verdict: 'real', missed: true }, 'ffff00000#1': 'false' } }, ids);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.verdicts, { 'abcdef123#1': { verdict: 'real', missed: true }, 'ffff00000#1': 'false' });
  assert.equal(reviewVerdictsRequest({ verdicts: { 'nope#1': 'false' } }, ids).ok, false);
  assert.equal(reviewVerdictsRequest({ verdicts: { 'abcdef123#1': 'maybe' } }, ids).ok, false);
  assert.equal(reviewVerdictsRequest({ verdicts: { 'abcdef123#1': { verdict: 'real' } } }, ids).ok, false, 'a real finding needs its follow-up card or fixed');
  assert.equal(reviewVerdictsRequest({ verdicts: 'x' }, ids).ok, false);
  assert.equal(reviewVerdictsRequest({ verdicts: {} }, ids).ok, false);
});

test('the scorer set routes the verdict into the agent outbox and never writes the hive root', () => {
  const root = tmpDir('rv-score-root-');
  const agentDir = tmpDir('rv-score-agent-');
  try {
    fs.writeFileSync(path.join(root, FINDINGS_FILE), JSON.stringify(scorecard));
    const lines = [];
    assert.equal(run(['set', 'abcdef123#1', 'real', '--missed'], root, (l) => lines.push(l), path.join(agentDir, 'outbox')), 0);
    assert.equal(fs.existsSync(path.join(root, VERDICTS_FILE)), false, 'the hive root stays read-only to workers');
    const files = fs.readdirSync(path.join(agentDir, 'outbox'));
    assert.equal(files.length, 1);
    const msg = JSON.parse(fs.readFileSync(path.join(agentDir, 'outbox', files[0]), 'utf8'));
    assert.equal(msg.to, 'harness');
    assert.equal(msg.act, REVIEW_VERDICTS_ACT);
    assert.deepEqual(msg.body, { verdicts: { 'abcdef123#1': { verdict: 'real', missed: true } } });
    assert.equal(run(['set', 'nope#1', 'real'], root, () => {}, path.join(agentDir, 'outbox')), 1);
    assert.equal(run(['set', 'abcdef123#1', 'maybe'], root, () => {}, path.join(agentDir, 'outbox')), 2);
  } finally { rmTree(root); rmTree(agentDir); }
});

test('the scorer set refuses a real verdict with neither --missed nor --card, and queues one that has either', () => {
  const root = tmpDir('rv-score-rule-');
  const agentDir = tmpDir('rv-score-rule-agent-');
  try {
    fs.writeFileSync(path.join(root, FINDINGS_FILE), JSON.stringify(scorecard));
    const outbox = path.join(agentDir, 'outbox');
    const lines = [];
    assert.equal(run(['set', 'abcdef123#1', 'real'], root, (l) => lines.push(l), outbox), 2);
    assert.match(lines.join('\n'), /--missed|--card/);
    assert.equal(fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0, 0, 'a refused verdict is not queued');
    assert.equal(run(['set', 'abcdef123#1', 'real', '--card', 'c2'], root, () => {}, outbox), 2, 'a follow-up card needs its out-of-scope reason');
    assert.equal(fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0, 0);
    assert.equal(run(['set', 'abcdef123#1', 'real', '--card', 'c2', '--out-of-scope', 'lies outside the card'], root, () => {}, outbox), 0);
    const [queued] = fs.readdirSync(outbox);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outbox, queued), 'utf8')).body, { verdicts: { 'abcdef123#1': { verdict: 'real', card: 'c2', outOfScope: 'lies outside the card' } } });
    assert.equal(run(['set', 'ffff00000#1', 'false'], root, () => {}, outbox), 0, 'a non-real verdict needs no follow-up');
  } finally { rmTree(root); rmTree(agentDir); }
});

test('the scorer set refuses to run without an agent outbox', () => {
  const root = tmpDir('rv-score-root-');
  try {
    fs.writeFileSync(path.join(root, FINDINGS_FILE), JSON.stringify(scorecard));
    const lines = [];
    assert.equal(run(['set', 'abcdef123#1', 'real'], root, (l) => lines.push(l), undefined), 2);
    assert.match(lines.join('\n'), /AGENT_DIR/);
  } finally { rmTree(root); }
});

// ---- HiveManager paths -----------------------------------------------------

async function floor(t, tasks, { reviewer = false } = {}) {
  const home = tmpDir('rv-hive-');
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider: 'claude', cwd: home });
  if (reviewer) await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.writeTasks(tasks);
  const hiveRoot = path.join(home, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'merge-review-scorecard.json'), JSON.stringify(scorecard));
  const send = (act, body, sender, receiptId) => {
    const out = path.join(hiveRoot, 'agents', sender, 'outbox', `t-${Math.random().toString(36).slice(2)}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ to: 'harness', act, body, ...(receiptId ? { receiptId } : {}) }));
    hive.routeOnce();
  };
  const inboxOf = (id) => {
    const dir = path.join(hiveRoot, 'agents', id, 'inbox');
    return fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
      : [];
  };
  const receiptOf = (sender, rid) => JSON.parse(fs.readFileSync(path.join(hiveRoot, 'agents', sender, 'outbox', '.receipts', `${rid}.json`), 'utf8'));
  return {
    hive, send, hiveRoot, home, inboxOf, receiptOf,
    get: (id) => hive.tasks().tasks.find((c) => c.id === id),
    verdictsFile: () => path.join(hiveRoot, 'merge-review-verdicts.json'),
    verdicts: () => JSON.parse(fs.readFileSync(path.join(hiveRoot, 'merge-review-verdicts.json'), 'utf8'))
  };
}

const SCORER_TITLE = 'Merge review b227e9f7b (1903) follow-ups';

test('a worker holding an open merge-review card writes verdicts through the harness', async (t) => {
  const f = await floor(t, [card('c1', { title: SCORER_TITLE, status: 'blocked', merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }] })]);
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'abcdef123#1': { verdict: 'real', missed: true, card: 'c1', outOfScope: 'out of scope' } } }, 'worker-1', 'rid-ok');
  assert.deepEqual(f.verdicts()['abcdef123#1'], { verdict: 'real', missed: true, card: 'c1', outOfScope: 'out of scope' });
  assert.equal(f.receiptOf('worker-1', 'rid-ok').outcome, 'applied');
});

test('a worker with no open merge-review card cannot overwrite verdicts; it gets a receipt and a mailed refusal', async (t) => {
  const f = await floor(t, [card('c1', { status: 'blocked' })]);
  fs.writeFileSync(f.verdictsFile(), JSON.stringify({ 'abcdef123#1': { verdict: 'false' } }));
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'abcdef123#1': 'fixed' } }, 'worker-1', 'rid-auth');
  assert.deepEqual(f.verdicts(), { 'abcdef123#1': { verdict: 'false' } }, 'the existing verdict is untouched');
  const receipt = f.receiptOf('worker-1', 'rid-auth');
  assert.equal(receipt.outcome, 'refused');
  assert.match(receipt.reason, /Boss|merge review/i);
  assert.ok(f.inboxOf('worker-1').some((m) => /review-verdicts refused/.test(m) && /Boss|merge review/i.test(m)), 'the sender is mailed the refusal');
});

test('the Boss may send review-verdicts without holding a card', async (t) => {
  const f = await floor(t, [card('c1')]);
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'ffff00000#1': 'false' } }, 'god-1', 'rid-boss');
  assert.deepEqual(f.verdicts(), { 'ffff00000#1': { verdict: 'false' } });
});

test('a worker review-verdicts message naming an unknown finding writes nothing, gets a failed receipt and a mailed refusal', async (t) => {
  const f = await floor(t, [card('c1', { title: SCORER_TITLE })]);
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'nope#9': 'false' } }, 'worker-1', 'rid-unknown');
  assert.equal(fs.existsSync(f.verdictsFile()), false);
  const receipt = f.receiptOf('worker-1', 'rid-unknown');
  assert.equal(receipt.outcome, 'refused');
  assert.match(receipt.reason, /unknown finding nope#9/);
  assert.ok(f.inboxOf('worker-1').some((m) => /review-verdicts refused/.test(m) && /unknown finding nope#9/.test(m)));
});

test('a Boss done whose verdicts file is unreadable still closes the card and logs the failed write', async (t) => {
  const f = await floor(t, [card('c1', {
    status: 'blocked', notes: 'awaiting boss merge', assignee: 'worker-1', tokens,
    merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }]
  })]);
  const corrupt = '{"abcdef123#1": {"verdict": "real"';
  fs.writeFileSync(f.verdictsFile(), corrupt);
  f.send('task-patch', { id: 'c1', status: 'done', merge: false, reviewVerdicts: { 'ffff00000#1': 'false' } }, 'god-1');
  assert.equal(f.get('c1').status, 'done');
  assert.equal(fs.readFileSync(f.verdictsFile(), 'utf8'), corrupt, 'the unreadable file is not overwritten');
  await f.hive.flushWrites();
  const log = logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.kind === 'review-verdicts' && e.from === 'god-1' && e.cardId === 'c1' && e.ok === false && /unreadable/.test(e.reason)));
});

test('with a reviewer on the floor, only its review-verdicts message is written; a worker\'s is refused and writes nothing', async (t) => {
  const f = await floor(t, [card('c1')], { reviewer: true });
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'abcdef123#1': 'false' } }, 'worker-1');
  assert.equal(fs.existsSync(f.verdictsFile()), false, 'the refused verdicts are not written');
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'abcdef123#1': 'fixed' } }, 'sprig');
  assert.deepEqual(f.verdicts(), { 'abcdef123#1': { verdict: 'fixed' } });
});

test('a Boss done patch carrying reviewVerdicts writes the verdicts file', async (t) => {
  const f = await floor(t, [card('c1', {
    status: 'blocked', notes: 'awaiting boss merge', assignee: 'worker-1', tokens,
    merges: [{ sha: SHA, repo: '/r', target: 'lime/local' }]
  })]);
  f.send('task-patch', { id: 'c1', status: 'done', merge: false, reviewVerdicts: { 'abcdef123#1': 'false', 'ffff00000#1': 'fixed' } }, 'god-1');
  assert.equal(f.get('c1').status, 'done');
  assert.deepEqual(f.verdicts(), { 'abcdef123#1': { verdict: 'false' }, 'ffff00000#1': { verdict: 'fixed' } });
});

test('a merge recorded on a card appends its typed link, once, and the close then sees the findings', async (t) => {
  const f = await floor(t, [card('c1', { status: 'blocked', notes: 'awaiting boss merge' })]);
  f.hive.recordCardMerge('c1', { sha: SHA, repo: '/r', target: 'lime/local' });
  f.hive.recordCardMerge('c1', { sha: SHA, repo: '/r', target: 'lime/local' });
  assert.deepEqual(f.get('c1').merges, [{ sha: SHA, repo: '/r', target: 'lime/local' }]);
  assert.deepEqual(findingIdsForCard(f.hiveRoot, f.get('c1')), ['abcdef123#1']);
});

// ---- scorer flags and the Boss's outbox ------------------------------------

test('the scorer refuses a real verdict with neither --missed nor --card and queues nothing', () => {
  const root = tmpDir('rv-score-root-');
  const agentDir = tmpDir('rv-score-agent-');
  try {
    fs.writeFileSync(path.join(root, FINDINGS_FILE), JSON.stringify(scorecard));
    const lines = [];
    assert.equal(run(['set', 'abcdef123#1', 'real'], root, (l) => lines.push(l), path.join(agentDir, 'outbox')), 2);
    assert.match(lines.join('\n'), /--missed/);
    assert.equal(fs.existsSync(path.join(agentDir, 'outbox')), false, 'nothing is queued');
  } finally { rmTree(root); rmTree(agentDir); }
});

test('the scorer queues a real verdict that names its follow-up card and its outOfScope reason (card 2409)', () => {
  const root = tmpDir('rv-score-root-');
  const agentDir = tmpDir('rv-score-agent-');
  try {
    fs.writeFileSync(path.join(root, FINDINGS_FILE), JSON.stringify(scorecard));
    const lines = [];
    assert.equal(run(['set', 'abcdef123#1', 'real', '--card', 'c2'], root, (l) => lines.push(l), path.join(agentDir, 'outbox')), 2, 'a follow-up card needs --out-of-scope');
    assert.match(lines.join('\n'), /--out-of-scope/);
    assert.equal(fs.existsSync(path.join(agentDir, 'outbox')), false, 'nothing is queued');
    assert.equal(run(['set', 'abcdef123#1', 'real', '--card', 'c2', '--out-of-scope', 'lives in GT'], root, () => {}, path.join(agentDir, 'outbox')), 0);
    const [file] = fs.readdirSync(path.join(agentDir, 'outbox'));
    const msg = JSON.parse(fs.readFileSync(path.join(agentDir, 'outbox', file), 'utf8'));
    assert.deepEqual(msg.body, { verdicts: { 'abcdef123#1': { verdict: 'real', card: 'c2', outOfScope: 'lives in GT' } } });
    assert.equal(run(['set', 'abcdef123#1', 'real', '--card'], root, () => {}, path.join(agentDir, 'outbox')), 2, '--card needs a value');
    assert.equal(run(['set', 'abcdef123#1', 'false'], root, () => {}, path.join(agentDir, 'outbox')), 0, 'a non-real verdict needs no flag');
  } finally { rmTree(root); rmTree(agentDir); }
});

test('a Boss (god) review-verdicts message is applied, not bounced to the Boss', async (t) => {
  const f = await floor(t, [card('c1')]);
  f.send(REVIEW_VERDICTS_ACT, { verdicts: { 'abcdef123#1': 'false' } }, 'god-1');
  assert.deepEqual(f.verdicts(), { 'abcdef123#1': { verdict: 'false' } });
  assert.equal(f.hive.inbox('god-1').length, 0, 'no undeliverable bounce comes back to the Boss');
});
