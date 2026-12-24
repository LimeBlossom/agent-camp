'use strict';

/**
 * A credits-only agent on the Claude engine bills the stored Console key
 * (apikey:anthropic) or fails; the subscription login is never reachable to it.
 *
 * Measured on claude 2.1.333 (2026-11-30): ANTHROPIC_API_KEY in the env makes the
 * interactive TUI ask "Do you want to use this API key?" with "No (recommended)"
 * preselected, and No falls back to the subscription. `apiKeyHelper` in --settings
 * outranks the OAuth login with no prompt, and a failing helper errors instead of
 * falling back. So the key rides in a Camp-only env name that the agent's own
 * settings file names as its apiKeyHelper, and ANTHROPIC_API_KEY stays unset.
 *  (1) no stored key: the spawn door refuses (one log row, one Boss mail, no spawn);
 *  (2) the PTY env holds the key under the Camp name and no other credential;
 *  (3) the agent's settings file names the helper and never holds the key;
 *  (4) a non-credits agent's env and settings are unchanged;
 *  (5) the spawn path wires the broker key in main only, last before the PTY.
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

const credits = loadTs('src/main/creditsOnly.ts');
const { creditsOnlySpawnCheck, creditsOnlyClaudeEnv, CREDITS_KEY_ENV, creditsKeyHelper } = credits;
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const FAKE_KEY = 'sk-ant-api03-test-only-not-a-real-key-0001';

const INDEX = indexSource();
function fnBody(name) {
  const start = INDEX.search(new RegExp(`\\n(async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} exists in index.ts`);
  const rest = INDEX.slice(start + 1);
  const end = rest.search(/\n(async function|function|const|let|ipcMain|interface|type) /);
  return end < 0 ? rest : rest.slice(0, end);
}

// (1)
test('a credits-only Claude spawn with no stored Console key is refused, never sent to the subscription', () => {
  const r = creditsOnlySpawnCheck({ creditsOnly: true, hiveEnabled: true, anchor: OPUS, spawning: OPUS, consoleKeyNeeded: true, consoleKeyStored: false });
  assert.equal(r.ok, false);
  assert.match(r.reason, /apikey:anthropic/);
  assert.match(r.reason, /subscription/);
});

test('a stored key lets it start; a non-credits agent never needs one', () => {
  assert.deepEqual(creditsOnlySpawnCheck({ creditsOnly: true, hiveEnabled: true, anchor: OPUS, spawning: OPUS, consoleKeyNeeded: true, consoleKeyStored: true }), { ok: true, anchor: OPUS });
  assert.deepEqual(creditsOnlySpawnCheck({ creditsOnly: false, hiveEnabled: true, anchor: null, spawning: OPUS, consoleKeyNeeded: true, consoleKeyStored: false }), { ok: true });
});

test('the no-key refusal goes through the one refusal block: log row, Boss mail, no spawn', () => {
  const body = fnBody('spawnAgentProcess');
  const check = body.slice(body.indexOf('creditsOnlySpawnCheck('), body.indexOf('creditsOnlySpawnCheck(') + 400);
  assert.match(check, /consoleKeyNeeded:/, 'the door says whether this spawn needs the Console key');
  assert.match(check, /consoleKeyStored: !!integrations\.getSecret\(providerKeyRef\('anthropic'\)\)/, 'stored or not, read from the main-process broker');
  assert.ok(body.indexOf('consoleKeyStored') < body.indexOf("kind: 'credits-only-refused'"), 'refused by the existing log-and-mail block');
});

// (2)
test('the credits-only Claude env holds the Console key under the Camp name and no other credential', () => {
  const env = creditsOnlyClaudeEnv({
    AGENT_ID: 'w1',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok',
    ANTHROPIC_API_KEY: 'sk-other',
    ANTHROPIC_AUTH_TOKEN: 'tok',
    ANTHROPIC_BASE_URL: 'https://elsewhere.example',
    OPENAI_API_KEY: 'sk-openai',
    GEMINI_API_KEY: 'g',
    OPENROUTER_API_KEY: 'or',
    GROQ_API_KEY: 'gq',
    CLAUDE_CODE_USE_BEDROCK: '1'
  }, FAKE_KEY);
  assert.deepEqual(env, { AGENT_ID: 'w1', [CREDITS_KEY_ENV]: FAKE_KEY });
  assert.doesNotMatch(CREDITS_KEY_ENV, /^(ANTHROPIC_|CLAUDE)/, 'a name the CLI never reads on its own and the parent strip never touches');
});

test('the subscription OAuth token never reaches a credits-only PTY, inherited or set', () => {
  const env = buildPtyEnv({ HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'parent-tok' }, '/bin', { CLAUDE_CODE_OAUTH_TOKEN: 'agent-tok', [CREDITS_KEY_ENV]: FAKE_KEY }, 'linux', { creditsOnly: true });
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env[CREDITS_KEY_ENV], FAKE_KEY);
});

// (4)
test('a non-credits agent keeps the operator OAuth token as before', () => {
  const env = buildPtyEnv({ HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'parent-tok' }, '/bin', undefined, 'linux');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'parent-tok');
  assert.equal(env[CREDITS_KEY_ENV], undefined);
});

// (3)
function tmpHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'md-credits-key-')); }
function settingsOf(inj) {
  const i = inj.args.indexOf('--settings');
  assert.ok(i >= 0, 'claude spawn carries --settings');
  return { path: inj.args[i + 1], json: JSON.parse(fs.readFileSync(inj.args[i + 1], 'utf8')) };
}

test('the helper prints the Camp env name and nothing else', () => {
  assert.equal(creditsKeyHelper('linux'), `printenv ${CREDITS_KEY_ENV}`);
  assert.equal(creditsKeyHelper('darwin'), `printenv ${CREDITS_KEY_ENV}`);
  assert.match(creditsKeyHelper('win32'), new RegExp(CREDITS_KEY_ENV));
});

test('a credits-only Claude agent gets the key helper in its own settings; the file never holds the key', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const inj = await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home }, { creditsOnly: true, consoleKeyHelper: true });
  const s = settingsOf(inj);
  assert.equal(s.json.apiKeyHelper, creditsKeyHelper(process.platform));
  assert.ok(s.json.hooks?.Stop, 'the hive hooks are still there');
  await hive.flushWrites();
  const hiveDir = path.join(home, 'hive');
  for (const f of fs.readdirSync(hiveDir, { recursive: true })) {
    const p = path.join(hiveDir, f);
    if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p, 'utf8').includes(FAKE_KEY), `${f} holds no key`);
  }
});

test('a non-credits Claude agent gets no key helper', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const inj = await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
  assert.equal(settingsOf(inj).json.apiKeyHelper, undefined);
});

test('a credits-only Claude agent with no settings file to carry the helper is refused', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.sockPath = () => null;
  await assert.rejects(
    hive.ensureAgent({ id: 'w3', name: 'NoSock', provider: 'claude', cwd: home }, { creditsOnly: true, consoleKeyHelper: true }),
    (e) => e.name === 'CreditsOnlyRouteError' && /NoSock/.test(e.message)
  );
  await hive.flushWrites();
  const log = logText(hive).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.kind === 'credits-only-refused' && e.agentId === 'w3'));
});

// (5)
test('spawn reads the broker key in main and applies the credits env last, before the PTY', () => {
  const body = fnBody('spawnAgentProcess');
  assert.match(body, /consoleKeyHelper: /, 'ensureAgent is told to add the helper');
  const apply = body.indexOf('creditsOnlyClaudeEnv(');
  assert.ok(apply > 0, 'spawn applies the credits-only Claude env');
  assert.ok(apply > body.indexOf('localSpawnEnv()'), 'after every other env layer');
  assert.ok(apply < body.lastIndexOf('ptyManager.spawn('), 'before the agent PTY starts (the earlier spawn is the missing-CLI installer)');
  const near = body.slice(apply - 300, apply + 200);
  assert.match(near, /integrations\.getSecret\(providerKeyRef\('anthropic'\)\)/, 'the key comes from the main-process broker');
  assert.doesNotMatch(near, /appendLog|console\.|hive\.send/, 'the key is never logged or mailed');
});
