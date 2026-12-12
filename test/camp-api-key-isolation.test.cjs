'use strict';

/**
 * Before any Claude API credits run, Camp must guarantee that no stored API key
 * reaches an agent's tool-capable environment unless its engine needs exactly
 * that key, and that no path moves a credits-only run onto other usage.
 *  (a)/(b) BYOK keys are scoped to the spawned model's provider prefix; an
 *          unknown prefix gets none.
 *  (c)     provider auth inherited from the parent env is stripped from agent PTYs;
 *          a value the spawn sets on purpose (per-agent env) still wins.
 *  (d)     a credits-only proxy-tier agent whose telemetry proxy fails is refused,
 *          never routed direct.
 *  (e)     a credits-only agent at a limit waits; it is never switched to another engine.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { backendKeyEnvFor } = loadTs('src/main/backendKeys.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');
const { isCreditsOnly } = loadTs('src/main/creditsOnly.ts');
const { limitDecision } = loadTs('src/main/providerLimits.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const STORED = {
  'apikey:anthropic': 'sk-ant-fake',
  'apikey:openai': 'sk-openai-fake',
  'apikey:google': 'g-fake',
  'apikey:openrouter': 'or-fake',
  'apikey:groq': 'groq-fake'
};
const getSecret = (ref) => STORED[ref];

// (a)
test('an unknown or missing model prefix gets no stored backend keys', () => {
  for (const slug of ['', 'local/llama3', 'qwen3-coder', 'mystery/model', 'custom']) {
    assert.deepEqual(backendKeyEnvFor(slug, getSecret), {}, `slug ${JSON.stringify(slug)}`);
  }
});

// (b)
test('a known prefix gets only its own key', () => {
  assert.deepEqual(backendKeyEnvFor('anthropic/claude-sonnet', getSecret), { ANTHROPIC_API_KEY: 'sk-ant-fake' });
  assert.deepEqual(backendKeyEnvFor('openai/gpt-5', getSecret), { OPENAI_API_KEY: 'sk-openai-fake' });
  assert.deepEqual(backendKeyEnvFor('OpenRouter/x', getSecret), { OPENROUTER_API_KEY: 'or-fake' });
  assert.deepEqual(backendKeyEnvFor('groq/llama', getSecret), { GROQ_API_KEY: 'groq-fake' });
  // Google's AI-SDK provider reads a second name for the same key.
  const g = { GEMINI_API_KEY: 'g-fake', GOOGLE_GENERATIVE_AI_API_KEY: 'g-fake' };
  assert.deepEqual(backendKeyEnvFor('google/gemini-pro', getSecret), g);
  assert.deepEqual(backendKeyEnvFor('gemini/gemini-pro', getSecret), g);
  // A known prefix with no stored key gets nothing, never another backend's key.
  assert.deepEqual(backendKeyEnvFor('anthropic/claude-sonnet', () => undefined), {});
});

// (c)
const PROVIDER_AUTH = {
  ANTHROPIC_API_KEY: 'sk-ant-parent',
  ANTHROPIC_AUTH_TOKEN: 'tok-parent',
  ANTHROPIC_BASE_URL: 'https://proxy.example',
  ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: sk-ant-parent',
  OPENAI_API_KEY: 'sk-openai-parent',
  OPENAI_BASE_URL: 'https://openai.example',
  GEMINI_API_KEY: 'g-parent',
  GOOGLE_API_KEY: 'g2-parent',
  GOOGLE_GENERATIVE_AI_API_KEY: 'g3-parent',
  OPENROUTER_API_KEY: 'or-parent',
  GROQ_API_KEY: 'groq-parent'
};

test('provider auth inherited from the parent never reaches an agent PTY', () => {
  const env = buildPtyEnv({ ...PROVIDER_AUTH, HOME: '/home/u', EDITOR: 'vim' }, '/bin', undefined, 'linux');
  for (const k of Object.keys(PROVIDER_AUTH)) assert.equal(env[k], undefined, `${k} leaked`);
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.EDITOR, 'vim');
});

test('a provider value the spawn sets on purpose survives the strip', () => {
  const env = buildPtyEnv(PROVIDER_AUTH, '/bin', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_API_KEY: '' }, 'linux');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434');
  assert.equal(env.ANTHROPIC_API_KEY, '');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
});

// (d)
test('credits-only membership comes from the config list only', () => {
  assert.equal(isCreditsOnly({ creditsOnlyAgents: ['a1'] }, 'a1'), true);
  assert.equal(isCreditsOnly({ creditsOnlyAgents: ['a1'] }, 'a2'), false);
  assert.equal(isCreditsOnly({}, 'a1'), false);
});

function tmpHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'md-credits-only-')); }
const spawnCrush = (hive, creditsOnly) =>
  hive.ensureAgent({ id: 'crush-1', name: 'Crush Worker', provider: 'crush', cwd: hive.root() }, { creditsOnly });

test('a credits-only agent whose proxy never binds is refused, not routed direct', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const events = [];
  const hive = new HiveManager(() => home, (ch, p) => { events.push([ch, p]); return true; });
  hive.startProxyBridge = async () => 0;
  await assert.rejects(spawnCrush(hive, true), (e) => e.name === 'CreditsOnlyRouteError' && /Crush Worker/.test(e.message));
  assert.ok(!events.some(([ch]) => ch === 'hive:degraded'), 'not a degraded spawn: no spawn at all');
  await hive.flushWrites();
  const log = fs.readFileSync(path.join(home, 'hive', 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.kind === 'credits-only-refused' && e.agentId === 'crush-1'));
});

test('a credits-only agent whose proxy install throws is refused too', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  hive.startProxyBridge = async () => { throw new Error('sidecar exploded'); };
  await assert.rejects(spawnCrush(hive, true), (e) => e.name === 'CreditsOnlyRouteError');
});

test('a credits-only agent whose proxy binds runs proxied as before', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  hive.startProxyBridge = async () => 43210;
  const inj = await spawnCrush(hive, true);
  assert.equal(inj.degraded, undefined);
  assert.equal(inj.env.CRUSH_GLOBAL_CONFIG, path.join(home, 'hive', 'agents', 'crush-1'));
});

test('spawn refuses a credits-only run when the hive cannot route it, instead of spawning bare', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  assert.match(src, /creditsOnly:\s*isCreditsOnly\(readConfig\(\), opts\.hive\.id\)/, 'spawn passes the credits-only flag to ensureAgent');
  assert.match(src, /e instanceof CreditsOnlyRouteError[\s\S]{0,300}return \{ ok: false, error(: e\.message)? \}/, 'spawn refuses on the route error');
});

// (e)
test('a credits-only agent at its limit waits; it is never switched to another engine', () => {
  const now = 1_000_000;
  const map = { claude: { untilMs: now + 60_000, source: 'x' } };
  const cands = [{ engine: 'claude', label: 'claude/a' }, { engine: 'codex', label: 'codex/b' }];
  assert.deepEqual(limitDecision('claude', cands, { index: 1 }, map, now, true), { kind: 'switch', index: 1 }, 'baseline switches');
  assert.deepEqual(limitDecision('claude', cands, { index: 1 }, map, now, true, true), { kind: 'wait', untilMs: now + 60_000 });
  // The local-fallback branch moves back to another engine; credits-only stays put.
  assert.equal(limitDecision('local', cands, { index: 0 }, {}, now, true, true).kind, 'ok');
});

test('the limit beat feeds credits-only into every switch it can make', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  const decide = src.slice(src.indexOf('const decide = (a: LimitAgentView'), src.indexOf('const hold = (a: LimitAgentView'));
  assert.match(decide, /isCreditsOnly\(/, 'decide reads the credits-only list');
  assert.match(decide, /const canSwitch = mayLeave && !creditsOnly;/, 'every switch in decide reads a canSwitch that already excludes credits-only');
  assert.doesNotMatch(decide.slice(decide.indexOf('const canSwitch = mayLeave && !creditsOnly;') + 'const canSwitch = mayLeave && !creditsOnly;'.length), /mayLeave/, 'nothing after it switches on the raw flag');
});
