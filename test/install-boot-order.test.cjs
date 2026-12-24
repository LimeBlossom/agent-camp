'use strict';

// installBoot builds mainBoot's singletons in order. They are declared `export let x!: T`, so the compiler does not
// see a use before the assignment; it throws at boot, and the hive host never starts (eb902bbf1, hive.onArchived).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const file = path.join(__dirname, '..', 'src', 'main', 'mainBoot.ts');

/** "name (line n)" for each property read or write on a singleton that runs before installBoot assigns it. */
function earlyUses(text) {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const pending = new Set();
  let boot;
  for (const s of src.statements) {
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (d.exclamationToken) pending.add(d.name.getText());
    if (ts.isFunctionDeclaration(s) && s.name?.text === 'installBoot') boot = s;
  }
  assert.ok(boot && pending.size, 'installBoot and its singletons are still in mainBoot.ts');
  const found = [];
  const visit = (node) => {
    if (ts.isFunctionLike(node)) return; // a callback runs later
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && pending.has(node.expression.text)) {
      found.push(`${node.getText()} (line ${src.getLineAndCharacterOfPosition(node.getStart()).line + 1})`);
    }
    ts.forEachChild(node, visit);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) pending.delete(node.left.text);
  };
  ts.forEachChild(boot.body, visit);
  return found;
}

test('installBoot touches no singleton before it assigns it', () => {
  assert.deepEqual(earlyUses(fs.readFileSync(file, 'utf8')), []);
});
