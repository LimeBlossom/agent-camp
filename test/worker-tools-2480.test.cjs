'use strict';

// Card 2480: a worker finishes a card with one typed tool call. finish_card commits the named paths,
// writes the brief, sends the done and files the inbox notice; malformed fields are refused with the
// reason and no outbox file is written; the pack names the tools and carries no outbox JSON recipe.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { TESTS_READY_EVIDENCE_MAX_CHARS } = loadTs('src/shared/closeFields.ts');
const { finishCard, patchMyCard, informTool, handleWorkerToolCall, WORKER_MCP_TOOLS } = loadTs('src/main/workerTools.ts');
const { taskPatchHowTo } = loadTs('src/main/taskPatch.ts');
const { todoNudgeText, waitingCardLine } = loadTs('src/main/todoNudge.ts');
const { coreProtocolEssentials } = loadTs('src/main/contextPack.ts');

const CARD = 'task-20261209000000-9001';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

require('../test-support/fixture-identity.cjs');
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-tools-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing' }, { id: 'other', assignee: 'someone', status: 'doing' }, { id: 'task-20261209000000-9002', assignee: AGENT, status: 'doing' }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  const inbox = path.join(root, 'agents', AGENT, 'inbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(inbox, { recursive: true });
  const repo = path.join(root, 'wt');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', `${AGENT}/${CARD}`);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  const seen = [];
  /** A stand-in harness: consumes patch files, keeps a copy, answers applied or refused. */
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  const ctx = { hiveRoot: root, agentId: AGENT, cwd: repo };
  const files = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.json'));
  return { root, outbox, inbox, repo, ctx, seen, files, stopHarness: () => clearInterval(timer) };
}

test('finish_card for card B from a worktree on card A branch refuses and sends nothing', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  const before = git(r.repo, 'rev-parse', 'HEAD').stdout;
  const res = await finishCard({ cardId: 'task-20261209000000-9002', brief: 'b', summary: 's', paths: ['a.txt'] }, r.ctx, fast);
  assert.ok(res.isError, 'refused');
  assert.match(res.content[0].text, /not task-20261209000000-9002's branch/);
  assert.equal(git(r.repo, 'rev-parse', 'HEAD').stdout, before, 'no commit');
  assert.deepEqual(r.files(), []);
  assert.equal(r.seen.length, 0);
});

test('finish_card on a dirty tree commits, writes the brief, sends the done and files the inbox notice', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(r.inbox, 'm1.json'), JSON.stringify({ id: 'm1', subject: 'start', body: 'work ' + CARD }));
  fs.writeFileSync(path.join(r.inbox, 'm2.json'), JSON.stringify({ id: 'm2', subject: 'unrelated', body: 'nothing' }));
  const res = await finishCard({ cardId: CARD, brief: 'did the thing in a.txt', summary: 'change a.txt', paths: ['a.txt'], testsRun: '3/3' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(res.content[0].text.split('\n').length, 1, 'one line back');
  assert.match(git(r.repo, 'log', '-1', '--format=%s').stdout, /change a\.txt/);
  assert.equal(git(r.repo, 'status', '--porcelain').stdout, '');
  assert.equal(r.seen.length, 1);
  assert.equal(r.seen[0].body.brief, 'did the thing in a.txt');
  assert.equal(r.seen[0].body.id, CARD);
  const done = r.files().map((f) => JSON.parse(fs.readFileSync(path.join(r.outbox, f), 'utf8'))).filter((m) => m.act === 'done');
  assert.equal(done.length, 1);
  assert.equal(done[0].to, 'boss');
  assert.equal(done[0].cardId, CARD);
  assert.match(done[0].body, /Tests: 3\/3/);
  assert.ok(fs.existsSync(path.join(r.inbox, '.done', 'm1.json')), 'notice naming the card filed');
  assert.ok(fs.existsSync(path.join(r.inbox, 'm2.json')), 'unrelated notice left');
});

test('finish_card with uncovered carries the tests-ready handoff on the brief patch', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  const res = await finishCard({ cardId: CARD, brief: 'tests', summary: 'tests', paths: ['a.txt'], uncovered: [{ step: 4, why: 'wiring' }] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const tr = r.seen[0].body.testsReady;
  assert.equal(tr.branch, `${AGENT}/${CARD}`);
  assert.equal(tr.head, git(r.repo, 'rev-parse', 'HEAD').stdout.trim());
  assert.deepEqual(tr.uncovered, [{ step: 4, why: 'wiring' }]);
});

test('finish_card refuses a missing brief and writes nothing', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  const res = await finishCard({ cardId: CARD, summary: 's', paths: ['a.txt'] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /brief/);
  assert.deepEqual(r.files(), []);
  assert.match(git(r.repo, 'status', '--porcelain').stdout, /a\.txt/, 'nothing committed');
  assert.equal(git(r.repo, 'log', '--format=%s').stdout.trim(), 'base');
});

test('finish_card refuses dirty files outside paths and lists them', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(r.repo, 'stray.txt'), 'x\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['a.txt'] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /stray\.txt/);
  assert.doesNotMatch(res.content[0].text, /a\.txt,/);
  assert.deepEqual(r.files(), []);
  assert.equal(git(r.repo, 'log', '--format=%s').stdout.trim(), 'base');
});

test('finish_card refuses a card that is not the worker\'s own', async (t) => {
  const r = rig(t);
  const res = await finishCard({ cardId: 'other', brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /not you/);
  assert.deepEqual(r.files(), []);
});

test('finish_card returns {ok:false, reason} with the harness reason verbatim when testsReady is refused (card 643)', async (t) => {
  const r = rig(t);
  r.stopHarness();
  const reason = 'testsReady refused: the tests cover 2 of 3 design rows.\nMissing: row 3';
  const harness = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(r.outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      fs.writeFileSync(path.join(r.outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'refused', reason }));
    }
  }, 2);
  t.after(() => clearInterval(harness));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, r.ctx, fast);
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, false);
  assert.equal(body.reason, reason);
  assert.equal(r.files().filter((f) => f.includes('done-')).length, 0);
});

/** Replaces the rig's applying harness with one that refuses every patch with this reason. */
function refuseAll(t, r, reason) {
  r.stopHarness();
  const harness = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(r.outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      fs.writeFileSync(path.join(r.outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'refused', reason }));
    }
  }, 2);
  t.after(() => clearInterval(harness));
}

test('finish_card on a no-repo card returns {ok:false, reason} verbatim when the brief patch is refused (card 643)', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing' }] }));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-tools-bare-'));
  t.after(() => rmTree(bare));
  const reason = 'brief refused: the brief names no outcome.\nFix it and resend.';
  refuseAll(t, r, reason);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, { ...r.ctx, cwd: bare }, fast);
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, false);
  assert.equal(body.reason, reason);
  assert.equal(r.files().filter((f) => f.includes('done-')).length, 0);
});

test('patch_my_card stepDone returns {ok:false, reason} verbatim when the harness refuses it (card 643)', async (t) => {
  const r = rig(t);
  const reason = 'stepDone refused: step 1 is the tests step; send testsReady through finish_card';
  refuseAll(t, r, reason);
  const res = await patchMyCard({ id: CARD, stepDone: { step: 1, summary: 'x' } }, r.ctx, fast);
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, false);
  assert.equal(body.reason, reason);
});

test('finish_card stops before the done when the harness refuses the brief patch', async (t) => {
  const r = rig(t);
  r.stopHarness();
  const harness = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(r.outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      fs.writeFileSync(path.join(r.outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'refused', reason: 'tokens missing' }));
    }
  }, 2);
  t.after(() => clearInterval(harness));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /done not sent/);
  assert.equal(r.files().filter((f) => f.includes('done-')).length, 0);
});

/** The real testsReady refusal path: the brief patch is applied (the rig default), then the done gate refuses the done's own receipt and moves the file away. */
function refuseDone(t, r, reason) {
  const harness = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((n) => n.includes('done-'))) {
      const p = path.join(r.outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.writeFileSync(path.join(r.outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'refused', act: 'done', reason }));
      fs.unlinkSync(p);
    }
  }, 2);
  t.after(() => clearInterval(harness));
}

test('finish_card returns {ok:false, reason} verbatim when the harness refuses the done (testsReady gate, card 643)', async (t) => {
  const r = rig(t);
  const reason = 'testsReady refused: the tests cover 2 of 3 design rows.';
  refuseDone(t, r, reason);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, false);
  assert.equal(body.reason, reason);
});

test('finish_card on a no-repo card returns the reason when the harness refuses the done (card 643)', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing' }] }));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-tools-bare-'));
  t.after(() => rmTree(bare));
  const reason = 'done refused: no tests handoff.';
  refuseDone(t, r, reason);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, { ...r.ctx, cwd: bare }, fast);
  assert.equal(res.isError, true);
  assert.equal(JSON.parse(res.content[0].text).reason, reason);
});

test('finish_card succeeds when the harness takes the done without a refusal (card 643)', async (t) => {
  const r = rig(t);
  const harness = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((n) => n.includes('done-'))) fs.unlinkSync(path.join(r.outbox, f));
  }, 2);
  t.after(() => clearInterval(harness));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.notEqual(res.isError, true);
});

/** A harness that takes the done and answers 'held'; `then(receiptPath)` runs once finish_card has had time to read it. */
function holdDone(t, r, then) {
  const harness = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((n) => n.includes('done-'))) {
      const p = path.join(r.outbox, f);
      const receipt = path.join(r.outbox, '.receipts', JSON.parse(fs.readFileSync(p, 'utf8')).receiptId + '.json');
      fs.writeFileSync(receipt, JSON.stringify({ outcome: 'held', reason: 'held, send no done again' }));
      fs.unlinkSync(p);
      const read = fs.readFileSync;
      // The tool reads this receipt at least once before the harness settles it.
      fs.readFileSync = (file, ...a) => {
        const out = read(file, ...a);
        if (file === receipt) { fs.readFileSync = read; then?.(receipt); }
        return out;
      };
      t.after(() => { fs.readFileSync = read; });
    }
  }, 2);
  t.after(() => clearInterval(harness));
}

test('finish_card waits past a held receipt and returns the verdict that replaces it', async (t) => {
  const r = rig(t);
  holdDone(t, r, (receipt) => fs.writeFileSync(receipt, JSON.stringify({ outcome: 'refused', reason: 'parentSha 7a108f2b2 is not an ancestor' })));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.equal(JSON.parse(res.content[0].text).reason, 'parentSha 7a108f2b2 is not an ancestor');
});

test('finish_card succeeds when a held done replays', async (t) => {
  const r = rig(t);
  holdDone(t, r, (receipt) => fs.unlinkSync(receipt));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(res.content[0].text, /done sent to the Boss/);
});

test('finish_card reports a done still held at its deadline as held, not refused', async (t) => {
  const r = rig(t);
  holdDone(t, r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(res.content[0].text, /done held, not yet with the Boss \(held, send no done again\)/);
});

test('a worker whose done is held on an unassigned card is told why and what to send, not only that the card is not theirs', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, status: 'todo', assignee: '' }] }));
  fs.writeFileSync(path.join(r.root, 'held-dones.json'), JSON.stringify({ [CARD]: { from: AGENT, piece: 'symptomCheck', reason: 'parentSha is stale', full: '/x', archived: '/y' } }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /held \(parentSha is stale\).*send no done again.*symptomCheck or cannotReproduce with mcp__camp__patch_my_card/);
  assert.deepEqual(r.files(), []);
});

test('patch_my_card sends the piece a held done waits for on a card with no assignee, and nothing else', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, status: 'blocked', assignee: '' }] }));
  fs.writeFileSync(path.join(r.root, 'held-dones.json'), JSON.stringify({ [CARD]: { from: AGENT, piece: 'symptomCheck', full: '/x', archived: '/y' } }));
  const other = await patchMyCard({ id: CARD, notesAppend: 'mine?' }, r.ctx, fast);
  assert.equal(other.isError, true);
  assert.deepEqual(r.files(), []);
  const res = await patchMyCard({ id: CARD, cannotReproduce: 'no display on this machine' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(JSON.parse(res.content[0].text).applied.cannotReproduce, 'no display on this machine', 'the patch reached the harness');
});

test('patch_my_card refuses malformed fields with the reason and writes no outbox file', async (t) => {
  const r = rig(t);
  const bad = [
    [{ id: CARD, status: 'done' }, /Camp closes a card after review/],
    [{ id: CARD, assignee: 'x' }, /no field assignee/],
    [{ id: CARD, notesAppend: '  ' }, /notesAppend must be/],
    [{ id: CARD, stepDone: { step: 0, summary: 's' } }, /stepDone/],
    [{ id: CARD, escalate: { why: 'x' } }, /escalate must be/],
    [{ id: CARD, tokens: { net: 'lower' } }, /tokens/],
    [{ id: CARD, waitingOn: { kind: 'moon' } }, /waitingOn/],
    [{ id: 'other', notesAppend: 'x' }, /not you/],
    [{ id: CARD }, /nothing to change/]
  ];
  for (const [args, re] of bad) {
    const res = await patchMyCard(args, r.ctx, fast);
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.match(res.content[0].text, re, JSON.stringify(args));
  }
  assert.deepEqual(r.files(), []);
});

test('patch_my_card sends the piece a held done waits for on an unassigned card, and nothing else', async (t) => {
  const r = rig(t);
  const put = (card, from) => {
    fs.writeFileSync(path.join(r.root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, status: 'todo', ...card }] }));
    fs.writeFileSync(path.join(r.root, 'held-dones.json'), JSON.stringify({ [CARD]: { from, piece: 'symptomCheck', full: '/x', archived: '/y' } }));
  };
  const symptomCheck = { command: 'run' };
  const send = (args) => patchMyCard({ id: CARD, ...args }, r.ctx, fast);
  put({ assignee: '' }, AGENT);
  const res = await send({ symptomCheck });
  assert.ok(!res.isError, res.content[0].text);
  assert.deepEqual(r.seen.map((p) => p.body), [{ id: CARD, symptomCheck }]);
  assert.match((await send({ symptomCheck, notesAppend: 'x' })).content[0].text, /not you/);
  assert.match((await send({})).content[0].text, /not you/);
  put({ assignee: '' }, 'someone');
  assert.match((await send({ symptomCheck })).content[0].text, /not you/);
  put({ assignee: 'someone' }, AGENT);
  assert.match((await send({ symptomCheck })).content[0].text, /not you/);
  assert.equal(r.seen.length, 1);
});

test('patch_my_card sends a valid patch and returns the harness outcome', async (t) => {
  const r = rig(t);
  const res = await patchMyCard({ id: CARD, status: 'doing', notesAppend: 'started' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.deepEqual(r.seen[0].body, { id: CARD, status: 'doing', notesAppend: 'started' });
});

test('inform refuses a malformed message and queues a valid one as an inform', async (t) => {
  const r = rig(t);
  for (const args of [{ to: 'boss', subject: '', body: 'x' }, { to: 'boss', subject: 's', body: ' ' }, { to: '', subject: 's', body: 'x' }, { to: 'scheduler', subject: 's', body: 'x' }, { to: 'boss', act: 'request', subject: 's', body: 'x' }]) {
    const res = await informTool(args, r.ctx, fast);
    assert.equal(res.isError, true, JSON.stringify(args));
  }
  assert.deepEqual(r.files(), []);
  const ok = await informTool({ to: 'boss', subject: 'fyi', body: 'unity result' }, r.ctx, fast);
  assert.ok(!ok.isError, ok.content[0].text);
  const msg = JSON.parse(fs.readFileSync(path.join(r.outbox, r.files()[0]), 'utf8'));
  assert.equal(msg.act, 'inform');
});

test('the worker tool list is finish_card, patch_my_card, inform, report_friction and swap_screenshots, and an unknown name is refused', async (t) => {
  assert.deepEqual(WORKER_MCP_TOOLS.map((x) => x.name), ['finish_card', 'patch_my_card', 'inform', 'report_friction', 'swap_screenshots']);
  const r = rig(t);
  const res = await handleWorkerToolCall('merge', {}, r.ctx, fast);
  assert.equal(res.isError, true);
});

test('the pack names finish_card and carries no outbox JSON recipe', () => {
  const texts = [taskPatchHowTo('claude-repl'), waitingCardLine('claude-repl'), coreProtocolEssentials('claude-repl'), todoNudgeText([{ id: 'c', status: 'todo', title: 't' }], '/o', { engine: 'claude-repl' })];
  const all = texts.join('\n');
  assert.match(all, /finish_card/);
  assert.match(all, /patch_my_card/);
  assert.doesNotMatch(all, /"to":"harness"/);
  assert.doesNotMatch(all, /"act":"task-patch"/);
  assert.doesNotMatch(all, /ONE JSON file/);
});

// ---- ledger: calls per card ----
const { closeSessionRuns, cardCallCount, workedByLine } = loadTs('src/shared/cardModels.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

test('a closed card shows its model call count', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2480-calls-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  hive.openPtyModelRun({ agentId: 'w1', sessionId: 's1', model: 'claude-sonnet-5-6', start: '2026-12-05T20:00:00.000Z' });
  for (let i = 0; i < 7; i++) hive.noteToolCall('w1');
  hive.openPtyModelRun({ agentId: 'w1', sessionId: 's1', model: 'claude-sonnet-5-6', start: '2026-12-05T20:01:00.000Z' });
  hive.noteToolCall('w1');
  hive.closePtyModelRun('s1', '2026-12-05T20:30:00.000Z');
  const card = hive.tasks().tasks.find((x) => x.id === 'c1');
  assert.equal(card.models[0].calls, 8);
  assert.equal(cardCallCount(card.models), 8);
  assert.match(workedByLine(card.models), /8 model calls/);
});

test('call counts add across a card\'s sessions and a run with none adds nothing', () => {
  const runs = [{ agent: 'w', provider: 'claude', model: 'm', session: 'a', start: 'x', end: 'x' }, { agent: 'w', provider: 'claude', model: 'm', session: 'b', start: 'y', end: 'y' }];
  let m = closeSessionRuns(runs, 'a', 'z', 5);
  m = closeSessionRuns(m, 'b', 'z');
  assert.equal(cardCallCount(m), 5);
  assert.doesNotMatch(workedByLine(closeSessionRuns(runs, 'a', 'z')), /model calls/);
});

test('finish_card survives a tree with more than 10k deleted tracked files (git status output over 1 MiB)', async (t) => {
  const r = rig(t);
  const dir = path.join(r.repo, 'pack');
  fs.mkdirSync(dir);
  for (let i = 0; i < 11000; i++) fs.writeFileSync(path.join(dir, 'a-long-asset-name-padding-to-fill-the-buffer-'.repeat(3) + i + '.meta'), 'm');
  git(r.repo, 'add', '.');
  git(r.repo, 'commit', '-q', '-m', 'pack');
  rmTree(dir);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['a.txt'] }, r.ctx, fast);
  assert.doesNotMatch(res.content[0].text, /git status failed/);
});

test('finish_card passes the tests-ready evidence through, trimmed', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  const run = '  not ok 1 - fails on base\n# fail 1\n  ';
  const res = await finishCard({ cardId: CARD, brief: 'tests', summary: 'tests', paths: ['a.txt'], uncovered: [], evidence: run }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.testsReady.evidence, run.trim());
  assert.deepEqual(r.seen[0].body.testsReady.uncovered, []);
});

test('finish_card refuses evidence that is blank, over the harness limit, or sent without uncovered', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.repo, 'a.txt'), 'two\n');
  const base = { cardId: CARD, brief: 'tests', summary: 'tests', paths: ['a.txt'] };
  const blank = await finishCard({ ...base, uncovered: [], evidence: '   ' }, r.ctx, fast);
  assert.ok(blank.isError);
  assert.match(blank.content[0].text, /evidence must be the pasted run as text/);
  const long = await finishCard({ ...base, uncovered: [], evidence: 'x'.repeat(TESTS_READY_EVIDENCE_MAX_CHARS + 1) }, r.ctx, fast);
  assert.ok(long.isError);
  assert.match(long.content[0].text, /at most 8000/);
  const bare = await finishCard({ ...base, evidence: 'run' }, r.ctx, fast);
  assert.ok(bare.isError);
  assert.match(bare.content[0].text, /evidence goes with uncovered/);
  assert.equal(r.seen.length, 0, 'nothing was sent');
});

test('every worker tool that takes testsReady declares evidence', () => {
  const takers = WORKER_MCP_TOOLS.filter((tool) => JSON.stringify(tool.inputSchema).includes('"uncovered"') || JSON.stringify(tool.inputSchema).includes('"testsReady"'));
  assert.ok(takers.length >= 1, 'finish_card takes testsReady');
  for (const tool of takers) assert.ok(tool.inputSchema.properties.evidence, `${tool.name} takes testsReady but does not declare evidence`);
});

test('swap_screenshots swaps the images on the worker\'s own card and refuses another worker\'s', async (t) => {
  const r = rig(t);
  const shot = path.join(r.root, 'shot.png');
  fs.writeFileSync(shot, 'old');
  const fresh = path.join(r.root, 'fresh.png');
  fs.writeFileSync(fresh, 'new');
  fs.writeFileSync(path.join(r.root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'mine', assignee: r.ctx.agentId, humanQA: [{ q: 'look ![s](' + shot + ')' }] },
    { id: 'theirs', assignee: 'someone-else', humanQA: [{ q: 'look ![s](' + shot + ')' }] }
  ] }));
  const refused = await handleWorkerToolCall('swap_screenshots', { card_id: 'theirs', images: [fresh] }, r.ctx, fast);
  assert.equal(refused.isError, true);
  assert.equal(fs.readFileSync(shot, 'utf8'), 'old');
  const ok = await handleWorkerToolCall('swap_screenshots', { card_id: 'mine', images: [fresh] }, r.ctx, fast);
  assert.ok(!ok.isError, ok.content[0].text);
  assert.equal(fs.readFileSync(shot, 'utf8'), 'new');
});
