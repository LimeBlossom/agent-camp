'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { parseDesignTable } = loadTs('src/shared/designTable.ts');

const table = (cell) => `| State | Path | Test |\n| --- | --- | --- |\n| s | p | ${cell} |`;

test('a Test cell written as prose is refused at design time', () => {
  const prose = 'FeatRewardRunInputTests (new, Core.Tests/Run): (a) Offers/Choices with an explicit run while RunState.Current is null';
  assert.match(parseDesignTable(table(prose)).error, /describes? .*|description/);
  assert.ok(parseDesignTable(table('(a) one thing (b) another thing')).error);
  assert.ok(parseDesignTable(table('x'.repeat(241))).error);
});

test('real titles are accepted, including ones starting (a) or holding a colon', () => {
  for (const c of ['(a) main stays put after the hold', 'SeenEvents.seen: first occurrence false (new), repeat true (duplicate)', 'x'.repeat(238)]) {
    assert.equal(parseDesignTable(table(c)).error, undefined, c);
  }
});

test('every real Camp test title passes the prose rules', () => {
  const bad = [];
  for (const f of fs.readdirSync(path.join(__dirname))) {
    if (!f.endsWith('.cjs')) continue;
    for (const m of fs.readFileSync(path.join(__dirname, f), 'utf8').matchAll(/^\s*(?:it|test)\(\s*'((?:[^'\\\n]|\\.)+)'/gm)) {
      const t = m[1].replace(/\\'/g, "'").replace(/`/g, '');
      if (t.length < 8 || /[<|]/.test(t) || /^['"]/.test(t) || t.includes('; ')) continue;
      const r = parseDesignTable(table(t));
      if (r.error && /description|characters/.test(r.error)) bad.push(t);
    }
  }
  assert.deepEqual(bad, []);
});
