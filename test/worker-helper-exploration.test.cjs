'use strict';

// Card 2479: exploration runs in a throwaway cheap-model helper. A Claude worker's spawn exposes claude_helper,
// the helper is pinned to a cheap model, a card start explores first and the findings reach the worker's first
// prompt, and every helper run lands in cost-ledger.jsonl against its card.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { claudeWorkerHelperPlan, helperModelForKind, helperUsageOf, handleHelperMcpCall, HELPER_MODEL_FAST, HELPER_MODEL_CAPABLE } = loadTs('src/main/claudeHelper.ts');
const { exploreCard, runHelperCommand, EXPLORATION_MARKER } = loadTs('src/main/cardExploration.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-explore-'));
  const prev = process.env.HOME;
  process.env.HOME = home;
  try { return await fn(home); } finally { process.env.HOME = prev; rmTree(home); }
}

const resultJson = (text) => JSON.stringify({
  type: 'result', is_error: false, result: text, total_cost_usd: 0.002,
  usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 10 },
  modelUsage: { [HELPER_MODEL_FAST]: {} }
});

test('a Claude worker plan is pinned to a cheap model by step kind', () => {
  assert.equal(helperModelForKind('research'), HELPER_MODEL_FAST);
  assert.equal(helperModelForKind('code'), HELPER_MODEL_CAPABLE);
  assert.equal(helperModelForKind(undefined), HELPER_MODEL_CAPABLE);
  assert.deepEqual(claudeWorkerHelperPlan('writing').candidates, [{ provider: 'claude', model: HELPER_MODEL_FAST }]);
});

test('a helper run launches on the pinned model and reports its usage', async () => {
  const calls = [];
  const usages = [];
  const res = await handleHelperMcpCall('claude_helper', { task: 'find it' }, {
    cwd: '/w',
    run: async (argv, cwd) => { calls.push({ argv, cwd }); return { code: 0, stdout: resultJson('found') }; },
    resolvePlan: async () => claudeWorkerHelperPlan('code'),
    onUsage: async (u) => { usages.push(u); }
  });
  assert.deepEqual(res.content, [{ type: 'text', text: 'found' }]);
  const args = calls[0].argv.args;
  assert.equal(args[args.indexOf('--model') + 1], HELPER_MODEL_CAPABLE);
  assert.equal(usages.length, 1);
  assert.deepEqual(usages[0], { model: HELPER_MODEL_FAST, input: 120, output: 40, cacheRead: 900, cacheCreation: 10, usd: 0.002 });
  assert.equal(helperUsageOf('not json'), undefined);
});

test('a Claude worker spawn exposes the camp_helper server', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w1', name: 'W', provider: 'claude', cwd: home });
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'hive', 'agents', 'w1', 'mcp.json'), 'utf8'));
    const server = cfg.mcpServers.camp_helper;
    assert.ok(server && server.args[0].endsWith('claudeHelperMcpServer.js'), JSON.stringify(cfg));
    assert.equal(server.env.AGENT_ID, 'w1');
  });
});

test('a card start explores first: findings land on the card and in the worker first prompt, and the run is ledgered', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w2', name: 'W2', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-1', title: 'Fix it', description: 'in foo.ts', status: 'todo', assignee: 'w2', kind: 'research' }] }));
    const seen = [];
    hive.setExplorer((card, cwd) => exploreCard({
      card, cwd,
      run: async (argv, runCwd) => { seen.push({ argv, runCwd }); return { code: 0, stdout: resultJson('foo.ts:12 builds the thing') }; }
    }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-1', title: 'Fix it' }], messages: [] } };
    const out = await hive.withExploration({ id: 'w2', name: 'W2' }, start, home);
    assert.equal(seen.length, 1);
    assert.ok(seen[0].argv.args.includes(HELPER_MODEL_FAST), 'a research card explores on the fast model');
    assert.ok(out.text.includes('foo.ts:12 builds the thing') && out.text.includes(EXPLORATION_MARKER), out.text);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(card.brief.includes('foo.ts:12 builds the thing'));
    // A second start of the same card does not explore again.
    await hive.withExploration({ id: 'w2', name: 'W2' }, start, home);
    assert.equal(seen.length, 1);
    await hive.flushWrites();
    const rows = fs.readFileSync(path.join(home, 'hive', 'cost-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.find((r) => r.card === 'card-1');
    assert.ok(row, JSON.stringify(rows));
    assert.equal(row.agent_id, 'w2');
    assert.equal(row.model, HELPER_MODEL_FAST);
    assert.equal(row.input, 120);
  });
});

test('a blind card gets no helper run and no findings in its start packet', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w3', name: 'W3', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-blind', title: 'First look', status: 'todo', assignee: 'w3', kind: 'code', blind: true }] }));
    const seen = [];
    hive.setExplorer((card, cwd) => exploreCard({
      card, cwd,
      run: async (argv, runCwd) => { seen.push({ argv, runCwd }); return { code: 0, stdout: resultJson('the picture shows a red kite') }; }
    }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-blind', title: 'First look' }], messages: [] } };
    const out = await hive.withExploration({ id: 'w3', name: 'W3' }, start, home);
    assert.equal(seen.length, 0, 'a blind card runs no helper');
    assert.equal(out.text, 'old');
    assert.ok(!out.text.includes('red kite') && !out.text.includes(EXPLORATION_MARKER), out.text);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.equal(card.brief, undefined, 'a blind card gets no findings on its brief');
  });
});

test('a card patched to blind while the helper runs gets no findings', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w8', name: 'W8', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    const seed = (blind) => JSON.stringify({ tasks: [{ id: 'card-race', title: 'First look', status: 'todo', assignee: 'w8', kind: 'code', ...(blind ? { blind: true } : {}) }] });
    fs.writeFileSync(tasksPath, seed(false));
    hive.setExplorer((card, cwd) => exploreCard({
      card, cwd,
      run: async () => { fs.writeFileSync(tasksPath, seed(true)); return { code: 0, stdout: resultJson('the picture shows a red kite') }; }
    }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-race', title: 'First look' }], messages: [] } };
    const out = await hive.withExploration({ id: 'w8', name: 'W8' }, start, home);
    assert.ok(!out.text.includes('red kite') && !out.text.includes(EXPLORATION_MARKER), out.text);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.equal(card.brief, undefined, 'a card blind by the time the helper returns gets no findings on its brief');
  });
});

test('a failing helper runs at most twice across fresh card starts, then the card starts without it', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w4', name: 'W4', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-f', title: 'Fix it', status: 'todo', assignee: 'w4', kind: 'code' }] }));
    let runs = 0;
    hive.setExplorer((card, cwd) => exploreCard({ card, cwd, run: async () => { runs++; return { code: 1, stdout: '' }; } }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-f', title: 'Fix it' }], messages: [] } };
    for (let i = 0; i < 5; i++) {
      const out = await hive.withExploration({ id: 'w4', name: 'W4' }, start, home);
      assert.equal(out.text, 'old');
    }
    assert.equal(runs, 2);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(card.notes.includes('(2/2)') && card.notes.includes('starting without exploration'), card.notes);
  });
});

test('a list of notes stays a list when the helper fails', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w6', name: 'W6', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-l', title: 'Fix it', status: 'todo', assignee: 'w6', kind: 'code', notes: ['first', 'second'] }] }));
    hive.setExplorer((card, cwd) => exploreCard({ card, cwd, run: async () => ({ code: 1, stdout: '' }) }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-l', title: 'Fix it' }], messages: [] } };
    await hive.withExploration({ id: 'w6', name: 'W6' }, start, home);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(Array.isArray(card.notes), JSON.stringify(card.notes));
    assert.deepEqual(card.notes.slice(0, 2), ['first', 'second']);
    assert.ok(card.notes[2].includes('(1/2)'), card.notes[2]);
  });
});

test('an unsupported notes shape keeps the retry cap and is left unchanged', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w7', name: 'W7', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-o', title: 'Fix it', status: 'todo', assignee: 'w7', kind: 'code', notes: { x: 1 } }] }));
    let runs = 0;
    hive.setExplorer((card, cwd) => exploreCard({ card, cwd, run: async () => { runs++; return { code: 1, stdout: '' }; } }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-o', title: 'Fix it' }], messages: [] } };
    for (let i = 0; i < 5; i++) await hive.withExploration({ id: 'w7', name: 'W7' }, start, home);
    assert.equal(runs, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0].notes, { x: 1 });
  });
});

test('a note appended during a failing helper run survives the failure note', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w5', name: 'W5', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-n', title: 'Fix it', status: 'todo', assignee: 'w5', kind: 'code' }] }));
    hive.setExplorer((card, cwd) => exploreCard({ card, cwd, run: async () => {
      const j = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
      j.tasks[0].notes = 'added mid-run';
      fs.writeFileSync(tasksPath, JSON.stringify(j));
      return { code: 1, stdout: '' };
    } }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-n', title: 'Fix it' }], messages: [] } };
    await hive.withExploration({ id: 'w5', name: 'W5' }, start, home);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(card.notes.includes('added mid-run') && card.notes.includes('(1/2)'), card.notes);
  });
});

test('a brief edit made during a successful helper run survives the findings', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w6', name: 'W6', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-b', title: 'Fix it', status: 'todo', assignee: 'w6', kind: 'code' }] }));
    hive.setExplorer((card, cwd) => exploreCard({ card, cwd, run: async () => {
      const j = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
      j.tasks[0].brief = 'edited mid-run';
      fs.writeFileSync(tasksPath, JSON.stringify(j));
      return { code: 0, stdout: resultJson('the findings') };
    } }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-b', title: 'Fix it' }], messages: [] } };
    const out = await hive.withExploration({ id: 'w6', name: 'W6' }, start, home);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(card.brief.includes('edited mid-run') && card.brief.includes('the findings'), card.brief);
    assert.ok(out.text.includes('edited mid-run') && out.text.includes('the findings'), out.text);
  });
});

test('a helper usage report from a worker is ledgered against its doing card', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w3', name: 'W3', provider: 'claude', cwd: home });
    fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-9', title: 't', status: 'doing', assignee: 'w3' }] }));
    hive.appendHelperLedger('w3', { model: HELPER_MODEL_FAST, input: 5, output: 6, cacheRead: 7, cacheCreation: 8 });
    await hive.flushWrites();
    const row = JSON.parse(fs.readFileSync(path.join(home, 'hive', 'cost-ledger.jsonl'), 'utf8').trim().split('\n').pop());
    assert.equal(row.card, 'card-9');
    assert.equal(row.agent_id, 'w3');
  });
});

// What a SIGKILLed `claude -p --output-format stream-json --verbose` leaves: no result line, one assistant line per
// content block (same message id, same usage) and a last line cut mid-write.
const assistantLine = (id, input, output) => JSON.stringify({ type: 'assistant', message: { id, model: HELPER_MODEL_CAPABLE, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } });
const killedStream = [
  JSON.stringify({ type: 'system', subtype: 'init', model: HELPER_MODEL_CAPABLE }),
  assistantLine('m1', 10, 5), assistantLine('m1', 10, 5),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'file text' }] } }),
  assistantLine('m2', 30, 7),
  '{"type":"assistant","message":{"id":"m3","usage":{"input_tok'
].join('\n');
const abortingRun = (stdout, seen) => (argv, cwd, opts) => new Promise((resolve) => {
  seen.argv = argv; seen.signal = opts.signal;
  opts.signal.addEventListener('abort', () => resolve({ code: null, stdout }));
});

test('a timed-out exploration runs stream-json, aborts the helper and sums the turns its stream shows', async () => {
  const seen = {};
  const found = await exploreCard({ card: { id: 'c1', title: 't' }, cwd: os.tmpdir(), run: abortingRun(killedStream, seen), timeoutMs: 20 });
  assert.equal(seen.signal.aborted, true);
  const args = seen.argv.args;
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.equal(found.text, '');
  assert.deepEqual(found.usage, { model: HELPER_MODEL_CAPABLE, input: 40, output: 12, cacheRead: 2000, cacheCreation: 0, usd: 0, timedOut: true });
});

test('a completed stream-json run reads its result line', async () => {
  const stdout = [assistantLine('m1', 10, 5), resultJson('foo.ts:3')].join('\n') + '\n';
  const found = await exploreCard({ card: { id: 'c1' }, cwd: os.tmpdir(), run: async () => ({ code: 0, stdout }) });
  assert.equal(found.text, 'foo.ts:3');
  assert.equal(found.usage.input, 120);
  assert.equal(found.usage.timedOut, undefined);
});

test('a timed-out exploration killed before any output still writes a timed-out cost-ledger row for its card', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w6', name: 'W6', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-t', title: 'Slow', status: 'todo', assignee: 'w6', kind: 'code' }] }));
    const seen = {};
    hive.setExplorer((card, cwd) => exploreCard({ card, cwd, run: abortingRun('', seen), timeoutMs: 20 }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-t', title: 'Slow' }], messages: [] } };
    const out = await hive.withExploration({ id: 'w6', name: 'W6' }, start, home);
    assert.equal(out.text, 'old');
    assert.equal(seen.signal.aborted, true);
    await hive.flushWrites();
    const rows = fs.readFileSync(path.join(home, 'hive', 'cost-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.find((r) => r.card === 'card-t');
    assert.ok(row && row.timed_out === true && row.helper === true && row.agent_id === 'w6', JSON.stringify(rows));
    assert.equal(row.model, HELPER_MODEL_CAPABLE);
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(card.notes.includes('(1/2)'), card.notes);
  });
});

test('a timed-out exploration through withExploration ledgers its spend and notes the failure', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'w6', name: 'W6', provider: 'claude', cwd: home });
    const tasksPath = path.join(home, 'hive', 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'card-t', title: 'Fix it', status: 'todo', assignee: 'w6', kind: 'research' }] }));
    let signal;
    hive.setExplorer((card, cwd) => exploreCard({
      card, cwd, timeoutMs: 20,
      run: (argv, runCwd, opts) => new Promise((resolve) => {
        signal = opts.signal;
        signal.addEventListener('abort', () => resolve({ code: null, stdout: resultJson('partial') }));
      })
    }));
    const start = { text: 'old', input: { isGod: false, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'x', inboxDir: 'i', tasks: [{ id: 'card-t', title: 'Fix it' }], messages: [] } };
    const out = await hive.withExploration({ id: 'w6', name: 'W6' }, start, home);
    assert.equal(signal.aborted, true, 'the timeout aborts the helper run');
    assert.equal(out.text, 'old');
    const card = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks[0];
    assert.ok(card.notes.includes('(1/2)') && card.notes.includes('one retry left'), card.notes);
    await hive.flushWrites();
    const rows = fs.readFileSync(path.join(home, 'hive', 'cost-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.find((r) => r.card === 'card-t' && r.agent_id === 'w6');
    assert.ok(row, JSON.stringify(rows));
    assert.equal(row.helper, true);
    assert.equal(row.model, HELPER_MODEL_FAST);
    assert.equal(row.input, 120);
  });
});

/** Runs `setup` (child source that fills `out`) in a helper child that then idles, aborts only once the child reports ready, and returns both. */
async function abortWhenReady(t, setup, { delayMs = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-abort-'));
  t.after(() => rmTree(dir));
  const ready = path.join(dir, 'ready');
  const script = `const fs=require('fs');const run=()=>{const out={};${setup};fs.writeFileSync(${JSON.stringify(ready + '.tmp')},JSON.stringify(out));fs.renameSync(${JSON.stringify(ready + '.tmp')},${JSON.stringify(ready)})};setTimeout(run,${delayMs});setInterval(()=>{},1000)`;
  const ac = new AbortController();
  let settled = null;
  const p = runHelperCommand({ command: process.execPath, args: ['-e', script] }, os.tmpdir(), { signal: ac.signal });
  p.then((r) => { settled = r; }, (err) => { settled = { error: String(err) }; });
  t.after(() => ac.abort());
  await until(() => fs.existsSync(ready) || settled);
  assert.ok(fs.existsSync(ready), `child never became ready: ${JSON.stringify(settled)}`);
  const report = JSON.parse(fs.readFileSync(ready, 'utf8'));
  ac.abort();
  return { out: await p, report };
}

test('runHelperCommand kills the child when its signal aborts', { timeout: 60000 }, async (t) => {
  const { out } = await abortWhenReady(t, '');
  assert.equal(out.code, null);
});

test('runHelperCommand removes its abort listener when the child exits or fails to spawn', async () => {
  const { getEventListeners } = require('node:events');
  const ac = new AbortController();
  const out = await runHelperCommand({ command: process.execPath, args: ['-e', 'console.log("hi")'] }, os.tmpdir(), { signal: ac.signal });
  assert.equal(out.code, 0);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  await assert.rejects(runHelperCommand({ command: path.join(os.tmpdir(), 'no-such-helper-binary'), args: [] }, os.tmpdir(), { signal: ac.signal }));
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

async function grandchildDies(t, opts) {
  const setup = "const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});out.pid=g.pid";
  let pid = 0;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(() => { if (pid && alive()) process.kill(pid, 'SIGKILL'); });
  const { report } = await abortWhenReady(t, setup, opts);
  pid = report.pid;
  assert.ok(pid > 0, JSON.stringify(report));
  await until(() => !alive());
}

test('runHelperCommand kills the grandchildren too when its signal aborts', { timeout: 60000 }, (t) => grandchildDies(t));

test('runHelperCommand kills the grandchildren too when child setup is slow', { timeout: 60000 }, (t) => grandchildDies(t, { delayMs: 1000 }));
