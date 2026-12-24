'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawn, spawnSync } = require('node:child_process');
const { until } = require('../test-support/wait.cjs');
const { runMcpSession } = require('../test-support/mcp-session.cjs');

const repoRoot = path.resolve(__dirname, '..');
const electronBin = require('electron');

let buildDir = null;
let hiveDir = null;
let builtServerPath = null;

async function buildMainBundle(outDir) {
  const { resolveConfig } = await import('electron-vite');
  const { build } = await import('vite');
  const resolved = await resolveConfig(
    { root: repoRoot, configFile: path.join(repoRoot, 'electron.vite.config.ts') },
    'build',
    'production'
  );
  const mainCfg = resolved.config?.main;
  assert.ok(mainCfg, 'electron.vite.config.ts must resolve a main build config');
  const plugins = (mainCfg.plugins ?? []).filter((p) => !(p && typeof p === 'object' && p.name === 'copy-main-cjs-sidecars'));
  await build({
    ...mainCfg,
    configFile: false,
    logLevel: 'silent',
    plugins,
    build: {
      ...mainCfg.build,
      outDir,
      emptyOutDir: true
    }
  });
  return path.join(outDir, 'campMcpServer.js');
}

function collectLocalChunkGraph(entryFile) {
  const visited = new Set();
  const queue = [path.resolve(entryFile)];
  const localReq = /require\((['"])(\.[^'"]+)\1\)/g;
  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const src = fs.readFileSync(file, 'utf8');
    let match;
    while ((match = localReq.exec(src)) !== null) {
      const target = path.resolve(path.dirname(file), match[2]);
      const resolved = fs.existsSync(target) ? target : `${target}.js`;
      if (fs.existsSync(resolved) && !visited.has(resolved)) queue.push(resolved);
    }
  }
  return [...visited];
}

test.before(async () => {
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-build-'));
  hiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-hive-'));
  fs.mkdirSync(path.join(hiveDir, 'agents', 'god-test', 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  fs.writeFileSync(path.join(hiveDir, 'fleet.json'), JSON.stringify({ agents: [] }), 'utf8');
  builtServerPath = await buildMainBundle(buildDir);
});

test.after(() => {
  if (buildDir) rmTree(buildDir);
  if (hiveDir) rmTree(hiveDir);
});

test('built campMcpServer.js answers initialize + tools/list under Electron ELECTRON_RUN_AS_NODE=1', async () => {
  assert.ok(fs.existsSync(builtServerPath), 'built campMcpServer.js must exist');
  const res = await runMcpSession(
    electronBin,
    [builtServerPath],
    {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      HIVE_ROOT: hiveDir,
      AGENT_ID: 'god-test'
    },
    [
      { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { id: 2, method: 'tools/list', params: {} }
    ]
  );

  assert.equal(res.responses.length, 2, `expected 2 JSON-RPC responses, got ${res.responses.length}:\nstdout=${res.stdout}\nstderr=${res.stderr}`);

  const init = res.responses.find((r) => r.id === 1);
  assert.ok(init && init.result, `initialize failed: ${JSON.stringify(init)}`);
  assert.equal(init.result.serverInfo?.name, 'camp');
  assert.ok(init.result.capabilities?.tools);

  const list = res.responses.find((r) => r.id === 2);
  assert.ok(list && list.result && Array.isArray(list.result.tools), `tools/list failed: ${JSON.stringify(list)}`);
  const names = new Set(list.result.tools.map((t) => t.name));
  for (const requiredTool of ['ask_lime', 'create_card', 'merge', 'restart_camp', 'restart_agent', 'floor']) {
    assert.ok(names.has(requiredTool), `tools/list missing expected Boss tool: ${requiredTool}`);
  }
});

test('built campMcpServer.js answers initialize, tools/list and floor call under plain node', async () => {
  const res = await runMcpSession(
    process.execPath,
    [builtServerPath],
    {
      ...process.env,
      HIVE_ROOT: hiveDir,
      AGENT_ID: 'god-test'
    },
    [
      { id: 1, method: 'initialize', params: {} },
      { id: 2, method: 'tools/list', params: {} },
      { id: 3, method: 'tools/call', params: { name: 'floor', arguments: {} } }
    ],
    { awaitExit: true }
  );

  assert.equal(res.code, 0, `campMcpServer crashed under plain node (code=${res.code}):\n${res.stderr}`);
  assert.equal(res.responses.length, 3, `expected 3 JSON-RPC responses, got ${res.responses.length}:\nstdout=${res.stdout}\nstderr=${res.stderr}`);

  const floor = res.responses.find((r) => r.id === 3);
  assert.ok(floor && floor.result, `floor call failed: ${JSON.stringify(floor)}`);
  assert.notEqual(floor.result.isError, true, `floor returned error: ${JSON.stringify(floor.result)}`);
  assert.match(floor.result.content?.[0]?.text ?? '', /ROSTER:/);
});

test('built campMcpServer.js reads custom timings from CAMP_CONFIG_PATH without electron', async () => {
  const customHive = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-cfg-hive-'));
  const cfgFile = path.join(customHive, 'config.json');
  try {
    fs.mkdirSync(path.join(customHive, 'agents', 'god-test', 'outbox'), { recursive: true });
    fs.writeFileSync(cfgFile, JSON.stringify({ timings: { stallAfterMs: 10_000 } }), 'utf8');
    fs.writeFileSync(
      path.join(customHive, 'tasks.json'),
      JSON.stringify({ tasks: [{ id: 'stall-card', status: 'doing', assignee: 'worker-1', project: 'PokeCamp', title: 'Stall check' }] }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(customHive, 'fleet.json'),
      JSON.stringify({ agents: [{ id: 'worker-1', name: 'Worker', role: 'dev', status: 'active', lastActiveSecAgo: 30 }] }),
      'utf8'
    );

    const res = await runMcpSession(
      electronBin,
      [builtServerPath],
      {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        HIVE_ROOT: customHive,
        AGENT_ID: 'god-test',
        CAMP_CONFIG_PATH: cfgFile
      },
      [{ id: 1, method: 'tools/call', params: { name: 'floor', arguments: {} } }]
    );

    const floor = res.responses.find((r) => r.id === 1);
    assert.ok(floor && floor.result, `floor call failed: ${JSON.stringify(floor)}`);
    assert.match(floor.result.content?.[0]?.text ?? '', /STALLED on stall-card/);
  } finally {
    rmTree(customHive);
  }
});

test('built campMcpServer.js import graph never requires electron', () => {
  const files = collectLocalChunkGraph(builtServerPath);
  assert.ok(files.length >= 1, 'expected at least campMcpServer.js in chunk graph');
  const electronReq = /require\((['"])electron\1\)/;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(
      electronReq.test(src),
      false,
      `${path.relative(buildDir, file)} must not require('electron') in the MCP server bundle`
    );
  }
});

// The packaged app runs the server from inside resources/app.asar under the app's own
// Electron binary; a bundle that only loads from a plain folder fails there.
test('built campMcpServer.js answers from inside an asar archive', async () => {
  const asar = require('@electron/asar');
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-asar-'));
  try {
    const archive = path.join(packDir, 'app.asar');
    await asar.createPackage(buildDir, archive);
    const res = await runMcpSession(
      electronBin,
      [path.join(archive, 'campMcpServer.js')],
      { ...process.env, ELECTRON_RUN_AS_NODE: '1', HIVE_ROOT: hiveDir, AGENT_ID: 'god-test' },
      [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/list', params: {} }],
      { cwd: packDir }
    );
    const list = res.responses.find((r) => r.id === 2);
    assert.ok(list?.result?.tools?.some((t) => t.name === 'ask_lime'), `tools/list from asar: ${res.stdout}\n${res.stderr}`);
  } finally {
    rmTree(packDir);
  }
});

// agy reads MCP servers from one per-user file, so every agy session on the machine
// launches the server; CAMP_BOSS_ID says which session's AGENT_ID owns the tools.
test('built campMcpServer.js serves the worker card tools, not the Boss tools, to an agy worker session', async () => {
  const res = await runMcpSession(
    process.execPath,
    [builtServerPath],
    { ...process.env, HIVE_ROOT: hiveDir, AGENT_ID: 'quaxly-1', CAMP_BOSS_ID: 'god-test' },
    [
      { id: 1, method: 'initialize', params: {} },
      { id: 2, method: 'tools/list', params: {} },
      { id: 3, method: 'tools/call', params: { name: 'floor', arguments: {} } }
    ]
  );
  const names = res.responses.find((r) => r.id === 2).result.tools.map((t) => t.name);
  assert.ok(names.includes('finish_card'), `agy worker tools: ${names}`);
  assert.ok(names.includes('patch_my_card'), `agy worker tools: ${names}`);
  assert.ok(!names.includes('floor'), 'an agy worker must not see the Boss tools');
  assert.equal(res.responses.find((r) => r.id === 3).result.isError, true);
  assert.equal(fs.existsSync(path.join(hiveDir, 'agents', 'quaxly-1', 'camp-mcp.json')), false);
});

test('built campMcpServer.js offers no tools to a personal agy session with no AGENT_ID', async () => {
  const env = { ...process.env, HIVE_ROOT: hiveDir, CAMP_BOSS_ID: 'god-test' };
  delete env.AGENT_ID;
  const res = await runMcpSession(process.execPath, [builtServerPath], env,
    [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/list', params: {} }]);
  assert.deepEqual(res.responses.find((r) => r.id === 2).result.tools, []);
});

test('built campMcpServer.js checks in for the Boss on initialize', async () => {
  const beat = path.join(hiveDir, 'agents', 'god-test', 'camp-mcp.json');
  fs.rmSync(beat, { force: true });
  const before = Date.now();
  const res = await runMcpSession(
    process.execPath,
    [builtServerPath],
    { ...process.env, HIVE_ROOT: hiveDir, AGENT_ID: 'god-test', CAMP_BOSS_ID: 'god-test' },
    [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/list', params: {} }]
  );
  assert.ok(res.responses.find((r) => r.id === 2).result.tools.length > 0);
  const rec = JSON.parse(fs.readFileSync(beat, 'utf8'));
  assert.equal(rec.agentId, 'god-test');
  assert.ok(Date.parse(rec.at) >= before - 1000, `check-in time ${rec.at} predates the session`);
});

test('built campMcpServer.js records that a worker got its tool list, which the launch pacer waits for', async () => {
  const beat = path.join(hiveDir, 'agents', 'quaxly-1', 'camp-tools.json');
  fs.rmSync(beat, { force: true });
  const before = Date.now();
  const env = { ...process.env, HIVE_ROOT: hiveDir, AGENT_ID: 'quaxly-1', CAMP_ROLE: 'worker' };
  await runMcpSession(process.execPath, [builtServerPath], env, [{ id: 1, method: 'initialize', params: {} }]);
  assert.equal(fs.existsSync(beat), false, 'initialize alone is not a delivered tool list');
  await runMcpSession(process.execPath, [builtServerPath], env, [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/list', params: {} }]);
  assert.ok(Date.parse(JSON.parse(fs.readFileSync(beat, 'utf8')).at) >= before - 1000);
});

test('built campMcpServer.js lists review_verdict to a Code Reviewer worker and not to other workers', async () => {
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({
    agents: { 'rev-1': { role: 'Code Reviewer' }, w1: { role: 'Developer' } }
  }), 'utf8');
  const namesFor = async (agentId) => {
    const res = await runMcpSession(process.execPath, [builtServerPath],
      { ...process.env, HIVE_ROOT: hiveDir, AGENT_ID: agentId, CAMP_ROLE: 'worker' },
      [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/list', params: {} }]);
    return res.responses.find((r) => r.id === 2).result.tools.map((t) => t.name);
  };
  const reviewer = await namesFor('rev-1');
  const plain = await namesFor('w1');
  const unregistered = await namesFor('nobody');
  assert.ok(reviewer.includes('review_verdict'), `reviewer tools: ${reviewer}`);
  assert.ok(reviewer.includes('finish_card'), 'reviewer keeps the shared worker tools');
  assert.ok(plain.includes('finish_card'), `worker tools: ${plain}`);
  assert.ok(!plain.includes('review_verdict'), 'non-reviewer worker must not see review_verdict');
  assert.ok(!unregistered.includes('review_verdict'), 'unregistered worker must not see review_verdict');
});

test('built campMcpServer.js answers another camp tool while a preflight test runs', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-pf-'));
  const repo = path.join(tmp, 'repo');
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', '-C', repo, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  git('add', '.'); git('commit', '-qm', 'a');
  git('checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
  git('add', '.'); git('commit', '-qm', 'b');

  const release = path.join(tmp, 'release');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', HIVE_ROOT: hiveDir, AGENT_ID: 'god-test' };
  const server = spawn(electronBin, [builtServerPath], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { server.kill('SIGKILL'); rmTree(tmp); });
  const replies = [];
  require('node:readline').createInterface({ input: server.stdout }).on('line', (line) => replies.push(JSON.parse(line)));
  const call = (id, name, args) => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');

  // The test command runs until the second call has been answered, or its own limit ends it.
  call(1, 'merge_preflight', { repo, worktree: repo, branch: 'feat', target: 'main', testTimeoutSec: 20, testCommand: `while [ ! -f ${release} ]; do sleep 0.05; done` });
  call(2, 'floor', {});
  await until(() => replies.length > 0);
  assert.equal(replies[0].id, 2, 'the floor call must be answered while the preflight test is still running');
  fs.writeFileSync(release, '');
  await until(() => replies.length === 2);
  const preflight = JSON.parse(replies[1].result.content[0].text);
  assert.equal(preflight.checks.find((c) => c.name === 'tests').status, 'pass', replies[1].result.content[0].text);
});
