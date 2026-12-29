'use strict';

// Card 2492: a card session opens with its start packet (card, brief, handoff, send-back notes, unread informs,
// branch state) in the first prompt, so the worker spends no calls orienting.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { START_PACKET_PART_CAP, START_PACKET_BRIEF_CAP, startPacketText } = loadTs('src/shared/startPacket.ts');
const { startPromptText } = loadTs('src/shared/dormantWake.ts');
const { coreProtocolEssentials, buildCore } = loadTs('src/main/contextPack.ts');
const CORE_PROTOCOL_ESSENTIALS = coreProtocolEssentials('claude-repl');
const { countOrientingCalls, orientingReport } = loadTs('src/main/orientCalls.ts');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

function repoWithBranch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-start-packet-repo-'));
  t.after(() => rmTree(dir));
  git(dir, 'init', '-q', '-b', 'main');
  for (let i = 1; i <= 3; i++) { fs.writeFileSync(path.join(dir, 'f.txt'), 'base' + i); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base commit ' + i); }
  git(dir, 'checkout', '-q', '-b', 'tepig/card-x');
  for (let i = 1; i <= 6; i++) { fs.writeFileSync(path.join(dir, 'g.txt'), 'work' + i); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'work commit ' + i); }
  fs.writeFileSync(path.join(dir, 'dirty-file.txt'), 'uncommitted');
  return dir;
}

async function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-start-packet-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'card-x', title: 'Fix the widget', status: 'doing', assignee: 'w1', assignment: 'pool', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', ...card }]);
  return hive;
}

const meta = { id: 'w1', name: 'Worker', provider: 'claude' };
const startFor = (hive) => hive.startPrompt(meta, hive.agentDir('w1'), hive.root());

test('a fresh card session prompt carries every part of the start packet', async (t) => {
  const repo = repoWithBranch(t);
  const hive = await floor(t, {
    description: 'DESC-MARK widget is broken',
    brief: 'BRIEF-MARK use the helper',
    notes: 'NOTE-MARK send-back 1: tests were thin',
    sendBacks: 2
  });
  fs.writeFileSync(path.join(hive.agentDir('w1'), 'handoff.md'), 'HANDOFF-MARK left off at step 2');
  const inbox = path.join(hive.agentDir('w1'), 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'm1.json'), JSON.stringify({ id: 'm1', from: 'boss', act: 'inform', subject: 'About card-x', body: 'INFORM-MARK card-x moved' }));
  fs.writeFileSync(path.join(inbox, 'm2.json'), JSON.stringify({ id: 'm2', from: 'boss', act: 'inform', subject: 'Other card', body: 'UNRELATED-MARK card-y only' }));
  const start = await hive.withStartPacket(meta, startFor(hive), repo);
  const p = start.text;
  assert.match(p, /# card-x \[doing\] Fix the widget/, 'the card working fields');
  assert.match(p, /DESC-MARK/);
  assert.match(p, /BRIEF-MARK/);
  assert.match(p, /HANDOFF-MARK/);
  assert.match(p, /NOTE-MARK/, 'notes');
  assert.match(p, /sendBacks 2/, 'send-back count');
  assert.match(p, /INFORM-MARK/, 'unread inform for this card');
  assert.doesNotMatch(p, /UNRELATED-MARK/, 'an inform about another card is not in the packet');
  assert.match(p, /tepig\/card-x/, 'branch');
  assert.match(p, /base main/, 'base');
  assert.match(p, /ahead 6/, 'ahead');
  assert.match(p, /behind 0/, 'behind');
  assert.match(p, /dirty-file\.txt/, 'dirty files');
  assert.match(p, /work commit 6/); assert.match(p, /work commit 2/);
  assert.doesNotMatch(p, /work commit 1\b/, 'only the last 5 commits');
});

test('an oversize brief is cut at the cap and the prompt names the file holding all of it', async (t) => {
  const repo = repoWithBranch(t);
  const big = 'HEAD-MARK ' + 'x'.repeat(START_PACKET_PART_CAP * 3) + ' TAIL-MARK';
  const hive = await floor(t, { brief: big });
  const start = await hive.withStartPacket(meta, startFor(hive), repo);
  assert.doesNotMatch(start.text, /TAIL-MARK/);
  assert.match(start.text, /HEAD-MARK/);
  const full = path.join(hive.agentDir('w1'), 'start-packet.md');
  assert.ok(start.text.includes(full), 'the prompt names ' + full);
  assert.match(fs.readFileSync(full, 'utf8'), /TAIL-MARK/, 'the file holds the uncut part');
  assert.ok(start.text.length < START_PACKET_PART_CAP * 8, 'the whole packet stays bounded');
});

test('startPacketText cuts each part at the cap and omits a part with nothing in it', () => {
  const text = startPacketText({
    cardText: '# c [todo] t', cardPath: '/p/tasks.json',
    brief: 'B'.repeat(START_PACKET_BRIEF_CAP + 500), briefPath: '/p/brief.md',
    handoff: undefined, history: '', informs: [], inboxDir: '/p/inbox', git: null
  });
  assert.match(text, /\/p\/brief\.md/);
  assert.doesNotMatch(text, new RegExp('B{' + (START_PACKET_BRIEF_CAP + 1) + '}'));
  assert.doesNotMatch(text, /handoff/i);
  assert.doesNotMatch(text, /branch/i);
});

test('the Brief has its own 6000-char cap; every other part stays at 3000', () => {
  assert.equal(START_PACKET_BRIEF_CAP, 6000);
  assert.equal(START_PACKET_PART_CAP, 3000);
  const base = { cardText: '# c [todo] t', cardPath: '/p/tasks.json', informs: [], inboxDir: '/p/inbox', git: null };
  const whole = startPacketText({ ...base, brief: 'B'.repeat(5500), briefPath: '/p/brief.md', history: '' });
  assert.match(whole, /B{5500}/);
  assert.doesNotMatch(whole, /\[cut:/);
  const cutBrief = startPacketText({ ...base, brief: 'B'.repeat(7000), briefPath: '/p/brief.md', history: '' });
  assert.match(cutBrief, /B{6000}\n\[cut: 1000 more chars; all of it is in \/p\/brief\.md\]/);
  assert.doesNotMatch(cutBrief, /B{6001}/);
  const other = startPacketText({ ...base, handoff: 'H'.repeat(3500), handoffPath: '/p/handoff.md', history: 'N'.repeat(3500), historyPath: '/p/notes.md', sendBackHistory: 'S'.repeat(3500), sendBackHistoryPath: '/p/sb.md' });
  assert.doesNotMatch(other, /H{3001}/);
  assert.match(other, /\[cut: 500 more chars; all of it is in \/p\/handoff\.md\]/);
  assert.doesNotMatch(other, /N{3001}/);
  assert.doesNotMatch(other, /S{3001}/);
  assert.match(other, /\[cut: 500 older chars; all of it is in \/p\/notes\.md\]/);
});

test('the Boss session gets no start packet', async (t) => {
  const repo = repoWithBranch(t);
  const hive = await floor(t, { brief: 'BRIEF-MARK' });
  const god = { id: 'god-1', name: 'Boss', provider: 'claude', isGod: true };
  const before = hive.startPrompt(god, hive.agentDir('god-1'), hive.root());
  const after = await hive.withStartPacket(god, before, repo);
  assert.equal(after.text, before.text);
  const w = { isGod: true, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'T', inboxDir: 'i', tasks: [], messages: [], packet: { cardText: '# c', cardPath: 'p', history: '', informs: [], inboxDir: 'i', git: null } };
  assert.doesNotMatch(startPromptText(w), /# c/);
});

test('the essentials carry rule 1 ack wording: --action for notices and never reread .done', () => {
  assert.match(CORE_PROTOCOL_ESSENTIALS, /never reread inbox\/\.done/i);
  assert.match(CORE_PROTOCOL_ESSENTIALS, /hive-ack <id> --action/);
});
test('the pack no longer tells a worker to read its card or inbox first', () => {
  const core = buildCore({ rates: {} });
  for (const text of [CORE_PROTOCOL_ESSENTIALS, core]) {
    assert.doesNotMatch(text, /read your memory\.md and the work you are handed/i);
    assert.doesNotMatch(text, /read (your|the) (card|inbox|tasks)/i);
    assert.match(text, /first prompt/i, 'it says the packet arrives in the first prompt');
    assert.match(text, /do not re-read them/i, 'it matches protocol rule 1: the packet is not re-read');
  }
  const sp = startPromptText({ isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'T', inboxDir: 'i',
    tasks: [{ id: 'c1', status: 'todo', title: 'x' }], messages: [], packet: { cardText: '# c1', cardPath: 'p', history: '', informs: [], inboxDir: 'i', git: null } });
  assert.doesNotMatch(sp, /read one card with/i, 'a packet start does not send the worker to hive-card');
  assert.doesNotMatch(sp, /read only these/i);
});

test('the system prompt does not tell a card session to re-read what the packet carries', async (t) => {
  const hive = await floor(t, { brief: 'B' });
  const meta = { id: 'w1', name: 'W', provider: 'claude', isGod: false };
  const root = hive.root();
  const prompt = hive.injectedPrompt(meta, path.join(root, 'agents', 'w1'), root, false, false, undefined, '');
  assert.doesNotMatch(prompt, /and the work you are handed/i);
  assert.match(prompt, /1\. At the START of a task, read .*memory\.md\. A card session's first prompt already carries/);
});

test('the first calls of a session that orient on card, inbox, tasks.json or git are counted', () => {
  const bash = (command) => ({ name: 'Bash', input: { command } });
  const calls = [
    bash('cat /h/agents/w1/memory.md'),
    bash('hive-card card-x'),
    bash('git status --short'),
    { name: 'REPL', input: { code: "await file('/h/agents/w1/inbox/m1.json').text()" } },
    bash('jq .tasks /h/tasks.json')
  ];
  assert.equal(countOrientingCalls(calls), 2, 'only the first 3 calls count: hive-card and git status');
  assert.equal(countOrientingCalls(calls, 5), 4);
  assert.equal(countOrientingCalls([bash('npm test')]), 0);
  const report = orientingReport([{ session: 's1', calls }, { session: 's2', calls: [bash('npm test')] }]);
  assert.equal(report.sessions, 2);
  assert.equal(report.orienting, 2);
  assert.equal(report.perSession, 1);
});

test('card 3595: the packet carries sendBackHistory, newest kept when capped', async (t) => {
  const repo = repoWithBranch(t);
  const entries = [{ answer: 'OLDEST-SB ' + 'x'.repeat(START_PACKET_PART_CAP), when: '2026-12-01' }, { answer: 'NEWEST-SB fix the fence', when: '2026-12-09' }];
  const hive = await floor(t, { sendBackHistory: entries });
  const start = await hive.withStartPacket(meta, startFor(hive), repo);
  assert.match(start.text, /NEWEST-SB fix the fence/);
  assert.doesNotMatch(start.text, /OLDEST-SB/, 'the capped part drops the oldest');
  const full = fs.readFileSync(path.join(hive.agentDir('w1'), 'start-packet.md'), 'utf8');
  assert.match(full, /OLDEST-SB/, 'the file holds the uncut history');
});

test('card 3595: a worktree based on lime/local reports ahead/behind against lime/local', async (t) => {
  const repo = repoWithBranch(t);
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'checkout', '-q', '-b', 'lime/local');
  for (let i = 1; i <= 4; i++) { fs.writeFileSync(path.join(repo, 'l.txt'), 'l' + i); git(repo, 'add', 'l.txt'); git(repo, 'commit', '-qm', 'local ' + i); }
  git(repo, 'checkout', '-q', '-B', 'tepig/card-y');
  for (let i = 1; i <= 2; i++) { fs.writeFileSync(path.join(repo, 'h.txt'), 'h' + i); git(repo, 'add', 'h.txt'); git(repo, 'commit', '-qm', 'work ' + i); }
  const hive = await floor(t, {});
  const start = await hive.withStartPacket(meta, startFor(hive), repo);
  assert.match(start.text, /base lime\/local; ahead 2; behind 0/);
  // reviewers re-ran rev-parse HEAD and diff --stat in their first calls
  assert.match(start.text, new RegExp(`at ${git(repo, 'rev-parse', 'HEAD').toString().trim()}; base`), 'full head sha');
  assert.match(start.text, /git diff --stat lime\/local\.\.\.HEAD\):\n\s*h\.txt \|/, 'diff stat against base');
});
