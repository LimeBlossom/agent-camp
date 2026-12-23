'use strict';

require('../test-support/fixture-identity.cjs');
// Card task-20261205200646-1972: art cards always run hard (Lime 2026-12-05: "felt requires hard").
const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { currentStep, cardSteps } = loadTs('src/shared/cardSteps.ts');
const { isArtCard, artDifficultyError, namesArtWork, artCodeKindError } = loadTs('src/shared/workKind.ts');
const { cardWalkFields, tierWalk } = loadTs('src/shared/modelTiers.ts');

const create = (body) => planTaskMessage({ act: 'task-create', body: { title: 'Bag of Bricks icon', project: 'PokeCamp', ...HARM, ...body }, sender: 'god', isBoss: true, tasks: [], now: '2026-12-05T20:00:00Z' });
const patch = (card, body) => planTaskMessage({ act: 'task-patch', body: { id: 'a', ...body }, sender: 'god', isBoss: true, tasks: [{ id: 'a', title: 'T', status: 'todo', dependsOn: [], ...card }], now: '2026-12-05T20:00:00Z' });

test('isArtCard: an art kind or an art step; art words alone only hint (card art-keyword-false-hit)', () => {
  assert.equal(isArtCard({ kind: 'splat' }), true);
  assert.equal(isArtCard({ kind: 'code', steps: [{ title: 'tests', kind: 'code' }, { title: 'icon', kind: 'image-making' }] }), true);
  assert.equal(isArtCard({ kind: 'code', project: 'WWR', title: 'Felt icon for the bag' }), false, 'words never make a card art');
  assert.equal(namesArtWork({ project: 'WWR', title: 'Felt icon for the bag' }), true);
  assert.equal(namesArtWork({ project: 'ChillSeekers', description: 'a new sprite sheet' }), true);
  assert.equal(namesArtWork({ project: 'PokeCamp', ...HARM, title: 'felt icon' }), false, 'other projects: no hint');
  assert.equal(isArtCard({ kind: 'code', project: 'WWR', title: 'fix the build' }), false);
});

test('create: a lower difficulty on an art card is refused with Lime\'s ruling; no difficulty becomes hard', () => {
  const r = create({ kind: 'splat', difficulty: 'normal' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /felt requires hard/);
  assert.equal(create({ kind: 'splat', difficulty: 'easy' }).ok, false);
  const ok = create({ kind: 'splat' });
  assert.equal(ok.ok, true);
  assert.equal(ok.card.difficulty, 'hard');
  assert.equal(create({ kind: 'splat', difficulty: 'hard' }).ok, true);
  assert.equal(create({ kind: 'code', difficulty: 'normal' }).ok, true, 'a code card is untouched');
  assert.equal(create({ kind: 'code', project: 'WWR', kindReason: 'engine fix', title: 'felt shader', difficulty: 'normal' }).ok, true);
});

test('create: any step of an art card at a lower difficulty is refused; steps without one run hard', () => {
  const low = create({ kind: 'code', steps: [{ title: 'tests', kind: 'code' }, { title: 'icon', kind: 'splat', difficulty: 'easy' }] });
  assert.equal(low.ok, false);
  assert.match(low.reason, /felt requires hard/);
  const ok = create({ kind: 'code', steps: [{ title: 'tests', kind: 'code' }, { title: 'icon', kind: 'splat' }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.card.difficulty, 'hard');
});

test('patch: lowering difficulty or a step on an art card is refused; an unrelated edit raises it to hard', () => {
  assert.equal(patch({ kind: 'splat', difficulty: 'hard' }, { difficulty: 'normal' }).ok, false);
  assert.equal(patch({ kind: 'splat', difficulty: 'hard' }, { steps: [{ title: 'tests', kind: 'code' }, { title: 'x', kind: 'splat', difficulty: 'easy' }] }).ok, false);
  assert.equal(patch({ kind: 'splat', difficulty: 'hard' }, { steps: [{ title: 'tests', kind: 'code', difficulty: 'easy' }, { title: 'x', kind: 'splat' }] }).ok, true, 'a low tests step is allowed');
  assert.equal(patch({ kind: 'code', difficulty: 'normal' }, { kind: 'splat' }).patch.difficulty, 'hard', 'turning a card into art raises it');
  assert.equal(patch({ kind: 'splat', difficulty: 'normal' }, { priority: 'high' }).patch.difficulty, 'hard');
  assert.equal(patch({ kind: 'splat', difficulty: 'hard' }, { priority: 'high' }).patch.difficulty, undefined, 'already hard: nothing added');
  const stored = { kind: 'splat', steps: [{ title: 'tests', kind: 'code' }, { title: 'x', kind: 'splat', difficulty: 'easy' }] };
  for (const b of [{ priority: 'high' }, { status: 'doing' }, { title: 'T2' }]) assert.equal(patch(stored, b).ok, true, 'unrelated patch on stored low step: ' + JSON.stringify(b));
  assert.equal(patch(stored, { difficulty: 'easy' }).ok, false, 'sending a low difficulty is still refused');
  assert.equal(patch({ kind: 'code', difficulty: 'normal' }, { difficulty: 'easy' }).ok, true);
});

test('an art card\'s default tests step runs normal, its art step hard, whatever the card says', () => {
  const c = { kind: 'splat', difficulty: 'easy', tests: true };
  const cur = currentStep(c);
  assert.equal(cur.tests, true);
  assert.equal(cur.difficulty, 'normal');
  assert.equal(currentStep({ kind: 'code', difficulty: 'normal' }).difficulty, 'normal');
  assert.equal(currentStep({ kind: 'splat', steps: [{ title: 'tests', kind: 'code', difficulty: 'easy' }, { title: 'x', kind: 'splat' }] }).difficulty, 'easy', 'a step\'s own difficulty wins');
  assert.equal(currentStep({ kind: 'splat', difficulty: 'normal' }).difficulty, 'hard', 'no tests step: the art step runs hard');
  assert.equal(currentStep({ kind: 'splat', tests: false, difficulty: 'normal' }).tests, false);
  assert.deepEqual(cardSteps(c).map((s) => s.kind), ['code', 'splat']);
  assert.deepEqual(cardSteps({ kind: 'splat' }).map((s) => s.kind), ['splat'], 'no tests step unless tests: true');
});

const ready = (card, files) => planTaskMessage({
  act: 'task-patch', body: { id: 'a', testsReady: { branch: 'w/a', worktree: '/wt', head: 'abc1234', uncovered: [] } },
  sender: 'grookey', isBoss: false, now: 'x', headOnBranch: () => 'abc1234abc1234abc1234abc1234abc1234abc12', branchFiles: () => files,
  tasks: [{ id: 'a', title: 'T', status: 'doing', assignee: 'grookey', dependsOn: [], ...card }]
});

test('testsReady on an art card whose diff adds art outputs is refused: art goes in the art step', () => {
  const r = ready({ kind: 'splat', tests: true, difficulty: 'hard' }, ['test/icon.test.cjs', 'Assets/Art/Icons/bag_of_bricks.png']);
  assert.equal(r.ok, false);
  assert.match(r.reason, /art goes in the art step/);
  assert.match(r.reason, /bag_of_bricks\.png/);
  assert.equal(ready({ kind: 'splat', tests: true, difficulty: 'hard' }, ['test/icon.test.cjs', 'src/icon.ts']).ok, true, 'tests only: passes');
  assert.equal(ready({ kind: 'code', difficulty: 'normal' }, ['Assets/Art/Icons/x.png']).ok, true, 'a code card may ship pngs');
});

test('code card with non-empty kindReason on WWR/HoverboardHostile/ChillSeekers is not art even when naming felt/splat/sprite', () => {
  const codeWithReason = { kind: 'code', kindReason: 'FeltGoblins.Stack null check; no art is made', project: 'WWR', title: 'FeltGoblins.Stack returns null', difficulty: 'normal' };
  assert.equal(isArtCard(codeWithReason), false);
  assert.equal(artDifficultyError(codeWithReason), undefined);
  assert.equal(create(codeWithReason).ok, true);

  const noReason = { kind: 'code', project: 'WWR', title: 'Felt icon: goblin stack returns null', difficulty: 'normal' };
  assert.equal(isArtCard(noReason), false, 'words never make a card art');
  assert.equal(artDifficultyError(noReason), undefined);
  assert.match(artCodeKindError(noReason), /kindReason/, 'kind code naming felt with no steps still needs a reason');

  const emptyReason = { kind: 'code', kindReason: '   ', project: 'WWR', title: 'Felt icon: goblin stack returns null', difficulty: 'normal' };
  assert.equal(isArtCard(emptyReason), false);
  assert.match(artCodeKindError(emptyReason), /kindReason/);

  const artKindWithReason = { kind: 'splat', kindReason: 'some reason', project: 'WWR', title: 'FeltGoblins', difficulty: 'normal' };
  assert.equal(isArtCard(artKindWithReason), true);
  assert.match(artDifficultyError(artKindWithReason), /felt requires hard/);

  const artStepWithReason = { kind: 'code', kindReason: 'some reason', project: 'WWR', steps: [{ title: 'tests', kind: 'code' }, { title: 'felt', kind: 'image-making' }], difficulty: 'normal' };
  assert.equal(isArtCard(artStepWithReason), true);

  const fields = cardWalkFields(codeWithReason);
  assert.equal(fields.difficulty, 'normal');
  const walk = tierWalk('medium', fields.difficulty, fields.escalation, fields.step?.kind);
  assert.equal(walk[0], 'medium', 'case (a) starts on medium, not strong: ' + JSON.stringify(walk));
});

test('namesArtWork matches whole words only: splatter, feltlike and prose "felt" are not art by name', () => {
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Splatter the goblin' }), false);
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'feltlike padding' }), false);
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', description: 'I felt the old flow was slow' }), false, 'prose felt is not an art card');
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Felt icon for the bag' }), true, 'felt beside icon is art');
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Splat export for the goblin' }), true);
});

test('namesArtWork: a slash token is prose only when every segment is an art word (card 2019 rework)', () => {
  const card = (title) => ({ kind: 'code', project: 'WWR', title, difficulty: 'normal' });
  assert.equal(namesArtWork(card('splat/sprite work')), true, 'splat/sprite: both segments art, prose');
  assert.equal(namesArtWork(card('felt/splat')), true, 'felt/splat: both segments art, prose');
  assert.equal(namesArtWork(card('Move Tools/splat to archive')), false, 'Tools/splat: a folder path, stripped');
  assert.equal(namesArtWork(card('Tidy Tools/SplatSprites/concepts')), false, 'a folder path with art words, stripped');
  assert.equal(namesArtWork(card('Commit Assets/Sprites/x.png')), false, 'a file path under an art folder, stripped');
});

test('a path naming splat/sprite is housekeeping, not art by name (card 2019)', () => {
  const t = 'WWR: 10 untracked concept PNGs (Tools/SplatSprites/concepts + renders) need committing or moving';
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: t }), false);
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Move files', description: 'git mv Tools/splat/concepts Assets/Art/Sprites/old' }), false);
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Commit Assets\\Art\\sprites\\x.png' }), false);
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Tune the splat export', description: 'files in Tools/x/y' }), true, 'real art words outside a path still count');
  assert.equal(isArtCard({ kind: 'splat', project: 'WWR', title: t }), true, 'an art kind stays art');
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Fix the splat/sprite export' }), true, 'a lone slash between art words is prose, not a path');
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Move splat/sprite.png aside' }), false, 'a file path stays housekeeping');
});

test('a keyword that appears only in the description still names art work on a WWR card', () => {
  assert.equal(namesArtWork({ kind: 'code', project: 'WWR', title: 'Bag of bricks', description: 'draw the felt icon at 64px' }), true);
});

test('testsReady on a non-tests step of an art card is not refused for its art', () => {
  const card = { kind: 'splat', difficulty: 'hard', steps: [{ title: 'Icon art', kind: 'splat' }] };
  assert.equal(currentStep(card).tests, false, 'fixture: the current step is not the tests step');
  const files = ['Assets/Art/Icons/bag_of_bricks.png'];
  assert.equal(ready(card, files).ok, true);
});

test('testsReady art refusal lists the first five files and counts the rest', () => {
  const files = ['test/icon.test.cjs', ...[1, 2, 3, 4, 5, 6, 7].map((n) => `Assets/Art/Icons/icon${n}.png`)];
  const r = ready({ kind: 'splat', tests: true, difficulty: 'hard' }, files);
  assert.equal(r.ok, false);
  assert.match(r.reason, /icon1\.png, Assets\/Art\/Icons\/icon2\.png/);
  assert.match(r.reason, /icon5\.png and 2 more/);
  assert.doesNotMatch(r.reason, /icon6\.png/);
});

test('testsReady art guard reads the real git diff: lime/local moved past the branch, and git cannot answer', () => {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'art-hard-git-'));
  const sh = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  try {
    sh(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'README'), 'base\n');
    sh(['add', 'README']); sh(['commit', '-q', '-m', 'base']);
    sh(['branch', 'lime/local']);
    sh(['checkout', '-q', '-b', 'w/art']);
    fs.mkdirSync(path.join(repo, 'Assets/Art/Icons'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'Assets/Art/Icons/bag_of_bricks.png'), 'png');
    fs.writeFileSync(path.join(repo, 'icon.test.cjs'), 'x\n');
    sh(['add', '-A']); sh(['commit', '-q', '-m', 'tests and art']);
    const head = sh(['rev-parse', 'HEAD']);
    sh(['checkout', '-q', 'lime/local']);
    sh(['merge', '-q', '--ff-only', 'w/art']);
    sh(['checkout', '-q', 'main']);
    const t = { branch: 'w/art', worktree: repo, head: head.slice(0, 9), uncovered: [] };
    const body = { id: 'a', testsReady: t };
    const card = { kind: 'splat', difficulty: 'hard', steps: [{ title: 'tests', kind: 'code' }, { title: 'icon', kind: 'splat' }] };
    const run = (worktree) => planTaskMessage({
      act: 'task-patch', body: { ...body, testsReady: { ...t, worktree } }, sender: 'grookey', isBoss: false, now: 'x',
      tasks: [{ id: 'a', title: 'T', status: 'doing', assignee: 'grookey', dependsOn: [], ...card }]
    });
    const r = run(repo);
    assert.equal(r.ok, false, 'lime/local past the branch: the art still counts');
    assert.match(r.reason, /art goes in the art step/);
    assert.match(r.reason, /bag_of_bricks\.png/);
    const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'art-hard-git-lone-'));
    try {
      const sh2 = (args) => execFileSync('git', ['-C', lone, ...args], { encoding: 'utf8' }).trim();
      sh2(['init', '-q', '-b', 'w/art']);
      fs.writeFileSync(path.join(lone, 'icon.test.cjs'), 'x\n');
      sh2(['add', '-A']); sh2(['commit', '-q', '-m', 'tests']);
      const loneHead = sh2(['rev-parse', 'HEAD']);
      const gone = planTaskMessage({
        act: 'task-patch', body: { id: 'a', testsReady: { branch: 'w/art', worktree: lone, head: loneHead.slice(0, 9), uncovered: [] } }, sender: 'grookey', isBoss: false, now: 'x',
        tasks: [{ id: 'a', title: 'T', status: 'doing', assignee: 'grookey', dependsOn: [], ...card }]
      });
      assert.equal(gone.ok, false, 'git cannot answer (no base branch): fail closed');
      assert.match(gone.reason, /cannot read the diff/);
    } finally {
      fs.rmSync(lone, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('namesArtWork: punctuation touching a slash token does not make it a path (card 2077)', () => {
  const card = (title) => ({ kind: 'code', project: 'WWR', title, difficulty: 'normal' });
  assert.equal(namesArtWork(card('Tune splat/sprite.')), true, 'trailing period is prose');
  assert.equal(namesArtWork(card('Tune (splat/sprite)')), true, 'parentheses are prose');
  assert.equal(namesArtWork(card('Tune "splat/sprite", then ship')), true, 'quotes and a comma are prose');
  assert.equal(namesArtWork(card('Tune splat/sprite.png')), false, 'a file path stays housekeeping');
});

test('namesArtWork: any backslash token is a path, even when every segment is an art word (card 2077)', () => {
  const card = (title) => ({ kind: 'code', project: 'WWR', title, difficulty: 'normal' });
  assert.equal(namesArtWork(card('Move Assets\\Splat\\Sprites aside')), false, 'all-art backslash path');
  assert.equal(namesArtWork(card('Tune splat\\sprite')), false, 'a lone backslash between art words');
  assert.equal(namesArtWork(card('Tune (splat\\sprite).')), false, 'punctuated backslash token');
  assert.equal(namesArtWork(card('Tune splat/sprite and felt\\splat')), true, 'a forward-slash prose token still counts beside a backslash path');
});

test('code identifiers naming sprite or splat do not name art work on a WWR card (task-20261206170227-2097)', () => {
  const card = (description) => ({ kind: 'code', project: 'WWR', title: 'Footprint offset fix', description });
  assert.equal(namesArtWork(card('Call Sprite.offset() from ApplyFootprintSpriteOffset; read footprintSpriteOffset.')), false);
  assert.equal(namesArtWork(card('Change `sprite` handling in SpriteRenderer.sprite and this.sprite.offset')), false);
  assert.equal(artDifficultyError({ ...card('Sprite.offset() in ApplyFootprintSpriteOffset'), difficulty: 'normal' }), undefined);
  assert.equal(namesArtWork(card('Draw a new sprite for the boss.')), true, 'prose art words still count');
  assert.equal(namesArtWork(card('Draw a new sprite.')), true, 'a sentence-final art word is prose, not member access');
});
