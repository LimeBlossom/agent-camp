'use strict';

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { CAMP_MCP_TOOLS, handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { answerAsk } = loadTs('src/shared/answerAsk.ts');
const NOW = '2026-11-30T12:00:00.000Z';
const ask = (q) => ({ q, askedAt: NOW });
const card = (id, extra = {}) => ({
  id, title: id, status: 'todo', priority: 'medium', dependsOn: [],
  createdAt: NOW, assignee: 'worker-1', project: 'PokeCamp', ...HARM, ...extra
});

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-card-relations-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks);
  const hiveRoot = path.join(home, 'hive');
  const context = { hiveRoot, agentId: 'god-1', outboxDir: path.join(hiveRoot, 'agents', 'god-1', 'outbox') };
  const send = (act, body, sender = 'god-1') => {
    const out = path.join(hiveRoot, 'agents', sender, 'outbox', 'relation-test.json');
    fs.writeFileSync(out, JSON.stringify({ to: 'harness', act, body }));
    hive.routeOnce();
  };
  return {
    hive, send, context,
    get: (id) => hive.tasks().tasks.find((c) => c.id === id),
    bossMail: () => hive.inbox('god-1'),
    // Card 2396 (Boss ruling Q3): the related-card notice is a digest line, filed rather than delivered.
    bossDigest: () => filedDigest(hive, 'god-1')
  };
}

test('outbox create and patch maintain symmetric links, including removals', async (t) => {
  const { send, get } = await floor(t, [card('first'), card('second')]);
  send('task-create', { id: 'new-card', title: 'New', assignee: 'worker-1', project: 'PokeCamp', ...HARM, related: ['first'] });
  assert.deepEqual(get('new-card')?.related, ['first']);
  assert.deepEqual(get('first').related, ['new-card']);

  send('task-patch', { id: 'new-card', related: ['second'] });
  assert.deepEqual(get('new-card').related, ['second']);
  assert.ok(!get('first').related?.includes('new-card'));
  assert.deepEqual(get('second').related, ['new-card']);
});

for (const field of ['related', 'supersededBy']) {
  test(`outbox create and patch reject unknown ids in ${field} without modifying cards`, async (t) => {
    const { send, hive, get, bossMail } = await floor(t, [card('source')]);
    const before = hive.tasks().tasks;
    const value = field === 'related' ? ['missing-card'] : 'missing-card';
    send('task-create', { id: 'invalid', title: 'Invalid', assignee: 'worker-1', project: 'PokeCamp', ...HARM, [field]: value });
    send('task-patch', { id: 'source', title: 'Changed', [field]: value });
    assert.equal(get('invalid'), undefined);
    assert.deepEqual(hive.tasks().tasks, before);
    assert.equal(bossMail().length, 2);
    assert.ok(bossMail().every((message) => /missing-card/.test(message.subject)));
  });
}

test('MCP create_card and patch_card expose and apply both relation fields', async (t) => {
  const { context, hive, get } = await floor(t, [card('peer'), card('replacement')]);
  for (const name of ['create_card', 'patch_card']) {
    const properties = CAMP_MCP_TOOLS.find((tool) => tool.name === name).inputSchema.properties;
    assert.equal(properties.related?.type, 'array', name);
    assert.equal(properties.supersededBy?.type, 'string', name);
  }
  const create = handleCampMcpCall('create_card', {
    id: 'created', title: 'Created', assignee: 'worker-1', project: 'PokeCamp', ...HARM,
    related: ['peer'], supersededBy: 'replacement'
  }, context);
  assert.ok(!create.isError, create.content[0].text);
  hive.routeOnce();
  assert.ok(get('peer').related.includes('created'));
  assert.equal(get('created').supersededBy, 'replacement');
  assert.equal(get('created').status, 'done');
  assert.equal(get('created').merge, false);

  const patch = handleCampMcpCall('patch_card', {
    id: 'peer', related: ['created'], supersededBy: 'replacement'
  }, context);
  assert.ok(!patch.isError, patch.content[0].text);
  hive.routeOnce();
  assert.equal(get('peer').supersededBy, 'replacement');
  assert.ok(get('replacement').related.includes('peer'));
});

test('MCP rejects unknown relation IDs before queueing an edit', async (t) => {
  const { context } = await floor(t, [card('source')]);
  for (const [name, args] of [
    ['create_card', { title: 'Created', assignee: 'worker-1', project: 'PokeCamp', ...HARM }],
    ['patch_card', { id: 'source' }]
  ]) {
    for (const relation of [{ related: ['missing'] }, { supersededBy: 'missing' }]) {
      const response = handleCampMcpCall(name, { ...args, ...relation }, context);
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /unknown card id missing/);
    }
  }
  assert.ok(!fs.readdirSync(context.outboxDir).some((file) => file.endsWith('.json')));
});

test('a status change notes every open peer and sends one Boss inform about peers with open asks', async (t) => {
  const { send, get, bossMail, bossDigest } = await floor(t, [
    card('source', { related: ['ask-one', 'ask-two', 'peer', 'old'] }),
    card('ask-one', { related: ['source'], status: 'blocked', humanQA: [ask('One?')] }),
    card('ask-two', { related: ['source'], status: 'blocked', humanQA: [ask('Two?')] }),
    card('peer', { related: ['source'], notes: 'Existing note' }),
    card('old', { related: ['source'], status: 'done', notes: 'Closed note' })
  ]);
  send('task-patch', { id: 'source', status: 'done', merge: false });
  send('task-patch', { id: 'source', status: 'done', merge: false });

  for (const id of ['ask-one', 'ask-two', 'peer']) {
    assert.equal(get(id).notes?.match(/related source -> done/g)?.length, 1, id);
  }
  assert.match(get('peer').notes, /^Existing note\n/);
  assert.equal(get('old').notes, 'Closed note');
  assert.equal(bossMail().length, 0, 'an FYI: no inbox wake');
  const mail = bossDigest();
  assert.equal(mail.length, 1);
  assert.equal(mail[0].act, 'inform');
  assert.notEqual(mail[0].wake, true);
  assert.match(mail[0].body, /ask-one/);
  assert.match(mail[0].body, /ask-two/);
  assert.doesNotMatch(mail[0].body, /\bpeer\b|\bold\b/);
});

test('a todo<->blocked flip (wrap-up park/unpark) sends no related-card mail and adds no peer note', async (t) => {
  const { send, get, bossDigest } = await floor(t, [
    card('source', { related: ['ask-one'] }),
    card('ask-one', { related: ['source'], status: 'blocked', humanQA: [ask('One?')] })
  ]);
  send('task-patch', { id: 'source', status: 'blocked', merge: false });
  send('task-patch', { id: 'source', status: 'todo', merge: false });
  assert.equal(bossDigest().filter((m) => /Related card changed/.test(m.subject)).length, 0);
  assert.doesNotMatch(get('ask-one').notes ?? '', /related source/);
});

test('recording an answer notes linked cards and only informs the Boss about open asks', async (t) => {
  const open = ask('Which worktrees?');
  const { hive, get, bossDigest } = await floor(t, [
    card('source', { related: ['ask-peer'], humanQA: [open] }),
    card('ask-peer', { status: 'blocked', related: ['source'], humanQA: [ask('Proceed with the rest?')] })
  ]);
  const api = {
    patchTask: async (id, patch) => ({ ok: hive.patchTask(id, patch) }),
    humanAnswer: async (id, q, a) => hive.routeHumanAnswer(id, q, a)
  };
  assert.ok(await answerAsk(api, get('source'), open, 'Fuecoco only', NOW));
  assert.match(get('ask-peer').notes ?? '', /related source -> answered: Fuecoco only/);
  const mail = bossDigest().filter((m) => /Related card changed/.test(m.subject));
  assert.equal(mail.length, 1);
  assert.equal(mail[0].act, 'inform');
  assert.match(mail[0].body, /ask-peer/);
});

test('superseding drops the source without merging and moves its open ask to the replacement', async (t) => {
  const open = ask('Which folders?');
  const earlier = { ...ask('Previous choice?'), a: 'B', answeredAt: NOW };
  const { send, get } = await floor(t, [
    card('old', { status: 'blocked', humanQA: [earlier, open] }), card('replacement')
  ]);
  send('task-patch', { id: 'old', supersededBy: 'replacement' });
  const source = get('old');
  const target = get('replacement');
  assert.equal(source.status, 'done');
  assert.equal(source.merge, false);
  assert.equal(source.supersededBy, target.id);
  assert.ok(source.related.includes(target.id));
  assert.ok(target.related.includes(source.id));
  assert.notEqual(target.status, 'done');
  assert.ok(Array.isArray(target.humanQA) && target.humanQA.length === 1);
  assert.deepEqual(target.humanQA, [open]);
  assert.deepEqual(source.humanQA[0], earlier);
  assert.ok(!source.humanQA.some((entry) => !entry.a && !entry.dismissedAt));
});

test('superseding preserves the replacement’s existing open ask and records the dropped ask', async (t) => {
  const existing = ask('Replacement question?');
  const { send, get } = await floor(t, [
    card('old', { status: 'blocked', humanQA: [ask('Original question?')] }),
    card('replacement', { status: 'blocked', humanQA: [existing] })
  ]);
  send('task-patch', { id: 'old', supersededBy: 'replacement' });
  assert.equal(get('old').status, 'done');
  assert.equal(get('old').merge, false);
  assert.ok(!get('old').humanQA.some((entry) => !entry.a && !entry.dismissedAt));
  assert.match(get('old').notes ?? '', /ask.*(?:dropped|dismissed)|(?:dropped|dismissed).*ask/i);
  assert.deepEqual(get('replacement').humanQA, [existing]);
});

test('superseding drops a branch approval and refuses a stale answer on the dropped card', async (t) => {
  const open = ask('Merge this branch?');
  const { hive, send, get } = await floor(t, [
    card('old', { status: 'blocked', humanQA: [open], approveAction: { q: open.q } }),
    card('replacement')
  ]);
  send('task-patch', { id: 'old', supersededBy: 'replacement' });
  assert.equal(get('old').status, 'done');
  assert.equal(get('old').merge, false);
  assert.equal(get('old').approveAction, undefined);
  assert.match(get('old').notes, /open ask dropped/);
  assert.equal(get('replacement').humanQA, undefined);
  assert.equal(hive.patchTask('old', { humanQA: [{ ...open, a: 'good' }] }), false);
});

function renderRelations(t, view) {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  globalThis.React = React;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.React;
  });
  const { AskMeTab } = loadTs('src/renderer/src/components/AskMeTab.tsx');
  const { TaskDetail, parseTasks } = loadTs('src/renderer/src/components/TasksKanban.tsx');
  const raw = [
    card('source', {
      status: 'blocked', related: ['ask-peer', 'closed-peer'], supersededBy: 'ask-peer', humanQA: [ask('Proceed?')]
    }),
    card('ask-peer', { title: 'Audit the other worktrees', status: 'blocked', humanQA: [ask('Which ones?')] }),
    card('closed-peer', { title: 'Audit the shared worktree', status: 'done' })
  ];
  const all = parseTasks({ tasks: raw });
  const noop = () => {};
  const useState = React.useState;
  let seedLedger = view === 'ask';
  t.mock.method(React, 'useState', (initial) => {
    // SSR has no effects, so seed AskMeTab's ledger as if the first read finished.
    if (seedLedger && Array.isArray(initial) && initial.length === 0) {
      seedLedger = false;
      return useState(raw);
    }
    return useState(initial);
  });
  const markup = view === 'ask'
    ? React.createElement(AskMeTab)
    : React.createElement(TaskDetail, { task: all[0], all, onMove: noop, onAssign: noop, onClose: noop });
  return renderToStaticMarkup(markup).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
}

for (const [view, label] of [['card', 'card detail'], ['ask', 'ASK ME entry']]) {
  test(`the desktop ${label} shows relation context and the superseding card`, (t) => {
    const output = renderRelations(t, view);
    assert.match(output, /Related:\s*ask-peer\s*\(blocked, open ask yes, Audit the other worktrees\)/i);
    assert.match(output, /closed-peer\s*\(done, open ask no, Audit the shared worktree\)/i);
    assert.match(output, /Superseded by\s+ask-peer/i);
  });
}
