'use strict';

// Each sentence telling an agent how a Camp process works is a *_CLAIM constant beside the code that runs it.
// This file runs that code for each claim, then renders every session's text and checks it states the rules only
// through the claims. Claims whose rig lives elsewhere are tested there: unity-run-cap, work-only-as-cards-2478,
// partial-done-hold, send-back-cap, process-claims-review.

require('../test-support/fixture-identity.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const closeout = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const { test, makeRepos, floor, git } = require('../test-support/approved-merge-fixture.cjs');

const CLAIM_MODULES = [
  'src/main/finishCardClaim.ts', 'src/main/taskPatchGates.ts', 'src/main/testsCheckpoint.ts', 'src/main/hiveTypes.ts',
  'src/main/todoNudge.ts', 'src/main/hiveAck.ts', 'src/main/unityBrokerConfig.ts', 'src/main/stepBoundary.ts',
  'src/main/harnessFfMerge.ts', 'src/main/hiveReview.ts', 'src/main/hiveRework.ts', 'src/main/approvedMerge.ts', 'src/shared/workMail.ts',
  'src/shared/modelTiers.ts', 'src/shared/bossLane.ts'
];
const C = Object.fromEntries(CLAIM_MODULES.flatMap((m) => Object.entries(loadTs(m)).filter(([k]) => k.endsWith('_CLAIM'))));
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const AGENT = 'claimtest-a1';
const CARD_ID = 'task-20261223000000-7001';
const NOW = '2026-12-23T00:00:00Z';
const FAST = { timeoutMs: 5000, pollMs: 5, graceMs: 50 };

function workerRig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'process-claims-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD_ID, assignee: AGENT, status: 'doing', branch: 'claimtest/card' }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  const inbox = path.join(root, 'agents', AGENT, 'inbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(inbox, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' }).stdout.trim();
  git('init', '-q', '-b', 'claimtest/card');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', 'a');
  const patches = [];
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-') && n.endsWith('.json'))) {
      const p = path.join(outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      patches.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, FAST.pollMs);
  t.after(() => clearInterval(timer));
  const mail = () => fs.readdirSync(outbox).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(outbox, n), 'utf8')));
  return { repo, inbox, git, patches, mail, ctx: { hiveRoot: root, agentId: AGENT, cwd: repo } };
}

test('FINISH_CARD_CLAIM: commits the named paths or refuses with the dirty files, writes the brief, sends the done, files the notices', async (t) => {
  assert.match(C.FINISH_CARD_CLAIM, /commits the paths you name \(or refuses with the dirty files\), writes the brief, sends your done and files the card's inbox notices/);
  const { finishCard } = loadTs('src/main/workerTools.ts');
  const r = workerRig(t);
  const before = r.git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(r.repo, 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(r.inbox, 'n1.json'), JSON.stringify({ id: 'n1', subject: 'start', body: 'work ' + CARD_ID }));
  const refused = await finishCard({ cardId: CARD_ID, brief: 'the brief', summary: 'the summary' }, r.ctx, FAST);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /b\.txt/, 'names the dirty file');
  assert.equal(r.git('rev-parse', 'HEAD'), before);
  assert.deepEqual([r.patches.length, r.mail().length], [0, 0]);
  const res = await finishCard({ cardId: CARD_ID, brief: 'the brief', summary: 'the summary', paths: ['b.txt'] }, r.ctx, FAST);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.git('log', '-1', '--format=%s'), 'the summary');
  assert.equal(r.git('status', '--porcelain'), '');
  assert.ok(r.patches.some((p) => p.body.brief === 'the brief'));
  const dones = r.mail().filter((m) => m.act === 'done');
  assert.equal(dones.length, 1);
  assert.equal(dones[0].cardId, CARD_ID);
  assert.ok(!fs.existsSync(path.join(r.inbox, 'n1.json')), 'the notice is filed');
});

test('PARTIAL_HOLD_CLAIM: finish_card takes neither hold field, even when it is given them', async (t) => {
  assert.match(C.PARTIAL_HOLD_CLAIM, /finish_card takes neither/);
  const { finishCard } = loadTs('src/main/workerTools.ts');
  const r = workerRig(t);
  fs.writeFileSync(path.join(r.repo, 'b.txt'), 'b\n');
  await finishCard({ cardId: CARD_ID, brief: 'b', summary: 's', paths: ['b.txt'], partial: true, needsBossDecision: { q: 'q?' } }, r.ctx, FAST);
  for (const m of r.mail()) assert.ok(!('partial' in m) && !('needsBossDecision' in m), JSON.stringify(m));
});

const planned = (body, { isBoss = false, card = {} } = {}) => planTaskMessage({
  act: 'task-patch', sender: isBoss ? 'god-1' : AGENT, isBoss, now: NOW, body: { id: CARD_ID, ...body },
  tasks: [{ id: CARD_ID, title: 'c', assignee: AGENT, status: 'doing', project: 'WWR', brief: 'b', dependsOn: [], createdAt: NOW, ...card }]
});

test('CLOSE_CLAIM: a worker cannot close its card; the Boss can (the accept and approval closes are tested below)', async (t) => {
  assert.match(C.CLOSE_CLAIM, /^Only review closes a card \(the reviewer's accept, Lime's approval or the Boss\)\.$/);
  const { patchMyCard } = loadTs('src/main/workerTools.ts');
  const r = workerRig(t);
  assert.equal((await patchMyCard({ id: CARD_ID, status: 'done' }, r.ctx, FAST)).isError, true);
  assert.equal(r.patches.length, 0);
  assert.equal(planned({ status: 'done' }).ok, false);
  const boss = planned({ status: 'done', result: 'r', merge: false }, { isBoss: true });
  assert.equal(boss.ok, true, boss.reason);
});

test('UNCOVERED_CLAIM: done is refused without coverage of the uncovered steps, and allowed with it or with merge: false', () => {
  assert.match(C.UNCOVERED_CLAIM, /refuses done on a card whose uncovered steps lack typed .coverage. \(unless .merge: false.\)/);
  const card = { description: '1. first step\n2. second step', testsReady: { branch: 'b', head: 'a1b2c3d', uncovered: [{ step: 2, why: 'no rig' }] } };
  const { uncoveredRefusal } = loadTs('src/main/taskPatchGates.ts');
  const stored = { id: CARD_ID, ...card };
  assert.match(uncoveredRefusal(stored, { status: 'done' }, [stored]), /no coverage given/);
  assert.equal(uncoveredRefusal(stored, { status: 'done', merge: false }, [stored]), undefined);
  assert.equal(uncoveredRefusal(stored, { status: 'done', coverage: [{ step: 1, evidence: 'a' }, { step: 2, evidence: 'b' }] }, [stored]), undefined);
  assert.equal(planned({ status: 'done', result: 'r' }, { isBoss: true, card }).ok, false, 'the planner applies the refusal');
});

test('ACCEPT_CLAIM: an accept merges the reviewed head and closes the card with coverage, tokens and verdicts', async (t) => {
  assert.match(C.ACCEPT_CLAIM, /merges the reviewed head and closes the card with the reviewer's coverage, tokens and merge-review verdicts/);
  const f = await closeout.floor(t);
  f.done();
  await f.waitReview();
  const head = f.head();
  f.report(f.accept());
  await f.settled(() => f.card().status === 'done', 'the close');
  assert.equal(f.tip(), head);
  assert.equal(f.card().coverage[0].evidence, 'feature.txt added');
  assert.equal(f.card().tokens.net, closeout.TOKENS.net);
});

test('ACCEPT_CLAIM: an accept the branch has moved past merges nothing', async (t) => {
  const f = await closeout.floor(t);
  f.done();
  await f.waitReview();
  const report = f.accept();
  closeout.commit(f.wt, 'late.txt', 'late\n');
  f.report(report);
  await closeout.quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
});

test('NET_HIGHER_CLAIM: a net higher card waits for Lime instead of merging on the accept', async (t) => {
  assert.match(C.NET_HIGHER_CLAIM, /higher net needs Lime's approval/);
  const higher = { ...closeout.TOKENS, net: 'higher', adds: 'one wake a day' };
  const f = await closeout.floor(t, { card: { tokens: higher } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ tokens: higher }));
  await closeout.quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.card().approvalRequired, true);
});

test('APPROVED_MERGE_CLAIM: good fast-forwards and pushes the target and closes the card', async (t) => {
  assert.match(C.APPROVED_MERGE_CLAIM, /"good" then makes the harness preflight, fast-forward and push the target and close the card$/);
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(repos.remoteHead(), tip, 'pushed');
  assert.equal(f.get().status, 'done');
});

// Any dependency the checkpoint reaches for is recorded, so one that starts asking Lime fails here.
function checkpointRig(card) {
  const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
  const calls = [];
  const told = [];
  const known = {
    turnsHeld: () => false,
    agent: () => ({ id: AGENT, name: 'A', isGod: false, role: 'Senior Software Developer', live: true }),
    card: () => card,
    tell: (...a) => { told.push(a.map(String).join(' ')); },
    switcher: { freshRestart: async (id, reason, opts) => { calls.push({ dep: 'freshRestart', id, opts }); return { ok: true, state: 'switching' }; } }
  };
  const deps = new Proxy({}, { get: (_, k) => known[k] ?? ((...args) => { calls.push({ dep: String(k), args }); }), has: () => true });
  return { cp: createTestsCheckpoint(deps), calls, told };
}
const READY = { branch: 'a/red', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };
const CHECKPOINT_DEPS = new Set(['writeHandoff', 'freshRestart', 'settle', 'unsettle', 'holdMail', 'releaseMail', 'holdsFix', 'ledger', 'heldOff']);

test('TESTS_READY_CLAIM: handoff, then a fresh session on the current model, asking nothing of Lime', async () => {
  assert.match(C.TESTS_READY_CLAIM, /handoff written, fresh session on the implementer's current model; nothing asks Lime; no restart when nothing is left to implement/);
  const r = checkpointRig({ id: 'c1', assignee: AGENT });
  await r.cp.onSignal(AGENT, 'c1', READY);
  const order = r.calls.map((c) => c.dep);
  assert.ok(order.includes('writeHandoff') && order.indexOf('writeHandoff') < order.indexOf('freshRestart'), order.join());
  assert.ok(!r.calls.find((c) => c.dep === 'freshRestart').opts?.repick, 'keeps the current model');
  assert.deepEqual(order.filter((d) => !CHECKPOINT_DEPS.has(d)), []);
});

test('TESTS_READY_CLAIM: with every step uncovered nothing restarts and the worker is told to carry on', async () => {
  const r = checkpointRig({ id: 'c1', assignee: AGENT, steps: [{ title: 'work', kind: 'code' }] });
  await r.cp.onSignal(AGENT, 'c1', { ...READY, uncovered: [{ step: 1, why: 'no rig' }] });
  assert.ok(!r.calls.some((c) => c.dep === 'freshRestart'));
  assert.match(r.told.join('\n'), /No restart is coming/);
});

test('STEP_CLAIM: a step of another kind or needing a stronger engine starts fresh with a handoff; the same kind does not', async () => {
  assert.match(C.STEP_CLAIM, /another kind, or one needing a stronger engine, starts in a fresh session with a harness handoff/);
  const { createStepBoundary } = loadTs('src/main/stepBoundary.ts');
  const run = async (to, hard = false) => {
    const seen = [];
    const b = createStepBoundary({
      agent: () => ({ id: AGENT, name: 'A', isGod: false, live: true }), needsHardRepick: () => hard,
      writeHandoff: async () => { seen.push('handoff'); }, announce: () => {}, ledger: () => {},
      switcher: { freshRestart: async () => { seen.push('fresh'); return { ok: true, state: 'switching' }; } }
    });
    await b.onStepAdvance(AGENT, 'c1', { index: 1, title: 'a', kind: 'code' }, { index: 2, title: 'b', ...to });
    return seen;
  };
  assert.deepEqual(await run({ kind: 'splat' }), ['handoff', 'fresh']);
  assert.deepEqual(await run({ kind: 'code', difficulty: 'hard' }, true), ['handoff', 'fresh']);
  assert.deepEqual(await run({ kind: 'code' }), []);
});

test('ACK_CLAIM: hive-ack files routine mail by id and an action-required notice only with --action', (t) => {
  assert.match(C.ACK_CLAIM, /routine mail with .hive-ack <id>\.\.\..; action-required notices need .hive-ack <id> --action/);
  const { HIVE_ACK_CJS } = loadTs('src/main/hiveAck.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-ack-'));
  t.after(() => rmTree(dir));
  const inbox = path.join(dir, 'inbox');
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(dir, 'ack.cjs'), HIVE_ACK_CJS);
  fs.writeFileSync(path.join(inbox, 'r1.json'), JSON.stringify({ id: 'r1' }));
  fs.writeFileSync(path.join(inbox, 'q1.json'), JSON.stringify({ id: 'q1', action_required: true }));
  const ack = (...a) => spawnSync(process.execPath, [path.join(dir, 'ack.cjs'), ...a], { env: { ...process.env, AGENT_DIR: dir }, encoding: 'utf8' });
  assert.equal(ack('r1').status, 0);
  assert.equal(ack('q1').status, 1);
  assert.deepEqual(fs.readdirSync(inbox).filter((f) => f.endsWith('.json')), ['q1.json']);
  assert.equal(ack('q1', '--action', 'retried').status, 0);
  assert.deepEqual(fs.readdirSync(inbox).filter((f) => f.endsWith('.json')), []);
});

test('DISPATCHER_REFUSED_CLAIM: Pichu is refused closes, new cards, merges and Lime asks, and keeps assignment', () => {
  assert.equal(C.DISPATCHER_REFUSED_CLAIM, 'close a card, create a card, merge, or ask or answer Lime');
  const { dispatcherMayCall, dispatcherEditRefusal } = loadTs('src/shared/bossLane.ts');
  for (const tool of ['create_card', 'merge', 'ask_lime', 'answer_ask']) assert.equal(dispatcherMayCall(tool), false, tool);
  for (const tool of ['patch_card', 'dispatch', 'restart_agent']) assert.equal(dispatcherMayCall(tool), true, tool);
  assert.ok(dispatcherEditRefusal('task-patch', { id: 'c', status: 'done' }));
  assert.ok(dispatcherEditRefusal('task-create', { id: 'c' }));
  assert.equal(dispatcherEditRefusal('task-patch', { id: 'c', assignee: 'w1' }), null);
});

// ---- The rendered text -------------------------------------------------------

function rendered(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-render-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const hive = new HiveManager(() => home);
  const prompt = (meta) => hive.injectedPrompt({ name: meta.id, provider: 'claude', ...meta }, '/h/agents/x', '/h', true, false, undefined, '');
  const docs = loadTs('src/main/hiveDocs.ts');
  const nudge = loadTs('src/main/todoNudge.ts');
  return {
    worker: prompt({ id: 'w1' }),
    codex: prompt({ id: 'w1', provider: 'codex' }),
    boss: prompt({ id: 'b', isGod: true }),
    dispatcher: prompt({ id: 'p', isDispatcher: true }),
    protocol: docs.PROTOCOL_MD,
    protocolBoss: docs.protocolBossMarkdown(),
    core: loadTs('src/main/contextPack.ts').coreProtocolEssentials('claude-repl'),
    nudge: nudge.todoNudgeText([{ id: 'c', title: 't', status: 'todo' }], '/h/outbox'),
    unity: loadTs('src/main/unityBroker.ts').unityPromptText('/r', '/s'),
    workerTools: loadTs('src/main/workerTools.ts').WORKER_MCP_TOOLS.map((x) => x.description).join('\n'),
    skill: fs.readFileSync(path.join(__dirname, '..', 'resources/skills/capabilities/SKILL.md'), 'utf8')
  };
}

const STATED_IN = {
  FINISH_CARD_CLAIM: ['worker', 'codex', 'protocol', 'core', 'nudge', 'workerTools'],
  CLOSE_CLAIM: ['worker', 'boss', 'protocol', 'nudge'],
  UNCOVERED_CLAIM: ['boss', 'protocolBoss'],
  NET_HIGHER_CLAIM: ['boss', 'dispatcher', 'protocolBoss'],
  ACCEPT_CLAIM: ['boss', 'protocolBoss'],
  APPROVED_MERGE_CLAIM: ['boss'],
  PARTIAL_HOLD_CLAIM: ['protocol'],
  MERGE_FALSE_CLAIM: ['boss', 'protocolBoss'],
  TESTS_READY_CLAIM: ['worker', 'boss', 'protocolBoss'],
  STEP_CLAIM: ['worker', 'protocolBoss'],
  ACK_CLAIM: ['worker', 'boss', 'core', 'protocol'],
  ESCALATE_CLAIM: ['worker', 'boss', 'dispatcher', 'protocol'],
  REWORK_CLAIM: ['worker', 'boss', 'protocol'],
  SEND_BACK_CAP_CLAIM: ['boss', 'protocolBoss'],
  ONE_TIER_UP_CLAIM: ['worker', 'protocol'],
  SEND_BACK_POOL_CLAIM: ['boss', 'protocolBoss'],
  LEFTOVERS_CLAIM: ['boss', 'protocolBoss'],
  LEFTOVER_NOTES_CLAIM: ['protocolBoss'],
  UNJUDGED_CLAIM: ['boss', 'protocolBoss'],
  SEND_ACTS_CLAIM: ['boss', 'protocolBoss'],
  WORK_AS_CARD_CLAIM: ['worker', 'boss', 'dispatcher', 'protocol'],
  NEXT_CARD_CLAIM: ['worker', 'nudge', 'protocol'],
  CARD_START_CLAIM: ['worker', 'protocol'],
  UNITY_LIMITS_CLAIM: ['unity'],
  DISPATCHER_REFUSED_CLAIM: ['boss', 'dispatcher', 'protocolBoss']
};

test('every claim is stated in the text of each session that needs it', (t) => {
  assert.deepEqual(Object.keys(C).sort(), Object.keys(STATED_IN).sort(), 'a new claim names its readers here');
  const text = rendered(t);
  for (const [name, readers] of Object.entries(STATED_IN)) {
    for (const r of readers) assert.ok(text[r].includes(C[name]), name + ' in ' + r);
  }
  // Camp has no refusal for this one, so the prompts are the only place Pichu's limit on rulings is stated.
  for (const r of ['boss', 'dispatcher']) assert.match(text[r], /\bnever record a ruling\b/i, 'ruling limit in ' + r);
});

// Wordings a rule can be restated in. What is left of each text after the claims are removed may hold none of them.
const RESTATEMENTS = [
  /\bdirectly assigned card (?:stays|keeps)\b/i,
  /\bleftovers? becomes?\b/i,
  /\bunjudged findings\b/i,
  /\bsend`? (?:carries|refuses)\b/i,
  /\bonly (?:the )?(?:Boss|you|review(?:er)?)\b[^.\n]{0,40}\b(?:closes?|sets?)\b/i,
  /\bworkers? never sets?\b/i,
  /\bsole\s+integrator\b/i,
  /\bnever a push\b/i,
  /\bone tier (?:above|up)\b/i,
  /\bstarts the recipient\b/i,
  /\bwork reaches a worker\b/i,
  /\bcommits? the (?:named )?paths\b/i,
  /\b(?:max|at most) \d+ (?:concurrent|at once|agent unity)\b/i,
  /\bnothing asks Lime\b|\basks Lime nothing\b/i,
  /\bafter (?:two|2) send-backs\b|\bthird send-back\b/i,
  /\b(?:own )?fresh session\b[^.\n]{0,60}\bnext (?:card|one)\b/i,
  /\brefuses done on a card\b/i,
  /partial[^\n]{0,80}\bholds (?:the )?merge\b/i,
  /"act"\s*:\s*"done"/
];

test('no session text restates a rule outside its claim', (t) => {
  const claims = Object.values(C).sort((a, b) => b.length - a.length);
  const found = [];
  for (const [name, full] of Object.entries(rendered(t))) {
    const rest = claims.reduce((s, c) => s.split(c).join(' [claim] '), full);
    for (const re of RESTATEMENTS) {
      const m = rest.match(re);
      if (m) found.push(name + ': ' + rest.slice(Math.max(0, m.index - 40), m.index + 100).replace(/\n/g, ' '));
    }
  }
  assert.deepEqual(found, []);
});

test('the restart defaults in PROTOCOL-BOSS.md are the timings the code uses', (t) => {
  const { DEFAULT_TIMINGS } = loadTs('src/main/timings.ts');
  const text = rendered(t).protocolBoss;
  const minutes = (ms) => ms / 60_000;
  assert.ok(text.includes('default ' + minutes(DEFAULT_TIMINGS.stallAfterMs) + ' minutes with no session activity'));
  assert.ok(text.includes('(default ' + minutes(DEFAULT_TIMINGS.restartRecentActivityMs) + ' minutes)'));
});
