'use strict';

// OpenAskAnswer rendered with stubbed hooks and no DOM, against a zustand store with the answerDrafts slice.
// Shared by the ASK ME live-draft and Merge tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { create } = require('zustand');
const loadTs = require('./load-ts.cjs');

const read = (file) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX }
}).outputText;
const component = (name) => new Function('exports', 'require', 'window',
  transpile(read(`src/renderer/src/components/${name}.tsx`)));
const loadComponent = component('OpenAskAnswer');
const loadUnsent = component('UnsentReplies');

const { answerDraftSlice } = loadTs('src/renderer/src/store/answerDrafts.ts');
const { answerAskFromUi } = loadTs('src/main/answerAskIpc.ts');
const { askReplyFailureRow } = loadTs('src/shared/askDrafts.ts');

/** A localStorage that outlives the stores made on it, as the real one outlives a Camp restart. */
function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)); }, dump: () => [...map.values()].join('\n') };
}

// The slice store.ts spreads in. Two stores on one storage are two runs of Camp. `share` gets each change made here.
function makeStore(storage = memoryStorage(), share = () => {}) {
  return create((set) => answerDraftSlice(set, storage, share));
}

/** A ledger with the hive calls answerAskFromUi makes, recording each one. */
function fakeHive(cards, over = {}) {
  const tasks = structuredClone(cards);
  const hive = {
    rows: [], routed: [], patches: [],
    card: (id) => tasks.find((c) => c.id === id),
    enabled: () => true,
    tasks: () => ({ tasks }),
    patchTask: (id, patch) => { hive.patches.push({ id, patch }); Object.assign(hive.card(id), patch); return true; },
    routeHumanAnswer: (id, q, a) => { hive.routed.push({ id, q, a }); return { assignee: null, boss: false }; },
    appendLog: (row) => { hive.rows.push(row); },
    ...over
  };
  return hive;
}

/** window.cth over the real main-side handlers; `before` holds or fails the call on its way to main. */
function cthOver(hive, before = async () => {}) {
  return {
    hiveAnswerAsk: async (id, q, text, askedAt) => { await before(); return answerAskFromUi(hive, id, q, text, askedAt); },
    hiveAskReplyFailed: async (report) => {
      const row = askReplyFailureRow(report);
      if (row) hive.appendLog(row);
      return { ok: !!row };
    }
  };
}

// Hooks with persistent state across renders, no DOM. Re-renders until no state changed.
function renderer() {
  let cursor = 0;
  let dirty = true;
  const slots = [];
  const effects = [];
  const changed = (before, after) =>
    !before || !after || before.length !== after.length || before.some((value, i) => !Object.is(value, after[i]));
  return {
    jsx: { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    hooks: {
      useState(initial) {
        const i = cursor++;
        const slot = slots[i] ??= { value: typeof initial === 'function' ? initial() : initial };
        return [slot.value, (update) => {
          const value = typeof update === 'function' ? update(slot.value) : update;
          dirty ||= !Object.is(slot.value, value);
          slot.value = value;
        }];
      },
      useRef(value) { return slots[cursor++] ??= { current: value }; },
      useCallback(callback, deps) {
        const i = cursor++;
        if (changed(slots[i]?.deps, deps)) slots[i] = { deps, callback };
        return slots[i].callback;
      },
      useEffect(effect, deps) {
        const i = cursor++;
        const previous = slots[i];
        if (!changed(previous?.deps, deps)) return;
        effects.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
      }
    },
    async settle(Component) {
      let tree;
      let renders = 0;
      do {
        assert.ok(renders++ < 25, 'OpenAskAnswer kept re-rendering');
        cursor = 0;
        dirty = false;
        tree = Component();
        effects.splice(0).forEach((effect) => effect());
        await new Promise((resolve) => setImmediate(resolve));
      } while (dirty);
      return tree;
    }
  };
}

function* walk(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child);
  } else if (node != null && node !== false) {
    yield node;
    if (node.props) yield* walk(node.props.children);
  }
}

// Mounts OpenAskAnswer for `task` on the given store and window.cth.
function mount(store, cth) {
  const useStore = Object.assign((selector) => selector(store.getState()), { getState: store.getState });
  const window = { cth };
  const ui = renderer();
  const exports = {};
  loadComponent(exports, (name) => {
    const deps = {
      react: ui.hooks,
      'react/jsx-runtime': ui.jsx,
      'react-i18next': { useTranslation: () => ({ t: (key) => key }) },
      '@/store/store': { useStore },
      './AnswerBox': { AnswerBox: 'AnswerBox' },
      './PixelButton': { PixelButton: 'PixelButton' },
      '@shared/askDrafts': loadTs('src/shared/askDrafts.ts'),
      '@shared/mergeAsk': loadTs('src/shared/mergeAsk.ts')
    };
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, window);
  const settle = async (props) => ui.settle(() => exports.OpenAskAnswer(props));
  const boxOf = (tree) => [...walk(tree)].find((node) => node.type === 'AnswerBox');
  const mergeOf = (tree) => [...walk(tree)].find((node) => node.type === 'PixelButton');
  const alertOf = (tree) => [...walk(tree)].find((node) => node.props?.role === 'alert')?.props.children;
  const older = async (props) => ui.settle(() => exports.OlderAskAnswer(props));
  return { settle, boxOf, mergeOf, alertOf, older };
}

// Mounts the ASK ME list of saved replies whose question is no longer open there.
function mountUnsent(store, { confirm = () => true } = {}) {
  const useStore = Object.assign((selector) => selector(store.getState()), { getState: store.getState });
  const ui = renderer();
  const exports = {};
  loadUnsent(exports, (name) => {
    const deps = {
      'react/jsx-runtime': ui.jsx,
      'react-i18next': { useTranslation: () => ({ t: (key) => key }) },
      '@/store/store': { useStore },
      '@/i18n/useDirection': { useRtl: () => false },
      '@shared/askDrafts': loadTs('src/shared/askDrafts.ts'),
      './PixelButton': { PixelButton: 'PixelButton' },
      './TasksKanban': { waitsOnHuman: (t) => t.status !== 'done' && (t.humanQA ?? []).some((e) => !e.a && !e.dismissedAt) }
    };
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, { confirm });
  const render = (tasks) => {
    const nodes = [...walk(exports.UnsentReplies({ tasks }))];
    return {
      text: nodes.filter((n) => typeof n === 'string').join('\n'),
      button: (label) => nodes.find((n) => n.type === 'PixelButton' && n.props.children === label)
    };
  };
  return { render };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

module.exports = { makeStore, memoryStorage, fakeHive, cthOver, mount, mountUnsent, flush, renderer, transpile, read };
