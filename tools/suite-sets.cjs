'use strict';
// Splits test/*.test.cjs into a unit set (pure logic, injected fakes) and an integration set (real disk, git, processes, timers).
// tools/suite-sets.json is the committed unit list; every other test file is integration until a rewrite moves it over.
//   node tools/suite-sets.cjs            check: a listed unit file must not touch disk, processes or real time (exit 1)
//   node tools/suite-sets.cjs --write    rewrite the list from the scan (unit = every clean file)
//   node tools/suite-sets.cjs --list unit|integration   print the files of one set
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const LIST = path.join(__dirname, 'suite-sets.json');
// What a unit test must not reach for. Each reason names the dependency, so a failure says what to inject instead.
const SIGNALS = [
  ['disk', /require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)|from\s+['"](?:node:)?fs(?:\/promises)?['"]|\bmkdtemp(?:Sync)?\b|\bos\.tmpdir\b|\btmpdir\(|test-support\/(?:temp-dir|rm-tree|tmp-cleanup|renderable-repo|fixture-identity|theme-pack-fixture)/],
  ['process', /child_process|\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(|\bexecFile\b/],
  ['git', /['"`]git['"`]|\bgit\s+(?:init|commit|worktree|checkout|clone|add|branch)\b/],
  ['time', /\bsetTimeout\s*\(|\bsetInterval\s*\(|\bsleep\w*\s*\(|Atomics\.wait|timers\/promises/],
];

function testFiles() {
  return fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.cjs')).sort().map((f) => path.join('test', f));
}
function reasons(text) { return SIGNALS.filter(([, re]) => re.test(text)).map(([name]) => name); }
function scan() {
  const out = {};
  for (const f of testFiles()) out[f] = reasons(fs.readFileSync(path.join(root, f), 'utf8'));
  return out;
}
function readList() { return JSON.parse(fs.readFileSync(LIST, 'utf8')).unit; }
function sets() {
  const unit = new Set(readList());
  const all = testFiles();
  return { unit: all.filter((f) => unit.has(f)), integration: all.filter((f) => !unit.has(f)) };
}
function check() {
  const found = scan();
  const problems = [];
  for (const f of readList()) {
    if (!(f in found)) problems.push(`${f}: listed as unit but the file does not exist`);
    else if (found[f].length) problems.push(`${f}: unit test touches ${found[f].join(', ')}; inject a fake or move it to integration (drop it from tools/suite-sets.json)`);
  }
  return problems;
}
module.exports = { SIGNALS, reasons, scan, sets, check, testFiles };

if (require.main === module) {
  const arg = process.argv[2];
  if (arg === '--write') {
    const found = scan();
    const unit = Object.keys(found).filter((f) => !found[f].length);
    fs.writeFileSync(LIST, JSON.stringify({ unit }, null, 2) + '\n');
    console.log(`unit ${unit.length}, integration ${Object.keys(found).length - unit.length}`);
  } else if (arg === '--list') {
    console.log(sets()[process.argv[3]].join('\n'));
  } else {
    const problems = check();
    const s = sets();
    console.log(`unit ${s.unit.length}, integration ${s.integration.length}`);
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  }
}
