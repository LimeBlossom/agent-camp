'use strict';

// Card 4828: the monthly skill-review mission fires on the first Monday, builds its card text from the
// skills changed since the last fire, and is seeded exactly once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { nextWeeklyFireMs, previousWeeklyFireMs, weeklyDelayMs, normalizeWeekly, formatWeekly } = loadTs('src/shared/weeklySchedule.ts');
const { skillsChangedSince, buildSkillReviewBody } = loadTs('src/main/skillReview.ts');

const ROOT = path.join(__dirname, '..');
const source = indexSource();
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
const fnJs = (name) => {
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, 'production ' + name + ' must exist');
  return ts.transpileModule(node.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
};
const configSource = fs.readFileSync(path.join(ROOT, 'src/main/config.ts'), 'utf8');
const missionDef = /export const SKILL_REVIEW_MISSION: ScheduledMission = \{[\s\S]*?\n\};/.exec(configSource);
assert.ok(missionDef, 'SKILL_REVIEW_MISSION must exist');
const SKILL_REVIEW_MISSION = vm.runInNewContext(ts.transpileModule(missionDef[0].replace('export ', ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + '; SKILL_REVIEW_MISSION');

const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime();

test('the mission is monthly, first Monday morning, on by default', () => {
  assert.equal(SKILL_REVIEW_MISSION.id, 'skill-review');
  assert.equal(SKILL_REVIEW_MISSION.enabled, true);
  assert.equal(SKILL_REVIEW_MISSION.to, 'god');
  assert.deepEqual(normalizeWeekly(SKILL_REVIEW_MISSION.weekly), { days: [1], minute: 540, firstOfMonth: true });
  assert.match(formatWeekly(SKILL_REVIEW_MISSION.weekly), /first Mon of the month at 09:00/);
});

test('firstOfMonth only fires on a Monday in days 1-7', () => {
  const w = SKILL_REVIEW_MISSION.weekly;
  // 2026-12-11 is a Friday; the next first Monday is 2027-01-04.
  assert.equal(nextWeeklyFireMs(w, at(2026, 12, 11, 12)), at(2027, 1, 4, 9));
  // Just after the Jan slot, the next is Feb 1 2027 (a Monday).
  assert.equal(nextWeeklyFireMs(w, at(2027, 1, 4, 10)), at(2027, 2, 1, 9));
  // Mon Dec 7 2026 is the first Monday of December; the 14th is not.
  assert.equal(previousWeeklyFireMs(w, at(2026, 12, 11, 12)), at(2026, 12, 7, 9));
  assert.equal(nextWeeklyFireMs(w, at(2026, 12, 7, 10)), at(2027, 1, 4, 9));
  assert.equal(normalizeWeekly({ days: [1], minute: 540 }).firstOfMonth, undefined, 'a plain weekly stays weekly');
});

test('the scheduler fires the mission on its first Monday and not on the second', () => {
  const w = SKILL_REVIEW_MISSION.weekly;
  assert.equal(weeklyDelayMs(w, at(2027, 1, 4, 9, 30), at(2026, 12, 7, 9)), 0, 'missed slot inside catch-up fires');
  const wait = weeklyDelayMs(w, at(2027, 1, 11, 9, 30), at(2027, 1, 4, 9));
  assert.equal(wait, at(2027, 2, 1, 9) - at(2027, 1, 11, 9, 30), 'the second Monday waits for February');
});

function missionContext(missions) {
  const sent = []; const timeouts = []; const reviews = [];
  const context = vm.createContext({
    missionTimers: new Map(), clearMissionTimers() {},
    readConfig: () => ({ missions }), writeConfig() {}, stampMissionFired() {},
    normalizeWeekly, weeklyDelayMs: () => 0, armHeartbeat() {},
    hive: { enabled: () => true, send: (msg) => { sent.push(msg); } },
    OPS_STANDUP_MISSION: { id: 'ops-standup' }, SKILL_REVIEW_MISSION: { id: 'skill-review' },
    sendOpsStandup() {}, sendSkillReview: (m) => { reviews.push(m.id); },
    emitContextTrigger() {}, contextRule() { return {}; }, liveWebContents: () => null,
    setTimeout: (fn) => { timeouts.push(fn); return timeouts.length; }, setInterval() {}, clearTimeout() {}, clearInterval() {},
    console
  });
  return { context, sent, timeouts, reviews };
}

test('a fired skill-review mission goes through sendSkillReview, not the static body path', () => {
  const m = { ...SKILL_REVIEW_MISSION };
  const { context, sent, timeouts, reviews } = missionContext([m]);
  vm.runInContext(fnJs('syncMissions'), context);
  context.syncMissions();
  assert.equal(timeouts.length, 1);
  timeouts[0]();
  assert.deepEqual(reviews, ['skill-review']);
  assert.deepEqual(sent, []);
});

function seedContext(cfg) {
  const writes = [];
  const state = { ...cfg };
  const context = vm.createContext({
    readConfig: () => state,
    writeConfig: (patch) => { writes.push(patch); Object.assign(state, patch); return state; },
    OPS_STANDUP_MISSION: { id: 'ops' }, ENGINE_LEDGER_REVIEW_MISSION: { id: 'ledger', kind: 'engine-ledger' },
    HEARTBEAT_MISSION: { id: 'heartbeat' }, COMPACT_MAINTENANCE_MISSION: { id: 'compact-maintenance' },
    SKILL_REVIEW_MISSION, Date, console
  });
  vm.runInContext(fnJs('ensureDefaultMissions'), context);
  return { context, state };
}

test('seeded once: a first boot adds it, a user delete sticks', () => {
  const { context, state } = seedContext({ opsStandupSeeded: true, heartbeatSeeded: true, engineLedgerReviewSeeded: true, compactMaintenanceSeeded: true, missions: [] });
  context.ensureDefaultMissions();
  assert.equal(state.skillReviewSeeded, true);
  assert.equal(state.missions.filter((m) => m.id === 'skill-review').length, 1);
  assert.equal(state.missions.find((m) => m.id === 'skill-review').lastFiredAt, undefined, 'no stamp: the first review reads every skill');
  state.missions = state.missions.filter((m) => m.id !== 'skill-review');
  context.ensureDefaultMissions();
  assert.equal(state.missions.some((m) => m.id === 'skill-review'), false, 'a deleted mission is not re-seeded');
});

test('skillsChangedSince lists committed skill files per repo and skips a failing repo', () => {
  const run = (cwd, args) => {
    assert.ok(args.includes('--since=' + new Date(1000).toISOString()));
    if (cwd === '/bad') throw new Error('not a repo');
    return cwd === '/h/.claude' ? 'skills/vault/SKILL.md\nskills/vault/references/a.md\ncommands/x.md\n' : '.claude/skills/gt/SKILL.md\n';
  };
  const got = skillsChangedSince(['/h/.claude', '/gt', '/bad', '/missing'], 1000, run, (p) => p !== '/missing');
  assert.deepEqual(got.map((c) => c.repo + ':' + c.path), ['/h/.claude:skills/vault/SKILL.md', '/h/.claude:skills/vault/references/a.md', '/h/.claude:commands/x.md', '/gt:.claude/skills/gt/SKILL.md']);
});

test('the card text carries the contract and names changed skills once each', () => {
  const changed = [
    { repo: '/h/.claude', path: 'skills/vault/SKILL.md' }, { repo: '/h/.claude', path: 'skills/vault/references/a.md' },
    { repo: '/gt', path: '.claude/skills/gt/SKILL.md' }
  ];
  const body = buildSkillReviewBody(changed, at(2026, 12, 7, 9), '/h', ['/h/.claude', '/gt']);
  for (const need of ['~/.claude/skills/*', '~/.claude/commands/*', '~/.claude/agents/*', '.claude/skills/*', 'skill-creator/*/skills/skill-creator/SKILL.md',
    'grep', 'worktrees', 'Rulings card', 'cheap pointer check', '2026-12-07']) assert.ok(body.includes(need), 'body names ' + need);
  assert.equal(body.split('~/.claude: skills/vault').length - 1, 1);
  assert.ok(body.includes('- /gt: .claude/skills/gt'));
  assert.ok(buildSkillReviewBody([], undefined, '/h', []).includes('- none'));
});

test('a second fire without resync reads the stamp the first fire wrote', () => {
  const m = { ...SKILL_REVIEW_MISSION };
  const cfg = { missions: [{ ...m }], registeredRepos: [] };
  const calls = []; const sent = [];
  const context = vm.createContext({
    readConfig: () => cfg, homedir: () => '/h', join: (...p) => p.join('/'),
    skillsChangedSince: (roots, sinceMs) => { calls.push(sinceMs); return []; },
    buildSkillReviewBody: (changed, last) => String(last),
    hive: { send: (msg) => sent.push(msg) }
  });
  vm.runInContext(fnJs('sendSkillReview'), context);
  context.sendSkillReview(m);
  const firstStamp = at(2027, 1, 4, 9);
  cfg.missions[0].lastFiredAt = firstStamp; // stampMissionFired writes disk, m stays stale
  context.sendSkillReview(m);
  assert.deepEqual(calls, [0, firstStamp]);
  assert.equal(sent[1].body, String(firstStamp));
  assert.equal(buildSkillReviewBody([], firstStamp, '/h', []).includes('(2027-01-04)'), true);
});
