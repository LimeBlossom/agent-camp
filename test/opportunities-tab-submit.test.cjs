'use strict';

// The Opportunities page's own boxes: the submitted note can be left empty, the skip reason cannot.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { makeStore, renderer, transpile, read } = require('../test-support/open-ask-answer-harness.cjs');

const loadTab = new Function('exports', 'require', 'window', 'setInterval', 'clearInterval',
  transpile(read('src/renderer/src/components/OpportunitiesTab.tsx')));

function* walk(node) {
  if (Array.isArray(node)) { for (const child of node) yield* walk(child); return; }
  if (!node || typeof node !== 'object') return;
  yield node;
  yield* walk(node.props?.children);
}
const find = (tree, match) => {
  const node = [...walk(tree)].find(match);
  assert.ok(node, 'node not found');
  return node;
};

const view = (extra = {}) => ({ id: 'o1', title: 'Show', day: '2099-02-01', closes: '2099-02-01', daysLeft: 9, phase: 'open', risk: 'onTrack', steps: [], ...extra });

/** Opens one entry's details; each nested component renders with hooks of its own. */
async function details(entry) {
  const saved = [];
  const store = makeStore();
  let current;
  const hook = (name) => (...args) => current.hooks[name](...args);
  const deps = {
    react: { useCallback: hook('useCallback'), useEffect: hook('useEffect'), useState: hook('useState') },
    'react/jsx-runtime': renderer().jsx,
    'react-i18next': { useTranslation: () => ({ t: (key) => key, i18n: { language: 'en' } }) },
    '@/store/store': { useStore: (selector) => selector(store.getState()) },
    '@/i18n/useDirection': { useRtl: () => false },
    '@shared/imeGuard': loadTs('src/shared/imeGuard.ts'),
    '@shared/opportunities': loadTs('src/shared/opportunities.ts'),
    './AnswerBox': { AnswerBox: 'AnswerBox' },
    './PixelButton': { PixelButton: 'PixelButton' }
  };
  const cth = {
    hiveOpportunities: async () => ({ ok: true, views: [entry] }),
    hiveSaveOpportunity: async (change) => { saved.push(change); return { ok: true }; }
  };
  const exports = {};
  loadTab(exports, (name) => {
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, { cth }, () => 0, () => {});
  const mount = (type, props) => {
    const ui = renderer();
    return () => ui.settle(() => { current = ui; return type(props); });
  };
  const tab = await mount(exports.OpportunitiesTab, {})();
  const row = find(tab, (n) => n.type?.name === 'OpportunityRow');
  const opened = await mount(row.type, { ...row.props, open: true })();
  const inner = find(opened, (n) => n.type?.name === 'Details');
  return { saved, render: mount(inner.type, inner.props) };
}
const press = (tree, label) => find(tree, (n) => n.props?.onClick && n.props.children === label).props.onClick();
const boxOf = (tree) => find(tree, (n) => n.type === 'AnswerBox').props;

test('Mark submitted sends with an empty box', async () => {
  const { saved, render } = await details(view());
  press(await render(), 'opportunities.markSubmitted');
  const box = boxOf(await render());
  assert.equal(box.allowEmpty, true);
  box.onSend();
  await render();
  assert.deepEqual(saved, [{ id: 'o1', submitted: '' }]);
});

test('Skip sends nothing without a reason', async () => {
  const { saved, render } = await details(view());
  press(await render(), 'opportunities.skip');
  const box = boxOf(await render());
  assert.ok(!box.allowEmpty);
  box.onSend();
  await render();
  assert.deepEqual(saved, []);
});

test('a submitted entry shows its proof, and no empty line when it has none', async () => {
  const lines = async (outcome) => {
    const { render } = await details(view({ phase: 'submitted', outcome: { kind: 'submitted', at: '', by: 'human', ...outcome } }));
    return [...walk(await render())].filter((n) => n.props?.dir === 'auto').map((n) => n.props.children);
  };
  assert.deepEqual(await lines({ proof: 'Confirmation 4411' }), ['Confirmation 4411']);
  assert.deepEqual(await lines({}), []);
});
