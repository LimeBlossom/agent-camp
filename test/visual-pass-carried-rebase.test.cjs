'use strict';

// A visual PASS recorded at head A stays valid at head B when B is a rebase of A with the same ordered patches and the new
// base changed no file the branch changes (built DLLs excepted). Commits that only touch files the game never draws (docs,
// .claude, tests) do not count. Real rebases in a temp repo.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows: liveRows } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { compareRebase } = loadTs('src/main/cleanRebase.ts');
const { git: approvedGit, GENERATED_PATHSPEC } = loadTs('src/main/approvedMerge.ts');
const { hasValidVisualPass } = loadTs('src/main/visualVerdict.ts');

const TARGET = 'master';
const BRANCH = 'wally/carry';
const TORCH = 'Assets/Prefabs/Torch.prefab';
const SPRITE = 'Assets/Sprites/Flame.png';
const SCRIPT = 'Assets/Scripts/Flame.cs';
const AI_SCRIPT = 'Assets/Scripts/Ai.cs';
const CORE_DLL = 'Assets/Plugins/Game.Core.dll';
const SPRITE_V1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const SPRITE_V2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9, 9]);
const NOTE = /visual PASS was carried from/;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A script long enough that an edit at one end is outside the diff context of an edit at the other. */
const script = (edits = {}) => Array.from({ length: 40 }, (_, i) => edits[i] ?? `// line ${i}`).join('\n') + '\n';

const BRANCH_STEPS = [
  [TORCH, 'prefab-v1\n'],
  [SPRITE, SPRITE_V1],
  [SCRIPT, script({ 2: 'float glow = 1;' })]
];

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-carry-repo-'));
  t.after(() => rmTree(dir));
  const commit = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
    git(dir, 'add', file);
    git(dir, 'commit', '-m', `change ${file}`);
  };
  git(dir, 'init', '-b', TARGET);
  commit(SCRIPT, script());
  commit(AI_SCRIPT, 'class Ai {}\n');
  git(dir, 'checkout', '-b', BRANCH);
  for (const [file, content] of BRANCH_STEPS) commit(file, content);
  const headA = git(dir, 'rev-parse', 'HEAD');
  /** The target gains one commit, then the branch is really rebased onto it. */
  const rebaseOnto = (file, content) => {
    git(dir, 'checkout', TARGET);
    commit(file, content);
    git(dir, 'checkout', BRANCH);
    git(dir, 'rebase', TARGET);
    return git(dir, 'rev-parse', 'HEAD');
  };
  /** The rebased branch is rewritten to hold exactly these commits past the target. */
  const rewrite = (steps) => {
    git(dir, 'reset', '--hard', TARGET);
    for (const [file, content] of steps) commit(file, content);
    return git(dir, 'rev-parse', 'HEAD');
  };
  return { dir, headA, commit: (file, content) => { commit(file, content); return git(dir, 'rev-parse', 'HEAD'); }, rebaseOnto, rewrite };
}

function setupFloor(t, repo, cardExtra = {}, verdictExtra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-carry-hive-'));
  t.after(() => rmTree(home));
  const hiveDir = path.join(home, 'hive');
  const agents = {
    boss: { id: 'boss', name: 'Boss', role: 'orchestrator (boss)', isGod: true },
    snivy: { id: 'snivy', name: 'Snivy', role: 'Visual Taste Expert, Image Verification' },
    wally: { id: 'wally', name: 'Wally', role: 'Software Developer' }
  };
  for (const id of Object.keys(agents)) {
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'outbox', '.sent'), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  fs.writeFileSync(path.join(hiveDir, 'projects.json'), JSON.stringify([{ name: 'GravityTactics', repo: repo.dir, base: TARGET }]));
  const image = path.join(hiveDir, 'research', 'carry', 'judged.png');
  fs.mkdirSync(path.dirname(image), { recursive: true });
  fs.writeFileSync(image, 'judged-bytes');
  const visualVerdict = {
    verdict: 'PASS', by: 'snivy', head: repo.headA, imagePath: image,
    imageSha256: crypto.createHash('sha256').update('judged-bytes').digest('hex'),
    at: '2026-12-22T13:00:00Z', question: 'Does the torch read?', depicts: 'none: flame effect', ...verdictExtra
  };
  const ledgerPath = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledgerPath, JSON.stringify({ tasks: [{
    id: 'carry', title: 'Torch look', status: 'doing', kind: 'code', assignee: 'wally', assignment: 'direct', priority: 'high',
    project: 'GravityTactics', branch: BRANCH, visualVerdict, ...cardExtra
  }] }));
  const hive = new HiveManager(() => home);
  const card = () => JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).tasks.find((c) => c.id === 'carry');
  const logRows = (kind) => liveRows(hive).filter((r) => r.kind === kind);
  return { hiveDir, hive, card, logRows, image };
}

const routeHold = (f, repo, head) => f.hive.routeBossHold('carry', 'approval', {
  reason: 'art needs approval',
  source: { repo: repo.dir, worktree: repo.dir, branch: BRANCH, target: TARGET, head }
});

const notesOf = (card) => [card.notes ?? ''].flat().join('\n');

function assertCarried(f, from, to) {
  const card = f.card();
  assert.equal(card.visualVerdict?.verdict, 'PASS');
  assert.equal(card.visualVerdict?.head, to, 'the PASS now names the rebased head');
  assert.match(notesOf(card), new RegExp(`carried from ${from.slice(0, 7)} to ${to.slice(0, 7)}`));
  assert.equal(notesOf(card).match(new RegExp(NOTE, 'g')).length, 1, 'the carry is noted once');
  const rows = f.logRows('visual-verdict-carried');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].from, from);
  assert.equal(rows[0].to, to);
  assert.equal(f.logRows('visual-verdict-voided').length, 0);
}

function assertStale(f, reason) {
  const card = f.card();
  assert.ok(!card.humanQA?.length, 'no merge ask reaches Lime on a stale PASS');
  assert.equal(card.visualVerdict, undefined, 'the stale PASS is voided');
  assert.doesNotMatch(JSON.stringify(card), NOTE);
  const refused = f.logRows('boss-hold-refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].why, 'no-visual-verdict');
  assert.match(refused[0].reason, reason);
  assert.equal(f.logRows('visual-verdict-voided')[0]?.cause, 'head-moved');
}

test('a rebase with the same ordered patches carries the PASS to the new head and says so on the card', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  assert.notEqual(headB, repo.headA);
  const f = setupFloor(t, repo);
  assert.equal(routeHold(f, repo, headB), true);
  assert.equal(f.card().humanQA?.length, 1, 'the merge ask goes to Lime');
  assertCarried(f, repo.headA, headB);
});

test('an added, dropped, changed or reordered patch leaves the PASS stale', (t) => {
  const [torch, sprite, code] = BRANCH_STEPS;
  const cases = {
    added: [...BRANCH_STEPS, ['Assets/Scripts/Extra.cs', 'class Extra {}\n']],
    dropped: [torch, sprite],
    'changed text': [[TORCH, 'prefab-v2\n'], sprite, code],
    'changed binary': [torch, [SPRITE, SPRITE_V2], code],
    reordered: [sprite, torch, code]
  };
  for (const [name, steps] of Object.entries(cases)) {
    const repo = makeRepo(t);
    repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
    const headB = repo.rewrite(steps);
    const f = setupFloor(t, repo);
    routeHold(f, repo, headB);
    assert.doesNotMatch(notesOf(f.card()), NOTE, name);
    assertStale(f, /the patches past master are not the ones Snivy judged/);
  }
});

test('an overwritten judged image refuses the PASS after a clean rebase', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const f = setupFloor(t, repo);
  fs.writeFileSync(f.image, 'other-bytes');
  routeHold(f, repo, headB);
  assertStale(f, /SHA-256 mismatch/);
});

test('unreadable patch ids leave the PASS stale and the message says why', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const f = setupFloor(t, repo, {}, { head: 'f'.repeat(40) });
  routeHold(f, repo, headB);
  assertStale(f, /the patch ids of fffffff past master cannot be read/);
  assert.match(JSON.stringify(f.card()), /patch ids of fffffff past master cannot be read/, 'the worker reads the reason on the card');
});

test('a new base that changed art, scene, shader or UI files the branch does not change keeps the PASS', (t) => {
  for (const file of ['Assets/Sprites/Ground.png', 'Assets/Shaders/Ground.shader', 'Assets/Scenes/Level.unity', 'src/renderer/panel.css']) {
    const repo = makeRepo(t);
    const headB = repo.rebaseOnto(file, 'new look\n');
    const f = setupFloor(t, repo);
    routeHold(f, repo, headB);
    assertCarried(f, repo.headA, headB);
  }
});

test('a new base that changed a file the branch also changes leaves the PASS stale and names the file', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(SCRIPT, script({ 37: 'float flicker = 2;' }));
  assert.equal(compareRebase(repo.dir, repo.headA, headB, TARGET, approvedGit).kind, 'same-patches', 'the edits are far enough apart to keep the patch');
  const f = setupFloor(t, repo);
  routeHold(f, repo, headB);
  assertStale(f, /the new base changed files this branch changes: Assets\/Scripts\/Flame\.cs$/);
});

test('a new base that changed the other half of an asset and .meta pair leaves the PASS stale and names the asset', (t) => {
  const asset = 'Assets/Sprites/Ground.png';
  const meta = `${asset}.meta`;
  for (const [own, theirs] of [[asset, meta], [meta, asset]]) {
    const repo = makeRepo(t);
    git(repo.dir, 'checkout', TARGET);
    repo.commit(theirs, 'v1\n');
    git(repo.dir, 'checkout', BRANCH);
    git(repo.dir, 'rebase', TARGET);
    const judged = repo.commit(own, 'branch\n');
    const headB = repo.rebaseOnto(theirs, 'v2\n');
    const f = setupFloor(t, repo, {}, { head: judged });
    routeHold(f, repo, headB);
    assertStale(f, /the new base changed files this branch changes: Assets\/Sprites\/Ground\.png$/);
  }
});

test('a later commit that only changes files the game never draws keeps the PASS, rebased or not', (t) => {
  const undrawn = ['.claude/rules/direction.md', 'docs/notes.md', 'test/flame.test.cjs', 'Assets/Tests/FlameTests.cs', 'README.md'];
  for (const file of undrawn) {
    for (const rebased of [false, true]) {
      const repo = makeRepo(t);
      if (rebased) repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
      const headB = repo.commit(file, 'words\n');
      const f = setupFloor(t, repo);
      routeHold(f, repo, headB);
      assertCarried(f, repo.headA, headB);
    }
  }
});

test('a later commit that changes a drawn file beside an undrawn one leaves the PASS stale', (t) => {
  const repo = makeRepo(t);
  repo.commit('.claude/rules/direction.md', 'words\n');
  const headB = repo.commit('docs/index.html', '<b>new page</b>\n');
  const f = setupFloor(t, repo);
  routeHold(f, repo, headB);
  assertStale(f, /the patches past master are not the ones Snivy judged/);
});

test('a built DLL rebuilt over a new base does not void the PASS', (t) => {
  const repo = makeRepo(t);
  const judged = repo.commit(CORE_DLL, Buffer.from([0, 1]));
  git(repo.dir, 'checkout', TARGET);
  repo.commit(CORE_DLL, Buffer.from([0, 2]));
  git(repo.dir, 'checkout', BRANCH);
  assert.throws(() => git(repo.dir, 'rebase', TARGET), 'both sides built the DLL, so the rebase stops on it');
  fs.writeFileSync(path.join(repo.dir, CORE_DLL), Buffer.from([0, 3]));
  git(repo.dir, 'add', CORE_DLL);
  git(repo.dir, '-c', 'core.editor=true', 'rebase', '--continue');
  const headB = git(repo.dir, 'rev-parse', 'HEAD');
  const f = setupFloor(t, repo, {}, { head: judged });
  routeHold(f, repo, headB);
  assertCarried(f, judged, headB);
});

test('a carried PASS on art that depicts a thing takes its blind naming with it', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const f = setupFloor(t, repo);
  const sha = crypto.createHash('sha256').update('judged-bytes').digest('hex');
  const shown = { imagePath: f.image, imageSha256: sha };
  const ledger = path.join(f.hiveDir, 'tasks.json');
  const data = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  Object.assign(data.tasks[0].visualVerdict, { depicts: 'torch', reference: shown, blind: { ...shown, head: repo.headA, answers: ['A torch.', 'A torch.', 'A torch.'], need: 2 } });
  fs.writeFileSync(ledger, JSON.stringify(data));
  routeHold(f, repo, headB);
  assertCarried(f, repo.headA, headB);
  assert.equal(f.card().visualVerdict.blind.head, headB);
  assert.equal(hasValidVisualPass(f.card(), headB, undefined).ok, true, 'the moved PASS holds on its own at the new head');
});

test('a done that moves the card to the worker\'s own rebased branch keeps the PASS, and a changed branch voids it', (t) => {
  for (const changed of [false, true]) {
    const repo = makeRepo(t);
    let headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
    if (changed) headB = repo.commit('Assets/Scripts/Extra.cs', 'class Extra {}\n');
    const f = setupFloor(t, repo, { branch: 'oz/carry' });
    git(repo.dir, 'branch', 'oz/carry', repo.headA);
    f.hive.followDoneBranch('carry', BRANCH, 'wally', f.card());
    assert.equal(f.card().branch, BRANCH);
    if (!changed) { assertCarried(f, repo.headA, headB); continue; }
    assert.equal(f.card().visualVerdict, undefined);
    assert.equal(f.logRows('visual-verdict-voided')[0]?.cause, 'head-moved');
  }
});

test('the done gate accepts a carried PASS and Camp records it on the card', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const f = setupFloor(t, repo);
  const msg = { from: 'wally', to: 'boss', act: 'done', subject: 'carry: done', body: `Branch ${BRANCH} @ ${headB}`, cardId: 'carry' };
  const result = handleHarnessFfMerge('wally', msg, [f.card()], { repos: { GT: repo.dir } });
  assert.ok(result && !result.visualVerdictMissing, `the visual gate must pass: ${JSON.stringify(result)}`);
  assert.deepEqual(result.visualCarried, { from: repo.headA, to: headB }, JSON.stringify(result));
  // The evaluation runs in the merge child: only what survives JSON reaches Camp.
  f.hive.presetFfResult = { result: JSON.parse(JSON.stringify(result)) };
  f.hive.autoFfMergeOnDone('wally', msg, undefined, false);
  f.hive.routeOnce(); // ends the ledger batch the done opened, so its card edits land in tasks.json
  assertCarried(f, repo.headA, headB);
});

test('a Boss close accepts a carried PASS, and its own note does not drop the carried one', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const f = setupFloor(t, repo);
  const { plan } = f.hive.planTaskEdit('boss', 'task-patch', { id: 'carry', status: 'done', result: 'merged', notesAppend: 'closing now' });
  assert.equal(plan.ok, true, plan.reason);
  assertCarried(f, repo.headA, headB);
  const planned = notesOf(plan.patch);
  assert.match(planned, /closing now/);
  assert.match(planned, NOTE);
});

test('ask_lime accepts a carried PASS, and the ask records it on the card', (t) => {
  const repo = makeRepo(t);
  const headB = repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const f = setupFloor(t, repo);
  const res = askLime({
    hiveRoot: f.hiveDir, agentId: 'boss', cardId: 'carry', kind: 'decision', answers: 'yes_no',
    questionMd: '**Approve the torch?**',
    onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: BRANCH, target: TARGET, head: headB },
    writeFileFn: () => {}
  });
  assert.equal(res.ok, true, res.error);
  const out = f.hive.applyTaskMessage('boss', 'task-patch', res.patchPayload.body);
  assert.equal(out.ok, true, out.reason);
  assertCarried(f, repo.headA, headB);
});

test('compareRebase tells a reorder from a changed patch, and a scope leaves generated files out', (t) => {
  const repo = makeRepo(t);
  const [torch, sprite, code] = BRANCH_STEPS;
  const kind = (tip, scope) => compareRebase(repo.dir, repo.headA, tip, TARGET, approvedGit, scope).kind;
  assert.equal(kind(repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n')), 'same-patches');
  assert.equal(kind(repo.rewrite([sprite, torch, code])), 'clean-rebase');
  assert.equal(kind(repo.rewrite([[TORCH, 'prefab-v2\n'], sprite, code])), 'different');
  const withDll = repo.rewrite([...BRANCH_STEPS, ['Plugins/Built.dll', SPRITE_V1]]);
  assert.equal(kind(withDll), 'different');
  assert.equal(kind(withDll, { pathspec: GENERATED_PATHSPEC }), 'same-patches');
});

test('a PASS on a branch of only undrawn files survives a rebase and one more, and a drawn commit after it voids it', (t) => {
  const repo = makeRepo(t);
  const judged = repo.rewrite([['docs/notes.md', 'words\n'], ['test/flame.test.cjs', 'check\n']]);
  const f = setupFloor(t, repo, {}, { head: judged });
  const at = (head) => hasValidVisualPass(f.card(), head, { repo: repo.dir, target: TARGET });
  repo.rebaseOnto(AI_SCRIPT, 'class Ai { int x; }\n');
  const headB = repo.commit('.claude/rules/direction.md', 'words\n');
  assert.deepEqual(at(headB).carried, { from: judged, to: headB });
  // The code review comparison names no scope, so an empty range still tells it nothing.
  assert.equal(compareRebase(repo.dir, TARGET, TARGET, TARGET, approvedGit).kind, 'unreadable');
  const drawn = repo.commit(SCRIPT, script({ 2: 'float glow = 2;' }));
  assert.match(at(drawn).reason, /the patches past master are not the ones Snivy judged/);
});
