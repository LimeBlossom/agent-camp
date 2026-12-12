'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

function stageCampSuite(repo) {
  const dir = path.join(repo, 'test');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'smoke.test.cjs'), `require('node:test')('smoke', () => {});\n`);
  execFileSync('git', ['-C', repo, 'add', 'test/smoke.test.cjs']);
}

async function completeCampMerge(evaluate) {
  const planned = evaluate();
  assert.ok(planned?.pendingSuite, JSON.stringify(planned));
  const plan = planned.pendingSuite;
  const { runCampMergeSuite } = loadTs('src/main/campMergeSuite.ts');
  return evaluate({ ...plan, result: await runCampMergeSuite(plan) });
}

module.exports = { stageCampSuite, completeCampMerge };
