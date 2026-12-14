'use strict';

/** Card 2312: follow-ups to the 2273 merge review (#1, #2, #4, #5, #6). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const loadTs = require('../test-support/load-ts.cjs');

const { mailedCardId, sessionCards } = loadTs('src/shared/dormantWake.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const mail = (subject, extra = {}) => ({ id: `m-${subject.length}`, from: 'god', to: 'cha', act: 'request', subject, ...extra });

test('#1 a held id that is a prefix of another held id does not match the longer one', () => {
  const short = { id: 'wwr-itch' };
  const long = { id: 'wwr-itch-build' };
  for (const cards of [[short, long], [long, short]]) {
    assert.equal(mailedCardId(cards, [mail('Please do wwr-itch-build now')]), 'wwr-itch-build');
    assert.equal(mailedCardId(cards, [mail('Please do wwr-itch.')]), 'wwr-itch');
    assert.equal(mailedCardId(cards, [mail('(wwr-itch) first')]), 'wwr-itch');
    assert.equal(mailedCardId(cards, [mail('about xwwr-itch_2')]), undefined);
  }
  const held = [
    { id: 'wwr-itch', assignee: 'cha', status: 'todo', priority: 'high', createdAt: '2026-12-07T00:00:00Z' },
    { id: 'wwr-itch-build', assignee: 'cha', status: 'todo', priority: 'low', createdAt: '2026-12-07T01:00:00Z' }
  ];
  assert.equal(sessionCards('cha', held, [mail('Card wwr-itch-build: rework')])[0].id, 'wwr-itch-build');
});

/** A hive with one worker holding a hard card and a normal card; `subject` is a waking mail, if any. */
async function hiveWith(t, { subject, picked } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2312-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'hard-splat', title: 'Hard', status: 'todo', assignee: 'cha', priority: 'high', difficulty: 'hard', project: 'Studio', createdAt: '2026-12-07T00:00:00Z' },
    { id: 'camp-chrome', title: 'Mailed', status: 'todo', assignee: 'cha', priority: 'normal', difficulty: 'normal', project: 'Studio', createdAt: '2026-12-07T01:00:00Z' }
  ] }, null, 2));
  const inboxDir = path.join(root, 'agents', 'cha', 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  if (subject) {
    fs.writeFileSync(path.join(inboxDir, 'm1.json'), JSON.stringify({
      id: 'm1', from: 'god', to: 'cha', act: 'request', subject, requires_reply: true, created_at: '2026-12-07T02:00:00Z'
    }));
  }
  const readLog = () => {
    hive.flushWritesSync();
    const p = path.join(root, 'log.jsonl');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { hive, home, root, readLog };
}

test('#5 the model-pick card comes from the hive module with the ledger and inbox', async (t) => {
  const { hive } = await hiveWith(t, { subject: 'Please do camp-chrome' });
  assert.equal(typeof hive.sessionCard, 'function', 'HiveManager.sessionCard(agentId) is the pick mainIpc.ts reads');
  assert.equal(hive.sessionCard('cha')?.id, 'camp-chrome', 'the mail names a held card, so the pick reads that card');
  const { hive: quiet } = await hiveWith(t);
  assert.equal(quiet.sessionCard('cha')?.id, 'hard-splat', 'with no mail the pick reads the first open card');
});

test('#5 mainIpc.ts holds no second copy of the pick', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/mainIpc.ts'), 'utf8');
  assert.equal(/sessionCards\(/.test(src), false, 'mainIpc.ts reads hive.sessionCard instead of calling sessionCards itself');
});

test('#4 a stale pick does not override the mailed card: session card, pick and prompt agree', async (t) => {
  const { hive, readLog } = await hiveWith(t, { subject: 'Please do camp-chrome' });
  hive.notePickedCard('cha', 'hard-splat');
  await hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: os.tmpdir() });
  assert.equal(hive.sessionCardOf('cha'), 'camp-chrome', 'the mailed card wins over the stale pick');
  assert.equal(hive.sessionCard('cha')?.id, 'camp-chrome', 'the model pick reads the same card');
  assert.deepEqual(readLog().filter((e) => e.kind === 'pick-card-mismatch'), [], 'no mismatch once the pick is ignored');
});

test('#4 a pick made for this wake still leads when no mail names a card', async (t) => {
  const { hive } = await hiveWith(t);
  hive.notePickedCard('cha', 'camp-chrome');
  await hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: os.tmpdir() });
  assert.equal(hive.sessionCardOf('cha'), 'camp-chrome');
});

test('#2 an ended session leaves no session-card state behind', async (t) => {
  const { hive, root } = await hiveWith(t, { subject: 'Please do camp-chrome' });
  await hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: os.tmpdir() });
  assert.equal(hive.sessionCardOf('cha'), 'camp-chrome');
  // A mid-session switch fills switchLogged.
  const tasksPath = path.join(root, 'tasks.json');
  const ledger = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  ledger.tasks[0].status = 'doing';
  fs.writeFileSync(tasksPath, JSON.stringify(ledger, null, 2));
  hive.refreshTaskViews(true);
  assert.ok([...hive.switchLogged].some((k) => k.startsWith('cha:')), 'precondition: a switch was logged');

  hive.setDormancy({ dormant: ['cha'], archived: [] }, { caller: 'beat:dormancy-plan', reason: 'test fixture' });
  assert.equal(hive.sessionCardOf('cha'), undefined);
  assert.deepEqual(hive.sessionCardMap(), {});
  for (const map of ['sessionCardIds', 'sessionBaselineDoing', 'sessionSeq']) assert.equal(hive[map].has('cha'), false, `${map} cleared`);
  assert.deepEqual([...hive.switchLogged].filter((k) => k.startsWith('cha:')), [], 'switchLogged holds only live sessions');

  await hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: os.tmpdir() });
  hive.setArchived('cha', true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(hive.sessionCardOf('cha'), undefined, 'archiving ends the session too');
});

/** Every name a lifted main-module chunk reaches is a no-op stub unless the test supplies it. */
function stubScope(given) {
  const noop = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : noop), apply: () => noop });
  return new Proxy(given, { has: () => true, get: (o, k) => (k in o ? o[k] : k === Symbol.unscopables ? undefined : noop) });
}

function liftFrom(file, start, end, tail) {
  const src = fs.readFileSync(path.join(__dirname, '../src/main', file), 'utf8');
  const from = src.indexOf(start);
  const chunk = src.slice(from, src.indexOf(end, from)) + tail;
  return ts.transpileModule(chunk, { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } }).outputText;
}

/** A session the start prompt filled, with a logged switch, on a hive whose registry is never touched. */
async function liveSession(t) {
  const { hive, root } = await hiveWith(t, { subject: 'Please do camp-chrome' });
  await hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: os.tmpdir() });
  const tasksPath = path.join(root, 'tasks.json');
  const ledger = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  ledger.tasks[0].status = 'doing';
  fs.writeFileSync(tasksPath, JSON.stringify(ledger, null, 2));
  hive.refreshTaskViews(true);
  assert.equal(hive.sessionCardOf('cha'), 'camp-chrome', 'precondition: a session card');
  assert.ok([...hive.switchLogged].some((k) => k.startsWith('cha:')), 'precondition: a switch was logged');
  return hive;
}

function assertForgotten(hive) {
  for (const map of ['sessionCardIds', 'sessionBaselineDoing', 'sessionSeq']) assert.equal(hive[map].has('cha'), false, `${map} cleared`);
  assert.deepEqual([...hive.switchLogged].filter((k) => k.startsWith('cha:')), [], 'switchLogged holds only live sessions');
}

test('#2 teardownPty clears the session card state even when it neither archives nor sleeps the agent', async (t) => {
  const hive = await liveSession(t);
  // hive.enabled() false: teardownPty skips setArchived and setDormancy, so only its own clear can run.
  const scope = stubScope({ hive: Object.assign(Object.create(hive), { enabled: () => false }), ptyToAgent: new Map([['p1', 'cha']]), liveWorkers: new Map() });
  const js = liftFrom('mainPty.ts', 'function teardownPty(', '// 2) Remove the isolated worktree', '}\nteardownPty("p1");');
  new Function('scope', `with (scope) { ${js} }`)(scope);
  assertForgotten(hive);
});

test('#2 an agent-sdk wake that ends clears the session card state, through the mainBrokers.ts engine wiring', async (t) => {
  const hive = await liveSession(t);
  let deps;
  const scope = stubScope({ hive, AgentSdkWorkerEngine: function (d) { deps = d; } });
  const js = liftFrom('mainBrokers.ts', 'agentSdkWorker = new AgentSdkWorkerEngine({', '\n  });', '\n  });');
  new Function('scope', `with (scope) { ${js} }`)(scope);
  assert.equal(typeof deps.sessionEnded, 'function', 'mainBrokers.ts wires sessionEnded into the engine');
  deps.sessionEnded('cha');
  assertForgotten(hive);
});

test('#2 the agent-sdk engine reports the session end on every wake that ran', async () => {
  const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
  const ok = 'CREDITS_USAGE {"cost_usd":0.1,"num_turns":1,"session_id":"s2","is_error":false}';
  const ended = [];
  const engine = (stdout, procOk) => new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: (id) => `/homes/${id}`, scratchRoot: () => '/scratch',
    runCamp: async (_s, _a, _t, _j, opts) => { opts.onData(stdout); return { ok: procOk, stdout }; },
    writePayload: () => {}, removePayload: () => {}, getSession: () => undefined, recordSession: () => {},
    pane: () => {}, log: () => {}, hasMoreWork: () => true, setDormant: () => {}, onExit: () => {},
    sessionEnded: (id) => ended.push(id)
  });
  await engine(ok, true).wake({ agentId: 'cha', wake: 'todo', cwd: '/wt', prompt: 'go' });
  assert.deepEqual(ended, ['cha'], 'a wake with more work still ended its session');
  await engine('boom', false).wake({ agentId: 'cha', wake: 'todo', cwd: '/wt', prompt: 'go' });
  assert.deepEqual(ended, ['cha', 'cha'], 'a failed wake ended its session');
  await new AgentSdkWorkerEngine({ hasKey: () => false, log: () => {}, sessionEnded: (id) => ended.push(id) }).wake({ agentId: 'cha', wake: 'todo', cwd: '/wt', prompt: 'go' });
  assert.deepEqual(ended, ['cha', 'cha'], 'a refused wake never started a session');
});

function loadCardLink(hiveTasks, hiveSessionCards) {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/src/components/AgentCardLink.tsx'), 'utf8');
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const mod = { exports: {} };
  const req = (name) => (name === 'react' ? React : name.endsWith('agentCurrentCard') ? loadTs('src/shared/agentCurrentCard.ts') : {});
  const window = { cth: { hiveTasks, hiveSessionCards } };
  new Function('React', 'module', 'exports', 'require', 'window', out)(React, mod, mod.exports, req, window);
  return mod.exports;
}

test('#6 a hiveSessionCards failure still updates the panel and tile from tasks, with no session card', async () => {
  const tasks = { tasks: [{ id: 'camp-a', title: 'A', status: 'doing', assignee: 'cha', priority: 'normal' }] };
  const { readAgentCard, readSessionCards } = loadCardLink(async () => tasks, async () => { throw new Error('ipc down'); });
  assert.equal(typeof readAgentCard, 'function', 'AgentCardLink exports readAgentCard (the useAgentCard refresh)');
  assert.equal(typeof readSessionCards, 'function', 'AgentCardLink exports readSessionCards (shared with AgentStrip)');
  assert.equal((await readAgentCard('cha', true))?.id, 'camp-a', 'the panel card still comes from tasks');
  assert.deepEqual(await readSessionCards(), {}, 'a failed read is no session cards, not the stale ones');
  const strip = fs.readFileSync(path.join(__dirname, '../src/renderer/src/components/AgentStrip.tsx'), 'utf8');
  assert.equal(/hiveSessionCards\(/.test(strip), false, 'AgentStrip reads session cards through readSessionCards');
});
