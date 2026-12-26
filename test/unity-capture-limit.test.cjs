'use strict';
// A limit on the Unity captures taken to judge a look. A round is every capture of one card and kind in one code state.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const limit = loadTs('src/main/unityCaptureLimit.ts');
const { codeStateOf } = loadTs('src/main/unityCodeState.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const START_MS = Date.parse('2026-12-23T12:00:00Z');
const linuxOnly = { skip: process.platform !== 'linux' };
const CARD = 'task-20261223120000-1';

// executeMethods from the hive's log.jsonl and the game's Assets/**/Editor classes.
test('look captures are told from tests, checks, bakes, probes, builds and footage', () => {
  const other = ['FireCapture.Run', 'CascadeClipCapture.Run', 'GravityTactics.EditorTools.CablesSnipCapture.Run', 'BoneCountryReview.Run', 'TmpWalkInCapture.Run', 'HitVfxCapture.Run'];
  const ui = ['BattleUiCapture.Run', 'FlowUiCapture.Run', 'GravityTactics.EditorTools.InventoryUiCapture.Run', 'KeywordTagsCapture.Run', 'BattleUnitPanelTooltipCapture.Run'];
  const neither = ['ReleaseCompileCheck.Run', 'MapBakeTool.BakeOneMapFromEnv', 'BugHuntFuzz.Run', 'CaptureReelRun.Run', 'ReelReplayRecorder.Run', 'FrameStatsCaptureCheck.Run', 'ErrorCaptureCheck.Run', 'AutopilotRunCapture.Run', 'SteamMediaCapture.Run', 'BuildScripts.BuildLinuxCapture', 'PadCapture.BuildLinuxLocal2', 'CorpseFireProbe.Run', 'ZeroCaptureProbe.Run', 'GameTextImporter.Import', 'UnityEditor.TestTools.TestRunner.CommandLineTest.Run', 'GravityTactics.Tests.EditMode.FeedbackCaptureAndInputTests.RunAllTests', undefined];
  for (const m of other) assert.equal(limit.captureKind(m), 'other', m);
  for (const m of ui) assert.equal(limit.captureKind(m), 'ui', m);
  for (const m of neither) assert.equal(limit.captureKind(m), null, String(m));
});

test('bad settings fall back to the defaults, and 0 turns a limit off', () => {
  const bad = { limit: -1, uiLimit: 1.5, methods: ['('], uiMethods: 'x', projects: 7 };
  assert.equal(limit.captureLimitFor('other', bad), 1);
  assert.equal(limit.captureLimitFor('ui', bad), 2);
  assert.equal(limit.captureKind('FireCapture.Run', bad), 'other');
  assert.equal(limit.captureKind('BattleUiCapture.Run', bad), 'ui');
  assert.equal(limit.inLimitedRepo('GravityTactics', bad), true);
  assert.equal(limit.captureLimitFor('other', { limit: 0 }), 0);
});

test('the config keys reach the broker', () => {
  const deps = unityBrokerConfigDeps(() => ({ unityCaptureLimit: 3, unityUiCaptureLimit: 4, unityCaptureMethods: ['a'], unityUiCaptureMethods: ['b'], unityCaptureLimitProjects: ['c'], unityCaptureGitTimeoutSec: 5 }));
  assert.deepEqual(deps.captureLimit(), { limit: 3, uiLimit: 4, methods: ['a'], uiMethods: ['b'], projects: ['c'], gitTimeoutSec: 5 });
});

test('Lime\'s answers, replies and reopens are feedback; a dismissed ask and a review send-back are not', () => {
  assert.equal(limit.limeFeedbackAt({ humanQA: [{ q: 'x', dismissedAt: '2026-12-23T01:00:00Z' }], sendBackHistory: [{ answer: 'Rework: review send-back 1', when: '2026-12-23T02:00:00Z' }] }), 0);
  assert.equal(limit.limeFeedbackAt({ humanQA: [{ a: 'redo', answeredAt: '2026-12-23T03:00:00Z' }] }), Date.parse('2026-12-23T03:00:00Z'));
  assert.equal(limit.limeFeedbackAt({ limeFeedbackAt: '2026-12-23T04:00:00Z' }), Date.parse('2026-12-23T04:00:00Z'));
  assert.equal(limit.limeFeedbackAt({ sendBackHistory: [{ answer: 'Lime reopened this card: too bright', when: '2026-12-23T05:00:00Z' }] }), Date.parse('2026-12-23T05:00:00Z'));
});

test('a result reply is stamped on the card, so it starts a new count', () => {
  const { replyToResult } = loadTs('src/main/hiveRework.ts');
  const patches = [];
  replyToResult.call({
    findResult: () => ({ task: { title: 't', status: 'done' }, result: { at: '2026-12-23T01:00:00Z', text: 'r' } }),
    registry: () => ({ agents: {} }), appendCardNote: () => {}, send: () => {}, appendLog: () => {},
    patchTask: (id, patch) => patches.push([id, patch])
  }, CARD, '2026-12-23T01:00:00Z', 'too dim');
  assert.equal(patches[0][0], CARD);
  assert.ok(limit.limeFeedbackAt(patches[0][1]) > 0);
});

test('only the Boss sets captureGrant', () => {
  const card = { id: CARD, title: 't', status: 'doing', assignee: 'a1' };
  const plan = (isBoss, captureGrant) => planTaskMessage({ act: 'task-patch', sender: isBoss ? 'god' : 'a1', isBoss, tasks: [card], now: '2026-12-23T12:00:00Z', body: { id: CARD, captureGrant } });
  assert.match(plan(false, 1).reason, /field not allowed: captureGrant/);
  assert.equal(plan(true, 1).patch.captureGrant, 1);
  assert.match(plan(true, -1).reason, /captureGrant must be/);
});

test('the code state is HEAD when clean, changes with the diff, and is null when git fails', async () => {
  const state = (diff, code = 0) => codeStateOf('/p', async (cwd, args) => ({ code, stdout: args[0] === 'rev-parse' ? 'abc\n' : args[0] === 'diff' ? diff : '' }));
  assert.equal(await state(''), 'abc');
  assert.match(await state('-a'), /^abc\+[0-9a-f]{16}$/);
  assert.notEqual(await state('-a'), await state('-b'));
  assert.equal(await state('', null), null);
});

function harness(t, { card = {}, settings, disk } = {}) {
  const fs = disk ?? installFakeDisk(t, START_MS);
  const home = '/fake/md-capture-limit';
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const main = path.join(ws, 'GravityTactics');
  const worktree = path.join(ws, 'GravityTactics-2');
  const elsewhere = path.join(ws, 'OtherGame');
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  for (const p of [main, worktree, elsewhere]) put(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  put(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/master\n');
  put(path.join(elsewhere, '.git', 'HEAD'), 'ref: refs/heads/master\n');
  put(path.join(worktree, '.git'), `gitdir: ${main}/.git/worktrees/two\n`);
  put(path.join(main, '.git', 'worktrees', 'two', 'commondir'), '../..\n');
  for (const a of ['a1', 'a2']) fs.mkdirSync(path.join(hive, 'agents', a, 'unity-requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  put(path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity'), '');
  const repo = { head: 'abc', diff: '-one', pushed: false, broken: false, branch: 'work', hang: null, reads: 0 };
  const fio = fakeBrokerIo();
  const logs = [];
  const clock = { now: START_MS };
  const slots = { max: 2 };
  const theCard = { id: CARD, status: 'doing', assignee: 'a1', ...card };
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: ws, extraDirs: [] }),
    notify: () => {},
    log: (e) => logs.push(e),
    io: fio.io,
    packageCacheSource: () => null,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    now: () => clock.now,
    stallMinutes: () => 0,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    card: (id) => (id === CARD ? theCard : null),
    captureLimit: () => settings,
    maxConcurrent: () => slots.max,
    captureGit: async (cwd, args) => {
      if (repo.broken) return { code: null, stdout: '' };
      if (repo.hang) await repo.hang;
      if (args[0] === 'rev-parse') { repo.reads++; return { code: 0, stdout: `${repo.head}\n` }; }
      if (args[0] === 'symbolic-ref') return repo.branch ? { code: 0, stdout: `refs/heads/${repo.branch}\n` } : { code: 1, stdout: '' };
      if (args[0] === 'diff') return { code: 0, stdout: repo.diff };
      if (args[0] === 'merge-base') return { code: repo.pushed ? 0 : 1, stdout: '' };
      return { code: 0, stdout: '' };
    }
  }));
  let n = 0;
  const file = (body = {}, agent = 'a1') => {
    const f = path.join(hive, 'agents', agent, 'unity-requests', `r${++n}.json`);
    fs.writeFileSync(f, JSON.stringify({ project: main, executeMethod: 'FireCapture.Run', args: ['-quit'], cardId: CARD, ...body }));
    return f;
  };
  /** Files a request; returns the running stand-in Unity, or the outcome when none started. */
  const start = async (body, agent = 'a1') => {
    const f = file(body, agent);
    const before = fio.children.length;
    let out = null;
    const done = broker.handle(agent, f).then((o) => (out = o));
    await until(() => out !== null || fio.children.length > before);
    return { f, done, out, child: fio.children[before] };
  };
  const settled = () => logs.filter((e) => e.kind === 'unity-capture-counted' || e.kind === 'unity-capture-uncounted').length;
  /** Writes a file the way the run would: stamped with the run's time. */
  const film = (f, at = clock.now) => { put(f, 'x'); fs.utimesSync(f, at / 1000, at / 1000); };
  const dirOf = (r) => path.dirname(r.child.args[r.child.args.indexOf('-logFile') + 1]);
  const end = async (r, { exit = 0, image = true, wrote = [] } = {}) => {
    const dir = dirOf(r);
    if (image) put(path.join(dir, 'frames', 'a.png'), 'x');
    for (const f of wrote) film(f);
    clock.now += 60_000;
    r.child.emit('exit', exit, null);
    return r.done;
  };
  const run = async (body, opts, agent) => {
    const r = await start(body, agent);
    assert.ok(r.child, r.out?.result?.reason ?? r.out?.reason);
    await end(r, opts);
  };
  const refusal = async (body, agent) => {
    const r = await start(body, agent);
    assert.equal(r.child, undefined, 'it started');
    assert.equal(r.out.status, 'done');
    return r.out.result.reason;
  };
  return { fs, repo, broker, logs, main, worktree, elsewhere, theCard, clock, slots, fio, settled, film, dirOf, file, start, end, run, refusal };
}

test('the second code state is refused at once, in any checkout of the repo, naming the results and the Boss', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run();
  await h.run(); // same code state: the same round
  h.repo.diff = '-two';
  const reason = await h.refusal({ project: h.worktree });
  assert.match(reason, /^capture limit: card task-20261223120000-1 has used 1 of 1 effect\/animation look captures \(.*unity-results/);
  assert.match(reason, /ask the Boss, saying what the last capture showed and what has changed since/);
  assert.equal(h.logs.filter((e) => e.kind === 'unity-capture-counted').length, 1);
  assert.equal(h.logs.filter((e) => e.kind === 'unity-capture-refused').length, 1);
});

test('UI gets two rounds and is counted apart from effects', linuxOnly, async (t) => {
  const h = harness(t);
  const ui = { executeMethod: 'BattleUiCapture.Run' };
  await h.run();
  await h.run(ui);
  h.repo.diff = '-two';
  await h.run(ui);
  h.repo.diff = '-three';
  assert.match(await h.refusal(ui), /2 of 2 UI look captures/);
});

test('a failed run, a run with no image and the clean starting capture are not counted', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run({}, { exit: 1 });
  h.repo.diff = '-two';
  await h.run({}, { image: false });
  await until(() => h.settled() === 1);
  h.repo.diff = '';
  h.repo.pushed = true;
  await h.run();
  h.repo.diff = '-three';
  await h.run();
  h.repo.diff = '-four';
  await h.refusal();
});

test('captureGrant adds a round and Lime\'s answer starts a new count', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run();
  h.repo.diff = '-two';
  await h.refusal();
  h.theCard.captureGrant = 1;
  await h.run();
  h.repo.diff = '-three';
  await h.refusal();
  h.theCard.captureGrant = 0;
  h.theCard.humanQA = [{ q: 'ok?', a: 'brighter', answeredAt: new Date(h.clock.now).toISOString() }];
  h.clock.now += 1000;
  await h.run();
});

test('a capture in the same code state joins the one running', linuxOnly, async (t) => {
  const h = harness(t);
  const first = await h.start();
  const joined = await h.start({ project: h.worktree });
  assert.ok(joined.child, 'same state runs alongside');
  await h.end(joined);
  await h.end(first);
});

test('two captures that each arrive while nothing is counted do not race past the limit', linuxOnly, async (t) => {
  const h = harness(t);
  const first = await h.start();
  h.repo.diff = '-two';
  const second = await h.start({ project: h.worktree });
  assert.match(second.out.reason, /earlier code state is still running/);
  await h.end(first);
  const again = await h.broker.handle('a1', second.f);
  assert.match(again.result.reason, /capture limit/);
});

test('rounds survive a restart', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run();
  const after = harness(t, { disk: h.fs });
  after.repo.diff = '-two';
  assert.match(await after.refusal({ args: ['-quit', '-nographics'] }), /1 of 1/);
});

test('with no card the count is the agent, repo and branch; a new branch starts over', linuxOnly, async (t) => {
  const h = harness(t);
  const none = { cardId: undefined };
  await h.run(none);
  h.repo.diff = '-two';
  assert.match(await h.refusal(none), /this agent on this branch has used 1 of 1.*Name the card this work belongs to in cardId, or ask the Boss for one/);
  await h.run(none, {}, 'a2');
  h.repo.branch = 'next';
  await h.run(none);
});

test('with no card and a detached HEAD the count is the worktree', linuxOnly, async (t) => {
  const h = harness(t);
  h.repo.branch = null;
  await h.run({ cardId: undefined });
  h.repo.diff = '-two';
  await h.refusal({ cardId: undefined });
  await h.run({ cardId: undefined, project: h.worktree });
});

test('a cardId that names no card is counted as no card', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run({ cardId: undefined });
  h.repo.diff = '-two';
  assert.match(await h.refusal({ cardId: 'task-gone' }), /this agent on this branch/);
});

test('other repos, other methods, a limit of 0 and a failing git all run', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run();
  h.repo.diff = '-two';
  await h.run({ project: h.elsewhere });
  await h.run({ executeMethod: 'ReleaseCompileCheck.Run' });
  h.repo.broken = true;
  await h.run();
  assert.deepEqual(h.logs.filter((e) => e.kind === 'unity-capture-limit-skipped').map((e) => e.reason), ['git could not read the code state']);
  const off = harness(t, { settings: { limit: 0 } });
  off.repo.diff = '-three';
  await off.run();
});

// The hud643-fix request: BattleUiCapture writes where BATTLE_UI_OUT says, inside the project.
for (const [name, env, out] of [
  ['the file its env names', (p) => ({ BATTLE_UI_OUT: path.join(p, 'Temp', 'hud643', 'shot.png'), BATTLE_UI_FONT: '2' }), ['Temp', 'hud643', 'shot.png']],
  ['beside the file its env names', (p) => ({ BATTLE_UI_OUT: path.join(p, 'Temp', 'hud643', 'shot.png') }), ['Temp', 'hud643', 'shot_hover.png']],
  ['under the folder its env names', () => ({ SHOTS_OUT: 'Temp/shots' }), ['Temp', 'shots', 'a', 'f.png']],
  ['Builds/Captures', () => ({}), ['Builds', 'Captures', 'battle_ui.png']],
  ['Logs', () => ({}), ['Logs', 'hud', 'fix', 'shot.png']],
  ['MD_UNITY_OUT', () => ({}), ['MD_UNITY_OUT', 'clip.mp4']]
]) {
  test(`a run whose image is in ${name} is counted`, linuxOnly, async (t) => {
    const h = harness(t, { settings: { uiLimit: 1 } });
    const body = { executeMethod: 'BattleUiCapture.Run', env: env(h.main) };
    await h.run(body, { image: false, wrote: [path.join(h.main, ...out)] });
    await until(() => h.settled() === 1);
    h.repo.diff = '-two';
    assert.ok((await h.refusal(body)).includes(path.dirname(path.join(h.main, ...out))));
  });
}

test('an image left by an earlier run does not count, and the log says so', linuxOnly, async (t) => {
  const h = harness(t);
  h.film(path.join(h.main, 'Logs', 'old.png'), START_MS - 3_600_000);
  await h.run({}, { image: false });
  await until(() => h.settled() === 1);
  assert.equal(h.logs.find((e) => e.kind === 'unity-capture-uncounted').reason, 'the run wrote no image or video');
  h.repo.diff = '-two';
  await h.run();
});

test('a capture after Lime\'s answer in an already counted code state is a new round', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run();
  h.theCard.humanQA = [{ q: 'ok?', a: 'another angle', answeredAt: new Date(h.clock.now).toISOString() }];
  h.clock.now += 1000;
  await h.run();
  h.repo.diff = '-two';
  await h.refusal();
});

test('a capture running when Lime answers is not in the new count', linuxOnly, async (t) => {
  const h = harness(t);
  const first = await h.start();
  h.clock.now += 1000;
  h.theCard.humanQA = [{ q: 'ok?', a: 'brighter', answeredAt: new Date(h.clock.now).toISOString() }];
  await h.end(first);
  h.repo.diff = '-two';
  await h.run();
});

test('a slow git holds up only its own capture: the tick ends and a newer request runs', linuxOnly, async (t) => {
  const h = harness(t);
  let answer;
  h.repo.hang = new Promise((r) => { answer = r; });
  h.file();
  h.clock.now += 1000;
  h.file({ executeMethod: 'ReleaseCompileCheck.Run', project: h.worktree }, 'a2');
  await h.broker.tick();
  const started = () => h.logs.filter((e) => e.kind === 'unity-run-start').map((e) => e.executeMethod);
  await until(() => started().length === 1);
  assert.deepEqual(started(), ['ReleaseCompileCheck.Run']);
  assert.equal(h.logs.some((e) => e.kind === 'unity-run-deferred' && e.agentId === 'a1'), false);
  answer();
});

test('an older capture queued behind a full slot takes it ahead of a newer request, and git is read once per change', linuxOnly, async (t) => {
  const h = harness(t);
  h.slots.max = 1;
  const busy = await h.start({ executeMethod: 'ReleaseCompileCheck.Run', project: h.worktree }, 'a2');
  h.file();
  await h.broker.tick();
  await until(() => h.repo.reads === 1);
  await h.broker.tick();
  await h.broker.tick();
  assert.equal(h.repo.reads, 1);
  await h.end(busy, { image: false });
  h.clock.now += 1000;
  h.file({ executeMethod: 'BugHuntFuzz.Run', project: h.elsewhere }, 'a2');
  const before = h.fio.children.length;
  await h.broker.tick();
  await until(() => h.fio.children.length > before);
  assert.equal(h.logs.filter((e) => e.kind === 'unity-run-start').at(-1).executeMethod, 'FireCapture.Run');
});

const [JUDGED, GATE, AGAIN, WORKER] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));

test('one look at a head the gate replayed, whose PASS did not carry, is free; a worker commit counts', linuxOnly, async (t) => {
  const h = harness(t, { card: { gateLookOwed: { judged: JUDGED, head: GATE }, gateRebases: [{ from: JUDGED, to: GATE }] } });
  h.repo.diff = '';
  await h.run();
  h.repo.head = GATE;
  await h.run();
  assert.equal(h.logs.filter((e) => e.kind === 'unity-capture-counted').length, 1, 'the free look is not counted');
  h.repo.head = WORKER;
  assert.match(await h.refusal(), /used 1 of 1/);
});

const owedCard = () => ({ gateLookOwed: { judged: JUDGED, head: GATE }, gateRebases: [{ from: JUDGED, to: GATE }, { from: GATE, to: AGAIN }] });

test('the owed look is one look: repeats at its head stay free, and a later gate head counts', linuxOnly, async (t) => {
  const h = harness(t, { card: owedCard() });
  h.repo.diff = '';
  await h.run();
  h.repo.head = GATE;
  await h.run();
  await h.run();
  h.repo.head = AGAIN;
  assert.match(await h.refusal(), /used 1 of 1/);
});

test('an owed look that is still running is already taken', linuxOnly, async (t) => {
  const h = harness(t, { card: owedCard() });
  h.repo.diff = '';
  await h.run();
  h.repo.head = GATE;
  const running = await h.start();
  h.repo.head = AGAIN;
  assert.match(await h.refusal({ project: h.worktree }), /used 1 of 1/);
  await h.end(running);
});

for (const [name, outcome] of [['failed', { exit: 1 }], ['wrote no image', { image: false }]]) {
  test(`an owed look whose run ${name} is still owed`, linuxOnly, async (t) => {
    const h = harness(t, { card: owedCard() });
    h.repo.diff = '';
    await h.run();
    h.repo.head = GATE;
    await h.run({}, outcome);
    if (!outcome.exit) await until(() => h.logs.some((e) => e.kind === 'unity-capture-uncounted'));
    h.repo.head = AGAIN;
    await h.run();
  });
}

test('the free look follows a later gate replay, and a head the gate did not make from the judged one counts', linuxOnly, async (t) => {
  const owed = { judged: JUDGED, head: GATE };
  const h = harness(t, { card: { gateLookOwed: owed, gateRebases: [{ from: JUDGED, to: GATE }, { from: GATE, to: AGAIN }] } });
  h.repo.diff = '';
  await h.run();
  h.repo.head = AGAIN;
  await h.run();
  h.theCard.gateRebases = [];
  h.repo.head = GATE;
  assert.match(await h.refusal(), /used 1 of 1/);
});
