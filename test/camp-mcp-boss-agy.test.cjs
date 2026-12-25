'use strict';
// The Boss's camp tools (ask_lime, create_card, merge, restart_camp) reach it only as an MCP
// server. Claude gets it from a per-agent --mcp-config file; agy has no such flag and reads
// MCP servers from ONE per-user file, so a Boss handed to agy booted with only `blender`
// (2026-11-24) and could not run the floor. These cover the agy registration and the
// health check that turns a missing camp server into a logged, visible event.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { campRoleFor } = loadTs('src/main/campRole.ts');

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-agy-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  const realHome = process.env.HOME;
  const realTmp = process.env.TMPDIR;
  process.env.HOME = home;
  process.env.TMPDIR = path.join(base, 'tmp');
  fs.mkdirSync(process.env.TMPDIR);
  t.after(() => {
    if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
    if (realTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = realTmp;
  });
  assert.equal(os.homedir(), home, 'home redirect failed; aborting before touching the real home');
  const hiveHome = path.join(base, 'hive-x');
  const mcpConfig = path.join(home, '.gemini', 'config', 'mcp_config.json');
  fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { blender: { command: 'uvx', args: ['blender-mcp'] } } }, null, 2));
  return { base, home, hiveHome, mcpConfig, hive: campAt(base, 'mount-new', hiveHome) };
}

/** A Camp whose camp server script sits in its own mount folder, as each AppImage launch's does. */
function campAt(base, mount, hiveHome) {
  const script = path.join(base, mount, 'campMcpServer.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const hive = new HiveManager(() => hiveHome);
  hive.setCampMcpServerPath(script);
  return hive;
}

const WORKER = { id: 'quaxly-1', name: 'Quaxly', provider: 'antigravity' };
const BLENDER = { command: 'uvx', args: ['blender-mcp'] };
const captureLog = (hive) => {
  const rows = [];
  const appendLog = hive.appendLog.bind(hive);
  hive.appendLog = (row, ...rest) => { rows.push(row); return appendLog(row, ...rest); };
  return rows;
};

const readServers = (p) => JSON.parse(fs.readFileSync(p, 'utf8')).mcpServers;
const promptOf = (inj) => inj.args.join('\n');
const logKinds = (hive) => {
  return logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

test('an agy Boss spawn registers the camp server in agy\'s user mcp_config.json, keeping the user\'s servers', async (t) => {
  const { hiveHome, mcpConfig, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'antigravity', cwd: hiveHome });
  const servers = readServers(mcpConfig);
  assert.ok(servers.blender, 'the user\'s own blender server must survive');
  const camp = servers.camp;
  assert.ok(camp, 'camp must be registered for an agy Boss');
  assert.equal(camp.command, process.execPath);
  assert.equal(camp.args[0], hive.campMcpServerScript());
  assert.equal(camp.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(camp.env.HIVE_ROOT, path.join(hiveHome, 'hive'));
  assert.equal(camp.env.CAMP_BOSS_ID, 'god');
  // The file is shared by every agy session; the identity must come from the session's own env.
  assert.equal(camp.env.AGENT_ID, undefined, 'a fixed AGENT_ID would let every agy session act as the Boss');
});

test('an agy Boss is told it has the camp tools', async (t) => {
  const { hiveHome, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  const inj = await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'antigravity', cwd: hiveHome });
  assert.match(promptOf(inj), /MCP servers:[^\n]*\bcamp\b/);
});

test('an agy worker spawn under a Claude Boss replaces an old build\'s camp path, keeping the user\'s servers', async (t) => {
  const { base, hiveHome, mcpConfig, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  const gone = path.join(base, 'mount-old');
  fs.writeFileSync(mcpConfig, JSON.stringify({
    theme: 'kept',
    mcpServers: { blender: BLENDER, camp: { command: path.join(gone, 'camp'), args: [path.join(gone, 'campMcpServer.js')], env: { CAMP_BOSS_ID: 'god' } } }
  }));
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'claude', cwd: hiveHome });
  await hive.ensureAgent({ ...WORKER, cwd: hiveHome });
  const { blender, camp } = readServers(mcpConfig);
  assert.deepEqual(blender, BLENDER);
  assert.equal(JSON.parse(fs.readFileSync(mcpConfig, 'utf8')).theme, 'kept');
  assert.equal(camp.command, process.execPath);
  assert.deepEqual(camp.args, [hive.campMcpServerScript()]);
  assert.equal(camp.env.CAMP_BOSS_ID, 'god', 'the entry is keyed to the Boss, never to the worker that wrote it');
  assert.equal(camp.env.AGENT_ID, undefined);
});

test('an agy worker spawn with no Boss registered never leaves the entry open to Boss tools', async (t) => {
  const { hiveHome, mcpConfig, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  await hive.ensureAgent({ ...WORKER, cwd: hiveHome });
  const { env } = readServers(mcpConfig).camp;
  assert.equal(campRoleFor({ ...env, AGENT_ID: WORKER.id }), 'worker');
  assert.equal(campRoleFor(env), 'none');
});

test('an agy session resumed after a Camp restart gets the new build\'s path before it starts', async (t) => {
  const { base, hiveHome, mcpConfig } = fixture(t);
  const before = campAt(base, 'mount-old', hiveHome);
  before.setUserConfigHome(os.homedir());
  await before.ensureAgent({ ...WORKER, cwd: hiveHome });
  const oldScript = readServers(mcpConfig).camp.args[0];
  assert.equal(oldScript, before.campMcpServerScript());
  rmTree(path.join(base, 'mount-old'));

  const after = campAt(base, 'mount-restarted', hiveHome);
  after.setUserConfigHome(os.homedir());
  await after.ensureAgent({ ...WORKER, cwd: hiveHome }, { resumePrompt: 'Camp restarted. Continue where you left off.' });
  const script = readServers(mcpConfig).camp.args[0];
  assert.notEqual(script, oldScript);
  assert.equal(script, after.campMcpServerScript());
  assert.ok(fs.existsSync(script));
});

test('an agy worker spawn is refused with the path when the camp script does not exist', async (t) => {
  const { base, hiveHome, mcpConfig, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  const missing = path.join(base, 'no-such-mount', 'campMcpServer.js');
  hive.campMcpServerScript = () => missing;
  const rows = captureLog(hive);
  await assert.rejects(hive.ensureAgent({ ...WORKER, cwd: hiveHome }), (e) => {
    assert.ok(e.message.includes(`script ${missing} does not exist`), e.message);
    assert.match(e.message, /no card tools/);
    return true;
  });
  assert.ok(rows.some((e) => e.kind === 'card-tools-missing' && e.reason.includes(missing)), JSON.stringify(rows.map((e) => e.kind)));
  assert.deepEqual(readServers(mcpConfig).blender, BLENDER);
});

test('an agy worker spawn is refused, and the file left alone, when mcp_config.json does not parse', async (t) => {
  const { hiveHome, mcpConfig, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  const text = '{ // my servers\n  "mcpServers": {} }';
  fs.writeFileSync(mcpConfig, text);
  const rows = captureLog(hive);
  await assert.rejects(hive.ensureAgent({ ...WORKER, cwd: hiveHome }), /not valid JSON.*no card tools/);
  assert.ok(rows.some((e) => e.kind === 'card-tools-missing'), JSON.stringify(rows.map((e) => e.kind)));
  assert.equal(fs.readFileSync(mcpConfig, 'utf8'), text);
});

test('an agy worker spawned after the Boss is not told it has the camp tools', async (t) => {
  const { hiveHome, mcpConfig, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'antigravity', cwd: hiveHome });
  assert.ok(readServers(mcpConfig).camp);
  const inj = await hive.ensureAgent({ id: 'quaxly-1', name: 'Quaxly', provider: 'antigravity', cwd: hiveHome });
  assert.doesNotMatch(promptOf(inj), /MCP servers:[^\n]*\bcamp\b/);
});

test('a hive not given the user home never writes agy\'s user mcp_config.json', async (t) => {
  const { hiveHome, mcpConfig, hive } = fixture(t);
  const before = fs.readFileSync(mcpConfig, 'utf8');
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'antigravity', cwd: hiveHome });
  assert.equal(fs.readFileSync(mcpConfig, 'utf8'), before);
});

test('a Boss whose camp server never checks in is logged as camp-mcp-missing and raised', async (t) => {
  const { hiveHome, hive } = fixture(t);
  hive.setUserConfigHome(os.homedir());
  const raised = [];
  hive.emit = (ch, payload) => { if (ch === 'hive:degraded') raised.push(payload); };
  hive.setCampMcpCheckDelayMs(30);
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'antigravity', cwd: hiveHome });
  for (let i = 0; i < 300 && !logKinds(hive).some((e) => e.kind === 'camp-mcp-missing'); i++) await new Promise((r) => setTimeout(r, 20));
  const missing = logKinds(hive).filter((e) => e.kind === 'camp-mcp-missing');
  assert.equal(missing.length, 1, 'exactly one camp-mcp-missing log line');
  assert.equal(missing[0].agentId, 'god');
  assert.equal(missing[0].provider, 'antigravity');
  assert.equal(raised.length, 1);
  assert.equal(raised[0].reason, 'camp-mcp');
  const inbox = path.join(hiveHome, 'hive', 'agents', 'god', 'inbox');
  const mail = fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
  assert.ok(mail.some((m) => /camp MCP server missing/.test(m.subject)), 'the Boss is told in its inbox');
  assert.ok(mail.some((m) => /camp MCP server missing/.test(m.subject) && m.action_required === true), 'the missing-tool notice requires a recorded disposition');
});

test('a Boss whose camp server checked in after the spawn is healthy', async (t) => {
  const { hiveHome, hive } = fixture(t);
  hive.setCampMcpCheckDelayMs(60);
  const raised = [];
  hive.emit = (ch, payload) => { if (ch === 'hive:degraded') raised.push(payload); };
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'claude', cwd: hiveHome });
  const beat = path.join(hiveHome, 'hive', 'agents', 'god', 'camp-mcp.json');
  fs.writeFileSync(beat, JSON.stringify({ pid: 1, at: new Date().toISOString(), agentId: 'god' }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(hive.campMcpHealth('god').ok, true);
  assert.deepEqual(logKinds(hive).filter((e) => e.kind === 'camp-mcp-missing'), []);
  assert.deepEqual(raised, []);
});

test('a check-in left over from an earlier session does not count for a new spawn', async (t) => {
  const { hiveHome, hive } = fixture(t);
  hive.setCampMcpCheckDelayMs(60_000);
  const dir = path.join(hiveHome, 'hive', 'agents', 'god');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'camp-mcp.json'), JSON.stringify({ pid: 1, at: new Date(Date.now() - 3_600_000).toISOString(), agentId: 'god' }));
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'claude', cwd: hiveHome });
  const health = hive.campMcpHealth('god');
  assert.equal(health.ok, false);
  assert.match(health.reason, /before this spawn|stale/);
  hive.cancelCampMcpChecks();
});

test('workers get no camp health check', async (t) => {
  const { hiveHome, hive } = fixture(t);
  hive.setCampMcpCheckDelayMs(20);
  await hive.ensureAgent({ id: 'quaxly-1', name: 'Quaxly', provider: 'claude', cwd: hiveHome });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(logKinds(hive).filter((e) => e.kind === 'camp-mcp-missing'), []);
});
