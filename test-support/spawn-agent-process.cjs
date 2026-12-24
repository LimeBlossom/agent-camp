'use strict';
// Runs the real spawnAgentProcess body from mainSpawn.ts, for tests of what the spawn itself does.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

/** Any member of it is itself, and calling it gives undefined. */
const noop = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : noop), apply: () => undefined });

const GLOBALS = new Set(['console', 'Object', 'Array', 'JSON', 'String', 'Error', 'Promise', 'Set', 'Map', 'Date', 'Math',
  'Number', 'Boolean', 'Symbol', 'RegExp', 'undefined', 'NaN', 'Infinity', 'parseInt', 'parseFloat', 'isNaN', 'Buffer',
  'setTimeout', 'clearTimeout', 'process', 'Intl', 'WeakMap', 'WeakSet', 'URL', 'Reflect']);

// spawnAgentProcess with its module scope replaced: bindings we name are real, every other free name is a
// do-nothing function, so a source line removed or
// commented out is gone from the run too.
function spawnWith(bindings) {
  const file = path.join(__dirname, '..', 'src', 'main', 'mainSpawn.ts');
  const source = fs.readFileSync(file, 'utf8');
  const ast = ts.createSourceFile('mainSpawn.ts', source, ts.ScriptTarget.Latest, true);
  const fn = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'spawnAgentProcess');
  const code = ts.transpileModule(fn.getText(ast).replace(/^export\s+/, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const scope = new Proxy({}, {
    has: (_t, k) => typeof k === 'string' && !GLOBALS.has(k) && k !== 'arguments' && k !== 'opts' && k !== 'owner',
    get: (_t, k) => (k === Symbol.unscopables ? undefined : (k in bindings ? bindings[k] : noop))
  });
  return new Function('scope', 'with (scope) {' + code + '\nreturn spawnAgentProcess; }')(scope);
}

module.exports = { spawnWith, noop };
