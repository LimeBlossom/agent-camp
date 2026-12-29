'use strict';
// Card 888: the Boss's writingLoadAccept covers the patch, so Camp's own rebase (a new sha and commit time) is not held
// again. Real git: the ids must survive what a rebase does to a commit.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const gate = loadTs('src/main/playerTextGate.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { commitPatchId } = loadTs('src/main/cleanRebase.ts');
const { defaultGit } = loadTs('src/main/harnessFfMergeRepo.ts');

const CITE = 'Inspired by: Celeste, the chapter subtitle under the title';
const card = { id: 'c1', title: 'menu visuals', description: 'Make the title screen look good.', status: 'todo', assignee: 'w1', dependsOn: [], createdAt: '2026-12-14T00:00:00Z' };

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pt888-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'ChillSeekersDemake');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  const commit = (file, text, msg = CITE) => {
    fs.writeFileSync(path.join(dir, 'src', file), text);
    git('add', '-A');
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit('other.rs', 'fn other() {}\n', 'base');
  git('checkout', '-q', '-b', 'b');
  return { dir, git, commit };
}
const line = (s) => `draw_text("${s}", x, y, 24.0, WHITE);\n`;

function reviewer(dir, extra = {}) {
  let stored = {};
  return new MergeReviewer({
    repos: () => [dir], enabled: () => true, now: () => 1,
    git: (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }),
    patchId: (r, rev) => commitPatchId(r, rev, defaultGit),
    runReview: async () => ({ ok: true, stdout: '' }),
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = s; }, ...extra
  });
}
// No card.models: every commit's transcript is unreadable.
const check = (r, c, extra) => reviewer(r.dir, extra).writingCheck({ repo: r.dir, branch: 'b', head: r.git('rev-parse', 'b'), base: 'main', card: c.description, writing: gate.writingReviewInput(c) });
const shaKeys = (keys) => (keys ?? []).filter((k) => !k.startsWith('patch:'));

/** The card after the Boss accepts a hold on these keys, through the real task-patch. */
function accept(c, keys) {
  const held = { ...c, writingLoadHold: { keys, head: 'h' } };
  const out = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [held], now: '2026-12-14T18:00:00Z', body: { id: 'c1', writingLoadAccept: true } });
  assert.equal(out.ok, true, out.reason);
  return { ...c, writingLoadAccepted: out.patch.writingLoadAccepted };
}
/** Moves main forward and replays the branch on it, a day later, so the sha and commit time are both new. */
function rebase(r) {
  r.git('checkout', '-q', 'main');
  r.commit('moved.rs', 'fn moved() {}\n', 'target moved');
  r.git('checkout', '-q', 'b');
  const later = '2030-01-02T00:00:00Z';
  execFileSync('git', ['-C', r.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'rebase', '-q', 'main'], { env: { ...process.env, GIT_COMMITTER_DATE: later } });
}

test('an accepted commit is not held again after a rebase with the same patch', (t) => {
  const r = repo(t);
  r.commit('screens.rs', line('A thawing puzzle'));
  const before = check(r, card).unknownLoads;
  const accepted = accept(card, before);
  rebase(r);
  assert.equal(check(r, accepted).unknownLoads, undefined);
});

test('a rebase with changed player text is held again', (t) => {
  const r = repo(t);
  r.commit('screens.rs', line('A thawing puzzle'));
  const accepted = accept(card, check(r, card).unknownLoads);
  rebase(r);
  fs.writeFileSync(path.join(r.dir, 'src', 'screens.rs'), line('A  thawing puzzle'));
  r.git('commit', '-q', '-a', '--amend', '--no-edit');
  assert.equal(shaKeys(check(r, accepted).unknownLoads).length, 1, 'even a whitespace change inside the string');
});

test('two unreadable commits are named in one hold', (t) => {
  const r = repo(t);
  const a = r.commit('screens.rs', line('A thawing puzzle'));
  const b = r.commit('menu.rs', line('The ice remembers you'));
  assert.deepEqual(shaKeys(check(r, card).unknownLoads).sort(), [`none:${a.slice(0, 7)}`, `none:${b.slice(0, 7)}`].sort());
});

test('a commit already on the target is not checked, even past the card base', (t) => {
  const r = repo(t);
  const fork = r.git('rev-parse', 'main');
  r.git('checkout', '-q', 'main');
  r.commit('screens.rs', line('A thawing puzzle'));
  r.git('checkout', '-q', 'b');
  r.git('merge', '-q', '--ff-only', 'main');
  const mine = r.commit('menu.rs', line('The ice remembers you'));
  const got = check(r, card, { cardBase: () => fork }).unknownLoads;
  assert.deepEqual(shaKeys(got), [`none:${mine.slice(0, 7)}`]);
});

test('a key accepted before patch ids were stored still counts', (t) => {
  const r = repo(t);
  const a = r.commit('screens.rs', line('A thawing puzzle'));
  assert.equal(check(r, { ...card, writingLoadAccepted: [`none:${a.slice(0, 7)}`] }).unknownLoads, undefined);
});

test('an accepted patch does not clear a commit whose transcript shows no skill load', (t) => {
  const r = repo(t);
  r.commit('screens.rs', line('A thawing puzzle'));
  const accepted = accept(card, check(r, card).unknownLoads);
  rebase(r);
  const withRun = { ...accepted, models: [{ session: 's1', start: '2000-01-01T00:00:00Z' }] };
  const got = reviewer(r.dir).writingCheck({ repo: r.dir, branch: 'b', head: r.git('rev-parse', 'b'), base: 'main', card: card.description, writing: gate.writingReviewInput(withRun, () => '') });
  assert.ok(got.blocking.some((f) => /game-writing/.test(f.text)));
});

test('the hold mail lists commit shas, never patch ids, and the card keeps both', () => {
  const ledger = [{ ...card }];
  const mails = [];
  const hive = {
    readLedger: () => ledger,
    patchTask: (_id, p) => Object.assign(ledger[0], p),
    appendLog: () => {},
    holdForBoss: (...a) => mails.push(a),
    registry: () => ({ godId: 'god', agents: {} })
  };
  const keys = ['none:aaaaaaa', 'patch:' + '1'.repeat(40), 'none:bbbbbbb', 'patch:' + '2'.repeat(40)];
  const initial = { repo: '/r', branch: 'b', head: 'h1', target: 'main', testLine: '', cardId: 'c1' };
  assert.equal(gate.holdPlayerText.call(hive, 'w1', 'god', { id: 'm' }, initial, 'h1', { blocking: [], unknownLoads: keys }), true);
  assert.equal(mails.length, 1);
  assert.match(mails[0][4], /none:aaaaaaa, none:bbbbbbb \(/);
  assert.doesNotMatch(mails[0][4], /patch:/);
  assert.deepEqual(ledger[0].writingLoadHold.keys, keys);
});

// mainServices is electron-bound and the reviewer's patchId is optional, so only the source shows the app passes it.
test('the app gives its merge reviewer the real patch id', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainServices.ts'), 'utf8');
  assert.match(src, /new MergeReviewer\(\{[\s\S]*?\n {4}patchId: \(repo, rev\) => commitPatchId\(repo, rev, approvedGit\),/);
});
