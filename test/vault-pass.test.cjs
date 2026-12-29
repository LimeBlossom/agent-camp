'use strict';

/**
 * The keeper stage of a card: a card that merged work goes to the vault keeper when it closes, whole and one card at
 * a time, and the keeper's verdict lands on the card.
 */

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { VAULT_PASS_MAX_STARTS, VAULT_PASS_START_GAP_MS, closedWithMerges, newMergeLinks, nextVaultPass, pendingPassFor, vaultPassBrief, vaultPassRequest } = loadTs('src/main/vaultPass.ts');
const { campTempDir } = loadTs('src/main/campTempDir.ts');
const { startPromptText } = loadTs('src/shared/dormantWake.ts');
const { planArchiveSweep } = loadTs('src/shared/doneArchivePlan.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { WORKER_MCP_TOOLS, handleWorkerToolCall, workerToolsFor } = loadTs('src/main/workerTools.ts');

const SHA = '3ebf00bc783f52b0ca9a6592735517f737bfa059';
const LINK = { sha: SHA, repo: '/repos/game', target: 'master' };
const SECOND = { sha: 'abcdef1234567', repo: '/repos/game', target: 'master' };
const NOW = '2026-12-19T14:37:38.375Z';
const LATER = '2026-12-19T15:00:00.000Z';
const OPEN = {
  id: 'task-1',
  title: 'WWR: Frozen units slide (Lime 1B)',
  project: 'WWR',
  status: 'doing',
  description: 'Lime ruled that a pushed Frozen unit slides.\nRules:\n1. no cap',
  merges: [LINK]
};
const CARD = { ...OPEN, status: 'done' };
const KEEPER = 'keeper-1';
const VERDICT = 'written WWR Current Rules 0d02a60';

async function floor(t, tasks, o = {}) {
  const home = campTempDir('vault-pass');
  t.after(() => rmTree(home));
  const root = path.join(home, 'hive');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: KEEPER, name: 'Fennekin', provider: 'claude', cwd: home, role: 'Vault Keeper' });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  if (o.keeper !== null) {
    fs.mkdirSync(path.join(root, 'vault-inbox'), { recursive: true });
    fs.writeFileSync(path.join(root, 'vault-inbox', 'KEEPER'), (o.keeper ?? KEEPER) + '\n');
  }
  const card = (id) => JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')).tasks.find((c) => c.id === id);
  const wakes = () => {
    const dir = path.join(root, 'wake-requests');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort() : [];
  };
  const takeWake = () => fs.rmSync(path.join(root, 'wake-requests', KEEPER + '.json'), { force: true });
  const wakeReason = () => { try { return JSON.parse(fs.readFileSync(path.join(root, 'wake-requests', KEEPER + '.json'), 'utf8')).reason; } catch { return undefined; } };
  const startText = () => hive.vaultPassStartText(KEEPER, wakeReason());
  const log = async (kind) => {
    await hive.flushWrites();
    return logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
  };
  return { hive, home, root, card, wakes, takeWake, wakeReason, startText, log };
}

function routed(t, f) {
  // The harness routes the keeper's outbox while the tool waits for its receipt.
  const timer = setInterval(() => { try { f.hive.routeOnce(); } catch { /* next tick */ } }, 10);
  t.after(() => clearInterval(timer));
  return (agentId, args) => handleWorkerToolCall('vault_pass', args, { hiveRoot: f.root, agentId, cwd: f.home }, { timeoutMs: 5000, pollMs: 10, graceMs: 100 });
}

test('newMergeLinks returns only the links the card did not hold before', () => {
  assert.deepEqual(newMergeLinks({ merges: [LINK] }, { merges: [LINK, SECOND] }), [SECOND]);
  assert.deepEqual(newMergeLinks({}, { merges: [LINK] }), [LINK]);
  assert.deepEqual(newMergeLinks({ merges: [{ ...LINK, sha: SHA.toUpperCase() }] }, { merges: [LINK] }), []);
  assert.deepEqual(newMergeLinks({ merges: [LINK] }, { merges: [{ ...LINK, repo: '/repos/other' }] }), [{ ...LINK, repo: '/repos/other' }]);
  assert.deepEqual(newMergeLinks({ merges: [LINK] }, {}), []);
});

test('closedWithMerges is true for a close of a merged card and for a merge onto a closed card', () => {
  assert.equal(closedWithMerges(OPEN, CARD), true, 'merged first, closed now');
  assert.equal(closedWithMerges({ ...CARD, merges: [] }, CARD), true, 'closed first, merged now');
  assert.equal(closedWithMerges({ ...OPEN, merges: [] }, OPEN), false, 'a merge on an open card waits for the close');
  assert.equal(closedWithMerges(CARD, { ...CARD, notes: 'later note' }), false, 'a later patch on a closed card');
  assert.equal(closedWithMerges({ ...OPEN, merges: [] }, { ...CARD, merges: [] }), false, 'a close with nothing merged');
});

test('pendingPassFor queues a close once per newest merge', () => {
  assert.deepEqual(pendingPassFor(OPEN, CARD, NOW), { state: 'pending', sha: SHA, at: NOW });
  assert.equal(pendingPassFor({ ...OPEN, merges: [] }, OPEN, NOW), null, 'the card is still open');
  assert.equal(pendingPassFor(CARD, { ...CARD, notes: 'later note' }, NOW), null, 'a later patch on a closed card');

  const done = { state: 'done', sha: SHA, at: NOW, verdict: 'cut nothing new', doneAt: NOW };
  assert.equal(pendingPassFor({ ...OPEN, vaultPass: done }, { ...CARD, vaultPass: done }, LATER), null, 'a reopen and close with no new merge');
  assert.deepEqual(pendingPassFor({ ...CARD, vaultPass: done }, { ...CARD, merges: [LINK, SECOND], vaultPass: done }, LATER),
    { state: 'pending', sha: SECOND.sha, at: LATER }, 'a merge after the verdict queues the card again');

  const waiting = { state: 'pending', sha: SHA, at: NOW, sentAt: NOW };
  assert.deepEqual(pendingPassFor({ ...CARD, vaultPass: waiting }, { ...CARD, merges: [LINK, SECOND], vaultPass: waiting }, LATER),
    { state: 'pending', sha: SECOND.sha, at: NOW }, 'a merge while it waits keeps its place and is sent again');
});

test('nextVaultPass picks the oldest waiting card and leaves a recent start time to come up', () => {
  const now = Date.parse(LATER);
  const pass = (at, extra) => ({ state: 'pending', sha: SHA, at, ...extra });
  const a = { id: 'a', vaultPass: pass(NOW) };
  const b = { id: 'b', vaultPass: pass(LATER) };
  const o = { now };
  assert.equal(nextVaultPass([b, a], o).card.id, 'a', 'oldest first, whatever the ledger order');
  assert.equal(nextVaultPass([{ id: 'x' }, { id: 'y', vaultPass: { ...pass(NOW), state: 'done' } }], o), null, 'nothing waits');

  const fresh = { id: 'a', vaultPass: pass(NOW, { sentAt: new Date(now - 1000).toISOString(), attempts: 1 }) };
  assert.equal(nextVaultPass([fresh, b], o), null, 'a start moments ago may still be coming up: the next card waits behind it');
  const dead = { id: 'a', vaultPass: pass(NOW, { sentAt: new Date(now - VAULT_PASS_START_GAP_MS).toISOString(), attempts: 1 }) };
  assert.equal(nextVaultPass([dead, b], o).card.id, 'a', 'no verdict and the gap has passed: a fresh start on the same card');
  const spent = { id: 'a', vaultPass: pass(NOW, { sentAt: NOW, attempts: VAULT_PASS_MAX_STARTS }) };
  assert.equal(nextVaultPass([spent, b], o).card.id, 'b', 'a card that used every start is left pending and the queue moves on');
});

test('vaultPassBrief carries the merges, the whole card and how to answer', () => {
  const long = 'x'.repeat(5000);
  const body = vaultPassBrief({
    ...CARD,
    merges: [LINK, { ...SECOND, target: '' }],
    humanQA: [
      { q: 'Slide past the edge?', a: 'No, stop at the wall.', askedAt: '2026-12-18T20:00:00.000Z', answeredAt: '2026-12-19T01:00:00.000Z' },
      { q: 'Still open?' }
    ],
    notes: 'Lesson: the push test needs a seeded board.\n' + long,
    bossNotes: [{ at: '2026-12-18T00:00:00.000Z', text: 'Lime wants this before the demo.' }],
    result: 'Frozen units now slide when pushed.',
    results: [{ text: 'Checked on the ice board.' }],
    brief: 'Decision: reuse the knockback path.'
  });
  assert.ok(body.startsWith('Card task-1 "WWR: Frozen units slide (Lime 1B)" (project WWR) closed after merging commit ' + SHA + ' into master in /repos/game; commit abcdef1234567 in /repos/game.'));
  assert.match(body, /call your camp tool mcp__camp__vault_pass with id "task-1" and a one-line verdict: "written <note> <commit sha>", "known /);
  const heads = body.split('\n').filter((l) => l.startsWith('## '));
  assert.deepEqual(heads, ['## Description', "## Lime's answers", '## Worker notes', '## Boss notes', '## Results', '## Handoff brief']);
  assert.ok(body.includes('## Description\n\nLime ruled that a pushed Frozen unit slides.\nRules:\n1. no cap\n'), 'the description is kept whole, line breaks and all');
  assert.ok(body.includes('Asked (2026-12-18): Slide past the edge?\n\nLime answered (2026-12-19): No, stop at the wall.'));
  assert.ok(!body.includes('Still open?'), 'a question Lime has not answered is no ruling');
  assert.ok(body.includes('Lesson: the push test needs a seeded board.\n' + long + '\n'), 'long notes are not cut');
  assert.ok(body.includes('## Results\n\nFrozen units now slide when pushed.\n\nChecked on the ice board.\n'));
  assert.ok(body.endsWith('## Handoff brief\n\nDecision: reuse the knockback path.\n'));

  const bare = vaultPassBrief({ id: 'task-2', status: 'done', merges: [LINK] });
  assert.match(bare, /\(project unknown\)/);
  assert.doesNotMatch(bare, /## /);
});

test('vaultPassRequest takes the three keeper verdicts on one line and nothing else', () => {
  for (const verdict of [VERDICT, 'known Game Design Stances already holds the ruling', 'cut build plumbing, nothing a later session needs']) {
    assert.deepEqual(vaultPassRequest({ id: ' task-1 ', verdict }), { ok: true, id: 'task-1', verdict });
  }
  for (const body of [{ verdict: VERDICT }, { id: 'task-1' }, null, { id: 'task-1', verdict: 'looks fine' }, { id: 'task-1', verdict: 'written a note with no commit' },
    { id: 'task-1', verdict: 'cut one\nknown two' }, { id: 'task-1', verdict: 'cut ' + 'x'.repeat(600) }]) {
    assert.equal(vaultPassRequest(body).ok, false, JSON.stringify(body).slice(0, 80));
  }
});

test('patchTask queues the card for the keeper at the close, in either order, and a reopen takes it back', async (t) => {
  const f = await floor(t, [{ ...OPEN, merges: undefined }, { ...OPEN, id: 'task-2', title: 'Closed before its merge', merges: undefined }]);

  assert.equal(f.hive.patchTask('task-1', { merges: [LINK] }), true);
  assert.equal(f.card('task-1').vaultPass, undefined, 'the merge alone queues nothing: the card is still open');
  assert.equal(f.hive.patchTask('task-1', { status: 'done', result: 'Frozen units now slide when pushed.' }), true);
  const queued = f.card('task-1').vaultPass;
  assert.deepEqual({ state: queued.state, sha: queued.sha }, { state: 'pending', sha: SHA });
  assert.equal(f.hive.patchTask('task-1', { notes: 'after the close' }), true);
  assert.deepEqual(f.card('task-1').vaultPass, queued, 'a later patch on the closed card changes nothing');

  assert.equal(f.hive.patchTask('task-2', { status: 'done', result: 'Closed first.' }), true);
  assert.equal(f.card('task-2').vaultPass, undefined, 'a close with nothing merged queues nothing');
  assert.equal(f.hive.patchTask('task-2', { merges: [SECOND] }), true);
  assert.equal(f.card('task-2').vaultPass.sha, SECOND.sha, 'a merge recorded after the close queues the card then');

  assert.equal(f.hive.patchTask('task-1', { status: 'todo' }), true);
  assert.equal(f.card('task-1').vaultPass, undefined, 'a reopened card leaves the queue');
  assert.equal(f.hive.patchTask('task-1', { status: 'done' }), true);
  assert.equal(f.card('task-1').vaultPass.state, 'pending', 'and joins it again when it closes');

  assert.deepEqual((await f.log('vault-pass-queued')).map((e) => e.id), ['task-1', 'task-2', 'task-1']);
});

test('patchTask queues nothing in a hive with no keeper, or one the registry does not know', async (t) => {
  for (const keeper of [null, 'ghost-9']) {
    const f = await floor(t, [OPEN], { keeper });
    assert.equal(f.hive.patchTask('task-1', { status: 'done' }), true);
    assert.equal(f.card('task-1').status, 'done');
    assert.equal(f.card('task-1').vaultPass, undefined, String(keeper));
    assert.equal(f.hive.pumpVaultPasses(), null);
  }
});

function twoClosed(t) {
  return floor(t, [OPEN, { ...OPEN, id: 'task-2', title: 'Second card', merges: [SECOND] }]).then((f) => {
    f.live = false;
    f.hive.livePtyCheck = () => f.live;
    f.hive.patchTask('task-1', { status: 'done' });
    f.hive.patchTask('task-2', { status: 'done' });
    return f;
  });
}

test('the pump starts a dormant keeper fresh on the oldest closed card and never on a live one', async (t) => {
  const f = await twoClosed(t);
  assert.deepEqual(f.wakes(), [], 'the close itself starts nothing');

  f.hive.closingTimeSource = () => true;
  assert.equal(f.hive.pumpVaultPasses(), null, 'nothing starts during closing time');
  f.hive.closingTimeSource = () => false;

  f.live = true;
  assert.equal(f.hive.pumpVaultPasses(), null, 'a keeper with a live session is left alone');
  assert.deepEqual(f.wakes(), []);
  f.live = false;

  assert.equal(f.hive.pumpVaultPasses(), 'task-1');
  assert.deepEqual(f.wakes(), [KEEPER + '.json']);
  const pass = f.card('task-1').vaultPass;
  assert.deepEqual([pass.state, pass.attempts, !!pass.sentAt], ['pending', 1, true]);
  assert.equal(f.card('task-2').vaultPass.sentAt, undefined);
  assert.match(f.startText(), /^Card task-1 "WWR: Frozen units slide \(Lime 1B\)"/);
  assert.match(f.startText(), /## Description\n\nLime ruled that a pushed Frozen unit slides\./);
  assert.doesNotMatch(f.startText(), /Second card/, 'the start prompt holds one card');
  assert.equal(f.hive.pumpVaultPasses({ now: Date.now() + 1000 * 60 * 60 }), null, 'a start already queued is not queued twice');
  assert.equal(f.card('task-1').vaultPass.attempts, 1);
  assert.equal(f.hive.vaultPassStartText('w1', f.wakeReason()), null, 'only the keeper is started on a card');
  assert.equal(f.hive.vaultPassStartText(KEEPER, undefined), null, 'a wake with no reason carries no card');
  assert.equal(f.hive.vaultPassStartText(KEEPER, 'Boss: check the WWR notes'), null, 'a Boss wake carries no card, even with a pass waiting');
  assert.deepEqual((await f.log('vault-pass-started')).map((e) => [e.id, e.to, e.attempt]), [['task-1', KEEPER, 1]]);
});

test('the keeper start prompt is the closed card, and it still reads for a keeper with nothing else', async (t) => {
  const f = await twoClosed(t);
  f.hive.pumpVaultPasses();
  const prompt = startPromptText({ isGod: false, memoryPath: '/m.md', archivePath: '/a.md', memoryChars: 0, myTasksPath: '/t.md', tasksPath: '/j.json', inboxDir: '/in', tasks: [], messages: [], vaultPass: f.startText() });
  assert.match(prompt, /Your work: a closed card for its vault pass\.\nCard task-1 /);
  assert.doesNotMatch(prompt, /Nothing is assigned to you yet/);
  assert.match(prompt, /Your session ends when the verdict is recorded/);
});

test('a dead keeper session without a verdict restarts fresh on the same card, then gives up after the cap', async (t) => {
  const f = await twoClosed(t);
  const t0 = Date.now();
  assert.equal(f.hive.pumpVaultPasses({ now: t0 }), 'task-1');
  f.hive.patchTask('task-1', { vaultPass: { ...f.card('task-1').vaultPass, sentAt: new Date().toISOString() } });
  f.takeWake();
  assert.equal(f.hive.pumpVaultPasses({ now: t0 + VAULT_PASS_START_GAP_MS - 1000 }), null, 'a crash loop waits out the gap');
  for (let n = 2; n <= VAULT_PASS_MAX_STARTS; n++) {
    assert.equal(f.hive.pumpVaultPasses({ now: t0 + n * VAULT_PASS_START_GAP_MS }), 'task-1', 'start ' + n);
    assert.equal(f.card('task-1').vaultPass.attempts, n);
    assert.equal(f.card('task-1').vaultPass.state, 'pending', 'no verdict: the card stays pending');
    assert.match(f.startText(), /^Card task-1 /, 'the new session is on the same card');
    f.takeWake();
  }
  assert.equal(f.hive.pumpVaultPasses({ now: t0 + 10 * VAULT_PASS_START_GAP_MS }), 'task-2', 'task-1 used every start: the queue moves on');
});

test('a pump wake held past the start gap still starts the keeper on its card, and a verdict empties it', async (t) => {
  const f = await twoClosed(t);
  assert.equal(f.hive.pumpVaultPasses(), 'task-1');
  const reason = f.wakeReason();
  f.hive.patchTask('task-1', { vaultPass: { ...f.card('task-1').vaultPass, sentAt: new Date(Date.now() - 10 * VAULT_PASS_START_GAP_MS).toISOString() } });
  assert.match(f.hive.vaultPassStartText(KEEPER, reason), /^Card task-1 /, 'held by closing time or a limit wait: still the same card');
  f.hive.patchTask('task-1', { vaultPass: { ...f.card('task-1').vaultPass, state: 'done', verdict: 'known x' } });
  assert.equal(f.hive.vaultPassStartText(KEEPER, reason), null, 'the card has its verdict: nothing to start on');
});

test('only the keeper is offered vault_pass', async (t) => {
  const f = await floor(t, []);
  assert.ok(workerToolsFor(f.root, KEEPER).some((x) => x.name === 'vault_pass'));
  assert.ok(!workerToolsFor(f.root, 'w1').some((x) => x.name === 'vault_pass'));
  assert.equal(workerToolsFor(f.root, 'w1'), WORKER_MCP_TOOLS, 'a plain worker lists the shared tools unchanged');
});

test('the keeper records a verdict through the tool: it lands on the card, the session ends, and the next card starts a new one', async (t) => {
  const f = await twoClosed(t);
  const call = routed(t, f);
  const parked = [];
  f.hive.vaultKeeperParker = (id) => parked.push(id);
  assert.equal(f.hive.pumpVaultPasses(), 'task-1');
  f.takeWake();
  f.live = true;

  const res = await call(KEEPER, { id: 'task-1', verdict: VERDICT });
  assert.notEqual(res.isError, true, res.content[0].text);
  const pass = f.card('task-1').vaultPass;
  assert.deepEqual({ state: pass.state, verdict: pass.verdict, sha: pass.sha }, { state: 'done', verdict: VERDICT, sha: SHA });
  assert.ok(pass.doneAt);
  assert.deepEqual(parked, [KEEPER], 'the verdict ends the keeper session');
  assert.deepEqual(f.wakes(), [], 'and the next card is not handed to the live session');
  assert.equal(f.card('task-2').vaultPass.sentAt, undefined);

  assert.equal(f.hive.pumpVaultPasses(), null, 'still alive: not started again');
  f.live = false;
  assert.equal(f.hive.pumpVaultPasses(), 'task-2', 'parked: the next card starts a new session');
  assert.deepEqual(f.wakes(), [KEEPER + '.json']);
  assert.match(f.startText(), /^Card task-2 /);
  assert.doesNotMatch(f.startText(), /task-1/, 'nothing of the previous card is in the new start');

  const again = await call(KEEPER, { id: 'task-1', verdict: VERDICT });
  assert.equal(again.isError, true);
  assert.match(again.content[0].text, /no vault pass waiting/);
  const missing = await call(KEEPER, { id: 'task-404', verdict: VERDICT });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /no live card task-404/);
});

test('a bad verdict and a non-keeper are refused, by the tool and by the harness', async (t) => {
  const f = await floor(t, [OPEN]);
  const call = routed(t, f);
  f.hive.patchTask('task-1', { status: 'done' });

  const bad = await call(KEEPER, { id: 'task-1', verdict: 'looks fine' });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /nothing was queued/);
  const worker = await call('w1', { id: 'task-1', verdict: VERDICT });
  assert.equal(worker.isError, true);
  assert.match(worker.content[0].text, /for the vault keeper/);

  f.hive.applyVaultPassMessage('w1', { id: 'task-1', verdict: VERDICT });
  assert.equal(f.card('task-1').vaultPass.state, 'pending', 'a hand-written message from another agent changes nothing');
  const rows = await f.log('vault-pass');
  assert.deepEqual(rows.map((e) => [e.from, e.ok, e.reason]), [['w1', false, 'only the vault keeper records a vault pass']]);
});

test('a card that waits for the keeper stays in the live ledger', () => {
  const old = '2026-12-01T00:00:00.000Z';
  const now = Date.parse(LATER);
  const waiting = { id: 'a', status: 'done', doneAt: old, vaultPass: { state: 'pending', sha: SHA, at: old } };
  const passed = { id: 'b', status: 'done', doneAt: old, vaultPass: { state: 'done', sha: SHA, at: old, verdict: 'cut nothing new', doneAt: old } };
  const { move, pinned } = planArchiveSweep([waiting, passed], { now });
  assert.deepEqual(move, ['b']);
  assert.equal(pinned.vaultPass, 1);
});
