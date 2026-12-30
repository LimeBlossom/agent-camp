'use strict';

/**
 * Retiring an agent (archive, reversible): Lime's Retire control on a dormant row, the
 * Boss's archive_agent camp tool, and the harness router that re-checks the Boss's
 * request. An archived agent leaves the dormant list, so mail cannot wake it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { ARCHIVE_AGENT_ACT, UNARCHIVE_AGENT_ACT, openCardsFor, validateArchiveRequest } = loadTs('src/shared/agentArchive.ts');
const { CAMP_MCP_TOOLS, archiveAgent, unarchiveAgent } = loadTs('src/main/campTools.ts');
const { archiveFromLists } = loadTs('src/renderer/src/store/archiveLists.ts');
const { planDormancy, dormantWakeReason, tasksOf } = loadTs('src/shared/dormantWake.ts');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const roster = (extra = {}) => ({
  godId: 'boss',
  known: (id) => ['boss', 'crystal-bite', 'busy', 'gone'].includes(id),
  isGod: (id) => id === 'boss',
  isArchived: (id) => id === 'gone',
  openCards: (id) => (id === 'busy' ? ['card-a'] : []),
  ...extra
});

test('openCardsFor lists ready, active, and blocked unfinished cards assigned to the agent', () => {
  const tasks = [
    { id: 't1', assignee: 'w', status: 'todo' },
    { id: 't2', assignee: 'w', status: 'doing' },
    { id: 't3', assignee: 'w', status: 'blocked' },
    { id: 't4', assignee: 'w', status: 'done' },
    { id: 't5', assignee: 'other', status: 'doing' }
  ];
  assert.deepEqual(openCardsFor('w', tasks), ['t1', 't2', 't3']);
  assert.deepEqual(openCardsFor('w', undefined), []);
});

test('only the Boss may archive, never itself, never an agent with an open card', () => {
  assert.equal(validateArchiveRequest('crystal-bite', { agentId: 'busy' }, roster()).ok, false);
  assert.match(validateArchiveRequest('crystal-bite', { agentId: 'busy' }, roster()).error, /only the Boss/);
  assert.match(validateArchiveRequest('boss', { agentId: 'boss' }, roster()).error, /Boss/);
  assert.match(validateArchiveRequest('boss', { agentId: 'ghost' }, roster()).error, /unknown agent/);
  assert.match(validateArchiveRequest('boss', { agentId: '../x' }, roster()).error, /invalid agentId/);
  const busy = validateArchiveRequest('boss', { agentId: 'busy' }, roster());
  assert.equal(busy.ok, false);
  assert.match(busy.error, /card-a/);
  assert.match(validateArchiveRequest('boss', { agentId: 'gone' }, roster()).error, /already archived/);
  const ok = validateArchiveRequest('boss', { agentId: 'crystal-bite', reason: 'temp worker, card closed' }, roster());
  assert.deepEqual(ok, { ok: true, request: { agentId: 'crystal-bite', reason: 'temp worker, card closed' } });
});

test('archive_agent is a camp tool that queues a harness message, and refuses without writing', (t) => {
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'archive_agent');
  assert.ok(tool, 'archive_agent tool is listed');
  assert.deepEqual(tool.inputSchema.required, ['agentId']);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-archive-tool-'));
  t.after(() => rmTree(home));
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ godId: 'boss', agents: { boss: { isGod: true }, 'crystal-bite': {}, busy: {} } }));
  fs.writeFileSync(path.join(home, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-a', assignee: 'busy', status: 'doing' }] }));
  const outboxDir = path.join(home, 'agents', 'boss', 'outbox');

  const refused = archiveAgent({ hiveRoot: home, agentId: 'boss', args: { agentId: 'busy' }, outboxDir });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /card-a/);
  assert.equal(fs.existsSync(outboxDir) ? fs.readdirSync(outboxDir).length : 0, 0);

  const notBoss = archiveAgent({ hiveRoot: home, agentId: 'busy', args: { agentId: 'crystal-bite' }, outboxDir });
  assert.equal(notBoss.ok, false);

  const queued = archiveAgent({ hiveRoot: home, agentId: 'boss', args: { agentId: 'crystal-bite' }, outboxDir });
  assert.equal(queued.ok, true);
  const msg = JSON.parse(fs.readFileSync(queued.queued, 'utf8'));
  assert.equal(msg.to, 'harness');
  assert.equal(msg.act, ARCHIVE_AGENT_ACT);
  assert.equal(msg.body.agentId, 'crystal-bite');
});

async function hiveRig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-archive-route-'));
  const emitted = [];
  const hive = new HiveManager(() => home, (channel, payload) => { emitted.push({ channel, payload }); return true; });
  // Drain queued hive writes before the folder goes, so a late write cannot re-create a file in it.
  t.after(async () => {
    try { await hive.flushCommits(); } finally { rmTree(home); }
  });
  await hive.ensureAgent({ id: 'boss', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'crystal-bite', name: 'Crystal Bite', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'busy', name: 'Busy', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'card-a', title: 'A', assignee: 'busy', status: 'todo', dependsOn: [] }]);
  // Card 4801: unarchive answers ok only once roster.json holds the agent, so the floor has a roster.
  fs.writeFileSync(path.join(home, 'roster.json'), JSON.stringify({ version: 1, agents: [], archived: [], restorable: [] }), 'utf8');
  const root = path.join(home, 'hive');
  const send = (from, body, act = ARCHIVE_AGENT_ACT) => {
    const file = `${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    fs.writeFileSync(path.join(root, 'agents', from, 'outbox', file), JSON.stringify({ to: 'harness', act, body }), 'utf8');
    return hive.routeOnce();
  };
  const reg = () => JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
  const inbox = (id) => fs.readdirSync(path.join(root, 'agents', id, 'inbox')).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(root, 'agents', id, 'inbox', f), 'utf8')));
  return { hive, emitted, send, reg, inbox };
}

test('the router archives on a Boss request, tells the renderer and the Boss', async (t) => {
  const { emitted, send, reg, inbox } = await hiveRig(t);
  send('boss', { agentId: 'crystal-bite', reason: 'old temp worker' });
  assert.equal(reg().agents['crystal-bite'].archived, true);
  assert.ok(emitted.some((e) => e.channel === 'hive:agentArchived' && e.payload?.id === 'crystal-bite'));
  assert.ok(inbox('boss').some((m) => /crystal-bite archived/.test(m.subject)));
});

test('unarchive_agent restores an archived agent dormant, and refuses a non-archived or unknown id', async (t) => {
  const { hive, emitted, send, reg, inbox } = await hiveRig(t);
  send('boss', { agentId: 'crystal-bite' });
  assert.equal(reg().agents['crystal-bite'].archived, true);
  const un = (from, body) => send(from, body, UNARCHIVE_AGENT_ACT);
  un('boss', { agentId: 'crystal-bite' });
  assert.notEqual(reg().agents['crystal-bite'].archived, true);
  assert.equal(reg().agents['crystal-bite'].dormant, true);
  assert.ok(emitted.some((e) => e.channel === 'hive:agentUnarchived' && e.payload?.id === 'crystal-bite'));
  assert.ok(inbox('boss').some((m) => /crystal-bite restored/.test(m.subject)));
  un('boss', { agentId: 'crystal-bite' });
  assert.ok(inbox('boss').some((m) => /not archived/.test(m.subject)));
  un('boss', { agentId: 'ghost' });
  assert.ok(inbox('boss').some((m) => /unknown agent/.test(m.subject)));
  un('busy', { agentId: 'crystal-bite' });
  assert.ok(inbox('busy').some((m) => /only the Boss/.test(m.subject)));
});

test('an unarchived agent is dormant again and its todo card wakes it; archived it would not be', async (t) => {
  const { hive, send, reg } = await hiveRig(t);
  hive.setArchived('busy', true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(reg().agents.busy.archived, true);
  send('boss', { agentId: 'busy' }, UNARCHIVE_AGENT_ACT);
  const a = reg().agents.busy;
  assert.ok(a.dormant && !a.archived, 'listed as dormant, not archived');
  const wake = dormantWakeReason('busy', tasksOf(hive.tasks()), []);
  assert.deepEqual(wake?.taskIds, ['card-a']);
  const plan = planDormancy(reg().agents, {
    boot: false, godId: 'boss', liveIds: new Set(), rosterIds: new Set(['busy']), restorableIds: new Set(['busy'])
  });
  assert.deepEqual(plan, { dormant: [], archived: [] });
});

test('an unarchived agent absent from the roster stays dormant through roster syncs and a restart, until the roster lists it', async (t) => {
  const { hive, send, reg } = await hiveRig(t);
  const none = new Set();
  const sync = (boot, ids = []) => {
    const plan = hive.dormancyPlan({ rosterIds: new Set(ids), restorableIds: new Set(ids), liveIds: none, boot });
    // The dismissal that follows an unarchive is deliberate, so it uses an explicit caller (card 5570 holds beat archives for 60 s).
    hive.setDormancy(plan, { caller: 'card-close', reason: 'test fixture' });
    return plan;
  };
  send('boss', { agentId: 'crystal-bite' }, ARCHIVE_AGENT_ACT);
  send('boss', { agentId: 'crystal-bite' }, UNARCHIVE_AGENT_ACT);
  sync(false);
  sync(false, ['other']);
  assert.ok(reg().agents['crystal-bite'].dormant && !reg().agents['crystal-bite'].archived, 'runtime sync keeps it dormant');
  sync(true);
  assert.ok(reg().agents['crystal-bite'].dormant && !reg().agents['crystal-bite'].archived, 'boot sync keeps it dormant');
  sync(false, ['crystal-bite']);
  assert.equal(reg().agents['crystal-bite'].unarchiveHold, undefined, 'the roster listing it releases the hold');
  sync(false);
  assert.equal(reg().agents['crystal-bite'].archived, true, 'a later dismissal archives it');
});

test('unarchive_agent tool queues for the harness and refuses a non-archived id', (t) => {
  assert.ok(CAMP_MCP_TOOLS.find((x) => x.name === 'unarchive_agent'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-unarchive-tool-'));
  t.after(() => rmTree(home));
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ godId: 'boss', agents: { boss: { isGod: true }, gone: { archived: true }, live: {} } }));
  const outboxDir = path.join(home, 'agents', 'boss', 'outbox');
  assert.match(unarchiveAgent({ hiveRoot: home, agentId: 'boss', args: { agentId: 'live' }, outboxDir }).error, /not archived/);
  assert.equal(unarchiveAgent({ hiveRoot: home, agentId: 'live', args: { agentId: 'gone' }, outboxDir }).ok, false);
  const q = unarchiveAgent({ hiveRoot: home, agentId: 'boss', args: { agentId: 'gone' }, outboxDir });
  assert.equal(q.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(q.queued, 'utf8')).act, UNARCHIVE_AGENT_ACT);
});

test('the router refuses a worker sender, an open card, and a live session, touching nothing', async (t) => {
  const { hive, emitted, send, reg, inbox } = await hiveRig(t);
  send('crystal-bite', { agentId: 'busy' });
  assert.notEqual(reg().agents.busy.archived, true);
  assert.ok(inbox('crystal-bite').some((m) => /refused/.test(m.subject)));

  send('boss', { agentId: 'busy' });
  assert.notEqual(reg().agents.busy.archived, true);
  assert.ok(inbox('boss').some((m) => /refused/.test(m.subject) && /card-a/.test(`${m.subject} ${m.body}`)));

  hive.setArchiveAgentGuard((id) => (id === 'crystal-bite' ? 'it has a live session' : null));
  send('boss', { agentId: 'crystal-bite' });
  assert.notEqual(reg().agents['crystal-bite'].archived, true);
  assert.ok(inbox('boss').some((m) => /refused/.test(m.subject) && /live session/.test(`${m.subject} ${m.body}`)));
  assert.equal(emitted.filter((e) => e.channel === 'hive:agentArchived').length, 0);
});

test('endSession: a live idle worker is ended then archived; without it refused; an open card or mid-tool-call still refuses', async (t) => {
  const { hive, emitted, send, reg, inbox } = await hiveRig(t);
  const live = new Set(['crystal-bite', 'busy']);
  const midCall = new Set();
  const ended = [];
  hive.setArchiveAgentGuard((id, endSession) => {
    if (!live.has(id)) return null;
    if (!endSession) return 'it has a live terminal session (close its tab, or pass endSession: true to end it)';
    return midCall.has(id) ? 'it is mid-tool-call' : null;
  });
  hive.setArchiveSessionEnder((id) => { ended.push(id); live.delete(id); });

  send('boss', { agentId: 'crystal-bite' });
  assert.notEqual(reg().agents['crystal-bite'].archived, true);
  assert.deepEqual(ended, []);
  assert.ok(inbox('boss').some((m) => /refused/.test(m.subject) && /endSession/.test(`${m.subject} ${m.body}`)));

  midCall.add('crystal-bite');
  send('boss', { agentId: 'crystal-bite', endSession: true });
  assert.notEqual(reg().agents['crystal-bite'].archived, true);
  assert.deepEqual(ended, []);

  send('boss', { agentId: 'busy', endSession: true });
  assert.notEqual(reg().agents.busy.archived, true);
  assert.deepEqual(ended, []);
  assert.ok(inbox('boss').some((m) => /refused/.test(m.subject) && /card-a/.test(`${m.subject} ${m.body}`)));

  midCall.clear();
  send('boss', { agentId: 'crystal-bite', endSession: true, reason: 'stalled, quota blocked' });
  assert.deepEqual(ended, ['crystal-bite']);
  assert.equal(reg().agents['crystal-bite'].archived, true);
  assert.ok(emitted.some((e) => e.channel === 'hive:agentArchived' && e.payload?.id === 'crystal-bite'));
  await hive.flushCommits();
  const logged = logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(logged.some((r) => r.kind === ARCHIVE_AGENT_ACT && r.ok === true && r.agentId === 'crystal-bite' && r.endSession === true));
});

test('archive_agent carries endSession through validation and the tool schema', () => {
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'archive_agent');
  assert.equal(tool.inputSchema.properties.endSession.type, 'boolean');
  assert.deepEqual(validateArchiveRequest('boss', { agentId: 'crystal-bite', endSession: true }, roster()),
    { ok: true, request: { agentId: 'crystal-bite', endSession: true } });
  assert.equal(validateArchiveRequest('boss', { agentId: 'crystal-bite', endSession: 'yes' }, roster()).request.endSession, undefined);
});

const agent = (id, extra = {}) => ({ id, name: id, status: 'idle', ...extra });

test('archiving a dormant agent moves it off the dormant list, so mail cannot wake it', () => {
  const state = { agents: [agent('boss', { isGod: true })], restorableAgents: [agent('crystal-bite'), agent('junk-refs')], archivedAgents: [] };
  const next = archiveFromLists(state, 'crystal-bite');
  assert.deepEqual(next.restorableAgents.map((a) => a.id), ['junk-refs']);
  assert.deepEqual(next.archivedAgents.map((a) => a.id), ['crystal-bite']);
  assert.equal(next.archivedAgents[0].archived, true);
  assert.equal(next.agents, state.agents);
  // The next dormancy pass must not flip it back to dormant once it is off the dormant list.
  const plan = planDormancy(
    { boss: { isGod: true }, 'crystal-bite': { archived: true } },
    { boot: false, godId: 'boss', liveIds: new Set(), rosterIds: new Set(['junk-refs']), restorableIds: new Set(next.restorableAgents.map((a) => a.id)) }
  );
  assert.ok(!plan.dormant.includes('crystal-bite'));
});

test('archiving a live agent still works and an unknown id is a no-op', () => {
  const state = { agents: [agent('w', { ptyId: 'p1', status: 'working' })], restorableAgents: [], archivedAgents: [] };
  const next = archiveFromLists(state, 'w');
  assert.deepEqual(next.agents, []);
  assert.equal(next.archivedAgents[0].ptyId, undefined);
  assert.equal(archiveFromLists(state, 'nobody'), null);
});

test('the dormant row has a confirmed Retire control that archives through main', () => {
  const panel = read('src/renderer/src/components/CommandCenterPanel.tsx');
  const dormant = panel.slice(panel.indexOf('function DormantSection'), panel.indexOf('// ─── Memory tab'));
  const usesHook = /useRetireAgent/.test(dormant);
  if (usesHook) {
    const hook = read('src/renderer/src/hooks/useRetireAgent.ts');
    assert.match(hook, /confirm\(/);
    assert.match(hook, /hiveSetArchived/);
  } else {
    assert.match(dormant, /confirm\(/);
    assert.match(dormant, /hiveSetArchived\(a\.id, true\)/);
  }
  assert.match(dormant, /commandCenter\.retire/);
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'));
  for (const k of ['retire', 'retireTitle', 'retireConfirm', 'retireConfirmOpenCards']) assert.ok(en.commandCenter[k], `en commandCenter.${k}`);
});

test('the setArchived IPC tells the renderer, so a dormant agent leaves its list', () => {
  const index = indexSource();
  const handler = index.slice(index.indexOf("ipcMain.handle('hive:setArchived'"), index.indexOf("ipcMain.handle('hive:patchAgentRole'"));
  assert.match(handler, /hive:agentArchived/);
  assert.match(handler, /hive:agentUnarchived/);
  assert.match(read('src/preload/index.ts'), /onHiveAgentUnarchived/);
  assert.match(read('src/renderer/src/hooks/useHive.ts'), /onHiveAgentUnarchived[\s\S]{0,120}reopenArchivedAgent/);
});

test('the setArchived handler sends agentUnarchived on false and agentArchived on true (behaviour)', () => {
  const ts = require('typescript');
  const index = indexSource();
  const start = index.indexOf("ipcMain.handle('hive:setArchived'");
  const stmt = index.slice(start, index.indexOf("ipcMain.handle('hive:patchAgentRole'"));
  const sent = [];
  const calls = [];
  let handler;
  const ipcMain = { handle: (_ch, fn) => { handler = fn; } };
  const hive = { root: () => null, enabled: () => true, setArchived: (id, a) => calls.push([id, a]) };
  const renameHold = (_root, id) => (id === 'moving' ? 'its rename is unfinished' : null);
  const liveWebContents = () => ({ send: (ch, p) => sent.push([ch, p]) });
  const js = ts.transpileModule(stmt, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const ipcRetireVerdict = (h, id) => { h.setArchived(id, true); return { ok: true }; };
  new Function('ipcMain', 'hive', 'liveWebContents', 'ipcRetireVerdict', 'ptyToAgent', 'renameHold', js)(ipcMain, hive, liveWebContents, ipcRetireVerdict, new Map(), renameHold);
  assert.deepEqual(handler({}, 'moving', true), { ok: false, error: 'its rename is unfinished' });
  assert.deepEqual(handler({}, 'a1', true), { ok: true });
  assert.deepEqual(handler({}, 'a1', false), { ok: true });
  assert.deepEqual(calls, [['a1', true], ['a1', false]]);
  assert.deepEqual(sent, [['hive:agentArchived', { id: 'a1' }], ['hive:agentUnarchived', { id: 'a1' }]]);
});

test('endSession through the real guard and session ender: tool-call refusal, kill + teardown, then archived (behaviour)', async (t) => {
  const ts = require('typescript');
  const { ToolCallTracker } = loadTs('src/main/restartPending.ts');
  const index = indexSource();
  const slice = (from, to) => { const a = index.indexOf(from); assert.ok(a >= 0, from); const b = index.indexOf(to, a); assert.ok(b > a, to); return index.slice(a, b + to.length); };
  const guardSrc = slice('hive.setArchiveAgentGuard(', 'hive.setArchiveSessionEnder((id) => endAgentSession(id));');
  const enderSrc = slice('function killPtySession(', 'if (a === agentId) killPtySession(ptyId); };');
  const { hive, emitted, send, reg, inbox } = await hiveRig(t);
  const ptyToAgent = new Map([['pty-1', 'crystal-bite'], ['pty-2', 'busy']]);
  const toolCalls = new ToolCallTracker();
  const killed = [];
  const torn = [];
  const marked = [];
  const run = (code, names, vals) => new Function(...names, ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...vals);
  const endImpl = run('let endAgentSessionImpl;\n' + enderSrc + '\nreturn endAgentSessionImpl;', ['ptyToAgent', 'agentJobManager', 'ptyManager', 'teardownPty'], [
    ptyToAgent,
    { markSessionEnded: (id) => marked.push(id) },
    { kill: (id) => { killed.push(id); return { ok: true }; } },
    (id) => { torn.push(id); ptyToAgent.delete(id); }
  ]);
  run(guardSrc, ['hive', 'ptyToAgent', 'toolCalls', 'endAgentSession'], [hive, ptyToAgent, toolCalls, endImpl]);

  send('boss', { agentId: 'crystal-bite' });
  assert.notEqual(reg().agents['crystal-bite'].archived, true, 'a live session without endSession is refused');
  assert.deepEqual(killed, []);

  toolCalls.note('crystal-bite', 'PreToolUse', 'Bash');
  send('boss', { agentId: 'crystal-bite', endSession: true });
  assert.notEqual(reg().agents['crystal-bite'].archived, true, 'mid-tool-call is refused');
  assert.deepEqual(killed, []);
  assert.ok(inbox('boss').some((m) => /mid-tool-call/.test(`${m.subject} ${m.body}`)));

  send('boss', { agentId: 'busy', endSession: true });
  assert.notEqual(reg().agents.busy.archived, true, 'an open card still refuses');
  assert.deepEqual(killed, []);

  toolCalls.note('crystal-bite', 'Stop');
  send('boss', { agentId: 'crystal-bite', endSession: true });
  assert.equal(reg().agents['crystal-bite'].archived, true);
  assert.deepEqual(killed, ['pty-1']);
  assert.deepEqual(torn, ['pty-1']);
  assert.deepEqual(marked, ['crystal-bite']);
  assert.equal(ptyToAgent.has('pty-1'), false);
  assert.equal(emitted.filter((e) => e.channel === 'hive:agentArchived').length, 1);
});

test('reopenArchivedAgent moves an archived agent back to the restorable list (behaviour)', () => {
  const store = read('src/renderer/src/store/store.ts');
  const body = store.slice(store.indexOf('reopenArchivedAgent: (id, entry) =>'), store.indexOf('removeRestorableAgent: (id) =>'));
  const { reopenFromLists } = loadTs('src/renderer/src/store/archiveLists.ts');
  const ts = require('typescript');
  const js = ts.transpileModule('const f = {' + body.replace(/,\s*$/, '') + '}; module.exports = f;', { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  let state = { agents: [], archivedAgents: [{ id: 'x', archived: true }, { id: 'y', archived: true }], restorableAgents: [{ id: 'z' }] };
  const set = (fn) => { const r = fn(state); if (r !== state) state = { ...state, ...r }; };
  const mod = { exports: {} };
  new Function('module', 'set', 'persistArchived', 'persistRestorable', 'reopenFromLists', js)(mod, set, () => {}, () => {}, reopenFromLists);
  mod.exports.reopenArchivedAgent('x');
  assert.deepEqual(state.archivedAgents.map((a) => a.id), ['y']);
  assert.deepEqual(state.restorableAgents.map((a) => a.id), ['z', 'x']);
  assert.equal(state.restorableAgents[1].archived, false);
});

test('the store archiveAgent uses archiveFromLists, so it handles dormant agents', () => {
  const store = read('src/renderer/src/store/store.ts');
  assert.match(store, /archiveFromLists\(/);
});

test('PROTOCOL-BOSS.md documents archive_agent', async (t) => {
  const { hive } = await hiveRig(t);
  const text = fs.readFileSync(path.join(hive.root(), 'PROTOCOL-BOSS.md'), 'utf8');
  assert.match(text, /## Retiring an agent/);
  assert.match(text, /archive_agent/);
});

test('an un-archive event moves the agent from the archived list into the restorable roster', () => {
  const { useStore } = loadTs('src/renderer/src/store/store.ts');
  const dormant = { id: 'crystal-bite', name: 'crystal-bite', status: 'idle' };
  useStore.setState({ agents: [], restorableAgents: [{ id: 'other', name: 'other', status: 'idle' }], archivedAgents: [] });
  useStore.setState({ restorableAgents: [dormant, { id: 'other', name: 'other', status: 'idle' }] });
  useStore.getState().archiveAgent('crystal-bite');
  assert.deepEqual(useStore.getState().archivedAgents.map((a) => a.id), ['crystal-bite']);
  assert.deepEqual(useStore.getState().restorableAgents.map((a) => a.id), ['other']);

  useStore.getState().reopenArchivedAgent('crystal-bite');
  const s = useStore.getState();
  assert.deepEqual(s.archivedAgents, []);
  assert.deepEqual(s.restorableAgents.map((a) => a.id), ['other', 'crystal-bite']);
  assert.equal(s.restorableAgents.find((a) => a.id === 'crystal-bite').archived, false);

  const before = useStore.getState().restorableAgents;
  useStore.getState().reopenArchivedAgent('crystal-bite');
  assert.equal(useStore.getState().restorableAgents, before, 'a second event for an agent not archived changes nothing');
});

