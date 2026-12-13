'use strict';

// Runs pieces of src/main/index.ts and the main*.ts modules split out of it (card 4500; they cannot be imported: they
// boot Electron) against stubbed scope, so a test fails when the production wiring changes rather than when a source
// string does.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const { indexSource } = require('./main-source.cjs');

const SOURCE = indexSource();
const AST = ts.createSourceFile('index.ts', SOURCE, ts.ScriptTarget.Latest, true);

function transpile(code) {
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}

/** The named top-level functions of index.ts, compiled and bound to `scope`. A name the chunk uses but scope lacks throws on call. */
function liftFunctions(names, scope) {
  const bodies = names.map((name) => {
    const node = AST.statements.find((n) => ts.isFunctionDeclaration(n) && n.name && n.name.text === name);
    if (!node) throw new Error('index.ts has no top-level function ' + name);
    return node.getText(AST).replace(/^export /, '');
  }).join('\n');
  return new Function(...Object.keys(scope), transpile(bodies) + '\nreturn { ' + names.join(',') + ' };')(...Object.values(scope));
}

/** The constructor argument of the module-level `<variable> = new <ctor>(...)` (a top-level const, or its assignment in
 *  an install function), evaluated against `scope`. */
function liftConstructorArg(variable, scope) {
  let found = null;
  const visit = (n) => {
    if (found) return;
    const init = ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === variable ? n.initializer
      : ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && n.left.text === variable ? n.right : null;
    if (init && ts.isNewExpression(init) && init.arguments && init.arguments[0]) { found = init.arguments[0]; return; }
    ts.forEachChild(n, visit);
  };
  visit(AST);
  if (!found) throw new Error('index.ts has no module-level new-expression ' + variable);
  const text = '(' + found.getText(AST) + ')';
  return new Function(...Object.keys(scope), 'return ' + transpile(text).replace(/;\s*$/, ''))(...Object.values(scope));
}

module.exports = { liftFunctions, liftConstructorArg };
