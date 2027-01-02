'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-clone-waits-on-unrelated-turn: a card reassigned to a new worker starts once the previous
 * holder's checkout is clean and its live session is on an UNRELATED card in another folder, even when that
 * holder is mid-turn. The refusal stays for a holder whose live card is this card or uses this branch, a dirty
 * worktree, Unity runs queued there, and a turn Camp cannot place (card camp-free-branch-of-finished-step).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

const HOLDER = 'fx-2';

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-midturn-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  // The previous holder's checkout: its worktree sits under its own scratch folder.
  const holderDir = path.join(scratch, HOLDER, 'repo-Fx');
  fs.mkdirSync(path.dirname(holderDir), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'fx/card-a', holderDir, 'lime/local');
  const req = (extra = {}) => ({
    repo, cardId: 'card-b', base: 'lime/local', own, scratchRoots: [scratch],
    dir: path.join(own, 'repo-Fx'), branch: 'fx/card-a', folderOpen: () => 'free', ...extra
  });
  return { holderDir, dir: path.join(own, 'repo-Fx'), req };
}

const midTurn = (extra = {}) => ({ card: 'card-other', atRest: false, atRestKnown: true, session: { card: 'card-other', cwds: ['/elsewhere'] }, ...extra });
const holderIs = (h) => (id) => (id === HOLDER ? h : null);

test('a mid-turn holder on an unrelated card with a clean worktree releases the branch', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req({ liveHolder: holderIs(midTurn()) }));
  assert.ok('cwd' in got, JSON.stringify(got));
  // A live session still runs in the holder's folder, so it is detached in place, never moved.
  assert.equal(git(f.holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'the holder is released (detached)');
  assert.equal(git(f.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a', 'the new card has the branch');
});

test('a mid-turn holder whose live card is this card keeps the branch', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req({ liveHolder: holderIs(midTurn({ card: 'card-b' })) }));
  assert.ok(!('cwd' in got), 'the start must be refused');
  assert.match(got.error, /fx-2/);
  assert.equal(git(f.holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a');
});

test('a mid-turn holder whose card uses this branch keeps it', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req({ liveHolder: holderIs(midTurn({ testsBranch: 'fx/card-a' })) }));
  assert.ok(!('cwd' in got), 'the start must be refused');
  assert.match(got.error, /fx-2/);
  assert.equal(git(f.holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a');
});

test('a mid-turn holder on an unrelated card with uncommitted files keeps the branch', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.holderDir, 'phone.cs'), 'uncommitted\n');
  const got = await ensureCardClone(f.req({ liveHolder: holderIs(midTurn()) }));
  assert.ok(!('cwd' in got), 'the start must be refused');
  assert.match(got.error, /fx-2/);
  assert.equal(git(f.holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a');
});

test('a mid-turn holder on an unrelated card with Unity runs queued keeps the branch', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req({
    liveHolder: holderIs(midTurn()),
    queuedUnityRuns: (id) => (id === HOLDER ? 1 : 0)
  }));
  assert.ok(!('cwd' in got), 'the start must be refused');
  assert.match(got.error, /fx-2/);
  assert.equal(git(f.holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a');
});

test('a holder whose turn cannot be placed is still treated as mid-turn', async (t) => {
  const unknown = {
    'at-rest status': { liveHolder: holderIs(midTurn({ atRestKnown: false })) },
    session: { liveHolder: holderIs(midTurn({ session: undefined })) },
    processes: { liveHolder: holderIs(midTurn()), folderOpen: undefined }
  };
  for (const [why, facts] of Object.entries(unknown)) {
    const f = fixture(t);
    const got = await ensureCardClone(f.req(facts));
    assert.ok(!('cwd' in got), why + ': the start must be refused');
    assert.match(got.error, /fx-2.*mid-turn/, why);
    assert.equal(git(f.holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a');
  }
});
