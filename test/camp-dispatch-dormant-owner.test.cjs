'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');

const panelPath = path.join(__dirname, '..', 'src', 'renderer', 'src', 'components', 'CommandCenterPanel.tsx');

test('Suggested Owner chooser and dispatch include dormant eligible workers from restorableAgents', () => {
  const src = fs.readFileSync(panelPath, 'utf8');

  // FloorTab must read restorableAgents from the store.
  assert.match(
    src,
    /restorableAgents/,
    'CommandCenterPanel.tsx must read restorableAgents for dormant workers'
  );

  // Extract FloorTab's dispatch() and Suggested Owner <Select> block.
  const floorTabStart = src.indexOf('function FloorTab(');
  assert.ok(floorTabStart !== -1, 'FloorTab must exist in CommandCenterPanel.tsx');
  const floorTabEnd = src.indexOf('\nfunction ', floorTabStart + 1);
  const floorTabSrc = floorTabEnd === -1 ? src.slice(floorTabStart) : src.slice(floorTabStart, floorTabEnd);

  // Must not restrict Suggested Owner <Select> or dispatch() lookup to live `agents` only.
  assert.doesNotMatch(
    floorTabSrc,
    /agents\.filter\(\(a\)\s*=>\s*!a\.isGod\)\.map\(/,
    'Suggested Owner <Select> must not filter only live `agents`'
  );
  assert.doesNotMatch(
    floorTabSrc,
    /const suggested\s*=\s*dispatchTo\s*\?\s*agents\.find\(/,
    'dispatch() must not look up suggested owner only in live `agents`'
  );

  // Must preserve Pikachu decides option.
  assert.match(
    floorTabSrc,
    /<option value="">\{t\('commandCenter\.michaelDecides'/,
    'Suggested Owner <Select> must preserve the michaelDecides option'
  );

  // Must exclude god and assistant from dormant/restorable candidates.
  assert.match(
    floorTabSrc,
    /!a\.isGod\s*&&\s*!a\.isAssistant/,
    'Owner options must exclude god and assistant workers'
  );
});

function* elements(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
    return;
  }
  if (node.type) yield node;
  if (node.props?.children !== undefined) yield* elements(node.props.children);
}

test('FloorTab runtime: dormant eligible worker appears once, selecting sends nothing, dispatching sends exact name and id to god', async (t) => {
  // FloorTab arms a 4 s timer on dispatch; unref'd, it cannot hold the process open after the test ends.
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (...args) => { const timer = realSetTimeout(...args); timer.unref?.(); return timer; };
  t.after(() => { global.setTimeout = realSetTimeout; });
  const ts = require('typescript');
  const source = fs.readFileSync(panelPath, 'utf8') + '\nexports.FloorTab = FloorTab;\n';
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const boss = { id: 'pikachu', name: 'Pikachu', isGod: true, status: 'idle', ptyId: 'pty-boss' };
  const liveWorker = { id: 'squirtle-1', name: 'Squirtle', isGod: false, isAssistant: false, status: 'idle' };
  const dormantWorker = { id: 'bulbasaur-2', name: 'Bulbasaur', isGod: false, isAssistant: false };
  const duplicateLive = { id: 'squirtle-1', name: 'Squirtle', isGod: false, isAssistant: false };
  const dormantGod = { id: 'mewtwo-0', name: 'Mewtwo', isGod: true, isAssistant: false };
  const dormantAssistant = { id: 'eevee-3', name: 'Eevee', isGod: false, isAssistant: true };

  const hiveSendCalls = [];
  const windowMock = {
    cth: {
      hiveSend: async (msg, sender) => {
        hiveSendCalls.push({ msg, sender });
        return { ok: true };
      },
      bossLocalModelChoice: async () => ({ ok: true, available: false, choices: [], current: null }),
      onBossLocalModelChanged: () => () => {},
      readConfig: async () => ({ repos: [] }),
    },
  };

  const state = [];
  let hook = 0;
  const fakeReact = {
    useState(initial) {
      const slot = hook++;
      if (!(slot in state)) state[slot] = initial;
      return [state[slot], (value) => {
        state[slot] = typeof value === 'function' ? value(state[slot]) : value;
      }];
    },
    useEffect() {},
    useRef(value) { return { current: value }; },
  };

  const mocks = {
    react: fakeReact,
    'react/jsx-runtime': require('react/jsx-runtime'),
    'react-i18next': {
      useTranslation: () => ({
        t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
      }),
    },
    '@/i18n/useDirection': { useRtl: () => false },
    '@/hooks/useTelemetry': {
      useFleetTelemetry: () => ({ samples: {}, spark: {}, rate: {}, lastTool: {}, breakers: {} }),
    },
    '@/store/store': {
      useStore: (select) => select({
        agents: [boss, liveWorker],
        restorableAgents: [dormantWorker, duplicateLive, dormantGod, dormantAssistant],
        toolCounts: {},
        updateAgent() {},
      }),
    },
    '@/store/config': {
      Select: ({ children, value, onChange }) => ({ type: 'Select', props: { children, value, onChange } }),
      AGENT_PROVIDER_PRESETS: [],
      inferAgentProvider: () => 'claude',
      providerPreset: () => ({ id: 'claude', label: 'Claude', models: [] }),
      modelsForProvider: () => [],
      encodeProviderModel: (p, m) => (m ? `${p}:${m}` : p),
      modelProvidersForAgent: () => [],
    },
    '@shared/agentProvider': { AGENT_PROVIDER_PRESETS: [], canReceiveInbox: () => true },
    '@shared/agentRole': { roleForHiveSpawn: () => 'boss' },
    '@shared/effort': {},
    '@shared/localModel': {},
    '@shared/modelBalance': { entryExclusion: () => undefined, entryLabel: () => '' },
    '@shared/modelTiers': { parseModelTiers: () => ({}), resolveAgentWalk: () => ({ tiers: [] }) },
    './ModelTiersEditor': { tierEntryText: () => '' },
    './terminalPool': { acquireTerminal: () => ({ term: {}, fit: { fit() {} } }), resetTerminal() {} },
    './PixelButton': { PixelButton: ({ children, onClick, ...rest }) => ({ type: 'PixelButton', props: { children, onClick, ...rest } }) },
    './PixelBadge': { PixelBadge() {} },
    './SpritePortrait': { SpritePortrait() {} },
    './Icon': { Icon() {} },
  };

  const exports = {};
  new Function('require', 'exports', 'window', outputText)((name) => mocks[name] ?? {}, exports, windowMock);

  const render = () => {
    hook = 0;
    const tree = exports.FloorTab({ seed: { seq: 0, text: '' } });
    return [...elements(tree)];
  };

  // 1. Open FloorTab: dormant eligible worker appears once, no IPC sent.
  let els = render();
  const ownerSelect = els.find((el) =>
    el.type?.name === 'Select' &&
    [...elements(el.props.children)].some(
      (opt) => opt.type === 'option' && opt.props.value === ''
    )
  );
  assert.ok(ownerSelect, 'Suggested Owner select must render');
  const options = [...elements(ownerSelect.props.children)].filter((opt) => opt.type === 'option');
  const dormantOptions = options.filter((opt) => opt.props.value === dormantWorker.id);
  assert.equal(dormantOptions.length, 1, 'dormant eligible worker must appear exactly once');
  assert.equal(dormantOptions[0].props.children, dormantWorker.name);
  assert.equal(
    options.filter((opt) => opt.props.value === liveWorker.id).length,
    1,
    'live worker must appear once (deduplicated against restorableAgents)'
  );
  assert.equal(options.some((opt) => opt.props.value === dormantGod.id), false, 'dormant god must be excluded');
  assert.equal(options.some((opt) => opt.props.value === dormantAssistant.id), false, 'dormant assistant must be excluded');
  assert.equal(hiveSendCalls.length, 0, 'opening FloorTab must not send any IPC');

  // 2. Select dormant worker: still no IPC sent.
  ownerSelect.props.onChange(dormantWorker.id);
  els = render();
  assert.equal(hiveSendCalls.length, 0, 'selecting a suggested owner must not send any IPC');

  // 3. Enter dispatch text and click dispatch: sends single Boss IPC with exact name and ID.
  const textarea = els.find((el) => el.type === 'textarea');
  assert.ok(textarea, 'dispatch textarea must render');
  textarea.props.onChange({ target: { value: 'Investigate dormant wake' } });
  els = render();
  const dispatchBtn = els.find(
    (el) => el.props.onClick && el.props.children === 'commandCenter.dispatch'
  );
  assert.ok(dispatchBtn, 'dispatch button must render');
  await dispatchBtn.props.onClick();

  assert.equal(hiveSendCalls.length, 1, 'dispatch must send exactly one Boss IPC request');
  assert.equal(hiveSendCalls[0].sender, 'human');
  assert.equal(hiveSendCalls[0].msg.to, 'god');
  assert.equal(hiveSendCalls[0].msg.act, 'request');
  assert.equal(hiveSendCalls[0].msg.subject, 'commandCenter.taskFromHuman');
  assert.match(hiveSendCalls[0].msg.body, /^Investigate dormant wake/);
  assert.match(hiveSendCalls[0].msg.body, new RegExp(dormantWorker.name));
  assert.match(hiveSendCalls[0].msg.body, new RegExp(dormantWorker.id));
});
