'use strict';
// Finds fixed waits in test code: a test that sleeps, then asserts, passes on an idle machine and goes red under gate load.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
/** The one file allowed to touch a timer to wait: it polls a condition, so its interval never decides a result. */
const WAIT_HELPER = 'test-support/wait.cjs';
const PATTERNS = [
  /\bnew\s+Promise\s*\(\s*\(?\s*\w*\s*\)?\s*=>\s*\{?\s*setTimeout\s*\(/g,
  /(?<!function\s+)(?<![.\w])(?:sleep|delay|pause)(?:Ms|Sync)?\s*\(/g,
  /\bawait\s+(?:\w+\.)?setTimeout\s*\(/g,
  /\bAtomics\.wait\s*\(/g,
  // An abort on a literal delay is a readiness wait in disguise: it assumes the work has started by then.
  /\bsetTimeout\s*\(\s*\(\s*\)\s*=>\s*\{?\s*[\w.]+\.abort\(\)\s*;?\s*\}?\s*,\s*\d[\d_]*\s*\)/g,
  // A shell string that backgrounds a job, then sleeps instead of waiting for it to be ready.
  /(?<![&>|])&(?![&>\d])\s*\)?\s*;?\s*sleep\s+[\d.]+/g
];
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

function countFixedSleeps(text) {
  let n = 0;
  for (const line of text.split('\n')) {
    if (COMMENT.test(line)) continue;
    for (const re of PATTERNS) n += (line.match(re) || []).length;
  }
  return n;
}

/** Test and fixture sources the suite runs, as repo-relative paths. */
function testSources() {
  const out = [];
  for (const dir of ['test', 'test-support']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) if (name.endsWith('.cjs')) out.push(`${dir}/${name}`);
  }
  return out.sort();
}

function scan() {
  const found = {};
  for (const rel of testSources()) {
    if (rel === WAIT_HELPER) continue;
    const n = countFixedSleeps(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    if (n) found[rel] = n;
  }
  return found;
}

module.exports = { countFixedSleeps, testSources, scan, WAIT_HELPER };
