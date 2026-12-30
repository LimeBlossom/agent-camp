'use strict';

// Card 4500: hive.ts and index.ts split into the modules Lime approved (A, 12-12 01:14 CST). Red until the split
// lands: the planned modules must exist, hive.ts keeps every runtime export it had, the new modules reach hive.ts
// and index.ts only through `import type` (no load-order cycle), the hive.ts header carries no em dash, and every
// HiveManager method body that moved out of the class is byte-identical (indentation aside) to the merge base.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.resolve(__dirname, '..');
const MAIN_DIR = path.join(ROOT, 'src', 'main');
const BASE_REF = 'lime/local';
const HEADER_LINES = 20;
const EM_DASH = String.fromCharCode(0x2014);

const HIVE_MODULES = [
  'hiveTypes', 'hiveSetup', 'hivePrompts', 'hiveRouting', 'hivePool', 'hiveRework', 'hiveMerge', 'hiveModelRuns',
  'hiveDoneGates', 'hiveReview', 'hiveAutoMerge', 'hiveTaskMessages', 'hiveContext', 'hiveIo', 'hiveDocs'
];
const MAIN_MODULES = [
  'mainPty', 'mainBeats', 'mainSlack', 'mainWindow', 'mainSpawn', 'mainIpc', 'mainStall', 'mainPool', 'mainEngine',
  'mainLimits', 'mainSpawnRequests', 'mainBrokers', 'mainServices', 'mainNudges'
];
const PLANNED = [...HIVE_MODULES, ...MAIN_MODULES].map((m) => m + '.ts');

// Runtime exports of hive.ts before the split (lime/local 64d1c01d5). Importers keep `from './hive'`.
const HIVE_EXPORTS = ["BOSS_DIGEST_FILE","FOCUS_BACKFILL_DELAY_MS","HIVE_COMMIT_MAX_DELAY_MS","HIVE_COMMIT_PATHSPECS","HIVE_COMMIT_QUIET_MS","HOOK_SHIM_SOURCES","HiveManager","RESULTS_MIGRATION_FILE","REVIEW_ESCALATE_AT","REVIEW_SEND_BACK_BOSS_AT","STALE_WRAPUP_MAX_AGE_MS","combinedCommitMessage","livePathspecs","protocolBossMarkdown","readTailLines","redactSecrets","reviewEscalation","suiteDeclineDetail","takeHandoff"];

function git(...args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

function parse(name, text) {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
}

function normalizeBody(text) {
  return text.split('\n').map((l) => l.trim()).join('\n');
}

function nameOf(node) {
  return node.name && (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name)) ? node.name.text : null;
}

/** name -> normalized bodies of every method/accessor of class `className`. */
function classMethods(sf, className) {
  const out = new Map();
  const visit = (node) => {
    if (ts.isClassDeclaration(node) && node.name && node.name.text === className) {
      for (const m of node.members) {
        if (!(ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m)) || !m.body) continue;
        const name = nameOf(m);
        if (!name) continue;
        if (!out.has(name)) out.set(name, []);
        out.get(name).push(normalizeBody(m.body.getText(sf)));
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** name -> normalized bodies of every function declaration (any depth) in the file. */
function functionBodies(sf, into) {
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const name = node.name.text;
      if (!into.has(name)) into.set(name, []);
      into.get(name).push(normalizeBody(node.body.getText(sf)));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return into;
}

function mainSources() {
  return fs.readdirSync(MAIN_DIR)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ file: f, sf: parse(f, fs.readFileSync(path.join(MAIN_DIR, f), 'utf8')) }));
}

function baseSource(rel, t) {
  const base = git('merge-base', 'HEAD', BASE_REF);
  if (!base) { t.skip(`no merge base with ${BASE_REF}`); return null; }
  const text = git('show', `${base.trim()}:${rel}`);
  if (text === null) { t.skip(`${rel} not on the merge base`); return null; }
  return text;
}

// A class method left behind as a one-line `fn.call(this, ...)` delegate to its moved body.
const DELEGATE = /^\{\s*(return\s+)?(await\s+)?[\w$.]+\.(call|apply)\(this\b[^;]*;?\s*\}$/;

test('the approved split modules exist', () => {
  const missing = PLANNED.filter((f) => !fs.existsSync(path.join(MAIN_DIR, f)));
  assert.deepEqual(missing, [], 'card 4500 split table: agents/grookey-muh33iy6/research/4500-split-proposal.md');
});

test('hive.ts keeps every runtime export it had before the split', () => {
  const mod = loadTs('src/main/hive.ts');
  const lost = HIVE_EXPORTS.filter((name) => !Object.hasOwn(mod, name));
  assert.deepEqual(lost, [], 're-export moved names from hive.ts so importers stay unchanged');
});

test('split modules import hive.ts and index.ts only as types', () => {
  const bad = [];
  for (const file of PLANNED.filter((f) => fs.existsSync(path.join(MAIN_DIR, f)))) {
    const sf = parse(file, fs.readFileSync(path.join(MAIN_DIR, file), 'utf8'));
    for (const st of sf.statements) {
      const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier
        && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (spec !== './hive' && spec !== './index') continue;
      const typeOnly = ts.isImportDeclaration(st) ? !!(st.importClause && st.importClause.isTypeOnly) : st.isTypeOnly;
      if (!typeOnly) bad.push(`${file}: ${st.getText(sf).split('\n')[0]}`);
    }
  }
  assert.deepEqual(bad, [], 'a value import of ./hive or ./index from a split module is a load-order cycle');
});

test('hive.ts header has no em dash', () => {
  const head = fs.readFileSync(path.join(MAIN_DIR, 'hive.ts'), 'utf8').split('\n').slice(0, HEADER_LINES).join('\n');
  assert.equal(head.includes(EM_DASH), false, 'card 4500 step 3: drop the em dash from the hive.ts header');
});

test('HiveManager method bodies moved out of the class are unchanged from the merge base', (t) => {
  const baseText = baseSource('src/main/hive.ts', t);
  if (baseText === null) return;
  const before = classMethods(parse('hive.base.ts', baseText), 'HiveManager');
  const sources = mainSources();
  const hive = sources.find((s) => s.file === 'hive.ts');
  const now = classMethods(hive.sf, 'HiveManager');
  const functions = new Map();
  for (const s of sources) functionBodies(s.sf, functions);
  const changed = [];
  for (const [name, bodies] of before) {
    const kept = now.get(name) || [];
    // Edited in place (another card's change) or untouched: not part of the move.
    if (kept.length && kept.every((b) => !DELEGATE.test(b))) continue;
    const moved = functions.get(name) || [];
    // Already moved on the base: the class method there only wrapped the moved function, so dropping the wrapper moves nothing.
    if (bodies.every((b) => b.includes(`.${name}.call(this`))) continue;
    // Deleted outright (no body left and nothing calls it, card 2237): a removal, not a changed move.
    if (!kept.length && !moved.length && !sources.some((s) => s.sf.text.includes(`.${name}(`))) continue;
    for (const body of bodies) {
      if (kept.includes(body) || moved.includes(body)) continue;
      changed.push(name);
    }
  }
  assert.deepEqual(changed, [], 'move method bodies unchanged: export function name(this: HiveManager, ...) with the same body');
});

/** name -> true when an exported function declaration of that name takes `this: HiveManager` first. */
function hiveThisFunctions(sources) {
  const out = new Set();
  for (const { sf } of sources) {
    for (const st of sf.statements) {
      if (!ts.isFunctionDeclaration(st) || !st.name || !st.body) continue;
      if (!(st.modifiers || []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const first = st.parameters[0];
      if (first && ts.isIdentifier(first.name) && first.name.text === 'this' && first.type && first.type.getText(sf) === 'HiveManager') out.add(st.name.text);
    }
  }
  return out;
}

test('HiveManager methods added since the merge base as delegates call an exported this: HiveManager function of the same name', (t) => {
  const baseText = baseSource('src/main/hive.ts', t);
  if (baseText === null) return;
  const before = classMethods(parse('hive.base.ts', baseText), 'HiveManager');
  const sources = mainSources();
  const hive = sources.find((s) => s.file === 'hive.ts');
  const now = classMethods(hive.sf, 'HiveManager');
  const targets = hiveThisFunctions(sources);
  const added = [...now].filter(([name, bodies]) => !before.has(name) && bodies.some((b) => DELEGATE.test(b)));
  const bad = [];
  for (const [name, bodies] of added) {
    for (const body of bodies.filter((b) => DELEGATE.test(b))) {
      const m = body.match(/([\w$]+)\.(call|apply)\(this\b/);
      if (!m || m[1] !== name || !targets.has(name)) bad.push(`${name}: ${body.replace(/\n/g, ' ')}`);
    }
  }
  assert.deepEqual(bad, [], 'a new delegate method calls export function sameName(this: HiveManager, ...) in a split module');
});

test('refuseDoneOnPrecheck (card 797) is a HiveManager delegate to hiveDoneGates.refuseDoneOnPrecheck', () => {
  const sources = mainSources();
  const hive = sources.find((s) => s.file === 'hive.ts');
  const bodies = classMethods(hive.sf, 'HiveManager').get('refuseDoneOnPrecheck') || [];
  assert.equal(bodies.length, 1, 'HiveManager.refuseDoneOnPrecheck is declared once');
  assert.match(bodies[0], DELEGATE, 'the class method is a one-line delegate');
  assert.match(bodies[0], /hiveDoneGates\.refuseDoneOnPrecheck\.call\(this\b/, 'it delegates to hiveDoneGates');
  const gates = sources.find((s) => s.file === 'hiveDoneGates.ts');
  assert.ok(hiveThisFunctions([gates]).has('refuseDoneOnPrecheck'), 'hiveDoneGates.ts exports refuseDoneOnPrecheck(this: HiveManager, ...)');
});

test('index.ts top-level functions on the merge base are still declared in src/main', (t) => {
  const baseText = baseSource('src/main/index.ts', t);
  if (baseText === null) return;
  const sf = parse('index.base.ts', baseText);
  const names = sf.statements.filter((s) => ts.isFunctionDeclaration(s) && s.name).map((s) => s.name.text);
  const functions = new Map();
  for (const s of mainSources()) functionBodies(s.sf, functions);
  const lost = [...new Set(names)].filter((n) => !functions.has(n));
  assert.deepEqual(lost, [], 'a function moved out of index.ts keeps its name');
});
