'use strict';

// Runs pieces of src/main/index.ts (which cannot be imported: it boots Electron) against stubbed scope, so a
// test fails when the production wiring changes rather than when a source string does.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
const AST = ts.createSourceFile('index.ts', SOURCE, ts.ScriptTarget.Latest, true);

function transpile(code) {
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}

/** The named top-level functions of index.ts, compiled and bound to `scope`. A name the chunk uses but scope lacks throws on call. */
function liftFunctions(names, scope) {
  const bodies = names.map((name) => {
    const node = AST.statements.find((n) => ts.isFunctionDeclaration(n) && n.name && n.name.text === name);
    if (!node) throw new Error('index.ts has no top-level function ' + name);
    return node.getText(AST);
  }).join('\n');
  return new Function(...Object.keys(scope), transpile(bodies) + '\nreturn { ' + names.join(',') + ' };')(...Object.values(scope));
}

/** The constructor argument of the top-level `const <variable> = new <ctor>(...)`, evaluated against `scope`. */
function liftConstructorArg(variable, scope) {
  for (const st of AST.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === variable && d.initializer && ts.isNewExpression(d.initializer) && d.initializer.arguments && d.initializer.arguments[0]) {
        const text = '(' + d.initializer.arguments[0].getText(AST) + ')';
        return new Function(...Object.keys(scope), 'return ' + transpile(text).replace(/;\s*$/, ''))(...Object.values(scope));
      }
    }
  }
  throw new Error('index.ts has no top-level new-expression const ' + variable);
}

module.exports = { liftFunctions, liftConstructorArg };
