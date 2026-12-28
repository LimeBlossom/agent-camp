'use strict';

// Card 2494: the explore helper has no Bash, so Camp computes the git history it needs and puts it in the prompt
// (8 of 88 replayed calls were refused git attempts), and Camp counts the helper's tool calls per run onto the
// helper ledger row so calls per card can be compared before and after.
// Replay: 88 -> 56 calls (-36%) but citations 56 -> 29, so the prompt must keep demanding file:line findings.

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

const { claudeHelperArgv, helperStreamOf, HELPER_MODEL_FAST } = loadTs('src/main/claudeHelper.ts');
const { absoluteHivePaths, exploreCard, explorationTask, explorationGitHistory, EXPLORATION_HISTORY_MAX_CHARS } = loadTs('src/main/cardExploration.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const card = {
  id: 'task-20261208234054-2494', title: 'Explore helper',
  description: 'Change src/main/cardExploration.ts:41 and src/main/claudeHelper.ts, not docs.',
  brief: 'See test/worker-helper-exploration.test.cjs and src/main/hive.ts:2919.'
};

const toolUse = (id, name = 'Grep') => ({ type: 'tool_use', id, name, input: {} });
const assistant = (msgId, blocks) => JSON.stringify({ type: 'assistant', message: { id: msgId, model: HELPER_MODEL_FAST, content: blocks, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } });
const result = (text) => JSON.stringify({ type: 'result', is_error: false, result: text, total_cost_usd: 0.001, usage: { input_tokens: 50, output_tokens: 9, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 }, modelUsage: { [HELPER_MODEL_FAST]: {} } });
// The CLI repeats an assistant message once per content block: m1 appears twice (text block, then tool_use block).
const turns = [
  assistant('m1', [{ type: 'text', text: 'looking' }]), assistant('m1', [toolUse('t1'), toolUse('t2', 'Read')]),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }),
  assistant('m2', [toolUse('t3')]), assistant('m2', [toolUse('t3')]),
  assistant('m3', [{ type: 'text', text: 'done' }])
];

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-explore-calls-'));
  const prev = process.env.HOME;
  process.env.HOME = home;
  try { return await fn(home); } finally { process.env.HOME = prev; rmTree(home); }
}

test('a completed run counts its tool_use blocks once each, however often the CLI repeats the message', () => {
  const out = helperStreamOf([...turns, result('foo.ts:1')].join('\n') + '\n', HELPER_MODEL_FAST);
  assert.equal(out.usage.calls, 3);
  assert.equal(out.usage.input, 50, 'the result line still supplies the usage');
});

test('a killed run with no result line counts the tool_use blocks its stream shows', () => {
  const cut = [...turns, '{"type":"assistant","message":{"id":"m4","content":[{"type":"tool_use","id":"t9'].join('\n');
  const out = helperStreamOf(cut, HELPER_MODEL_FAST);
  assert.equal(out.usage.calls, 3, 'the cut-off last line is skipped');
});

test('a run with no tool_use blocks leaves calls unset', () => {
  const out = helperStreamOf([assistant('m1', [{ type: 'text', text: 'hi' }]), result('ok')].join('\n'), HELPER_MODEL_FAST);
  assert.equal(out.usage.calls, undefined);
});

test('explorationGitHistory asks git for the card id suffix and for the files the card names', async () => {
  const seen = [];
  const history = await explorationGitHistory(card, '/repo', async (args, cwd) => { seen.push({ args, cwd }); return args.includes('--grep=2494') ? 'abc1234 Explore helper trial report (2494)\n' : 'def5678 Touch cardExploration\n'; });
  assert.ok(seen.every((s) => s.cwd === '/repo'));
  const byCard = seen.find((s) => s.args.includes('--grep=2494'));
  assert.ok(byCard && byCard.args.includes('--oneline') && byCard.args.includes('--all') && byCard.args.includes('-i'), JSON.stringify(seen));
  assert.ok(byCard.args.includes('-8') || byCard.args.includes('-n8'), 'at most 8 commits by card id');
  const byFiles = seen.find((s) => s.args.includes('--'));
  const files = byFiles.args.slice(byFiles.args.indexOf('--') + 1);
  assert.deepEqual(files.sort(), ['src/main/cardExploration.ts', 'src/main/claudeHelper.ts', 'src/main/hive.ts', 'test/worker-helper-exploration.test.cjs']);
  assert.ok(history.includes('abc1234') && history.includes('def5678'));
});

test('explorationGitHistory stays under its cap, skips the files query when the card names none, and never throws', async () => {
  const long = Array.from({ length: 200 }, (_, i) => 'abcdef' + i + ' ' + 'x'.repeat(60)).join('\n');
  const capped = await explorationGitHistory(card, '/repo', async () => long);
  assert.ok(capped.length <= EXPLORATION_HISTORY_MAX_CHARS && capped.length > 0, String(capped.length));
  assert.ok(EXPLORATION_HISTORY_MAX_CHARS <= 1500);
  const calls = [];
  await explorationGitHistory({ id: 'c-77', title: 'no files here' }, '/repo', async (args) => { calls.push(args); return ''; });
  assert.equal(calls.filter((a) => a.includes('--')).length, 0);
  assert.equal(await explorationGitHistory(card, '/repo', async () => { throw new Error('not a repo'); }), '');
});

test('explorationTask hands the helper the computed history, no longer asks for git log, and still demands file:line', () => {
  const task = explorationTask(card, 'abc1234 Explore helper trial report (2494)');
  assert.ok(task.includes('abc1234 Explore helper trial report (2494)'));
  assert.ok(!task.includes('git log of the files involved'));
  assert.match(task, /no (Bash|git)|cannot run/i, 'tells the helper it cannot run git');
  assert.match(task, /file:line/);
  assert.match(task, /every (finding|claim)/i, 'each finding must carry its file:line');
  assert.ok(!explorationTask(card).includes('Git history:'), 'no history, no section');
});

test('exploreCard puts the computed history in the helper prompt', async () => {
  let argv;
  await exploreCard({ card, cwd: os.tmpdir(), runGit: async () => 'abc1234 prior attempt (2494)', run: async (a) => { argv = a; return { code: 0, stdout: result('src/main/hive.ts:2919 ledgers') }; } });
  assert.ok(argv.args.some((a) => a.includes('abc1234 prior attempt (2494)')), 'the git history reaches the task argument');
});

test('a game-repo card that names hive/research gets the absolute path in the prompt, and the helper may read the hive', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    const repo = path.join(home, 'game-repo');
    fs.mkdirSync(repo);
    await hive.ensureAgent({ id: 'w10', name: 'W10', provider: 'claude', cwd: repo });
    const root = path.join(home, 'hive');
    const brief = path.join(root, 'research', 'wwr-trailer-storyboard', 'brief.md');
    fs.mkdirSync(path.dirname(brief), { recursive: true });
    fs.writeFileSync(brief, 'storyboard');
    fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-h', title: 'Storyboard', description: 'Follow `hive/research/wwr-trailer-storyboard/brief.md`.', status: 'todo', assignee: 'w10', kind: 'research' }] }));
    let argv;
    hive.setExplorer((c, cwd, hiveRoot) => exploreCard({ card: c, cwd, hiveRoot, runGit: async () => '', run: async (a) => { argv = a; return { code: 0, stdout: result('brief.md:1 storyboard') }; } }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-h', title: 'Storyboard' }], messages: [] } };
    await hive.withExploration({ id: 'w10', name: 'W10' }, start, repo);
    await hive.flushWrites();
    const task = argv.args.at(-1);
    const named = task.match(/`([^`]*brief\.md)`/)[1];
    assert.equal(named, brief);
    assert.equal(fs.readFileSync(named, 'utf8'), 'storyboard');
    assert.ok(task.includes(`HIVE_ROOT, Camp's hive folder, is ${root};`), task);
    assert.equal(argv.args[argv.args.indexOf('--add-dir') + 1], root);
    assert.ok(argv.args.indexOf('--add-dir') < argv.args.indexOf('--'), 'a flag, not part of the task');
  });
});

test('absoluteHivePaths resolves only paths that start at hive/', () => {
  const none = () => false;
  const at = (text, exists = none) => absoluteHivePaths(text, '/h/hive', '/repo', exists);
  assert.equal(at('see hive/docs/a.md:12, ./hive/b.md and ![x](hive/research/c.png).'), 'see /h/hive/docs/a.md:12, /h/hive/b.md and ![x](/h/hive/research/c.png).');
  for (const same of ['/home/x/HarnessAgents/hive/docs/a.md', '~/hive/a.md', 'src/hive/a.ts', 'wwr-hive/a.md', '../hive/a.md', 'the hive root', '<repo>/hive/docs/a.md', '${root}/hive/a.md', '*/hive/a.md', 'read /hive/x', '.hive/config']) assert.equal(at(same), same);
});

test('a hive/ path that exists only in the working folder stays relative', () => {
  const only = (...files) => (p) => files.includes(p);
  const text = 'read hive/docs/a.md:12.';
  assert.equal(absoluteHivePaths(text, '/h/hive', '/repo', only('/repo/hive/docs/a.md')), text);
  assert.equal(absoluteHivePaths(text, '/h/hive', '/repo', only('/repo/hive/docs/a.md', '/h/hive/docs/a.md')), 'read /h/hive/docs/a.md:12.');
});

test('extra read folders are refused outside read mode', () => {
  for (const mode of ['run', 'edit']) assert.throws(() => claudeHelperArgv({ task: 't', mode, editRoot: '/tree', readDirs: ['/h/hive'] }), /readDirs/);
  assert.ok(!claudeHelperArgv({ task: 't', mode: 'read' }).args.includes('--add-dir'));
});

test('the helper ledger row carries the helper calls for its card', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w9', name: 'W9', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-c', title: 'Fix it', status: 'todo', assignee: 'w9', kind: 'research' }] }));
    const stdout = [...turns, result('src/main/foo.ts:12 builds the thing')].join('\n') + '\n';
    hive.setExplorer((c, cwd) => exploreCard({ card: c, cwd, runGit: async () => '', run: async () => ({ code: 0, stdout }) }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-c', title: 'Fix it' }], messages: [] } };
    await hive.withExploration({ id: 'w9', name: 'W9' }, start, home);
    await hive.flushWrites();
    const rows = fs.readFileSync(path.join(home, 'hive', 'cost-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.find((r) => r.card === 'card-c');
    assert.equal(row.calls, 3);
    assert.equal(row.helper, true);
  });
});

test('a helper ledger row without a call count omits the field', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w8', name: 'W8', provider: 'claude', cwd: home });
    hive.appendHelperLedger('w8', { model: HELPER_MODEL_FAST, input: 1, output: 2, cacheRead: 3, cacheCreation: 4 });
    await hive.flushWrites();
    const row = JSON.parse(fs.readFileSync(path.join(home, 'hive', 'cost-ledger.jsonl'), 'utf8').trim().split('\n').pop());
    assert.equal('calls' in row, false);
  });
});
