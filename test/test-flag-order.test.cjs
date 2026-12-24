'use strict';

// `node file.test.cjs --test-name-pattern x` hands the flag to the script, so the whole file runs. The orphan probe
// did that and ran two real test files under load.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { testSources } = require('../test-support/fixed-sleep.cjs');

const ROOT = path.join(__dirname, '..');
const VALUE_FLAGS = ['--require', '--import', '--test-name-pattern', '--test-skip-pattern'];

/** The elements of the array literal that holds `source[at]`, up to it; null when no array does. */
function itemsBefore(source, at) {
  let depth = 0;
  const commas = [at];
  for (let i = at - 1; i >= 0; i--) {
    const c = source[i];
    if (c === ']' || c === ')' || c === '}') depth++;
    else if (depth && (c === '[' || c === '(' || c === '{')) depth--;
    else if (c === '[') return commas.map((end, k) => source.slice((commas[k + 1] ?? i) + 1, end).trim()).reverse().filter(Boolean);
    else if (c === '(' || c === '{') return null;
    else if (!depth && c === ',') commas.push(i);
  }
  return null;
}

/** The --test flags in `source` that follow a script path in an argument list, where node passes them to the script and ignores them. */
function misplacedTestFlags(source) {
  const bad = [];
  for (const m of source.matchAll(/['"`]--test-[a-z-]+/g)) {
    const items = itemsBefore(source, m.index) ?? [];
    for (let i = 0; i < items.length; i++) {
      const flag = /^['"`](--[a-z-]+)/.exec(items[i])?.[1];
      if (flag) {
        if (VALUE_FLAGS.includes(flag) && !items[i].includes('=')) i++;
      } else if (/^path\.(join|resolve)\(|\.[cm]?[jt]s['"`]$|^\.\.\.\w*files/i.test(items[i])) {
        bad.push(`${items.join(', ')}, ${m[0].slice(1)}`);
        break;
      }
    }
  }
  return bad;
}

test('no spawn passes a --test runner flag after the script path', () => {
  // Built from a variable so the scan of this file does not report its own sample.
  const flag = '--test-name-pattern';
  assert.equal(misplacedTestFlags(`spawn(node, [path.join(ROOT, 'test', file), '${flag}', p])`).length, 1);
  assert.equal(misplacedTestFlags("spawn(node, ['--require', path.join(a, 'b.cjs'), '--test', ...files])").length, 0);
  const found = testSources()
    .flatMap((rel) => misplacedTestFlags(fs.readFileSync(path.join(ROOT, rel), 'utf8')).map((list) => `${rel}: ${list}`));
  assert.deepEqual(found, []);
});
