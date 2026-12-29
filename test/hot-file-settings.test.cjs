'use strict';

// The hot file check's Settings block (card camp-weekly-hot-file-check): what Save writes is what the next hourly
// beat uses, with no restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-settings-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userData } } };
test.after(() => rmTree(userData));

const { readConfig, writeConfig } = loadTs('src/main/config.ts');
const { HOT_FILE_DEFAULTS, hotFileDraft, hotFileFromDraft } = loadTs('src/shared/hotFileSettings.ts');

/** The real runHotFileReviewBeat over the real config, with the review itself replaced by a recorder. */
function beat(seen) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainNudges.ts'), 'utf8');
  const ast = ts.createSourceFile('n.ts', src, ts.ScriptTarget.Latest, true);
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'runHotFileReviewBeat');
  const js = ts.transpileModule(node.getText(ast).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const hive = { root: () => userData, enabled: () => true };
  return new Function('hive', 'mergeProjects', 'runHotFileReview', 'readConfig', 'join', 'asyncGit', 'renameSync',
    'let hotFileRunning = false;\n' + js + '\nreturn runHotFileReviewBeat;')(
    hive, () => ({ repos: {}, bases: {} }), async (deps) => { seen.push(deps.settings); }, readConfig, path.join, () => {}, fs.renameSync);
}

test('a saved change is what the next beat runs with', async () => {
  const seen = [];
  const run = beat(seen);
  await run();
  assert.deepEqual(seen[0], HOT_FILE_DEFAULTS);
  const draft = { ...hotFileDraft(readConfig().hotFileReview), enabled: false, day: 5, lookbackMonths: '6', perProject: '1', minFixCommits: '9', restWeeks: '2' };
  writeConfig({ hotFileReview: hotFileFromDraft(draft) });
  await run();
  assert.deepEqual(seen[1], { enabled: false, day: 5, lookbackMonths: 6, perProject: 1, minFixCommits: 9, restWeeks: 2 });
});

test('an empty or bad field saves its default, and the others keep what was typed', () => {
  const draft = { ...hotFileDraft(undefined), lookbackMonths: '', perProject: '0', minFixCommits: '2.5', restWeeks: '12' };
  assert.deepEqual(hotFileFromDraft(draft), { ...HOT_FILE_DEFAULTS, restWeeks: 12 });
});

test('the Settings block stages the draft for Save, and a saved value opens in its field', () => {
  const modal = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'src', 'components', 'SettingsModal.tsx'), 'utf8');
  assert.match(modal, /stage\(\{ hotFileReview: hotFileFromDraft\(next\) \}\)/);
  assert.match(modal, /hotFileDraft\(config\.hotFileReview\)/);
  assert.equal(hotFileDraft({ perProject: 2 }).perProject, '2');
});
