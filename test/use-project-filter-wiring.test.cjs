'use strict';

/**
 * useProjectFilter (the chip filter shared by ASK ME and the Backlog) run for real against
 * stubbed hooks, a fake localStorage and window.cth.hiveProjects: the wiring between the saved
 * project, the real project list and the shown cards, not just the pure helpers.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { renderer, transpile, read } = require('../test-support/open-ask-answer-harness.cjs');

const loadTab = new Function('exports', 'require', 'window', transpile(read('src/renderer/src/components/AskMeTab.tsx')));
const tasksFilter = loadTs('src/shared/tasksFilter.ts');

const KEY = 'test.projectFilter';
const CARDS = [
  { id: 'a', title: 'Fix: lobby', project: 'WWR' },
  { id: 'b', title: 'Fix: timer', project: 'PokeCamp' },
  { id: 'c', title: 'Other thing', project: 'PokeCamp' }
];

function mount({ saved, projects = ['PokeCamp', 'WWR'], hiveProjects } = {}) {
  const storage = new Map(saved ? [[KEY, saved]] : []);
  const window = {
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => { storage.set(k, v); },
      removeItem: (k) => { storage.delete(k); }
    },
    cth: { hiveProjects: hiveProjects ?? (async () => projects) }
  };
  const ui = renderer();
  const exports = {};
  loadTab(exports, (name) => {
    const deps = {
      react: ui.hooks,
      'react/jsx-runtime': ui.jsx,
      'react-i18next': { useTranslation: () => ({ t: (key) => key }) },
      './PixelBadge': { PixelBadge: 'PixelBadge' },
      '@/store/store': { useStore: () => undefined },
      '@/markdown/MarkdownPreview': { MarkdownPreview: 'MarkdownPreview' },
      './TasksKanban': { openQuestion: () => null, waitsOnHuman: () => false },
      '@shared/askPriority': loadTs('src/shared/askPriority.ts'),
      '@shared/tasksFilter': tasksFilter,
      '@shared/difficulty': { shownDifficulty: () => null },
      '@shared/mergeAsk': { hasMergeAction: () => false },
      '@shared/backlog': { backlogMailBody() {}, backlogPatch() {}, dependentsTree() {} },
      '@shared/cardNickname': { cardNickname: () => '' },
      '@/markdown/mdLinks': { siblingRoots: () => [] },
      '@/i18n/useDirection': { useRtl: () => false },
      './cardFiles': { useCardFiles: () => ({}) },
      './AskCode': { AskCode: 'AskCode' },
      './OpenAskAnswer': { OpenAskAnswer: 'OpenAskAnswer' },
      './UnsentReplies': { UnsentReplies: 'UnsentReplies' },
      './CardRelations': { CardRelations: 'CardRelations' }
    };
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, window);
  const settle = () => ui.settle(() => exports.useProjectFilter(KEY, CARDS));
  return { settle, storage };
}

test('chips are the real projects with their card counts, and every card shows with no project picked', async () => {
  const { settle } = mount();
  const f = await settle();
  assert.equal(f.project, null);
  assert.equal(f.shown.length, 3);
  assert.deepEqual(f.projects, [{ project: 'PokeCamp', count: 2 }, { project: 'WWR', count: 1 }]);
});

test('picking a project narrows the cards and persists under the storage key; clearing removes it', async () => {
  const { settle, storage } = mount();
  let f = await settle();
  f.setProject('PokeCamp');
  f = await settle();
  assert.deepEqual(f.shown.map((c) => c.id), ['b', 'c']);
  assert.equal(storage.get(KEY), 'PokeCamp');
  f.setProject(null);
  f = await settle();
  assert.equal(f.shown.length, 3);
  assert.equal(storage.has(KEY), false);
});

test('a saved real project is restored from storage and kept once the list loads', async () => {
  const { settle, storage } = mount({ saved: 'WWR' });
  const f = await settle();
  assert.equal(f.project, 'WWR');
  assert.deepEqual(f.shown.map((c) => c.id), ['a']);
  assert.equal(storage.get(KEY), 'WWR');
});

test('a saved project the real list no longer offers is dropped from state and storage', async () => {
  const { settle, storage } = mount({ saved: 'Fix' });
  const f = await settle();
  assert.equal(f.project, null);
  assert.equal(f.shown.length, 3);
  assert.equal(storage.has(KEY), false);
});

test('a failed project load keeps the saved project (no chips, nothing dropped)', async () => {
  const { settle, storage } = mount({ saved: 'WWR', hiveProjects: async () => { throw new Error('offline'); } });
  const f = await settle();
  assert.equal(f.project, 'WWR');
  assert.equal(storage.get(KEY), 'WWR');
  assert.deepEqual(f.projects, []);
});
