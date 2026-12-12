'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveDoneCard } = loadTs('src/main/doneCard.ts');
const { doneAutoBlockPatch, AUTO_BLOCK_NOTE } = loadTs('src/main/doneAutoBlock.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const boss = (to) => to === 'boss' || to === 'god';
const card = (id, status, extra = {}) => ({ id, status, assignee: 'w1', brief: 'did it', ...extra });

// The live case: the done names a blocked card B while the worker is mid-way through A.
const saberwasp = { act: 'done', to: 'boss', subject: 'card-b rebased onto master: w1/card-b @ 217d7036e' };

// Condensed from Done 2026-12-03T17-15-22-435Z-00dd9d. Keep the handoff and test-list IDs.
const implementation = 'camp-helper-run-mode-and-limit-hardening';
const evidence = 'camp-agy-stale-refusal-hold';
const branch = `grookey/${implementation}`;
const helperDone = {
  act: 'done',
  to: 'boss',
  subject: `${implementation} ready for merge`,
  body: `Implemented ${implementation} on branch ${branch} at 837b2374b (tests-first 392a8d09e).

Verification:
- npm run typecheck (node + web): exit 0.
- Targeted 12-file blast-radius suite (camp-helper-fallback, codex-claude-helpers, provider-limits, camp-mcp-boss-codex, local-engine, camp-codex-reset-credits, agy-quota, local-worker-sandbox, camp-capacity-restored-wake, limit-lock-toast, camp-api-key-isolation, ${evidence}): 181 tests, 181 pass, 0 fail, 0 skipped.`,
  conversation: 'conv-71de17'
};

const helperCards = [
  card(evidence, 'doing', { project: 'PokeCamp', branch: `grookey/${evidence}` }),
  card(implementation, 'todo', { project: 'PokeCamp', branch, approvalRequired: true })
];

// The git stub answers every call; the folder only has to exist, since a merge repo missing from disk is a config error.
const CAMP_REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-card-camp-'));
test.after(() => rmTree(CAMP_REPO));

const gatedMerge = (msg) => handleHarnessFfMerge('w1', msg, helperCards, {
  repos: { GT: '', HoHo: '', Camp: CAMP_REPO },
  // The card's typed branch must exist in the repo; any other git call is unexpected.
  // The prompt-text gate (promptTextDelta, card 2200) runs merge-base, rev-parse and ls-tree to render both commits before
  // the review gate. This stub has no tree to render, so nothing is measured and the card's approvalRequired holds the merge.
  git: (repo, args) => {
    if (args[0] === 'rev-parse' && args.includes(`refs/heads/${branch}^{commit}`)) return { status: 0, stdout: '837b2374b837b2374b837b2374b837b2374b837b\n', stderr: '' };
    if (args[0] === 'merge-base' && args[2] === `refs/heads/${branch}`) return { status: 0, stdout: 'b45e0a1c2d3e4f5061728394a5b6c7d8e9f0a1b2\n', stderr: '' };
    if (args[0] === 'ls-tree' || args[0] === 'diff') return { status: 128, stdout: '', stderr: 'fatal: not a tree object' };
    return assert.fail(`unexpected git call in ${repo}: ${args.join(' ')}`);
  }
});

test('the Dec 3 Done auto-blocks the implementation card despite a same-owner card in the test list', () => {
  assert.deepEqual(doneAutoBlockPatch('w1', helperDone, helperCards, boss, []), {
    id: implementation, notesAppend: AUTO_BLOCK_NOTE
  });
});

test('the Dec 3 Done reaches the merge approval gate for the same implementation card', () => {
  const result = gatedMerge(helperDone);
  assert.equal(result?.cardId, implementation);
  assert.equal(result.branch, branch);
  assert.equal(result.reviewGate, true);
  assert.equal(result.reason, 'approval pending');
});

test('a leading implementation declaration can identify the card when the subject is generic', () => {
  const result = resolveDoneCard('w1', { ...helperDone, subject: 'Ready for merge' }, helperCards, []);
  assert.equal(result.card?.id, implementation);
  assert.equal(result.via, 'named');
});

test('conflicting explicit subject and implementation targets stop both Done handlers', () => {
  const conflicting = { ...helperDone, subject: `${evidence} ready for merge` };
  const result = doneAutoBlockPatch('w1', conflicting, helperCards, boss, []);
  assert.match(result?.unresolved, new RegExp(implementation));
  assert.match(result.unresolved, new RegExp(evidence));
  assert.equal(gatedMerge(conflicting), null);
});

test('a card id only in the body does not match: the done goes to the sole doing card, not the card its body names', () => {
  const result = resolveDoneCard('w1', {
    subject: 'Ready for merge',
    body: 'All checks passed.\nDetails for card-b are in the brief.'
  }, [card('card-a', 'doing'), card('card-b', 'todo')], []);
  assert.equal(result.card?.id, 'card-a');
  assert.equal(result.via, 'sole');
});

test('the resolver picks the card the message names, whatever its status', () => {
  const tasks = [card('card-a', 'doing'), card('card-b', 'blocked')];
  const r = resolveDoneCard('w1', saberwasp, tasks, []);
  assert.equal(r.card?.id, 'card-b');
  assert.equal(r.via, 'named');
});

test('the resolver reports, rather than guesses, when the message names two cards', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'card-a and card-b' }, [card('card-a', 'doing'), card('card-b', 'todo')], []);
  assert.equal(r.card, null);
  assert.match(r.reason, /card-a/);
});

test('a done naming blocked card B leaves the doing card A alone', () => {
  const p = doneAutoBlockPatch('w1', saberwasp, [card('card-a', 'doing'), card('card-b', 'blocked')], boss, []);
  assert.equal(p, null);
});

test('a done naming todo card B blocks B, not the doing card A', () => {
  const p = doneAutoBlockPatch('w1', { act: 'done', to: 'boss', subject: 'card-b finished' }, [card('card-a', 'doing'), card('card-b', 'todo')], boss, []);
  assert.deepEqual(p, { id: 'card-b', notesAppend: AUTO_BLOCK_NOTE });
});

test('a done naming no card falls back to the sole doing card, but not between two doing cards', () => {
  const sole = doneAutoBlockPatch('w1', { act: 'done', to: 'boss', subject: 'finished' }, [card('card-a', 'doing')], boss, []);
  assert.equal(sole?.id, 'card-a');
  const p = doneAutoBlockPatch('w1', { act: 'done', to: 'boss', subject: 'finished' }, [card('card-a', 'doing'), card('card-b', 'doing')], boss, []);
  assert.equal(p?.id, undefined, 'no card is patched');
  assert.ok(p && typeof p.unresolved === 'string' && p.unresolved.length > 0, 'the reason is reported');
});

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-card-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((x) => ({ title: x.id, dependsOn: [], createdAt: '2026-11-29T00:00:00Z', ...x })));
  const send = (name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', name), JSON.stringify(msg));
  return { hive, send };
}

test('through the outbox: a done for blocked card B leaves doing card A untouched', async (t) => {
  const { hive, send } = await hiveWith(t, [
    { id: 'card-a', assignee: 'w1', status: 'doing', brief: 'mid-way', notes: 'started' },
    { id: 'card-b', assignee: 'w1', status: 'blocked', brief: 'built', notes: 'awaiting boss merge' }
  ]);
  send('a-done.json', saberwasp);
  hive.routeOnce();
  const a = hive.tasks().tasks.find((x) => x.id === 'card-a');
  assert.equal(a.status, 'doing');
  assert.equal(a.notes, 'started');
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'done-auto-block' && e.id === 'card-a'));
});

test('through the outbox: a done naming no card, with two open cards, is refused back to the worker, naming cardId; the Boss is not mailed', async (t) => {
  const { hive, send } = await hiveWith(t, [
    { id: 'card-a', assignee: 'w1', status: 'doing', brief: 'mid-way', notes: 'started' },
    { id: 'card-b', assignee: 'w1', status: 'doing', brief: 'next' }
  ]);
  send('a-done.json', { to: 'boss', act: 'done', subject: 'finished', body: 'sha abc' });
  hive.routeOnce();
  const a = hive.tasks().tasks.find((x) => x.id === 'card-a');
  assert.equal(a.status, 'doing');
  assert.equal(a.notes, 'started');
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss is not mailed');
  const back = hive.inbox('w1');
  assert.equal(back.length, 1, 'the worker is refused at once');
  assert.match(back[0].body, /cardId/);
  assert.match(back[0].body, /card-a/);
});

// ---- card 1907 (task-20261205185949-1963): a done is matched to the card it is for; its body is never scanned

test('a subject naming card A by its number matches A, though the body names card B', () => {
  const tasks = [card('task-20261205151845-1907', 'doing'), card('card-b', 'todo')];
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'Card 1907 done: stale refusal hold', body: 'card-b is queued behind it.' }, tasks, []);
  assert.equal(r.card?.id, 'task-20261205151845-1907');
  assert.equal(r.via, 'named');
});

test('a typed cardId names the card, whatever the subject says', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'card-b ready for merge', cardId: 'card-a' }, [card('card-a', 'doing'), card('card-b', 'todo')], []);
  assert.equal(r.card?.id, 'card-a');
  assert.equal(r.via, 'typed');
});

test("a typed cardId that is not one of the sender's cards is refused, not matched by the subject", () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'card-a done', cardId: 'card-z' }, [card('card-a', 'doing')], []);
  assert.equal(r.card, null);
  assert.match(r.reason, /card-z/);
});

test('a done with neither a typed cardId nor a card id in its subject goes to the sole doing card, though its body names card B', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished', body: 'card-b is blocked' }, [card('card-a', 'doing'), card('card-b', 'todo')], []);
  assert.equal(r.card?.id, 'card-a');
});

test('a done with neither a typed cardId nor a subject card id is matched to the only doing card', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished' }, [card('card-a', 'doing')], []);
  assert.equal(r.card?.id, 'card-a');
  assert.equal(r.via, 'sole');
});

test('the wake lead card is the done\'s card, not a card the body names', () => {
  const r = resolveDoneCard('w1', { act: 'done', to: 'boss', subject: 'finished', body: 'card-b is done' }, [card('card-a', 'doing'), card('card-b', 'doing')], ['card-a', 'card-b']);
  assert.equal(r.card?.id, 'card-a');
  assert.equal(r.via, 'wake');
});
