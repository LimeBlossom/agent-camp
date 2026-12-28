'use strict';

// Under Electron, fs.rm({ recursive }) cannot delete a tree holding an .asar file (test/remove-tree-asar.test.cjs), and
// a caller with an empty catch leaks the space silently. Every recursive delete in src/main goes through removeTree.ts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** Recursive deletes allowed outside the helper, counted per file. Both sit in the text of a standalone script that
 *  cannot import the helper. */
const ALLOWED = {
  'src/main/hiveShot.ts': 1, // a Chrome profile the script made itself
  'src/main/promptRender.ts': 1 // a render home the script made itself
};

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.(ts|cjs|mjs|js)$/.test(e.name) ? [p] : [];
  });
}

/** The top-level arguments of the call whose open paren ends just before `from`. */
function callArgs(text, from) {
  const args = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (depth === 0 && (ch === ')' || ch === ',')) {
      args.push(text.slice(start, i).trim());
      if (ch === ')') break;
      start = i + 1;
    } else if (ch === ')' || ch === '}' || ch === ']') depth--;
  }
  return args.filter(Boolean);
}

/** Lines of `text` with a recursive delete, one whose options are not spelled out, or a renamed import of rm. */
function directRemovals(text) {
  const lineOf = (i) => text.slice(0, i).split('\n').length;
  const calls = [...text.matchAll(/\b(?:rm|rmSync|rmdir|rmdirSync)\(/g)].filter((m) => {
    const options = callArgs(text, m.index + m[0].length)[1];
    return options !== undefined && (!options.startsWith('{') || /\brecursive\b|\.\.\./.test(options));
  });
  const renamed = [...text.matchAll(/\b(?:rm|rmSync) as \w+\s*[,}]/g)];
  return [...calls, ...renamed].map((m) => lineOf(m.index)).sort((a, b) => a - b);
}

test('the scan sees each way to spell a recursive delete, and passes single-entry ones', () => {
  for (const bad of [
    'fs.rmSync(dir, { recursive: true, force: true });',
    'await rm(join(a, b), { force: true, recursive: true });',
    'rmSync(\n  dir,\n  { recursive: true }\n);',
    'rmdirSync(dir, { recursive: true })',
    'rmSync(dir, OPTIONS)',
    'rmSync(dir, { ...OPTIONS })',
    "import { rm as drop } from 'node:fs/promises';"
  ]) assert.equal(directRemovals(bad).length, 1, bad);
  for (const fine of ['rmSync(file, { force: true });', 'rmSync(file)', 'rmdirSync(dir)', 'mkdirSync(dir, { recursive: true })', 'removeTreeSync(dir)', 'confirm(a, b)']) {
    assert.deepEqual(directRemovals(fine), [], fine);
  }
});

test('no file in src/main deletes a tree outside removeTree.ts', () => {
  const found = {};
  for (const file of sources(path.join(ROOT, 'src', 'main'))) {
    const lines = directRemovals(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (lines.length !== (ALLOWED[rel] ?? 0)) found[rel] = lines;
  }
  assert.deepEqual(found, {}, 'use removeTree or removeTreeSync from src/main/removeTree.ts (or drop a stale ALLOWED entry)');
});
