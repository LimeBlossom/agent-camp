'use strict';

// Fixture for the 4946 rule-check tests: a Camp-style repo on lime/local with a recorded rule that names
// ScoreWindPush (line 12, as in GravityTactics project_combat_ai_planscore_scoring.md) and a worker worktree.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const rmTree = require('./rm-tree.cjs');

const RULE = '.claude/rules/project_combat_ai_planscore_scoring.md';
const OTHER_RULE = '.claude/rules/project_reinforcement_calibration.md';
const CS = 'Core/AI/PlayerAIStrategy.cs';
const BRANCH = 'charmander/task-4946-fixture';
const WORKER = 'charmander';
const TARGET = 'lime/local';
const BRANCH_REF = 'refs/heads/' + BRANCH;

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function ruleText(extra = '') {
  const lines = [];
  for (let i = 1; i <= 11; i++) lines.push(i === 3 ? 'The state of the scorer is read each turn.' : 'rule prose line ' + i);
  lines.push('- `ScoreWindPush` is on (true today, Core/AI/PlayerAIStrategy.cs:97).');
  return lines.join('\n') + '\n' + extra;
}

const CS_TEXT = [
  'class PlayerAIStrategy {',
  '    int state = 0;',
  '    public const bool ScoreWindPush = true;',
  '    public const int UnrelatedKnob = 3;',
  '}',
  ''
].join('\n');

function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

function commit(dir, files, msg = 'change') {
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) { git(dir, 'rm', '-q', '-f', rel); continue; }
    write(dir, rel, text);
    git(dir, 'add', rel);
  }
  git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

/** repo on lime/local plus a worker worktree on BRANCH; base files overridable, rules:false drops .claude/rules. */
function makeRepo(t, { rules = true, baseFiles = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rulecheck-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', TARGET);
  const files = { [CS]: CS_TEXT, 'README.md': 'readme\n', ...baseFiles };
  if (rules) {
    files[RULE] = ruleText();
    files[OTHER_RULE] = 'No round cap; the only cap is the `AutotestStall` of 15 turns.\n';
  }
  commit(repo, files, 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  return { root, repo, wt };
}

const flipWindPush = (wt, to = 'false') =>
  commit(wt, { [CS]: CS_TEXT.replace('ScoreWindPush = true', 'ScoreWindPush = ' + to) }, 'flip ScoreWindPush');

const card = (extra = {}) => ({
  id: 'task-4946-fixture',
  status: 'blocked',
  assignee: WORKER,
  project: 'PokeCamp',
  branch: BRANCH,
  tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' },
  ...extra
});

const doneMsg = (tip) => ({ act: 'done', to: 'boss', subject: 'task-4946-fixture ready for merge', body: 'Done on branch ' + BRANCH + ' at ' + tip + '.' });

const okRun = () => ({ status: 0, stdout: '', stderr: '' });

module.exports = { RULE, OTHER_RULE, CS, CS_TEXT, BRANCH, BRANCH_REF, WORKER, TARGET, git, write, commit, makeRepo, flipWindPush, ruleText, card, doneMsg, okRun };
