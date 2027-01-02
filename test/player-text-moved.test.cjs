'use strict';
// Moved wording and developer notes are not new player text, and the Boss can keep a blocking player-text finding.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { addedPlayerText } = loadTs('src/main/playerTextInspiration.ts');
const gate = loadTs('src/main/playerTextGate.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const TABLE = 'Assets/_Project/Localization/Content.csv';
const LINE = 'Smash a unit below you, spiking them downward. Deals {damage} damage.';
const CHANGED = 'Smash a unit below you, spiking it downward. Deals {damage} damage.';
const NEW_LINE = 'The frost remembers every footstep';
const row = (key, english) => `${key},"${english}",,UNTRANSLATED\n`;

/** A GravityTactics-shaped repo: main ships a line built by code from a description and a damage tail. */
function wwr(t, headFiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moved-text-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'GravityTactics');
  const who = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.test' };
  const run = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...who } });
  const git = (...args) => run('-C', repo, ...args);
  const put = (files) => {
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), body);
    }
    git('add', '-A');
  };
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  put({
    'Core/AbilityRegistry.cs': '["Hammer Fist"] = new AbilitySlot("Hammer Fist", description: "Smash a unit below you, spiking them downward");\n',
    'Core/AbilitySlot.cs': 'public string DamageText => $"Deals {d} damage.";\n'
  });
  git('commit', '-qm', 'ship');
  git('checkout', '-qb', 'feature');
  put(headFiles);
  git('commit', '-qm', 'tables');
  return { repo, head: git('rev-parse', 'HEAD').trim(), git: (cwd, args) => run('-C', cwd, ...args) };
}

function reviewer(f, card) {
  let stored = {};
  return new MergeReviewer({
    repos: () => [f.repo], enabled: () => true, now: () => 1, git: f.git,
    runReview: async () => ({ ok: true, stdout: 'REVIEW_BEGIN\nNo defects found.\n```json\n{"findings":[]}\n```\nREVIEW_END\n' }),
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    approvedText: () => card.playerTextApproved ?? [],
    loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
}
const writing = (card) => ({ approved: card.playerTextApproved ?? [], cut: [], loadOf: (sha) => ({ state: false, key: sha }) });
const brief = '# c1: tables\nMove text into tables.';
const review = (r, f, card, head = f.head) => r.reviewBranch({ repo: f.repo, branch: 'feature', head, base: 'main', card: brief, cardId: 'c1', writing: writing(card) });

test('a .md file in a Localization folder is never player text', () => {
  for (const [repo, file] of [['/r/GravityTactics', 'Assets/_Project/Localization/README.md'], ['/r/ChillSeekers', 'Assets/Localization/notes/README.md']]) {
    const diff = `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+Translators fill the Japanese column and set its status.\n`;
    assert.deepEqual(addedPlayerText(repo, diff), []);
  }
});

test('a generated string table in a subfolder of Localization is never player text', () => {
  const file = 'Assets/_Project/Localization/Tables/Content_en.asset';
  const diff = `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+    m_Localized: ${LINE}\n`;
  assert.deepEqual(addedPlayerText('/r/GravityTactics', diff), []);
});

test('a shipped line moved into a table and kept as fallback is not new, even joined from two parts', async (t) => {
  const f = wwr(t, { [TABLE]: 'Key,English,Japanese,Japanese Status\n' + row('a.hammer', LINE) + row('a.hammer.short', 'Smash a unit below you, spiking them downward') });
  const r = reviewer(f, {});
  assert.deepEqual((await review(r, f, {})).blocking, []);
  assert.deepEqual(r.writingCheck({ repo: f.repo, branch: 'feature', head: f.head, base: 'main', card: brief, writing: writing({}) }).blocking, []);
});

test('a changed word, or a new line beside moved ones, is still flagged', async (t) => {
  const f = wwr(t, { [TABLE]: 'Key,English,Japanese,Japanese Status\n' + row('a.hammer', LINE) + row('a.changed', CHANGED) + row('a.case', 'Deals {damage} Damage.') + row('a.new', NEW_LINE) });
  const text = (await review(reviewer(f, {}), f, {})).blocking.map((x) => x.text).join('\n');
  for (const s of [CHANGED, 'Deals {damage} Damage.', NEW_LINE]) assert.ok(text.includes(`«${s}»`), s);
  assert.ok(!text.includes(`«${LINE}»`));
});

test('a later review with no blocking finding drops the wording an earlier finding flagged', () => {
  const { notePlayerTextFlagged } = loadTs('src/main/playerTextGate.ts');
  const card = { id: 'c1', playerTextFlagged: [NEW_LINE] };
  const hive = {
    readLedger: () => [card],
    patchTask: (_id, p) => { for (const [k, v] of Object.entries(p)) { if (v === undefined) delete card[k]; else card[k] = v; } }
  };
  notePlayerTextFlagged(hive, 'c1', []);
  assert.equal(card.playerTextFlagged, undefined);
});

test('Boss "keep" on a blocking finding approves its strings, at this head and later ones', async (t) => {
  const f = wwr(t, { [TABLE]: 'Key,English,Japanese,Japanese Status\n' + row('a.new', NEW_LINE) });
  const card = { id: 'c1', title: 'tables', status: 'todo', assignee: 'w1', dependsOn: [], createdAt: '2026-12-14T00:00:00Z' };
  const r = reviewer(f, card);
  const first = await review(r, f, card);
  assert.ok(first.blocking.length > 0);
  const hive = {
    readLedger: () => [card],
    patchTask: (_id, p) => { for (const [k, v] of Object.entries(p)) { if (v === undefined) delete card[k]; else card[k] = v; } },
    appendLog: () => {}
  };
  assert.equal(gate.holdPlayerText.call(hive, 'w1', 'god', undefined, { branch: 'feature', cardId: 'c1' }, f.head, first), false);
  const res = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [card], now: '2026-12-14T18:00:00Z', body: { id: 'c1', playerTextAnswer: 'keep' } });
  assert.equal(res.ok, true, res.reason);
  const patched = (res.patch ?? res.edit ?? res);
  assert.match(JSON.stringify(patched), /"playerTextApproved":\["The frost remembers every footstep"\]/);
  card.playerTextApproved = [NEW_LINE];
  assert.equal(r.reviewStatus(f.repo, f.head).state, 'clean');
  fs.writeFileSync(path.join(f.repo, 'notes.txt'), 'x\n');
  f.git(f.repo, ['add', '-A']);
  f.git(f.repo, ['commit', '-qm', 'later']);
  const later = await review(r, f, card, f.git(f.repo, ['rev-parse', 'HEAD']).trim());
  assert.deepEqual(later.blocking, []);
  assert.equal(later.textAsk, undefined);
});

test('a stored finding that blocks an approved merge can be kept by the Boss', async (t) => {
  const { mergeReviewLookup } = loadTs('src/main/hiveMerge.ts');
  const f = wwr(t, { [TABLE]: 'Key,English,Japanese,Japanese Status\n' + row('a.new', NEW_LINE) });
  const card = { id: 'c1', status: 'doing' };
  const r = reviewer(f, card);
  // A review the merge gate ran itself: it stores the finding and holds no done.
  await review(r, f, card);
  const hive = {
    mergeReviewer: r, reviewerAcceptStands: () => false, readLedger: () => [card],
    patchTask: (_id, p) => { for (const [k, v] of Object.entries(p)) { if (v === undefined) delete card[k]; else card[k] = v; } }
  };
  const lookup = mergeReviewLookup.call(hive, card, { repo: f.repo, branch: 'feature', target: 'main' });
  assert.equal(lookup(f.head).state, 'blocking');
  assert.deepEqual(card.playerTextFlagged, [NEW_LINE]);
  card.playerTextApproved = [NEW_LINE];
  assert.equal(lookup(f.head).state, 'clean');
  assert.equal(card.playerTextFlagged, undefined, 'a clean head holds no wording');
});
