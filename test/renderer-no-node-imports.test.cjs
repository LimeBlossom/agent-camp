'use strict';

// The window runs sandboxed, so a node builtin anywhere in its import graph breaks `electron-vite build`
// (card camp-build-node-import-in-renderer: poolRoles -> reviewReport -> closeFields -> node:path).
// Follow every runtime import from src/renderer and fail on a builtin, naming the whole chain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
// The renderer aliases in electron.vite.config.ts.
const ALIASES = { '@/': 'src/renderer/src/', '@brand/': 'docs/', '@shared/': 'src/shared/' };
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SUFFIXES = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js'];

function sourcesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourcesUnder(full);
    return SOURCE.test(e.name) && !e.name.endsWith('.d.ts') ? [full] : [];
  });
}

/** The specifiers a file still imports once TypeScript has erased the types. */
function runtimeImports(file) {
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve, allowJs: true },
  }).outputText;
  return ts.preProcessFile(js, true, true).importedFiles.map((i) => i.fileName);
}

const isBuiltin = (spec) => spec.startsWith('node:') || builtinModules.includes(spec);

/** The file a local specifier names, or null for a package. A local specifier that names nothing throws. */
function resolveLocal(spec, from) {
  const bare = spec.split('?')[0];
  const alias = Object.keys(ALIASES).find((a) => bare.startsWith(a));
  let base;
  if (alias) base = path.join(ROOT, ALIASES[alias], bare.slice(alias.length));
  else if (bare.startsWith('.')) base = path.resolve(path.dirname(from), bare);
  else return null;
  const hit = SUFFIXES.map((s) => base + s).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (!hit) throw new Error(`cannot resolve "${spec}" from ${path.relative(ROOT, from)}`);
  return hit;
}

test('no node builtin is reachable from the window code', () => {
  const roots = sourcesUnder(path.join(ROOT, 'src/renderer'));
  const importer = new Map(roots.map((f) => [f, null]));
  const queue = [...roots];
  const found = [];
  const chain = (file) => (file ? [...chain(importer.get(file)), path.relative(ROOT, file)] : []);
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    for (const spec of runtimeImports(file)) {
      if (isBuiltin(spec)) {
        found.push([...chain(file), spec].join('\n  -> '));
        continue;
      }
      const next = resolveLocal(spec, file);
      if (!next || !SOURCE.test(next) || importer.has(next)) continue;
      importer.set(next, file);
      queue.push(next);
    }
  }
  assert.ok(queue.some((f) => f.startsWith(path.join(ROOT, 'src/shared') + path.sep)), 'the walk reached src/shared');
  assert.deepEqual(found, [], `node builtins in the window's import graph:\n${found.join('\n\n')}`);
});
