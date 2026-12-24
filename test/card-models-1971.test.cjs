'use strict';
// Card 1971: the card records which model each worker session actually ran on, and every ask_lime entry shows it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { recordModelRun, modelsLabel, workedByLine, MODEL_RUN_CAP } = loadTs('src/main/cardModels.ts');
const { parseAgentSdkOutput, AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const run = (over = {}) => ({ agent: 'w1', provider: 'claude', model: 'claude-sonnet-5-6', step: 1, start: '2026-12-05T20:00:00.000Z', end: '2026-12-05T20:05:00.000Z', ...over });

test('recording appends runs, caps them, and drops a malformed run', () => {
  let m = recordModelRun(undefined, run());
  m = recordModelRun(m, run({ model: 'claude-opus-4-7', effort: 'high', step: 2 }));
  assert.equal(m.length, 2);
  assert.deepEqual(recordModelRun(m, { agent: 'w1' }), m, 'a run with no model is not recorded');
  let big = [];
  for (let i = 0; i < MODEL_RUN_CAP + 5; i++) big = recordModelRun(big, run({ step: i }));
  assert.equal(big.length, MODEL_RUN_CAP);
  assert.equal(big[big.length - 1].step, MODEL_RUN_CAP + 4, 'the newest runs are kept');
});

test('the label lists each model once with its effort, in first-use order', () => {
  const m = [run(), run({ model: 'claude-opus-4-7', effort: 'high' }), run({ step: 3 })];
  assert.equal(modelsLabel(m), 'claude-sonnet-5-6 (medium), claude-opus-4-7 (high)');
  assert.equal(modelsLabel([]), '');
  assert.equal(workedByLine([]), '');
  assert.equal(workedByLine(m), 'Model(s) that did this work: claude-sonnet-5-6 (medium), claude-opus-4-7 (high)');
});

test('the runner output reports the models the session actually ran on', () => {
  const out = 'CREDITS_USAGE ' + JSON.stringify({ num_turns: 3, cost_usd: 0.1, model: 'requested', models_used: ['claude-opus-4-7', 'claude-haiku-5-5'] });
  assert.deepEqual(parseAgentSdkOutput(out).models, ['claude-opus-4-7', 'claude-haiku-5-5']);
  assert.equal(parseAgentSdkOutput('CREDITS_USAGE {"num_turns":1}').models, undefined);
});

function engine(stdout, runs) {
  return new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: () => '/h', scratchRoot: () => '/s',
    runCamp: async () => ({ ok: true, stdout }), writePayload: () => {}, removePayload: () => {}, getSession: () => undefined,
    recordSession: () => {}, pane: () => {}, log: () => {}, onRun: (r) => runs.push(r)
  });
}

test('an SDK wake records the effort it launched with on its doing card', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-698-sdk-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'x', status: 'doing', assignee: 'w1', dependsOn: [], priority: 'next', createdAt: new Date().toISOString() }]);
  const runs = [];
  await engine('CREDITS_USAGE {"num_turns":1}', runs).wake({ agentId: 'w1', wake: 'doing', cwd: '/wt', prompt: 'p', model: 'claude-sonnet-5-6', effort: 'xhigh' });
  hive.recordCardModelRun(runs[0]);
  const c1 = hive.tasks().tasks.find((x) => x.id === 'c1');
  assert.equal(c1.models[0].effort, 'xhigh');
});

test('a finished wake reports the actual model, not the requested one, with start and end', async () => {
  const runs = [];
  const out = 'CREDITS_USAGE ' + JSON.stringify({ num_turns: 2, models_used: ['claude-opus-4-7'] });
  await engine(out, runs).wake({ agentId: 'w1', wake: 'doing', cwd: '/wt', prompt: 'p', model: 'claude-sonnet-5-6' });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].agentId, 'w1');
  assert.deepEqual(runs[0].models, ['claude-opus-4-7']);
  assert.ok(runs[0].start && runs[0].end && runs[0].start <= runs[0].end);
});

test('a wake whose runner named no model falls back to the requested model, flagged as requested', async () => {
  const runs = [];
  await engine('CREDITS_USAGE {"num_turns":1}', runs).wake({ agentId: 'w1', wake: 'doing', cwd: '/wt', prompt: 'p', model: 'claude-sonnet-5-6' });
  assert.deepEqual(runs[0].models, ['claude-sonnet-5-6']);
  assert.equal(runs[0].requestedOnly, true);
});

test('the hive writes the run onto the agent\'s doing card with its step', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1971-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([
    { id: 'c1', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', steps: [{ title: 'a', kind: 'code' }, { title: 'b', kind: 'code' }], currentStep: 2, dependsOn: [], createdAt: '2026-12-05T00:00:00Z' },
    { id: 'c2', title: 'Other', assignee: 'w1', status: 'todo', project: 'PokeCamp', steps: [{ title: 'a', kind: 'code' }], dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }
  ]);
  hive.recordCardModelRun({ agentId: 'w1', models: ['claude-opus-4-7'], start: '2026-12-05T20:00:00.000Z', end: '2026-12-05T20:01:00.000Z' });
  const cards = hive.tasks().tasks;
  const c1 = cards.find((x) => x.id === 'c1');
  assert.equal(c1.models.length, 1);
  assert.equal(c1.models[0].model, 'claude-opus-4-7');
  assert.equal(c1.models[0].agent, 'w1');
  assert.equal(c1.models[0].provider, 'claude');
  assert.equal(cards.find((x) => x.id === 'c2').models, undefined, 'a todo card is untouched');
  hive.recordCardModelRun({ agentId: 'nobody', models: ['x'], start: 'a', end: 'b' });
});

function hiveWith(card) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1971-ask-'));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  return root;
}

test('ask_lime result and decision entries carry the models line the harness adds', (t) => {
  const card = { id: 'c1', project: 'PokeCamp', models: [run(), run({ model: 'claude-opus-4-7', effort: 'high' })] };
  const root = hiveWith(card);
  t.after(() => rmTree(root));
  const base = { hiveRoot: root, agentId: 'god-1', cardId: 'c1', outboxDir: path.join(root, 'out'), writeFileFn: () => {}, questionMd: '**Which icon looks best on the shelf?** Both are attached.' };
  const dec = askLime({ ...base, kind: 'decision', answers: 'yes_no' });
  assert.equal(dec.ok, true, dec.error);
  assert.match(dec.patchPayload.body.humanQAAppend.q, /Model\(s\) that did this work: claude-sonnet-5-6 \(medium\), claude-opus-4-7 \(high\)/);
  const res = askLime({ ...base, kind: 'result', label: 'check', questionMd: '**The icon check passed on every size.** Nothing to answer.' });
  assert.equal(res.ok, true, res.error);
  assert.match(res.patchPayload.body.resultsAppend.text, /Model\(s\) that did this work: claude-sonnet-5-6 \(medium\), claude-opus-4-7 \(high\)/);
});

test('a card with no recorded models adds nothing to the ask', (t) => {
  const root = hiveWith({ id: 'c1', project: 'PokeCamp' });
  t.after(() => rmTree(root));
  const r = askLime({ hiveRoot: root, agentId: 'god-1', cardId: 'c1', kind: 'decision', answers: 'yes_no', outboxDir: path.join(root, 'out'), writeFileFn: () => {}, questionMd: '**Which icon looks best on the shelf?** Both are attached.' });
  assert.equal(r.ok, true, r.error);
  assert.ok(!/Model\(s\)/.test(r.patchPayload.body.humanQAAppend.q));
});

// ---- round 2: PTY sessions, effort, and the views really render the list ----
const { openSessionRun, closeSessionRuns, cardCallCount } = loadTs('src/shared/cardModels.ts');

test('a PTY session opens one run per session and model, and closing sets its end', () => {
  const r = { agent: 'w1', provider: 'claude', model: 'claude-opus-4-7', session: 's1', effort: 'high', start: '2026-12-05T20:00:00.000Z', end: '2026-12-05T20:00:00.000Z' };
  let m = openSessionRun(undefined, r);
  m = openSessionRun(m, r);
  assert.equal(m.length, 1, 'the same session and model is one row');
  m = openSessionRun(m, { ...r, model: 'claude-sonnet-5-6' });
  assert.equal(m.length, 2, 'a model change in the session is a new row');
  m = closeSessionRuns(m, 's1', '2026-12-05T21:00:00.000Z');
  assert.ok(m.every((x) => x.end === '2026-12-05T21:00:00.000Z' && x.session === 's1'));
  assert.equal(m[0].effort, 'high');
  assert.equal(closeSessionRuns(m, 'other', 'x')[0].end, '2026-12-05T21:00:00.000Z');
});

test('the hive opens a PTY run on the doing card with model, effort, step, then ends it at teardown', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1971-pty-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c1', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', steps: [{ title: 'a', kind: 'code' }, { title: 'b', kind: 'code' }], currentStep: 2, dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  const open = { agentId: 'w1', sessionId: 'sess-1', model: 'claude-opus-4-7', effort: 'high', start: '2026-12-05T20:00:00.000Z' };
  hive.openPtyModelRun(open);
  hive.openPtyModelRun(open);
  let c = hive.tasks().tasks.find((x) => x.id === 'c1');
  assert.equal(c.models.length, 1);
  assert.deepEqual([c.models[0].agent, c.models[0].provider, c.models[0].model, c.models[0].effort, c.models[0].step, c.models[0].start], ['w1', 'claude', 'claude-opus-4-7', 'high', 1, '2026-12-05T20:00:00.000Z']);
  hive.closePtyModelRun('sess-1', '2026-12-05T20:30:00.000Z');
  c = hive.tasks().tasks.find((x) => x.id === 'c1');
  assert.equal(c.models[0].end, '2026-12-05T20:30:00.000Z');
  assert.equal(c.models[0].start, '2026-12-05T20:00:00.000Z');
});

test('a PTY run with no doing card is refused (so the caller retries); a new session or model closes the earlier open run', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1971-pty2-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const open = { agentId: 'w1', sessionId: 'sess-1', model: 'claude-opus-4-7', start: '2026-12-05T20:00:00.000Z' };
  assert.equal(hive.openPtyModelRun(open), false, 'no doing card: not recorded');
  hive.writeTasks([{ id: 'c1', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  assert.equal(hive.openPtyModelRun(open), true, 'a retry once the card exists records it');
  assert.equal(hive.openPtyModelRun({ ...open, model: 'claude-sonnet-5-6', start: '2026-12-05T20:10:00.000Z' }), true);
  assert.equal(hive.openPtyModelRun({ ...open, sessionId: 'sess-2', start: '2026-12-05T20:20:00.000Z' }), true);
  hive.closePtyModelRun('sess-2', '2026-12-05T20:30:00.000Z');
  const m = hive.tasks().tasks.find((x) => x.id === 'c1').models;
  assert.deepEqual(m.map((x) => [x.session, x.model, x.start.slice(11, 16), x.end.slice(11, 16)]), [
    ['sess-1', 'claude-opus-4-7', '20:00', '20:10'], ['sess-1', 'claude-sonnet-5-6', '20:10', '20:20'], ['sess-2', 'claude-opus-4-7', '20:20', '20:30']]);
});

test('a PTY session that moves to a new doing card opens a run there; an A->B->A model flip ends with A open; a resumed session reopens after teardown', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1971-pty3-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const card = (id, status) => ({ id, title: id, assignee: 'w1', status, project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' });
  const get = (id) => hive.tasks().tasks.find((x) => x.id === id).models ?? [];
  const o = (model, mm) => ({ agentId: 'w1', sessionId: 's1', model, start: `2026-12-05T20:${mm}:00.000Z` });
  hive.writeTasks([card('c1', 'doing'), card('c2', 'todo')]);
  hive.openPtyModelRun(o('A', '00'));
  hive.writeTasks([card('c1', 'done'), card('c2', 'doing')]);
  assert.equal(hive.openPtyModelRun(o('A', '10')), true);
  assert.equal(get('c1')[0].end.slice(11, 16), '20:10', 'the earlier card run ends');
  assert.equal(get('c2').length, 1);
  hive.openPtyModelRun(o('A', '11'));
  assert.equal(get('c2').length, 1, 'the beat repeat adds nothing');
  hive.openPtyModelRun(o('B', '20'));
  hive.openPtyModelRun(o('A', '30'));
  const m = get('c2');
  assert.deepEqual(m.map((x) => [x.model, x.start.slice(14, 16), x.end.slice(14, 16)]), [['A', '10', '20'], ['B', '20', '30'], ['A', '30', '30']]);
  hive.closePtyModelRun('s1', '2026-12-05T20:40:00.000Z');
  hive.openPtyModelRun(o('A', '50'));
  const r = get('c2');
  assert.equal(r.length, 4, 'resume after teardown opens a new run');
  assert.equal(r[3].start.slice(14, 16), '50');
});

test('one session that moves between cards splits its tool calls by card (card lo0cn9)', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-lo0cn9-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const card = (id, status) => ({ id, title: id, assignee: 'w1', status, project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' });
  const calls = (id) => cardCallCount(hive.tasks().tasks.find((x) => x.id === id).models);
  const o = (mm) => ({ agentId: 'w1', sessionId: 's1', model: 'A', start: `2026-12-05T20:${mm}:00.000Z` });
  const tick = (n) => { for (let i = 0; i < n; i++) hive.noteToolCall('w1'); };
  hive.writeTasks([card('c1', 'doing'), card('c2', 'todo')]);
  hive.openPtyModelRun(o('00'));
  tick(5);
  hive.writeTasks([card('c1', 'done'), card('c2', 'doing')]);
  hive.openPtyModelRun(o('10'));
  assert.equal(calls('c1'), 5, 'the first card keeps the calls made while it was open');
  tick(3);
  hive.openPtyModelRun(o('11'));
  hive.closePtyModelRun('s1', '2026-12-05T20:30:00.000Z');
  assert.equal(calls('c1'), 5, 'teardown does not add the whole session to the first card');
  assert.equal(calls('c2'), 3, 'the second card has only its own calls');
});

const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const MODELS = [run({ model: 'claude-sonnet-5-6' }), run({ model: 'claude-opus-4-7', effort: 'high', session: 's1' })];

function desktopText(raw) {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  globalThis.React = React;
  try {
    const { TaskDetail, parseTasks } = loadTs('src/renderer/src/components/TasksKanban.tsx');
    const all = parseTasks({ tasks: [raw] });
    const noop = () => {};
    return renderToStaticMarkup(React.createElement(TaskDetail, { task: all[0], all, onMove: noop, onAssign: noop, onClose: noop }));
  } finally { delete globalThis.window; delete globalThis.React; }
}

test('the desktop card detail renders the models list from a raw ledger card', () => {
  const html = desktopText({ id: 'c1', title: 'Card', status: 'doing', priority: 'medium', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', project: 'PokeCamp', models: MODELS });
  assert.match(html, /data-testid="card-models"/);
  assert.match(html.replace(/<[^>]+>/g, ''), /claude-sonnet-5-6 \(medium\), claude-opus-4-7 \(high\)/);
  assert.ok(!/card-models/.test(desktopText({ id: 'c2', title: 'No models', status: 'todo', priority: 'medium', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' })));
});

test('the phone card detail carries the models label the page prints', () => {
  const { taskDetail } = loadTs('src/main/phone.ts');
  const r = taskDetail({ tasks: () => ({ tasks: [{ id: 'c1', title: 'Card', status: 'doing', models: MODELS }] }) }, 'c1');
  assert.equal(r.ok, true);
  assert.equal(r.task.models, 'claude-sonnet-5-6 (medium), claude-opus-4-7 (high)');
});

test('card 2224: a model is listed once with its distinct efforts; every recorded run has an effort', () => {
  const { openSessionRun, DEFAULT_RUN_EFFORT } = loadTs('src/shared/cardModels.ts');
  const m = [run(), run({ model: 'claude-haiku-5-5', effort: 'medium' }), run({ model: 'claude-haiku-5-5', effort: undefined, requestedOnly: true })];
  assert.equal(modelsLabel(m.reduce((a, r) => recordModelRun(a, r), [])), 'claude-sonnet-5-6 (medium), claude-haiku-5-5 (medium)');
  assert.equal(modelsLabel([run({ model: 'h', effort: 'low' }), run({ model: 'h', effort: 'medium' })]), 'h (low, medium)');
  assert.equal(recordModelRun(undefined, run())[0].effort, DEFAULT_RUN_EFFORT);
  assert.equal(openSessionRun(undefined, run({ session: 's1' }))[0].effort, DEFAULT_RUN_EFFORT);
});
