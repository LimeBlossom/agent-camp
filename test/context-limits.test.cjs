// Card 715: one place for every compaction point. Each class default, each override, precedence and bounds.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'context-limits-'));
require.cache[require.resolve('electron')] = { exports: { app: { getPath: () => userData } } };

const { readConfig, writeConfig, setContextLimit, setAgentAutoCompactAt } = loadTs('src/main/config.ts');
const { contextLaunch, compactAtLaunch } = loadTs('src/main/workerLaunch.ts');
const { compactAtFor } = loadTs('src/shared/bossLane.ts');
const { honorsCompactAt, limitRows, MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT } = loadTs('src/shared/autoCompact.ts');
const { AGENT_PROVIDER_PRESETS } = loadTs('src/shared/agentProvider.ts');
const { sdkWakeRequestFor } = loadTs('src/main/bossWakeRequest.ts');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

/** The window one spawn launches with, wired the way mainSpawn wires it. */
const windowFor = (id, { isGod = false } = {}) => {
  const { agentAutoCompactAt, contextLimits, contextTrigger } = readConfig();
  return contextLaunch({ id, hive: { id, isGod } }, 'claude', contextTrigger.compact,
    compactAtFor(id, agentAutoCompactAt?.[id], contextLimits), contextLimits?.workers).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
};
const reset = () => writeConfig({ agentAutoCompactAt: {}, contextLimits: {} });

test('nothing configured: the numbers Camp launched with before', () => {
  reset();
  setContextLimit('pikachu', 250_000);
  assert.equal(windowFor('god', { isGod: true }), '283000');
  assert.equal(windowFor('pichu'), '113000');
  assert.equal(windowFor('w1'), '250000');
});

test('each class default applies to its own class only', () => {
  reset();
  setContextLimit('pikachu', 300_000);
  setContextLimit('pichu', 90_000);
  setContextLimit('workers', 150_000);
  assert.equal(windowFor('god', { isGod: true }), '333000');
  assert.equal(windowFor('pichu'), '123000');
  assert.equal(windowFor('w1'), '183000');
  for (const key of ['pichu', 'workers']) setContextLimit(key, undefined);
  assert.equal(windowFor('pichu'), '113000');
  assert.equal(windowFor('w1'), '250000');
});

test('an agent override wins over its class default, and clearing it falls back', () => {
  reset();
  setContextLimit('workers', 150_000);
  setContextLimit('pichu', 90_000);
  for (const [id, isGod] of [['god', true], ['pichu', false], ['w1', false]]) {
    const before = windowFor(id, { isGod });
    setAgentAutoCompactAt(id, 400_000);
    assert.equal(windowFor(id, { isGod }), '433000', id);
    setAgentAutoCompactAt(id, undefined);
    assert.equal(windowFor(id, { isGod }), before, id);
  }
});

test('the Pikachu setter keeps the rest of the compact rule, and clearing it removes the budget', () => {
  const rule = readConfig().contextTrigger.compact;
  setContextLimit('pikachu', 200_000);
  assert.deepEqual(readConfig().contextTrigger.compact, { ...rule, bossMinContextTokens: 200_000 });
  setContextLimit('pikachu', undefined);
  assert.equal(readConfig().contextTrigger.compact.bossMinContextTokens, undefined);
  assert.equal(windowFor('god', { isGod: true }), undefined);
});

test('the class setter refuses what is out of bounds or unknown', () => {
  for (const key of ['pikachu', 'pichu', 'workers']) {
    for (const bad of [MIN_AUTO_COMPACT_AT - 1, MAX_AUTO_COMPACT_AT + 1, 100_000.5, '100000', null, NaN]) {
      assert.throws(() => setContextLimit(key, bad), /invalid auto-compact/, `${key} ${bad}`);
    }
    for (const ok of [MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT]) setContextLimit(key, ok);
  }
  assert.throws(() => setContextLimit('boss', 100_000), /invalid context limit/);
});

test('a headless wake takes the same points', () => {
  const deps = { systemPrompt: () => undefined, mcpServers: () => ({}), compactAt: (id) => compactAtFor(id, undefined), workerCompactAt: () => 150_000 };
  assert.equal(sdkWakeRequestFor({ agentId: 'pichu' }, deps).autoCompactWindow, 113_000);
  assert.equal(sdkWakeRequestFor({ agentId: 'w1' }, deps).autoCompactWindow, 183_000);
});

test('the providers marked as ignoring the limit are the ones whose launch takes none', () => {
  for (const { id } of AGENT_PROVIDER_PRESETS) {
    const launch = compactAtLaunch(id, 100_000);
    assert.equal(honorsCompactAt(id), Object.keys(launch.env).length + launch.args.length > 0, id);
  }
});

test('the per-agent rows cover dormant agents once, plus an override nobody on the roster holds', () => {
  const floor = [{ id: 'god', name: 'Pikachu' }, { id: 'w2', name: 'Snivy' }];
  const dormant = [{ id: 'w1', name: 'Grookey' }, { id: 'w2', name: 'Snivy' }];
  const isBoss = (a) => a.id === 'god';
  const ids = (overrides) => limitRows(floor, dormant, overrides, isBoss).map((a) => a.id);
  assert.deepEqual(ids({ w1: 100_000, gone: 120_000 }), ['gone', 'w1', 'w2']);
  // A class-row agent is listed again only while it holds an override, so the override can be cleared.
  assert.deepEqual(ids({ god: 300_000 }), ['w1', 'god', 'w2']);
});

/** The section as Settings renders it, over a given floor. */
function renderSection(config, agents) {
  const code = ts.transpileModule(fs.readFileSync('src/renderer/src/components/ContextLimitsSection.tsx', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const stubs = {
    react: React,
    'react-i18next': { useTranslation: () => ({ t: (key, vars) => key + (vars ? JSON.stringify(vars) : '') }) },
    '@/store/store': { useStore: (select) => select({ agents, restorableAgents: [] }) },
    './CompactAtInput': loadTs('src/renderer/src/components/CompactAtInput.tsx')
  };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports,
    (name) => stubs[name] ?? loadTs(name.replace('@shared/', 'src/shared/') + '.ts'));
  return ReactDOMServer.renderToStaticMarkup(React.createElement(mod.exports.ContextLimitsSection, { config }));
}
const fields = (html) => [...html.matchAll(/<input[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]);

test('Pikachu and Pichu on an engine with no compaction setting are marked, not offered a field', () => {
  const boss = { id: 'god', name: 'Pikachu', isGod: true, provider: 'claude' };
  const pichu = { id: 'pichu', name: 'Pichu', provider: 'claude' };
  assert.deepEqual(fields(renderSection({}, [boss, pichu])), ['Pikachu', 'Pichu', 'settings.context.workers']);
  // The saved boss engine is what Pikachu's next session launches on, whatever the live one runs.
  const moved = renderSection({ godProvider: 'antigravity' }, [boss, { ...pichu, provider: 'antigravity' }]);
  assert.deepEqual(fields(moved), ['settings.context.workers']);
  assert.equal(moved.match(/settings\.context\.ignored/g).length, 2);
  // An override left from another engine is listed, and offers no field either.
  const held = renderSection({ godProvider: 'antigravity', agentAutoCompactAt: { god: 300_000 } }, [boss, pichu]);
  assert.deepEqual(fields(held), ['Pichu', 'settings.context.workers']);
});
