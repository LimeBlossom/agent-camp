'use strict';

// Card task-20261221194517-650: harness-owned visual verdict tied to commit head and image SHA-256,
// voided on Lime non-approval, reviewer/Boss send-back, or branch head move, and enforced on
// merge asks (routeBossHold, ask_lime on_approve) and done-with-merge (handleHarnessFfMerge,
// planTaskEdit close gate, reviewAccept).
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
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { sameTreeCommitMs } = loadTs('src/main/visualVerdict.ts');
const { handleHarnessFfMerge, needsLimeApproval } = loadTs('src/main/harnessFfMerge.ts');

function git(cwd, args, envExtra) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...(envExtra || {})
    }
  }).trim();
}

function makeGitRepo(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-650-repo-'));
  t.after(() => rmTree(dir));
  git(dir, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'base'], {
    GIT_AUTHOR_DATE: '2026-12-20T10:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-20T10:00:00Z'
  });
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  const branch = opts.branch || 'wally/c650';
  git(dir, ['checkout', '-b', branch]);
  const fileA = opts.fileA || 'src/logic.cs';
  fs.mkdirSync(path.dirname(path.join(dir, fileA)), { recursive: true });
  fs.writeFileSync(path.join(dir, fileA), opts.contentA || 'class Logic {}\n');
  git(dir, ['add', fileA]);
  git(dir, ['commit', '-m', 'commit A'], {
    GIT_AUTHOR_DATE: '2026-12-20T12:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-20T12:00:00Z'
  });
  const headA = git(dir, ['rev-parse', 'HEAD']);
  const addCommitB = (fileB = fileA, contentB = 'class Logic { int x = 1; }\n') => {
    fs.mkdirSync(path.dirname(path.join(dir, fileB)), { recursive: true });
    fs.writeFileSync(path.join(dir, fileB), contentB);
    git(dir, ['add', fileB]);
    git(dir, ['commit', '-m', 'commit B'], {
      GIT_AUTHOR_DATE: '2026-12-20T14:00:00Z',
      GIT_COMMITTER_DATE: '2026-12-20T14:00:00Z'
    });
    return git(dir, ['rev-parse', 'HEAD']);
  };
  return { dir, branch, target: 'master', baseSha, headA, addCommitB };
}

function writeImageWithMtime(filePath, bytes, mtimeIso) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
  const dt = new Date(mtimeIso);
  fs.utimesSync(filePath, dt, dt);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function setupFloor(t, cards, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-650-hive-'));
  t.after(() => rmTree(home));
  const hiveDir = path.join(home, 'hive');
  const agents = {
    boss: { id: 'boss', name: 'Boss', role: 'orchestrator (boss)', isGod: true },
    snivy: { id: 'snivy', name: 'Snivy', role: 'Visual Taste Expert, Image Verification' },
    wally: { id: 'wally', name: 'Wally', role: 'Software Developer' },
    rowlet: { id: 'rowlet', name: 'Rowlet', role: 'Code Reviewer' },
    ...(opts.agents || {})
  };
  for (const id of Object.keys(agents)) {
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'outbox', '.sent'), { recursive: true });
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'outbox', '.receipts'), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  const ledgerPath = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledgerPath, JSON.stringify({ tasks: cards }));
  if (opts.projects) {
    fs.writeFileSync(path.join(hiveDir, 'projects.json'), JSON.stringify({ projects: opts.projects }));
  }
  const hive = new HiveManager(() => home);
  const readCards = () => JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).tasks;
  const card = (id = 'c650') => readCards().find((c) => c.id === id);
  const logRows = () => {
    hive.flushWritesSync();
    return logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const sendOutbox = (agentId, filename, payload) => {
    fs.writeFileSync(path.join(hiveDir, 'agents', agentId, 'outbox', filename), JSON.stringify(payload));
    hive.routeOnce();
    if (payload.receiptId) {
      const rp = path.join(hiveDir, 'agents', agentId, 'outbox', '.receipts', `${payload.receiptId}.json`);
      return fs.existsSync(rp) ? JSON.parse(fs.readFileSync(rp, 'utf8')) : null;
    }
    return null;
  };
  return { home, hiveDir, hive, card, readCards, logRows, sendOutbox };
}

function baseCard(repo, extra = {}) {
  return {
    id: 'c650',
    title: 'Brazier look',
    status: 'doing',
    kind: 'splat',
    assignee: 'wally',
    assignment: 'direct',
    priority: 'high',
    project: 'GravityTactics',
    branch: repo.branch,
    reviewPassed: {
      repo: repo.dir,
      worktree: repo.dir,
      branch: repo.branch,
      target: repo.target,
      head: repo.headA
    },
    ...extra
  };
}

function validVerdict(head, imagePath, sha256, extra = {}) {
  return {
    verdict: 'PASS',
    by: 'snivy',
    head,
    imagePath,
    imageSha256: sha256,
    at: '2026-12-20T13:00:00Z',
    question: 'Does the brazier flame read cleanly behind units?', depicts: 'none: flame effect',
    ...extra
  };
}

// Row 1
test('records harness-owned PASS verdict with sha256 when image postdates head', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'brazier-full.png');
  const expectedSha = writeImageWithMtime(img, Buffer.from('fake-png-bytes-v1'), '2026-12-20T12:30:00Z');

  const receipt = f.sendOutbox('snivy', 'vv-1.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-1',
    body: {
      id: 'c650',
      verdict: 'PASS',
      head: repo.headA,
      imagePath: img,
      question: 'Does the full still show the brazier flame cleanly?', depicts: 'none: flame effect'
    }
  });

  assert.ok(receipt, 'visual-verdict must write a receipt');
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  const v = f.card().visualVerdict;
  assert.ok(v, 'card.visualVerdict must be stored');
  assert.equal(v.verdict, 'PASS');
  assert.equal(v.by, 'snivy');
  assert.equal(v.head, repo.headA);
  assert.equal(v.imagePath, img);
  assert.equal(v.imageSha256, expectedSha);
  assert.equal(v.question, 'Does the full still show the brazier flame cleanly?');
  assert.ok(typeof v.at === 'string' && v.at.length > 0);
});

// Row 2
test('refuses PASS verdict whose image predates the head commit', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'stale-still.png');
  // Commit A is at 12:00:00Z; image mtime is 11:00:00Z (predates head commit).
  writeImageWithMtime(img, Buffer.from('stale-still-bytes'), '2026-12-20T11:00:00Z');

  const receipt = f.sendOutbox('snivy', 'vv-stale.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-stale',
    body: {
      id: 'c650',
      verdict: 'PASS',
      head: repo.headA,
      imagePath: img,
      question: 'Brazier check', depicts: 'none: flame effect'
    }
  });

  assert.ok(receipt, 'refusal must write a receipt');
  assert.equal(receipt.outcome, 'refused');
  assert.match(receipt.reason || '', /predates|before|older|commit/i);
  assert.equal(f.card().visualVerdict, undefined);
});

// Same files, commit remade later: an image taken between the two commits is accepted.
function remakeHead(repo, committerIso) {
  git(repo.dir, ['commit', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: committerIso });
  return git(repo.dir, ['rev-parse', 'HEAD']);
}

function sendBrazierPass(f, head, img, outboxName) {
  return f.sendOutbox('snivy', outboxName, {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-' + outboxName.replace(/\.json$/, ''),
    body: { id: 'c650', verdict: 'PASS', head, imagePath: img, question: 'Brazier check', depicts: 'none: flame effect' }
  });
}

test('accepts image taken after the first same-tree commit when the head was remade with the same files', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const newHead = remakeHead(repo, '2026-12-20T14:00:00Z');
  assert.notEqual(newHead, repo.headA);
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'remade-still.png');
  // Commit A is at 12:00:00Z, remade head at 14:00:00Z; image at 13:00:00Z sits between them.
  writeImageWithMtime(img, Buffer.from('remade-still-bytes'), '2026-12-20T13:00:00Z');

  const receipt = sendBrazierPass(f, newHead, img, 'vv-remade.json');
  assert.ok(receipt, 'visual-verdict must write a receipt');
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  assert.equal(f.card().visualVerdict.head, newHead);
});

test('accepts image taken after a same-tree commit that was never a branch tip', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  // Commit A (12:00Z) sits on a detached HEAD and is not in the branch's reflog; the branch is rebuilt on an empty
  // same-tree commit at 14:00Z. The image at 13:00Z shows the same files as the head.
  git(repo.dir, ['checkout', '--detach']);
  git(repo.dir, ['branch', '-D', repo.branch]);
  git(repo.dir, ['commit', '--allow-empty', '-m', 'empty remake'], {
    GIT_AUTHOR_DATE: '2026-12-20T14:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-20T14:00:00Z'
  });
  git(repo.dir, ['branch', repo.branch, 'HEAD']);
  git(repo.dir, ['checkout', repo.branch]);
  const head = git(repo.dir, ['rev-parse', 'HEAD']);
  assert.notEqual(head, repo.headA);
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'ancestor-still.png');
  writeImageWithMtime(img, Buffer.from('ancestor-still-bytes'), '2026-12-20T13:00:00Z');

  const receipt = sendBrazierPass(f, head, img, 'vv-ancestor.json');
  assert.ok(receipt, 'visual-verdict must write a receipt');
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  assert.equal(f.card().visualVerdict.head, head);
});

// A revert back to the target's tree: the target's own base commit is not this branch's work, so it must not bound the capture.
test('refuses image taken after a revert back to the target tree (target history never bounds the capture)', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  git(repo.dir, ['rm', '-q', 'Assets/Prefabs/Torch.prefab']);
  git(repo.dir, ['commit', '-m', 'revert to base'], {
    GIT_AUTHOR_DATE: '2026-12-20T14:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-20T14:00:00Z'
  });
  const revertHead = git(repo.dir, ['rev-parse', 'HEAD']);
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'revert-still.png');
  // Master's base (10:00Z) has the revert's tree; the branch's own commits are A (12:00Z) and the revert (14:00Z). Image at 13:00Z shows A's files.
  writeImageWithMtime(img, Buffer.from('revert-still-bytes'), '2026-12-20T13:00:00Z');

  const receipt = sendBrazierPass(f, revertHead, img, 'vv-revert.json');
  assert.ok(receipt, 'visual-verdict must write a receipt');
  assert.notEqual(receipt.outcome, 'applied', JSON.stringify(receipt));
});

// Target unset or unresolvable: the branch's own commits cannot be told apart from the base's, so the head's own time bounds (card 650 rework).
function revertToBase(repo) {
  git(repo.dir, ['rm', '-q', 'Assets/Prefabs/Torch.prefab']);
  git(repo.dir, ['commit', '-m', 'revert to base'], {
    GIT_AUTHOR_DATE: '2026-12-20T14:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-20T14:00:00Z'
  });
  return git(repo.dir, ['rev-parse', 'HEAD']);
}

test('target unset: sameTreeCommitMs gives no bound, so a revert back to the base files keeps the head time', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const revertHead = revertToBase(repo);
  assert.equal(sameTreeCommitMs(repo.dir, repo.branch, revertHead, undefined, undefined), null);
  assert.equal(sameTreeCommitMs(repo.dir, repo.branch, revertHead, undefined, ''), null);
});

test('refuses image older than the head when the target does not resolve and the branch was reverted to the base files', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const revertHead = revertToBase(repo);
  assert.equal(sameTreeCommitMs(repo.dir, repo.branch, revertHead, undefined, 'no-such-ref'), null);
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'no-such-ref' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'bad-target-still.png');
  writeImageWithMtime(img, Buffer.from('bad-target-bytes'), '2026-12-20T13:00:00Z');

  const receipt = sendBrazierPass(f, revertHead, img, 'vv-bad-target.json');
  assert.equal(receipt.outcome, 'refused', JSON.stringify(receipt));
  assert.match(receipt.reason || '', /predates/);
});

// A long branch lists more than spawnSync's 1 MiB default in the ancestor log; the same-tree commit must still bound the capture.
test('accepts image taken after the first same-tree commit on a branch with thousands of commits', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const startUnix = Date.parse('2026-12-20T14:00:00Z') / 1000;
  const lines = [];
  for (let i = 0; i < 10000; i++) {
    lines.push(`commit refs/heads/${repo.branch}`, `committer Test <test@example.com> ${startUnix + i} +0000`, 'data 5', 'empty');
    if (i === 0) lines.push(`from ${repo.headA}`);
    lines.push('');
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo.dir, input: lines.join('\n') + '\n', stdio: ['pipe', 'ignore', 'pipe'] });
  const head = git(repo.dir, ['rev-parse', repo.branch]);
  assert.notEqual(head, repo.headA);
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'long-history-still.png');
  // Commit A (12:00Z) has the same files as the head; the image at 13:00Z is after A and before the head (14:00Z+).
  writeImageWithMtime(img, Buffer.from('long-history-still-bytes'), '2026-12-20T13:00:00Z');

  const receipt = sendBrazierPass(f, head, img, 'vv-long-history.json');
  assert.ok(receipt, 'visual-verdict must write a receipt');
  assert.equal(receipt.outcome, 'applied', JSON.stringify(receipt));
  assert.equal(f.card().visualVerdict.head, head);
});

test('refuses image older than head when the head tree differs from the older commit', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const headB = repo.addCommitB('Assets/Prefabs/Torch.prefab', 'prefab-v2\n');
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'different-tree-still.png');
  // Commit A (12:00Z) has different files from head B (14:00Z); image at 13:00Z predates B.
  writeImageWithMtime(img, Buffer.from('different-tree-bytes'), '2026-12-20T13:00:00Z');

  const receipt = sendBrazierPass(f, headB, img, 'vv-different-tree.json');
  assert.equal(receipt.outcome, 'refused');
  assert.match(receipt.reason || '', /predates|before|older|commit/i);
  assert.equal(f.card().visualVerdict, undefined);
});

test('refuses image older than the oldest same-tree commit after a remake', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const newHead = remakeHead(repo, '2026-12-20T14:00:00Z');
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'pre-A-still.png');
  // Oldest same-tree commit A is at 12:00Z; image at 11:00Z predates it.
  writeImageWithMtime(img, Buffer.from('pre-A-bytes'), '2026-12-20T11:00:00Z');

  const receipt = sendBrazierPass(f, newHead, img, 'vv-pre-A.json');
  assert.equal(receipt.outcome, 'refused');
  assert.match(receipt.reason || '', /predates|before|older|commit/i);
  assert.equal(f.card().visualVerdict, undefined);
});

// Row 3
test('refuses visual-verdict when git log or image stat fails (fail-closed)', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  // Case A: image path does not exist (stat fails)
  const missingImg = path.join(f.hiveDir, 'research', 'c650', 'missing.png');
  const rStat = f.sendOutbox('snivy', 'vv-missing.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-missing',
    body: { id: 'c650', verdict: 'PASS', head: repo.headA, imagePath: missingImg, question: 'Missing image', depicts: 'none: flame effect' }
  });
  assert.ok(rStat, 'stat failure must write a receipt');
  assert.equal(rStat.outcome, 'refused');
  assert.equal(f.card().visualVerdict, undefined);

  // Case B: git commit-time lookup fails (corrupted/unreadable repo path in reviewPassed + projects.json)
  const badRepo = path.join(os.tmpdir(), 'md-650-nonexistent-repo-' + Date.now());
  const f2 = setupFloor(t, [baseCard(repo, {
    reviewPassed: { repo: badRepo, worktree: badRepo, branch: repo.branch, target: repo.target, head: repo.headA }
  })], { projects: { GravityTactics: { repo: badRepo, base: 'master' } } });
  const img = path.join(f2.hiveDir, 'research', 'c650', 'still.png');
  writeImageWithMtime(img, Buffer.from('img-bytes'), '2026-12-20T12:30:00Z');
  const rGit = f2.sendOutbox('snivy', 'vv-gitfail.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-gitfail',
    body: { id: 'c650', verdict: 'PASS', head: repo.headA, imagePath: img, question: 'Git fail check', depicts: 'none: flame effect' }
  });
  assert.ok(rGit, 'git failure must write a receipt');
  assert.equal(rGit.outcome, 'refused');
  assert.equal(f2.card().visualVerdict, undefined);
});

// Row 4
test('refuses visual-verdict from non-visual-reviewer or on closed or stale card', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [
    baseCard(repo, { id: 'c650' }),
    baseCard(repo, { id: 'c-done', status: 'done' })
  ], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const img = path.join(f.hiveDir, 'research', 'c650', 'still.png');
  writeImageWithMtime(img, Buffer.from('still-v1'), '2026-12-20T12:30:00Z');

  // Non-visual-reviewer sender (wally)
  const rWorker = f.sendOutbox('wally', 'vv-worker.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-worker',
    body: { id: 'c650', verdict: 'PASS', head: repo.headA, imagePath: img, question: 'Self-approve', depicts: 'none: flame effect' }
  });
  assert.ok(rWorker && rWorker.outcome === 'refused', `worker must be refused: ${JSON.stringify(rWorker)}`);
  assert.equal(f.card('c650').visualVerdict, undefined);

  // Closed card
  const rClosed = f.sendOutbox('snivy', 'vv-closed.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-closed',
    body: { id: 'c-done', verdict: 'PASS', head: repo.headA, imagePath: img, question: 'Closed card', depicts: 'none: flame effect' }
  });
  assert.ok(rClosed && rClosed.outcome === 'refused', `closed card must be refused: ${JSON.stringify(rClosed)}`);
  assert.equal(f.card('c-done').visualVerdict, undefined);

  // Stale head (does not match current branch tip)
  const headB = repo.addCommitB('Assets/Prefabs/Torch.prefab', 'prefab-v2\n');
  assert.notEqual(headB, repo.headA);
  const rStale = f.sendOutbox('snivy', 'vv-stale-head.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-stale-head',
    body: { id: 'c650', verdict: 'PASS', head: repo.headA, imagePath: img, question: 'Stale head', depicts: 'none: flame effect' }
  });
  assert.ok(rStale && rStale.outcome === 'refused', `stale head must be refused: ${JSON.stringify(rStale)}`);
  assert.equal(f.card('c650').visualVerdict, undefined);
});

// Row 5
test('refuses direct task-patch writing visualVerdict', (t) => {
  const repo = makeGitRepo(t);
  const card = baseCard(repo);
  const forged = validVerdict(repo.headA, '/tmp/x.png', 'deadbeef');
  for (const [sender, isBoss] of [['wally', false], ['snivy', false], ['boss', true]]) {
    const plan = planTaskMessage({
      act: 'task-patch',
      sender,
      isBoss,
      tasks: [card],
      now: '2026-12-20T13:00:00Z',
      body: { id: 'c650', visualVerdict: forged }
    });
    assert.equal(plan.ok, false, `${sender} must not write visualVerdict directly`);
    assert.match(plan.reason || '', /visualVerdict|harness/i);
  }
});

// Row 6
test('Lime non-approval answer on visual or merge ask voids visual PASS on same head and logs cause', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r6.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r6'), '2026-12-20T12:30:00Z');
  const q = `**Brazier look: approve the merge?**\n\n![review](${img})\n\nAnswer yes to approve.`;

  for (const answer of ['No, why is the fire sorted in front of units?', 'Make the flame smaller']) {
    const f = setupFloor(t, [baseCard(repo, {
      visualVerdict: validVerdict(repo.headA, img, sha),
      humanQA: [{ q, at: '2026-12-20T13:05:00Z', a: answer, answeredAt: '2026-12-20T13:06:00Z' }],
      approveAction: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA, q }
    })]);
    f.hive.routeHumanAnswer('c650', q, answer);
    assert.equal(f.card().visualVerdict, undefined, `answer "${answer}" must void visualVerdict`);
    const voidLog = f.logRows().find((r) => r.kind === 'visual-verdict-voided' && r.id === 'c650');
    assert.ok(voidLog, `must log visual-verdict-voided for "${answer}"`);
    assert.equal(voidLog.cause, 'lime-non-approval');
  }
});

// Row 7
test('Lime approval answer preserves visual PASS without voiding', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r7.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r7'), '2026-12-20T12:30:00Z');
  const q = `**Brazier look: approve the merge?**\n\n![review](${img})\n\nAnswer yes to approve.`;
  const f = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha),
    humanQA: [{ q, at: '2026-12-20T13:05:00Z', a: 'yes', answeredAt: '2026-12-20T13:06:00Z' }],
    approveAction: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA, q }
  })]);
  // Stub mergeApprovedCard so we isolate the preservation check from full merge execution.
  f.hive.mergeApprovedCard = () => ({ assignee: null, boss: false });

  f.hive.routeHumanAnswer('c650', q, 'yes');
  assert.equal(f.card().visualVerdict?.verdict, 'PASS');
  assert.equal(f.card().visualVerdict?.head, repo.headA);
  assert.equal(f.logRows().some((r) => r.kind === 'visual-verdict-voided'), false);
});

// Row 8
test('non-approval answer to an unrelated non-visual ask preserves visual PASS', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r8.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r8'), '2026-12-20T12:30:00Z');
  const q = 'Should we keep the old filename for the helper script?';
  const f = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha),
    humanQA: [{ q, at: '2026-12-20T13:05:00Z', a: 'keep the old filename', answeredAt: '2026-12-20T13:06:00Z' }]
  })]);

  f.hive.routeHumanAnswer('c650', q, 'keep the old filename');
  assert.equal(f.card().visualVerdict?.verdict, 'PASS');
  assert.equal(f.card().visualVerdict?.head, repo.headA);
  assert.equal(f.logRows().some((r) => r.kind === 'visual-verdict-voided'), false);
});

// Row 9
test('a reviewer send-back keeps the visual PASS, and a Boss rework voids it and logs the cause', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r9.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r9'), '2026-12-20T12:30:00Z');

  // Reviewer send-back
  const fRev = setupFloor(t, [baseCard(repo, { visualVerdict: validVerdict(repo.headA, img, sha) })]);
  const revMsg = fRev.hive.normalize({
    to: 'wally', act: 'inform', subject: 'Review send-back', body: 'Fix flame sorting',
    rework: 'c650', escalate: false
  }, 'rowlet');
  const revOut = fRev.hive.applyRework('rowlet', revMsg);
  assert.equal(revOut.ok, true, JSON.stringify(revOut));
  assert.equal(fRev.card().visualVerdict?.head, repo.headA, 'the check at the new head decides');
  assert.equal(fRev.logRows().some((r) => r.kind === 'visual-verdict-voided'), false);

  // Boss rework
  const fBoss = setupFloor(t, [baseCard(repo, { visualVerdict: validVerdict(repo.headA, img, sha) })]);
  const bossMsg = fBoss.hive.normalize({
    to: 'wally', act: 'inform', subject: 'Boss rework', body: 'Adjust torch Z offset',
    rework: 'c650', escalate: false
  }, 'boss');
  const bossOut = fBoss.hive.applyRework('boss', bossMsg);
  assert.equal(bossOut.ok, true, JSON.stringify(bossOut));
  assert.equal(fBoss.card().visualVerdict, undefined);
  const bossLog = fBoss.logRows().find((r) => r.kind === 'visual-verdict-voided' && r.id === 'c650');
  assert.ok(bossLog, 'Boss rework must log visual-verdict-voided');
  assert.equal(bossLog.cause, 'boss-rework');
});

// Row 10
test('branch head move voids prior visual PASS and logs head-moved', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r10.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r10'), '2026-12-20T12:30:00Z');
  const headB = repo.addCommitB('Assets/Prefabs/Torch.prefab', 'prefab-v2\n');

  const f = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: headB },
    bossTriage: { at: '2026-12-20T14:05:00Z', reason: "art needs Lime's approval", waitingOn: 'lime' }
  })], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  f.hive.sweepBossHolds();
  assert.equal(f.card().visualVerdict, undefined, 'moved head must void prior visualVerdict');
  const voidLog = f.logRows().find((r) => r.kind === 'visual-verdict-voided' && r.id === 'c650');
  assert.ok(voidLog, 'head move must log visual-verdict-voided');
  assert.equal(voidLog.cause, 'head-moved');
});

// Row 11
test('git failure resolving branch head preserves valid visual PASS without voiding', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r11.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r11'), '2026-12-20T12:30:00Z');
  const missingRepo = path.join(os.tmpdir(), 'md-650-missing-git-' + Date.now());

  const f = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: { repo: missingRepo, worktree: missingRepo, branch: repo.branch, target: repo.target, head: repo.headA },
    bossTriage: { at: '2026-12-20T14:05:00Z', reason: "art needs Lime's approval", waitingOn: 'lime' }
  })], { projects: { GravityTactics: { repo: missingRepo, base: 'master' } } });

  f.hive.sweepBossHolds();
  assert.equal(f.card().visualVerdict?.verdict, 'PASS', 'transient git failure must preserve visualVerdict');
  assert.equal(f.card().visualVerdict?.head, repo.headA);
  assert.equal(f.logRows().some((r) => r.kind === 'visual-verdict-voided'), false);
});

// Row 12
test('unreadable branch head fails closed across routeBossHold, reviewAccept, handleHarnessFfMerge, and planTaskEdit', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r12.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r12'), '2026-12-20T12:30:00Z');
  const missingRepo = path.join(os.tmpdir(), 'md-650-unreadable-git-' + Date.now());
  const badSource = { repo: missingRepo, worktree: missingRepo, branch: repo.branch, target: repo.target, head: repo.headA };

  // 1) routeBossHold must refuse (no Lime ask) when branch head cannot be resolved
  const fHold = setupFloor(t, [baseCard(repo, {
    brief: `Still: ${img}`,
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: badSource
  })], { projects: { GravityTactics: { repo: missingRepo, base: 'master' } } });
  fHold.hive.routeBossHold('c650', 'approval', { reason: 'art needs approval', source: badSource });
  assert.ok(!fHold.card().humanQA?.length, 'routeBossHold must not open a Lime ask when branch head is unreadable');

  // 2) ask_lime on_approve: an unreadable tip is refused by its tip read before the visual gate (not a card-650 path).

  // 3) reviewAccept must not merge or ask Lime when branch head is unreadable
  const fRev = setupFloor(t, [baseCard(repo, {
    brief: `Still: ${img}`,
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: badSource
  })], { projects: { GravityTactics: { repo: missingRepo, base: 'master' } } });
  let replayed = false;
  fRev.hive.replayReviewedDone = () => { replayed = true; };
  fRev.hive.reviewAccept(
    fRev.card(),
    { id: 'rev-1', reviewOf: { card: 'c650', ...badSource } },
    { card: 'c650', head: repo.headA, verdict: 'accept', fixes: [], escalate: false, coverage: { covered: [], gaps: [] }, leftovers: [] },
    'rowlet'
  );
  assert.equal(replayed, false, 'reviewAccept must fail closed when branch head is unreadable');
  assert.ok(!fRev.card().humanQA?.length, 'reviewAccept must not ask Lime when branch head is unreadable');

  // 4) handleHarnessFfMerge: a code card touching a prefab in a real repo reaches the visual gate, where only the tip read fails.
  const ffCard = baseCard(repo, {
    kind: 'code',
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  });
  const tipReads = new Set([`refs/heads/${repo.branch}`, repo.branch]);
  const tipBlindGit = (cwd, args, input) => {
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args.length === 3 && tipReads.has(args[2])) return { status: 1, stdout: '', stderr: 'fatal: unreadable' };
    try {
      return { status: 0, stdout: execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }), stderr: '' };
    } catch (e) {
      return { status: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
    }
  };
  const ffOut = handleHarnessFfMerge(
    'wally',
    { act: 'done', subject: 'c650: done', body: `Branch ${repo.branch} @ ${repo.headA}`, cardId: 'c650' },
    [ffCard],
    { repos: { GT: repo.dir }, git: tipBlindGit }
  );
  assert.ok(ffOut, 'handleHarnessFfMerge must return a gate decision');
  assert.equal(ffOut.ok, false, `unreadable tip must not merge: ${JSON.stringify(ffOut)}`);
  assert.equal(ffOut.visualVerdictMissing, true, `the visual gate itself must refuse: ${JSON.stringify(ffOut)}`);
  assert.match(ffOut.reason || '', /unreadable/);

  // 5) planTaskEdit close gate must refuse done-with-merge when branch head is unreadable
  const fEdit = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: badSource
  })], { projects: { GravityTactics: { repo: missingRepo, base: 'master' } } });
  const edit = fEdit.hive.planTaskEdit('boss', 'task-patch', { id: 'c650', status: 'done', result: 'merged' });
  assert.equal(edit.plan.ok, false, 'planTaskEdit close gate must fail closed when branch head is unreadable');
});

// Row 13
test('handleHarnessFfMerge refuses done-with-merge when PASS is for head A and branch is at head B', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r13.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r13'), '2026-12-20T12:30:00Z');
  const headB = repo.addCommitB('Assets/Prefabs/Torch.prefab', 'prefab-v2\n');

  // A code card whose diff touches a prefab: an art kind is already held for review on a worker done, so the visual gate alone decides here.
  const card = baseCard(repo, {
    kind: 'code',
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: headB },
    humanQA: [{ q: `![still](${img}) approve?`, a: 'yes', at: '2026-12-20T14:10:00Z', answeredAt: '2026-12-20T14:11:00Z' }]
  });

  const out = handleHarnessFfMerge(
    'wally',
    { act: 'done', subject: 'c650: done at B', body: `Branch ${repo.branch} @ ${headB}`, cardId: 'c650' },
    [card],
    { repos: { GT: repo.dir } }
  );
  assert.ok(out, 'handleHarnessFfMerge must return a gate decision');
  assert.equal(out.ok, false, `PASS at head A must not satisfy done-with-merge at head B: ${JSON.stringify(out)}`);
  assert.match(out.reason || '', /visual|verdict|snivy|PASS/i);
});

// Row 14
test('planTaskEdit close gate refuses done-with-merge when PASS is for head A and branch is at head B', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r14.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r14'), '2026-12-20T12:30:00Z');
  const headB = repo.addCommitB('Assets/Prefabs/Torch.prefab', 'prefab-v2\n');

  const f = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha),
    reviewPassed: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: headB },
    humanQA: [{ q: `![still](${img}) approve?`, a: 'yes', at: '2026-12-20T14:10:00Z', answeredAt: '2026-12-20T14:11:00Z' }]
  })], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  const edit = f.hive.planTaskEdit('boss', 'task-patch', { id: 'c650', status: 'done', result: 'closing at head B' });
  assert.equal(edit.plan.ok, false, 'planTaskEdit close gate must refuse done-with-merge when PASS is only for head A');
  assert.match(edit.plan.reason || '', /visual|verdict|snivy|PASS/i);
});

// Row 15
test('reviewAccept refuses merge when visual card has no valid PASS at current head', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r15.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  writeImageWithMtime(img, Buffer.from('still-r15'), '2026-12-20T12:30:00Z');

  const f = setupFloor(t, [baseCard(repo, {
    brief: `Done. ![still](${img})`,
    // Even if Lime previously said yes, without a valid Snivy PASS at headA, reviewAccept must not merge.
    humanQA: [{ q: `![still](${img}) approve?`, a: 'yes', at: '2026-12-20T12:40:00Z', answeredAt: '2026-12-20T12:41:00Z' }]
  })], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  let replayed = false;
  f.hive.replayReviewedDone = () => { replayed = true; };
  f.hive.reviewAccept(
    f.card(),
    { id: 'rev-1', reviewOf: { card: 'c650', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA } },
    { card: 'c650', head: repo.headA, verdict: 'accept', fixes: [], escalate: false, coverage: { covered: [], gaps: [] }, leftovers: [] },
    'rowlet'
  );
  assert.equal(replayed, false, 'reviewAccept must not replay merge without valid visual PASS');
  assert.match(JSON.stringify(f.card()), /Snivy|visual verdict|full still/i);
});

// Row 16
test('FAIL verdict at the current head refuses merge ask and done-with-merge', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r16.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r16'), '2026-12-20T12:30:00Z');
  const failVerdict = validVerdict(repo.headA, img, sha, { verdict: 'FAIL' });

  // 1) routeBossHold refuses merge ask
  const fHold = setupFloor(t, [baseCard(repo, { brief: `![still](${img})`, visualVerdict: failVerdict })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  fHold.hive.routeBossHold('c650', 'approval', {
    reason: 'art needs approval',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  });
  assert.ok(!fHold.card().humanQA?.length, 'FAIL verdict must not produce a Lime merge ask');

  // 2) ask_lime on_approve refuses
  const askRes = askLime({
    hiveRoot: fHold.hiveDir,
    agentId: 'boss',
    cardId: 'c650',
    kind: 'decision',
    questionMd: `**Approve?** ![still](${img})`,
    onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA },
    resolveHeadFn: () => repo.headA
  });
  assert.equal(askRes.ok, false, 'ask_lime on_approve must refuse FAIL verdict');

  // 3) handleHarnessFfMerge refuses
  const ffOut = handleHarnessFfMerge(
    'wally',
    { act: 'done', subject: 'c650: done', body: `Branch ${repo.branch} @ ${repo.headA}`, cardId: 'c650' },
    [baseCard(repo, {
      visualVerdict: failVerdict,
      humanQA: [{ q: `![still](${img}) approve?`, a: 'yes', at: '2026-12-20T13:10:00Z', answeredAt: '2026-12-20T13:11:00Z' }]
    })],
    { repos: { GT: repo.dir } }
  );
  assert.ok(ffOut && ffOut.ok === false, 'handleHarnessFfMerge must refuse FAIL verdict');

  // 4) planTaskEdit close gate refuses
  const edit = fHold.hive.planTaskEdit('boss', 'task-patch', { id: 'c650', status: 'done', result: 'closing' });
  assert.equal(edit.plan.ok, false, 'planTaskEdit must refuse FAIL verdict');
});

// Row 17
test('routeBossHold refuses merge ask without valid PASS and routes fixed instruction to worker', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r17.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  writeImageWithMtime(img, Buffer.from('still-r17'), '2026-12-20T12:30:00Z');

  const f = setupFloor(t, [baseCard(repo, { brief: `Done. ![still](${img})` })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  const routed = f.hive.routeBossHold('c650', 'approval', {
    reason: 'art needs approval',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  });
  assert.equal(routed, true);
  assert.ok(!f.card().humanQA?.length, 'must not open a Lime ask without valid PASS');
  assert.match(JSON.stringify(f.card()), /full still/i);
  assert.match(JSON.stringify(f.card()), /Snivy/i);
  assert.ok(f.logRows().some((r) => r.kind === 'boss-hold-refused' && r.id === 'c650' && r.why === 'no-visual-verdict'));
});

// Row 18
test('ask_lime on_approve refuses merge ask for visual card without valid PASS at resolved tip', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r18.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  writeImageWithMtime(img, Buffer.from('still-r18'), '2026-12-20T12:30:00Z');

  const f = setupFloor(t, [baseCard(repo)]);
  const res = askLime({
    hiveRoot: f.hiveDir,
    agentId: 'boss',
    cardId: 'c650',
    kind: 'decision',
    questionMd: `**Approve brazier?** ![still](${img})`,
    onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA },
    resolveHeadFn: () => repo.headA
  });
  assert.equal(res.ok, false, 'ask_lime on_approve must refuse visual card with no PASS');
  assert.match(res.error || '', /visual|verdict|Snivy|PASS/i);
});

// Row 19
test('ask_lime on_approve refuses stale head A when branch moved to head B even if PASS exists for A', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r19.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from('still-r19'), '2026-12-20T12:30:00Z');
  const headB = repo.addCommitB('Assets/Prefabs/Torch.prefab', 'prefab-v2\n');

  const f = setupFloor(t, [baseCard(repo, {
    visualVerdict: validVerdict(repo.headA, img, sha)
  })]);
  // Boss passes stale on_approve head A (or omits head while branch is at B)
  const resStale = askLime({
    hiveRoot: f.hiveDir,
    agentId: 'boss',
    cardId: 'c650',
    kind: 'decision',
    questionMd: `**Approve brazier?** ![still](${img})`,
    onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA },
    resolveHeadFn: () => headB
  });
  assert.equal(resStale.ok, false, 'ask_lime on_approve must refuse stale head A when branch is at head B');

  // Even when Boss passes current head B, the PASS for A must not satisfy B
  const resAtB = askLime({
    hiveRoot: f.hiveDir,
    agentId: 'boss',
    cardId: 'c650',
    kind: 'decision',
    questionMd: `**Approve brazier?** ![still](${img})`,
    onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: headB },
    resolveHeadFn: () => headB
  });
  assert.equal(resAtB.ok, false, 'ask_lime on_approve must refuse when PASS is for A and resolved tip is B');
  assert.match(resAtB.error || '', /visual|verdict|Snivy|PASS/i);
});

// Row 20
test('overwriting judged image at same head fails SHA-256 check and refuses merge ask', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), 'md-650-still-r20.png');
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const originalSha = writeImageWithMtime(img, Buffer.from('original-judged-bytes'), '2026-12-20T12:30:00Z');
  // Overwrite the image file in place at the same head after Snivy judged it.
  writeImageWithMtime(img, Buffer.from('tampered-new-capture-bytes'), '2026-12-20T12:35:00Z');

  const f = setupFloor(t, [baseCard(repo, {
    brief: `Done. ![still](${img})`,
    visualVerdict: validVerdict(repo.headA, img, originalSha)
  })], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  f.hive.routeBossHold('c650', 'approval', {
    reason: 'art needs approval',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  });
  assert.ok(!f.card().humanQA?.length, 'SHA-256 mismatch at same head must refuse Lime merge ask');
  assert.ok(f.logRows().some((r) => r.kind === 'boss-hold-refused' && r.id === 'c650' && r.why === 'no-visual-verdict'));
});

// Row 21
const bossApprovalMail = (f) => {
  const inbox = path.join(f.hiveDir, 'agents', 'boss', 'inbox');
  const names = fs.readdirSync(inbox).filter((n) => n.startsWith('approval-hold-'));
  assert.equal(names.length, 1, 'one approval mail to the Boss');
  return JSON.parse(fs.readFileSync(path.join(inbox, names[0]), 'utf8')).body;
};

test('routeBossHold lists the judged still from a valid visual PASS in the Boss mail', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo, { brief: 'Done with no inline image in brief.' })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  const judgedImg = path.join(f.hiveDir, 'research', 'c650', 'judged-brazier.png');
  const sha = writeImageWithMtime(judgedImg, Buffer.from('judged-brazier-bytes'), '2026-12-20T12:30:00Z');
  f.hive.patchTask('c650', { visualVerdict: validVerdict(repo.headA, judgedImg, sha) });

  const routed = f.hive.routeBossHold('c650', 'approval', {
    reason: 'art needs approval',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  });
  assert.equal(routed, true);
  assert.ok(!f.card().humanQA?.length, 'Camp writes no Lime ask');
  const mail = bossApprovalMail(f);
  assert.match(mail, /shots\/judged-brazier\.png/, 'the Boss mail lists the judged still');
});

// Row 22
test('cardNeedsVisualVerdict fails closed when git diff fails on a merge source', (t) => {
  const { cardNeedsVisualVerdict } = loadTs('src/main/visualVerdict.ts');
  const card = {
    id: 'c650',
    kind: 'code',
    project: 'GravityTactics',
    branch: 'wally/c650'
  };
  // The repo folder exists but git fails in it: infra-unknown, so the gate fails closed.
  const source = { repo: os.tmpdir(), worktree: os.tmpdir(), branch: 'wally/c650', target: 'master', head: 'a'.repeat(40) };
  const failingGit = () => ({ ok: false, out: 'fatal: bad revision' });
  assert.equal(cardNeedsVisualVerdict(card, source, failingGit), true, 'git diff failure must fail closed (true)');
});

// Row 23
test('code card touching prefab with no verdict at current head routes to worker not Lime', (t) => {
  // Card 1952 regression: a code card touching Assets/Prefabs/Torch.prefab, reviewer accepted, no verdict at current head.
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'brazier-z-fix\n' });
  const f = setupFloor(t, [baseCard(repo, {
    id: 'task-1952',
    kind: 'code',
    brief: 'Updated Torch.prefab Z offset.'
  })], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  let replayed = false;
  f.hive.replayReviewedDone = () => { replayed = true; };
  f.hive.reviewAccept(
    f.card('task-1952'),
    { id: 'rev-1952', reviewOf: { card: 'task-1952', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA } },
    { card: 'task-1952', head: repo.headA, verdict: 'accept', fixes: [], escalate: false, coverage: { covered: [], gaps: [] }, leftovers: [] },
    'rowlet'
  );
  assert.equal(replayed, false, 'must not merge without Snivy PASS');
  assert.ok(!f.card('task-1952').humanQA?.length, 'must not ask Lime without Snivy PASS');
  assert.equal(f.card('task-1952').status, 'todo', 'must route back to worker');
  assert.match(JSON.stringify(f.card('task-1952')), /Snivy|full still/i);
});

// Row 24
test('cs-only code card with prior image humanQA ask requires visual PASS at current head', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Scripts/BrazierZ.cs', contentA: 'class BrazierZ {}\n' });
  const prevImg = path.join(os.tmpdir(), 'md-650-prev-ask.png');
  t.after(() => { try { fs.unlinkSync(prevImg); } catch {} });
  writeImageWithMtime(prevImg, Buffer.from('prev-ask-bytes'), '2026-12-20T11:00:00Z');

  const f = setupFloor(t, [baseCard(repo, {
    id: 'task-1952-cs',
    kind: 'code',
    brief: 'Updated BrazierZ.cs sorting.',
    humanQA: [{ q: `Check brazier:\n![review](${prevImg})`, a: 'No, fire is in front of units', at: '2026-12-20T11:10:00Z', answeredAt: '2026-12-20T11:15:00Z' }]
  })], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });

  const routed = f.hive.routeBossHold('task-1952-cs', 'approval', {
    reason: 'needs Lime approval',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  });
  assert.equal(routed, true);
  assert.equal(f.card('task-1952-cs').humanQA.length, 1, 'must not open a second Lime ask without visual PASS');
  assert.ok(f.logRows().some((r) => r.kind === 'boss-hold-refused' && r.id === 'task-1952-cs' && r.why === 'no-visual-verdict'));
});

// Row 25
test('non-visual code card and dropped or review-only card bypass visual verdict gate', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Scripts/PureLogic.cs', contentA: 'class PureLogic {}\n' });

  // 1) Pure .cs code card with no prior image ask: routeBossHold issues ask without visual verdict
  const fCode = setupFloor(t, [baseCard(repo, { id: 'c-cs', kind: 'code', brief: 'Pure logic change.' })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  assert.equal(fCode.hive.routeBossHold('c-cs', 'approval', {
    reason: 'tokens higher',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  }), true);
  assert.equal(fCode.card('c-cs').approvalHandoff?.to, 'boss', 'non-visual code card must bypass visual verdict gate');

  // 2) bugFix with .cs-only diff naming a proof image: card 688 makes it wait for a PASS like any named media
  const img = path.join(fCode.hiveDir, 'research', 'c-bug', 'bug.png');
  writeImageWithMtime(img, Buffer.from('bug-shot'), '2026-12-20T12:30:00Z');
  const fBug = setupFloor(t, [baseCard(repo, { id: 'c-bug', kind: 'code', bugFix: true, brief: `Fixed. ![review](${img})` })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  assert.equal(fBug.hive.routeBossHold('c-bug', 'approval', {
    reason: 'bug fix approval',
    source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
  }), true);
  assert.equal(fBug.card('c-bug').approvalHandoff, undefined, 'a bugFix card naming media waits for a Snivy PASS');
  assert.match(JSON.stringify(fBug.card('c-bug')), /no valid Snivy visual PASS/);

  // 3) Dropped card (merge: false) closes via planTaskEdit without visual verdict
  const fDrop = setupFloor(t, [baseCard(repo, { id: 'c-drop', kind: 'splat' })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  const dropEdit = fDrop.hive.planTaskEdit('boss', 'task-patch', { id: 'c-drop', status: 'done', merge: false, result: 'dropped' });
  assert.equal(dropEdit.plan.ok, true, `dropped merge:false art card must close without visual verdict: ${JSON.stringify(dropEdit.plan)}`);

  // 4) Review-only art card without merge source: routeBossHold returns false (leaves to Boss), does not demand visualVerdict
  const fRevOnly = setupFloor(t, [{
    id: 'c-revonly', title: 'Art review', status: 'doing', kind: 'splat', assignee: 'wally', assignment: 'direct', priority: 'medium', project: 'GravityTactics'
  }]);
  assert.equal(fRevOnly.hive.routeBossHold('c-revonly', 'approval', { reason: 'art review' }), false);
  assert.equal(fRevOnly.logRows().some((r) => r.kind === 'boss-hold-refused'), false);
});

// Review send-back 1, finding 1: a .cs-only branch behind a target that gained an Assets file is not a visual card.
test('cardNeedsVisualVerdict reads only the branch side of the diff (target...ref)', (t) => {
  const { cardNeedsVisualVerdict } = loadTs('src/main/visualVerdict.ts');
  const repo = makeGitRepo(t, { fileA: 'src/logic.cs', contentA: 'class Logic {}\n' });
  git(repo.dir, ['checkout', repo.target]);
  fs.mkdirSync(path.join(repo.dir, 'Assets', 'Prefabs'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'Assets', 'Prefabs', 'Other.prefab'), 'target-side\n');
  git(repo.dir, ['add', 'Assets/Prefabs/Other.prefab']);
  git(repo.dir, ['commit', '-m', 'target gains a prefab']);
  git(repo.dir, ['checkout', repo.branch]);
  const card = { id: 'c650', kind: 'code', project: 'GravityTactics', branch: repo.branch };
  const source = { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA };
  assert.equal(cardNeedsVisualVerdict(card, source), false, 'a target-side Assets change must not make a .cs-only branch visual');
});

// Review send-back 1, finding 2: the visual refusal reaches the worker, on its card, not only the Boss.
test('a done refused for no visual PASS goes back to the worker with the capture instruction', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo, { kind: 'code', reviewPassed: undefined })], {
    projects: { GravityTactics: { repo: repo.dir, base: 'master' } }
  });
  const msg = { from: 'wally', to: 'boss', act: 'done', subject: 'c650: done', body: `Branch ${repo.branch} @ ${repo.headA}`, cardId: 'c650' };
  const result = handleHarnessFfMerge('wally', msg, [f.card()], { repos: { GT: repo.dir } });
  assert.ok(result && result.ok === false, `the gate must refuse: ${JSON.stringify(result)}`);
  f.hive.presetFfResult = { result };
  f.hive.autoFfMergeOnDone('wally', msg, undefined, false);
  f.hive.routeOnce(); // ends the ledger batch the done opened, so its card move lands in tasks.json
  const card = f.card();
  assert.equal(card.status, 'todo', 'the card goes back to its worker');
  assert.match(String(card.notes ?? ''), /Capture a full still at this head, get Snivy/);
  const bossInbox = path.join(f.hiveDir, 'agents', 'boss', 'inbox');
  const bossMail = fs.readdirSync(bossInbox).filter((n) => n.endsWith('.json')).map((n) => fs.readFileSync(path.join(bossInbox, n), 'utf8'));
  assert.ok(!bossMail.some((m) => /review pending/.test(m)), 'no Boss review-pending mail for a worker-owned capture');
});

// Review send-back 1, finding 3: a card on only the <worker>/<card id> branch records a verdict and is gated on a Boss close.
test('convention-only branch: Snivy records a verdict and a Boss close without PASS is refused', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  // projects.json's real shape is a bare list of {name, repo, base} entries (the convention branch needs the project's repo).
  const withProjects = (f) => { fs.writeFileSync(path.join(f.hiveDir, 'projects.json'), JSON.stringify([{ name: 'GravityTactics', repo: repo.dir, base: 'master' }])); return f; };
  const bare = baseCard(repo, { kind: 'code', branch: undefined, reviewPassed: undefined });

  const fClose = withProjects(setupFloor(t, [bare]));
  const edit = fClose.hive.planTaskEdit('boss', 'task-patch', { id: 'c650', status: 'done', result: 'merged' });
  assert.equal(edit.plan.ok, false, 'a Boss close without a PASS must be refused');
  assert.match(edit.plan.reason || '', /Snivy/);

  const fRec = withProjects(setupFloor(t, [bare]));
  const img = path.join(fRec.hiveDir, 'research', 'c650', 'convention-still.png');
  writeImageWithMtime(img, Buffer.from('convention-still'), '2026-12-20T12:30:00Z');
  const receipt = fRec.sendOutbox('snivy', 'vv-conv.json', {
    to: 'harness',
    act: 'visual-verdict',
    receiptId: 'rcpt-vv-conv',
    body: { id: 'c650', verdict: 'PASS', head: repo.headA, imagePath: img, question: 'Does the torch read?', depicts: 'none: flame effect' }
  });
  assert.equal(receipt?.outcome, 'applied', JSON.stringify(receipt));
  assert.equal(fRec.card().visualVerdict?.head, repo.headA);
});

// Review send-back 1, finding 4: ask_lime on_approve embeds the still Snivy judged, even when the question shows another image.
test('ask_lime on_approve embeds the judged still in the ask', (t) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo)]);
  const judged = path.join(f.hiveDir, 'research', 'c650', 'judged-ask.png');
  const sha = writeImageWithMtime(judged, Buffer.from('judged-ask-bytes'), '2026-12-20T12:30:00Z');
  const other = path.join(f.hiveDir, 'research', 'c650', 'other-crop.png');
  writeImageWithMtime(other, Buffer.from('other-crop-bytes'), '2026-12-20T12:30:00Z');
  f.hive.patchTask('c650', { visualVerdict: validVerdict(repo.headA, judged, sha) });
  f.hive.flushWritesSync();
  const res = askLime({
    hiveRoot: f.hiveDir,
    agentId: 'boss',
    cardId: 'c650',
    kind: 'decision',
    answers: 'yes_no',
    questionMd: `**Approve brazier?** ![crop](${other})`,
    onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA },
    resolveHeadFn: () => repo.headA,
    outboxDir: path.join(f.hiveDir, 'agents', 'boss', 'outbox'),
    writeFileFn: () => {}
  });
  assert.equal(res.ok, true, res.error);
  assert.match(res.formattedQuestion, /judged-ask\.png/, 'the judged still must be in the ask');
});

// A PASS on camp-readme-021d344.png (900x1521) was recorded, then every merge ask on task-20261208040601-2337 was refused for it.
const { imageReadabilityError } = loadTs('src/main/askImageReadability.ts');

/** A PNG header carrying the size and no pixels: the size rule reads it, the upscale check stays silent. */
function pngHeader(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8;
  b[25] = 2;
  return b;
}

/** A card on a prefab branch, with a verdict sender and a merge ask on it. */
function readabilityFloor(t) {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const f = setupFloor(t, [baseCard(repo)], { projects: { GravityTactics: { repo: repo.dir, base: 'master' } } });
  const image = (name, w, h) => {
    const file = path.join(f.hiveDir, 'research', 'c650', name);
    const sha = writeImageWithMtime(file, pngHeader(w, h), '2026-12-20T12:30:00Z');
    return { file, sha };
  };
  let n = 0;
  const judge = (imagePath, extra = {}) => {
    n += 1;
    return f.sendOutbox('snivy', `vv-read-${n}.json`, {
      to: 'harness',
      act: 'visual-verdict',
      receiptId: `rcpt-vv-read-${n}`,
      body: { id: 'c650', verdict: 'PASS', head: repo.headA, imagePath, question: 'Does the page read?', depicts: 'none: page layout', ...extra }
    });
  };
  const ask = (images, questionMd = '**Approve the page?**') => {
    f.hive.flushWritesSync();
    return askLime({
      hiveRoot: f.hiveDir,
      agentId: 'boss',
      cardId: 'c650',
      kind: 'decision',
      answers: 'yes_no',
      questionMd,
      images,
      onApprove: { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA },
      resolveHeadFn: () => repo.headA,
      writeFileFn: () => {}
    });
  };
  return { repo, f, image, judge, ask };
}

test('a PASS on an image an ask would refuse is refused with the same text', (t) => {
  const { f, image, judge } = readabilityFloor(t);
  const { file } = image('camp-readme-021d344.png', 900, 1521);
  const receipt = judge(file);
  assert.equal(receipt?.outcome, 'refused', JSON.stringify(receipt));
  const text = imageReadabilityError(file);
  assert.match(text, /900x1521/);
  assert.ok(receipt.reason.includes(text), receipt.reason);
  assert.equal(f.card().visualVerdict, undefined);
});

test('a PASS on a readable capture and a FAIL on a small one are recorded', (t) => {
  const { f, image, judge } = readabilityFloor(t);
  assert.equal(judge(image('small.png', 900, 1521).file, { verdict: 'FAIL' })?.outcome, 'applied');
  assert.equal(f.card().visualVerdict?.verdict, 'FAIL');
  assert.equal(judge(image('full.png', 1800, 3042).file)?.outcome, 'applied');
  assert.equal(f.card().visualVerdict?.verdict, 'PASS');
});

test('a PASS exempted as a size test by its question or file name is accepted by the ask and by the harness approval hand-off', (t) => {
  for (const [name, question] of [['icons.png', 'Size test: do the icons still read?'], ['icons-size-test.png', 'Do the icons still read?']]) {
    const { repo, f, image, judge, ask } = readabilityFloor(t);
    const { file } = image(name, 900, 1521);
    assert.equal(judge(file, { question })?.outcome, 'applied', name);
    for (const res of [ask(undefined), ask([file]), ask(undefined, `**Approve the page?** ![icons](${file})`)]) assert.equal(res.ok, true, `${name}: ${res.error}`);
    f.hive.routeBossHold('c650', 'approval', {
      reason: 'art needs approval',
      source: { repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA }
    });
    assert.ok(f.card().approvalHandoff?.source, `${name}: the merge must be handed to the Boss`);
    assert.equal(f.card().humanQA?.length ?? 0, 0, `${name}: Camp writes Lime no ask`);
  }
});

test('an ask refused for the judged image it added says so; one refused for the caller\'s own image does not', (t) => {
  const { repo, f, image, ask } = readabilityFloor(t);
  const judged = image('camp-readme-021d344.png', 900, 1521);
  const passed = image('retake.png', 1800, 3080);
  // A PASS recorded before the verdict was checked for size stays on the card.
  f.hive.patchTask('c650', { visualVerdict: validVerdict(repo.headA, judged.file, judged.sha) });

  const swapped = ask([passed.file]);
  assert.equal(swapped.ok, false);
  assert.match(swapped.error, /ask_lime added \S*camp-readme-021d344\.png/);
  assert.ok(swapped.error.includes(imageReadabilityError(judged.file)), swapped.error);
  assert.equal(f.card().visualVerdict?.verdict, 'PASS', 'the recorded verdict stays');

  const own = ask([judged.file]);
  assert.equal(own.ok, false);
  assert.equal(own.error, imageReadabilityError(judged.file));
});

test('a judged still the caller names by a hive-relative or /./ path is not reported as added, and is embedded once', (t) => {
  const { repo, f, image, ask } = readabilityFloor(t);
  const small = image('camp-readme-021d344.png', 900, 1521);
  f.hive.patchTask('c650', { visualVerdict: validVerdict(repo.headA, small.file, small.sha) });
  const dotted = (file) => `${path.dirname(file)}/./${path.basename(file)}`;
  const relative = 'research/c650/camp-readme-021d344.png';

  // A caller's own spelling of the 900x1521 still is refused as the ask checks it, never as added by ask_lime.
  const relRefused = ask([], `**Approve the page?**\n\n![p](${relative})`);
  assert.equal(relRefused.ok, false);
  assert.doesNotMatch(relRefused.error, /ask_lime added/);
  assert.equal(relRefused.error, imageReadabilityError(small.file));
  const dotRefused = ask([dotted(small.file)]);
  assert.equal(dotRefused.ok, false);
  assert.doesNotMatch(dotRefused.error, /ask_lime added/);
  assert.equal(dotRefused.error, imageReadabilityError(small.file));

  // A readable judged still named either way is embedded once: no second copy, no label repeated.
  const big = image('camp-readme-021d344.png', 1800, 3080);
  f.hive.patchTask('c650', { visualVerdict: validVerdict(repo.headA, big.file, big.sha) });
  for (const images of [[], [dotted(big.file)]]) {
    const questionMd = images.length ? '**Approve the page?**' : `**Approve the page?**\n\n![p](${relative})`;
    const done = ask(images, questionMd);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal((done.formattedQuestion.match(/!\[/g) ?? []).length, 1, done.formattedQuestion);
  }
});

// A question is not an answer (card 656): it must not cost Snivy's PASS.
const askedFloor = (t, name) => {
  const repo = makeGitRepo(t, { fileA: 'Assets/Prefabs/Torch.prefab', contentA: 'prefab-v1\n' });
  const img = path.join(os.tmpdir(), `md-650-still-${name}.png`);
  t.after(() => { try { fs.unlinkSync(img); } catch {} });
  const sha = writeImageWithMtime(img, Buffer.from(name), '2026-12-20T12:30:00Z');
  const q = `**Brazier look: approve the merge?**\n\n![review](${img})\n\nAnswer yes to approve.`;
  const onApprove = { type: 'merge', repo: repo.dir, worktree: repo.dir, branch: repo.branch, target: repo.target, head: repo.headA };
  // A picture-judging card: only an approval from Lime clears its merge, whatever PASS it holds.
  const card = (extra) => baseCard(repo, { kind: 'visual-judgment', visualVerdict: validVerdict(repo.headA, img, sha), ...extra });
  const asked = () => setupFloor(t, [card({ humanQA: [{ q, at: '2026-12-20T13:05:00Z' }], approveAction: { ...onApprove, q } })]);
  return { repo, img, q, onApprove, card, asked };
};

test('a pure question on a merge ask keeps the visual PASS, and the Boss can ask again at the same head', (t) => {
  const { repo, img, q, onApprove, asked } = askedFloor(t, 'pure-question');
  for (const question of ['Is this already merged?', 'Does this change the save format?', 'When was this asked for? Who asked for it?']) {
    const f = asked();
    f.hive.routeHumanAnswer('c650', q, question);
    assert.equal(f.card().visualVerdict?.verdict, 'PASS', `"${question}" must keep the PASS`);
    const res = askLime({
      hiveRoot: f.hiveDir, agentId: 'boss', cardId: 'c650', kind: 'decision',
      questionMd: `**Brazier look, asked again: approve the merge?** ![still](${img})`,
      onApprove, resolveHeadFn: () => repo.headA
    });
    assert.equal(res.ok, true, JSON.stringify(res));
  }
});

// Boss ruling 2027-01-01: no reply or rework is sorted by its words. The Boss reads every question, and a look fault
// comes back as a normal rework.
const heldForLime = (f, repo) => needsLimeApproval(f.card(), { repo: repo.dir, target: repo.target, head: repo.headA });

test('a question keeps the visual PASS whatever it is about, and nothing merges without Lime\'s yes', (t) => {
  const { repo, q, asked } = askedFloor(t, 'fault-question');
  for (const question of ['why is it blurry?', 'Is the merge done? Is her arm backwards?', 'Did the merge break the torch?']) {
    const f = asked();
    f.hive.routeHumanAnswer('c650', q, question);
    assert.equal(f.card().visualVerdict?.verdict, 'PASS', `"${question}" must keep the PASS`);
    assert.equal(heldForLime(f, repo), true, `"${question}" is no approval`);
  }
});

test('a change request voids the visual PASS', (t) => {
  const { q, asked } = askedFloor(t, 'change-request');
  const f = asked();
  f.hive.routeHumanAnswer('c650', q, 'Make the flame smaller.');
  assert.equal(f.card().visualVerdict, undefined);
});

// A card waiting on the merge: its approve action names the head a send-back rejects.
const waiting = ({ card, q, onApprove }) => card({ approveAction: { ...onApprove, q } });

const bossRework = (f, extra) => f.hive.applyRework('boss', f.hive.normalize({
  to: 'wally', act: 'inform', subject: 'Rework c650', rework: 'c650', escalate: false, ...extra
}, 'boss'));

test('a noCodeChange rework keeps the PASS at the sent-back head; a normal rework or a new head voids it', (t) => {
  const floor = askedFloor(t, 'no-code-change');
  const body = 'Send a new still of the brazier.';
  const kept = setupFloor(t, [waiting(floor)]);
  const out = bossRework(kept, { body, noCodeChange: true });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(kept.card().visualVerdict?.verdict, 'PASS');
  assert.equal(heldForLime(kept, floor.repo), true, 'a kept PASS is not Lime\'s yes');

  const normal = setupFloor(t, [waiting(floor)]);
  assert.equal(bossRework(normal, { body }).ok, true);
  assert.equal(normal.card().visualVerdict, undefined);

  const stale = setupFloor(t, [waiting(floor)]);
  floor.repo.addCommitB();
  assert.equal(bossRework(stale, { body, noCodeChange: true }).ok, true);
  assert.equal(stale.card().visualVerdict, undefined, 'a PASS behind the sent-back head must not survive');
});

test('a noCodeChange rework held at the send-back cap keeps the PASS by the same rule', (t) => {
  const floor = askedFloor(t, 'no-code-change-capped');
  const pichu = { id: 'pichu', name: 'Pichu', role: 'Dispatcher', isDispatcher: true };
  const NOTHING = 'No code change. Send finish_card again at the same head.';
  const capped = (extra) => {
    const f = setupFloor(t, [floor.card({ sendBacks: 50, approveAction: { ...floor.onApprove, q: floor.q } })], { agents: { pichu } });
    const out = f.hive.applyRework('pichu', f.hive.normalize({
      to: 'wally', act: 'inform', subject: 'Rework c650', rework: 'c650', escalate: false, ...extra
    }, 'pichu'));
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.ok(f.logRows().some((r) => r.kind === 'rework-capped'), 'the cap must hold it');
    return f.card().visualVerdict;
  };
  assert.equal(capped({ body: NOTHING, noCodeChange: true })?.verdict, 'PASS');
  assert.equal(capped({ body: NOTHING }), undefined);
  floor.repo.addCommitB();
  assert.equal(capped({ body: NOTHING, noCodeChange: true }), undefined, 'a PASS behind the sent-back head must not survive');
});
