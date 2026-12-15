'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const backlog = loadTs('src/shared/backlog.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }
}).outputText;

// Execute the real IPC registrations without booting Electron or the workers.
const main = ts.createSourceFile('index.ts', indexSource(), ts.ScriptTarget.Latest, true);
const channels = new Set(['hive:projects', 'hive:addBacklogItem']);
const registrations = main.statements.filter((statement) => {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  const channel = call.arguments[0];
  return call.expression.getText(main) === 'ipcMain.handle' &&
    channel && ts.isStringLiteral(channel) && channels.has(channel.text);
});
assert.equal(registrations.length, channels.size);
const register = new Function('ipcMain', 'hive', 'getValidProjects', 'buildBacklogCard',
  transpile(registrations.map((node) => node.getText(main)).join('\n')));
const loadTab = new Function('exports', 'require', 'window', 'setInterval', 'clearInterval',
  transpile(read('src/renderer/src/components/BacklogTab.tsx')));

// Run the component and its handlers with persistent hook state and no DOM.
// Keep intervals inert so the refresh assertion cannot pass via the list poll.
function renderer() {
  let cursor = 0;
  let dirty = true;
  const slots = [];
  const effects = [];
  const makeNode = (type, props) => ({ type, props });
  const changed = (before, after) => !before || !after ||
    before.length !== after.length || before.some((value, i) => !Object.is(value, after[i]));
  return {
    jsx: { jsx: makeNode, jsxs: makeNode },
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
      useRef(value) {
        return slots[cursor++] ??= { current: value };
      },
      useCallback(callback, deps) {
        const i = cursor++;
        if (changed(slots[i]?.deps, deps)) slots[i] = { deps, callback };
        return slots[i].callback;
      },
      useEffect(effect, deps) {
        const i = cursor++;
        const previous = slots[i];
        if (!changed(previous?.deps, deps)) return;
        effects.push(() => {
          previous?.cleanup?.();
          slots[i] = { deps, cleanup: effect() };
        });
      }
    },
    async settle(Component) {
      let tree;
      let renders = 0;
      do {
        assert.ok(renders++ < 25, 'BacklogTab kept re-rendering');
        cursor = 0;
        dirty = false;
        tree = Component();
        effects.splice(0).forEach((effect) => effect());
        await new Promise((resolve) => setImmediate(resolve));
      } while (dirty);
      return tree;
    },
    cleanup() {
      for (const slot of slots) slot?.cleanup?.();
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

async function desktop(t, language = 'en') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-backlog-interaction-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const root = hive.root();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'registry.json'),
    JSON.stringify({ godId: 'boss-test', agents: {} }), { flag: 'wx' });
  hive.writeTasks([]);
  const add = t.mock.method(hive, 'addTask');
  const mail = t.mock.method(hive, 'deliver');
  const state = { projects: ['PokeCamp', 'WWR'], failProjects: false, projectReads: 0, taskReads: 0 };
  const handlers = new Map();
  register({ handle: (channel, fn) => handlers.set(channel, fn) }, hive, () => state.projects, backlog.buildBacklogCard);
  const sideEffects = [];
  const patches = [];
  const cth = {
    async hiveProjects() {
      state.projectReads++;
      if (state.failProjects) throw new Error('project transport failed');
      if (state.nextProjectRead) {
        const pending = state.nextProjectRead;
        state.nextProjectRead = null;
        return pending;
      }
      return handlers.get('hive:projects')({});
    },
    async hiveAddBacklogItem(input) { return handlers.get('hive:addBacklogItem')({}, input); },
    async hivePatchTask(id, patch) { patches.push({ id, patch }); hive.patchTask(id, patch, { actor: 'lime' }); return { ok: true }; },
    async hiveTasks() { state.taskReads++; return hive.tasks(); }
  };
  const window = { cth: new Proxy(cth, {
    get: (api, name) => api[name] ?? ((...args) => { sideEffects.push({ name, args }); })
  }) };
  const locale = JSON.parse(read(`src/renderer/src/i18n/locales/${language}.json`)).backlog;
  const PixelButton = 'PixelButton';
  const ProjectFilter = 'ProjectFilter';
  const CardHeader = 'CardHeader';
  const ui = renderer();
  t.after(() => ui.cleanup());
  const deps = {
    react: ui.hooks,
    'react/jsx-runtime': ui.jsx,
    'react-i18next': { useTranslation: () => ({
      t: (key, options) => (locale[key.split('.')[1]] ?? key).replace(
        /\{\{(\w+)\}\}/g, (token, name) => options?.[name] ?? token
      )
    }) },
    './PixelButton': { PixelButton },
    '@/store/store': { useStore: (selector) => selector({ agents: [], restorableAgents: [] }) },
    '@/markdown/MarkdownPreview': { MarkdownPreview: 'MarkdownPreview' },
    '@/markdown/mdLinks': { siblingRoots: () => [] },
    '@/i18n/useDirection': { useRtl: () => language === 'ar' },
    './TasksKanban': { openQuestion: () => null },
    './AskMeTab': {
      CardHeader, ProjectFilter, StuckList: 'StuckList',
      parse: ({ tasks }) => tasks, dependentsTree: backlog.dependentsTree,
      useCardFiles: () => ({ rootsFor: () => [], openFile() {} }),
      useProjectFilter(_key, cards) {
        const [project, setProject] = ui.hooks.useState('PokeCamp');
        return { project, setProject, shown: project ? cards.filter((card) => card.project === project) : cards };
      }
    },
    '@shared/backlog': backlog
  };
  let poll;
  const exports = {};
  loadTab(exports, (name) => {
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, window, (fn) => { poll = fn; return 1; }, () => {});
  let tree;
  const settle = async () => { tree = await ui.settle(exports.BacklogTab); };
  await settle();
  const find = (type) => [...walk(tree)].find((node) => node.type === type);
  const shows = (key, options = {}) => typeof locale[key] === 'string' && [...walk(tree)].includes(
    locale[key].replace(/\{\{(\w+)\}\}/g, (token, name) => options[name] ?? token)
  );
  const click = async (key) => {
    const button = [...walk(tree)].find((node) =>
      [PixelButton, 'button'].includes(node.type) && node.props.children === locale[key]);
    assert.ok(button && !button.props.disabled, `expected an enabled ${key} button`);
    button.props.onClick();
    await settle();
  };
  const edit = async (type, value) => {
    const field = find(type);
    assert.ok(field && !field.props.disabled, `expected an enabled ${type}`);
    field.props.onChange({ target: { value } });
    await settle();
  };
  const pollNow = async () => { poll(); await new Promise((r) => setImmediate(r)); await settle(); };
  return { hive, patches, pollNow, add, mail, sideEffects, state, find, shows, click, edit, settle };
}

test('desktop opens and closes the form, validates inline, and discards a cancelled draft', async (t) => {
  const app = await desktop(t, 'zh-CN');
  assert.equal(app.find('input'), undefined);
  await app.click('addButton');
  assert.equal(app.find('select').props.value, 'PokeCamp');
  await app.click('save');
  assert.ok(app.shows('titleRequired'));
  assert.equal(app.add.mock.callCount(), 0);
  await app.edit('input', 'Discard this draft');
  assert.equal(app.shows('titleRequired'), false);
  await app.edit('textarea', 'Discard this too');
  await app.click('cancel');
  assert.equal(app.find('input'), undefined);
  await app.click('addButton');
  assert.equal(app.find('input').props.value, '');
  assert.equal(app.find('textarea').props.value, '');
});

test('desktop keeps a manually chosen form project when the list filter changes', async (t) => {
  const app = await desktop(t);
  await app.click('addButton');
  await app.edit('select', 'WWR');
  app.find('ProjectFilter').props.filter.setProject(null);
  await app.settle();
  app.find('ProjectFilter').props.filter.setProject('PokeCamp');
  await app.settle();
  assert.equal(app.find('select').props.value, 'WWR');
});

test('desktop fetches fresh projects on every open and retries a failed load in the form', async (t) => {
  const app = await desktop(t, 'ar');
  app.state.projects = ['WWR'];
  await app.click('addButton');
  assert.equal(app.find('select').props.value, 'WWR');
  await app.click('cancel');

  app.state.failProjects = true;
  await app.click('addButton');
  assert.ok(app.shows('loadProjectsError'));
  assert.ok(app.find('select').props.disabled);
  await app.edit('input', 'Keep this draft');
  app.state.failProjects = false;
  app.state.projects = [];
  await app.click('retryProjects');
  assert.ok(app.shows('noProjects'));
  assert.ok(app.find('select').props.disabled);
  app.state.projects = ['Studio'];
  await app.click('retryProjects');
  assert.equal(app.find('select').props.value, 'Studio');
  assert.equal(app.find('select').props.disabled, false);
  assert.equal(app.find('input').props.value, 'Keep this draft');
  assert.equal(app.shows('loadProjectsError'), false);
});

test('desktop ignores a project response from a form that has already closed', async (t) => {
  const app = await desktop(t);
  let finishOldRead;
  app.state.nextProjectRead = new Promise((resolve) => { finishOldRead = resolve; });
  await app.click('addButton');
  assert.ok(app.shows('loadingProjects'));
  await app.click('cancel');

  app.state.projects = ['Studio'];
  await app.click('addButton');
  finishOldRead(['PokeCamp']);
  await app.settle();
  assert.equal(app.find('select').props.value, 'Studio');
});

test('desktop handles an IPC project rejection with local copy and refreshes the dropdown', async (t) => {
  const app = await desktop(t, 'zh-CN');
  await app.click('addButton');
  await app.edit('input', 'Keep title');
  await app.edit('textarea', 'Keep details');
  app.state.projects = ['WWR', 'Studio'];
  const reads = app.state.projectReads;
  await app.click('save');
  assert.ok(app.shows('projectRequired'));
  assert.equal(app.state.projectReads, reads + 1);
  assert.equal(app.find('select').props.value, '', 'reselect explicitly after the project is removed');
  assert.ok(![...walk(app.find('select'))].some((node) => node.type === 'option' && node.props.value === 'PokeCamp'));
  assert.equal(app.find('input').props.value, 'Keep title');
  assert.equal(app.find('textarea').props.value, 'Keep details');
  assert.equal(app.add.mock.callCount(), 0);
  await app.edit('select', 'Studio');
  await app.click('save');
  assert.equal(app.hive.tasks().tasks[0]?.project, 'Studio');
});

test('desktop localizes both length limits and leaves the unsaved draft open', async (t) => {
  const app = await desktop(t, 'zh-CN');
  await app.click('addButton');
  // Bypass DOM maxLength to exercise the rejection path of the save action.
  const titleLimit = backlog.MAX_BACKLOG_TITLE;
  const detailsLimit = backlog.MAX_BACKLOG_DETAILS;
  await app.edit('input', 'x'.repeat(titleLimit + 1));
  await app.click('save');
  assert.ok(app.shows('titleTooLong', { max: titleLimit }));
  await app.edit('input', 'Valid title');
  await app.edit('textarea', 'x'.repeat(detailsLimit + 1));
  await app.click('save');
  assert.ok(app.shows('detailsTooLong', { max: detailsLimit }));
  assert.equal(app.find('input').props.value, 'Valid title');
  assert.equal(app.add.mock.callCount(), 0);
});

test('desktop save uses the real handler, localizes addTask failure, and refreshes immediately on retry', async (t) => {
  const app = await desktop(t, 'ar');
  app.add.mock.mockImplementationOnce(() => false);
  await app.click('addButton');
  await app.edit('input', '  Later refactor  ');
  await app.edit('textarea', '  Keep this for later  ');
  const reads = app.state.taskReads;
  await app.click('save');
  assert.equal(app.add.mock.callCount(), 1);
  assert.deepEqual(app.hive.tasks().tasks, []);
  assert.ok(app.shows('addError'));
  assert.equal(app.find('input').props.value, '  Later refactor  ');
  assert.equal(app.state.taskReads, reads);

  await app.click('save');
  const [saved] = app.hive.tasks().tasks;
  assert.equal(app.add.mock.callCount(), 2);
  assert.equal(saved.title, 'Later refactor');
  assert.equal(saved.description, 'Keep this for later');
  assert.equal(saved.project, 'PokeCamp');
  assert.equal(saved.assignee, 'boss-test');
  assert.equal(saved.status, 'todo');
  assert.ok(saved.backloggedAt);
  assert.ok(backlog.isBacklogged(saved));
  assert.deepEqual(saved.dependsOn, []);
  assert.equal(saved.humanQA, undefined);
  assert.equal(app.find('input'), undefined);
  assert.equal(app.state.taskReads, reads + 1);
  assert.equal(app.find('CardHeader').props.task.id, saved.id);
  assert.equal(app.mail.mock.callCount(), 0);
  assert.deepEqual(app.sideEffects, []);
});

test('desktop edits a shelved card in place without unshelving it', async (t) => {
  const app = await desktop(t);
  const card = backlog.buildBacklogCard({ title: 'Old', details: 'old text', project: 'PokeCamp' }, { validProjects: ['PokeCamp'], now: '2026-01-01T00:00:00.000Z' }).card;
  app.hive.addTask(card);
  await app.pollNow();
  const before = app.hive.tasks().tasks.find((x) => x.title === 'Old');
  await app.click('edit');
  assert.equal(app.find('input').props.value, 'Old');
  assert.equal(app.find('textarea').props.value, 'old text');
  await app.edit('input', '   ');
  await app.click('save');
  assert.ok(app.shows('titleRequired'));
  assert.equal(app.patches.length, 0);
  await app.edit('input', '  New title ');
  await app.edit('textarea', ' new text ');
  await app.click('save');
  assert.deepEqual(app.patches, [{ id: before.id, patch: { title: 'New title', description: 'new text' } }]);
  const after = app.hive.tasks().tasks.find((x) => x.id === before.id);
  assert.equal(after.title, 'New title');
  assert.equal(after.backloggedAt, before.backloggedAt);
  assert.equal(after.status, before.status);
  assert.equal(app.find('input'), undefined);
  assert.equal(app.mail.mock.callCount(), 0);
});

test('desktop cancelled edit changes nothing and the backlog helper validates edits', async (t) => {
  const app = await desktop(t);
  app.hive.addTask(backlog.buildBacklogCard({ title: 'Keep', project: 'PokeCamp' }, { validProjects: ['PokeCamp'], now: '2026-01-01T00:00:00.000Z' }).card);
  await app.pollNow();
  await app.click('edit');
  await app.edit('input', 'Changed');
  await app.click('cancel');
  assert.equal(app.patches.length, 0);
  assert.equal(app.find('input'), undefined);
  assert.equal(backlog.buildBacklogEditPatch({ title: 'x'.repeat(201) }).code, 'titleTooLong');
  assert.equal(backlog.buildBacklogEditPatch({ title: 'a', details: 'y'.repeat(8001) }).code, 'detailsTooLong');
});
