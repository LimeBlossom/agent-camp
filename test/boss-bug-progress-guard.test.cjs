'use strict';
/**
 * Boss Stop guard: any bug the turn names must leave with forward progress
 * (card created/patched this turn, or an open card cited). Claude transcripts.
 * Tests-first suite for camp-boss-stop-any-bug-progress.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const CONFIG = { notifications: false };

const REFUSAL = 'task-patch refused: Releasing ownership needs an explicit pool edit and an unstarted card with a settled owner.';
const REFUSAL_REPLY = 'The harness would not release `snip-20261205-040839`, so I created a replacement card and superseded the old one. Moving on.';
const TEST_REPLY = 'Worker report: 33 failing tests in the EditMode batch; the broker only said "exit 1".';

async function setupFloor(t, tasks = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bug-progress-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', isGod: true, provider: 'claude', cwd: home });
  hive.setUserConfigHome(home);
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
  return { home, server: new HookServer(hive, () => null, () => CONFIG) };
}

const write = (dir, entries) => {
  const p = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return p;
};
const user = (text) => ({ type: 'user', message: { content: text } });
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const call = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, content, is_error) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...(is_error ? { is_error } : {}) }] } });
const outboxWrite = (id, act, body) => call(id, 'Write', {
  file_path: '/hive/agents/god/outbox/x.json',
  content: JSON.stringify({ to: 'harness', act, body })
});
let n = 0;
const stop = (server, transcript_path, extra = {}) => server.handle({
  hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: `s-bug-${++n}`, transcript_path, ...extra
});

// The refused patch, the workaround card that never mentions the refusal, then a reply with no card for the defect.
const reproTurn = () => [
  user('release snip-20261205-040839 back to the pool'),
  call('p1', 'mcp__camp__patch_card', { id: 'snip-20261205-040839', assignee: null }),
  result('p1', REFUSAL, true),
  outboxWrite('w1', 'task-create', { id: 'snip-20261205-replacement', title: 'Replacement card', project: 'PokeCamp' }),
  result('w1', 'File created successfully'),
  say(REFUSAL_REPLY)
];

test('replay: refusal worked around with no card for the defect blocks once with a short filing reminder', async (t) => {
  const { home, server } = await setupFloor(t, [{ id: 'snip-20261205-040839', status: 'todo' }]);
  const tp = write(home, reproTurn());
  const res = await stop(server, tp);
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /create_card|task-create/);
  assert.ok(res.reason.length < 700, 'reminder stays short');
  assert.deepEqual(await stop(server, tp), {}, 'no loop after the one continuation');
});

test('refusal arriving as an inbox nudge in the prompt also counts', async (t) => {
  const { home, server } = await setupFloor(t);
  const tp = write(home, [user(`Inbox: ${REFUSAL}`), say('Understood, working around it.')]);
  assert.equal((await stop(server, tp)).decision, 'block');
});

test('counter-example: 33 failing tests and two cards filed this turn passes', async (t) => {
  const { home, server } = await setupFloor(t);
  const tp = write(home, [
    user('read the worker report'),
    call('c1', 'mcp__camp__create_card', { id: 'hoho-editmode-batch-failures', title: 'Fix batch', project: 'WWR' }),
    result('c1', '{"ok":true}'),
    call('c2', 'mcp__camp__create_card', { id: 'camp-broker-test-failure-reason', title: 'Surface reason', project: 'PokeCamp' }),
    result('c2', '{"ok":true}'),
    say(TEST_REPLY)
  ]);
  assert.deepEqual(await stop(server, tp), {});
});

test('failing-test report with no card blocks; citing an open card passes; citing a done card blocks', async (t) => {
  const { home, server } = await setupFloor(t, [
    { id: 'hoho-editmode-batch-failures', status: 'todo' },
    { id: 'old-card', status: 'done' }
  ]);
  const bare = write(home, [user('status'), say(TEST_REPLY)]);
  assert.equal((await stop(server, bare)).decision, 'block');
  const open = write(home, [user('status'), say(TEST_REPLY + ' Tracked on `hoho-editmode-batch-failures`.')]);
  assert.deepEqual(await stop(server, open), {});
  const done = write(home, [user('status'), say(TEST_REPLY + ' See `old-card`.')]);
  assert.equal((await stop(server, done)).decision, 'block');
});

test('refusal quoted in a turn where a card about it is created or cited passes', async (t) => {
  const { home, server } = await setupFloor(t, [
    { id: 'camp-boss-release-own-card-to-pool', status: 'todo', title: 'Harness refuses releasing own card to the pool', description: 'task-patch refused' }
  ]);
  const created = write(home, [
    ...reproTurn().slice(0, 5),
    outboxWrite('w2', 'task-create', { id: 'camp-release-refused', title: 'task-patch refused on pool release', description: 'refused: Releasing ownership needs an explicit pool edit', project: 'PokeCamp' }),
    result('w2', 'File created successfully'),
    say(REFUSAL_REPLY + ' Filed `camp-release-refused`.')
  ]);
  assert.deepEqual(await stop(server, created), {});
  const cited = write(home, [...reproTurn().slice(0, 5), say(REFUSAL_REPLY + ' Covered by `camp-boss-release-own-card-to-pool`.')]);
  assert.deepEqual(await stop(server, cited), {});
});

test('plain informational replies, passing suites and report-only prompts do not block', async (t) => {
  const { home, server } = await setupFloor(t);
  for (const text of [
    'All 3748 tests passed, 0 failed.',
    'The guard blocks when a task-patch is refused and no card follows.',
    'Fixed the 3 failing tests; the suite is green now.',
    'Grookey is idle.'
  ]) {
    assert.deepEqual(await stop(server, write(home, [user('status'), say(text)])), {}, text);
  }
  const scoped = write(home, [user('Report only, do not file cards.'), say(TEST_REPLY)]);
  assert.deepEqual(await stop(server, scoped), {});
});

test('a failed filing call or a stop_hook_active re-entry does not count as progress or loop', async (t) => {
  const { home, server } = await setupFloor(t);
  const failed = write(home, [
    user('read the worker report'),
    call('c1', 'mcp__camp__create_card', { id: 'x-card', title: 'x' }),
    result('c1', '{"ok":false,"error":"project required"}'),
    say(TEST_REPLY)
  ]);
  assert.equal((await stop(server, failed)).decision, 'block');
  assert.deepEqual(await stop(server, failed, { stop_hook_active: true }), {});
});

test('a refused patch the same turn resends successfully to the same card is no defect', async (t) => {
  const { home, server } = await setupFloor(t, [{ id: 'card-a', status: 'todo' }]);
  const camp = write(home, [
    user('raise card-a'),
    call('p1', 'mcp__camp__patch_card', { id: 'card-a', priorty: 'high' }),
    result('p1', 'task-patch refused: unknown field priorty.', true),
    call('p2', 'mcp__camp__patch_card', { id: 'card-a', priority: 'high' }),
    result('p2', '{"ok":true}'),
    say('Raised it.')
  ]);
  assert.deepEqual(await stop(server, camp), {});
  const outbox = write(home, [
    user('Inbox: task-patch refused for card-a: unknown field priorty.'),
    outboxWrite('w1', 'task-patch', { id: 'card-a', priority: 'high' }),
    result('w1', 'File created successfully'),
    say('Resent.')
  ]);
  assert.deepEqual(await stop(server, outbox), {});
});

test('a resend that is refused again, or goes to another card, still blocks', async (t) => {
  const { home, server } = await setupFloor(t, [{ id: 'card-a', status: 'todo' }, { id: 'card-b', status: 'todo' }]);
  const refusedCall = [
    user('raise card-a'),
    call('p1', 'mcp__camp__patch_card', { id: 'card-a', priorty: 'high' }),
    result('p1', 'task-patch refused: unknown field priorty.', true)
  ];
  const again = write(home, [
    ...refusedCall,
    call('p2', 'mcp__camp__patch_card', { id: 'card-a', priorty: 'high' }),
    result('p2', 'task-patch refused: unknown field priorty.', true),
    say('Moving on.')
  ]);
  assert.equal((await stop(server, again)).decision, 'block');
  // A fresh floor: the one-continuation counter is per agent and only a pass resets it.
  const { home: home2, server: server2 } = await setupFloor(t, [{ id: 'card-a', status: 'todo' }, { id: 'card-b', status: 'todo' }]);
  const other = write(home2, [
    ...refusedCall,
    call('p2', 'mcp__camp__patch_card', { id: 'card-b', priority: 'high' }),
    result('p2', '{"ok":true}'),
    say('Moving on.')
  ]);
  assert.equal((await stop(server2, other)).decision, 'block');
});

test('a cited open card that says "refused" only in its notes does not cover the refusal', async (t) => {
  const { home, server } = await setupFloor(t, [
    { id: 'snip-20261205-040839', status: 'todo' },
    { id: 'wwr-some-card', status: 'blocked', title: 'Felt frog', description: 'Six clips.', notes: 'status patch refused while the tree was dirty; resent' }
  ]);
  const tp = write(home, [...reproTurn().slice(0, 5), say(REFUSAL_REPLY + ' See `wwr-some-card`.')]);
  assert.equal((await stop(server, tp)).decision, 'block');
});
