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
const loadComponent = new Function('exports', 'require', 'window',
  transpile(read('src/renderer/src/components/OpenAskAnswer.tsx')));


// The same slice as store.ts (answerDrafts / setAnswerDraft).
function makeStore() {
  return create((set) => ({
    answerDrafts: {},
    setAnswerDraft: (taskId, text) => set((s) => ({ answerDrafts: { ...s.answerDrafts, [taskId]: text } }))
  }));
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
      './TasksKanban': { openQuestion: (t) => t.humanQA.at(-1) },
      '@shared/answerAsk': loadTs('src/shared/answerAsk.ts'),
      '@shared/mergeAsk': loadTs('src/shared/mergeAsk.ts')
    };
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, window);
  const settle = async (props) => ui.settle(() => exports.OpenAskAnswer(props));
  const boxOf = (tree) => [...walk(tree)].find((node) => node.type === 'AnswerBox');
  const mergeOf = (tree) => [...walk(tree)].find((node) => node.type === 'PixelButton');
  return { settle, boxOf, mergeOf };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

module.exports = { makeStore, mount, flush, renderer, transpile, read };
