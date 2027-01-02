'use strict';

// task-20261222215741-729: a worker never writes the live ~/.claude. It proposes files from its own clone, main makes
// one commit of them, the reviewer reads that commit, and main applies exactly it once the accepted card closes.
//
// state (card.claudeChange)      | path into it                                      | test
// none, live read-only           | every worker jail                                 | 'no jail profile can write'
// refused proposal               | bad setting, path, clone or base                  | 'each bad setting', 'a bad proposal is refused'
// proposed {base, head, paths}   | a done with claudeChange                          | 'the reviewer gets the exact commit'
// proposed again                 | a newer done while a review is open               | 'a change after the review started'
// sent back, new files           | a done at the same git head, then its accept       | 'a send-back answered only by new ~/.claude files'
// sent back, same files          | a done at the same git head                       | 'files already sent back', 'a merge of the sent-back head'
// sent back, withdrawn           | paths [] at the same git head                     | 'withdrawing the change answers a send-back'
// proposed, branch landed        | a done after the branch was merged by hand        | 'new ~/.claude files on a card whose branch'
// accepted                       | accept of the review that read head               | 'an accepted change goes live'
// accepted, then replaced        | a newer done after the accept                     | 'a change after the accept needs a new review'
// landed                         | the accepted card closes                          | 'an accepted change goes live', 'a restart'
// failed: conflict               | live file committed, edited or created since      | 'a newer live file'
// failed: diverged               | the remote is ahead                               | 'a diverged repo'
// landed, not pushed             | the push fails                                    | 'a failed push'
// failed: unreviewed             | the Boss closes it before a verdict               | 'closed without a verdict'
// failed: sent back / dropped    | send-back, or a close with merge:false            | 'a send-back', 'a dropped card'
// never proposed: no open card   | card closed, or not the sender's, at the done     | 'a done whose card is closed or not found'
// proposed, card already closed  | the Boss closes it while git builds the commit    | 'a card closed while the commit is built'
// recorded, then card closed     | the Boss closes it before the done routes         | 'a card closed after its change is recorded'

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');
const { ID, floor, commit } = require('../test-support/merge-every-project-1240-review-fixture.cjs');

const { jailPlan, jailArgv, JAIL_BWRAP } = loadTs('src/main/agentJail.ts');
const { claudeWritable, proposeClaudeChange, landClaudeChange } = loadTs('src/main/claudeProposal.ts');
const { finishCard } = loadTs('src/main/workerTools.ts');
const { REVIEW_LOOP_LIMIT } = loadTs('src/main/hiveTypes.ts');

const REVIEW = 'bin/daily-review';
const DIGEST = `${REVIEW}/digest.py`;
const AGENT = 'w1';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** A live claude-config repo with a remote, and the worker's clone of it in the worker's scratch folder. */
function repos(t, scratchRoot) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(jailFixtureRoot(), 'claude-proposal-test-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'home');
  const live = path.join(home, '.claude');
  const scratch = path.join(scratchRoot ?? path.join(base, 'scratch'), AGENT);
  fs.mkdirSync(scratch, { recursive: true });
  for (const f of [DIGEST, `${REVIEW}/run.sh`, 'bin/other/tool.sh', 'settings.json', 'hooks/a.sh', 'rules/r.md', 'skills/s/SKILL.md', '.credentials.json']) put(live, f, 'v1\n');
  const remote = path.join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(live, 'init', '-q', '-b', 'main');
  git(live, 'add', '.');
  git(live, 'commit', '-qm', 'base');
  git(live, 'remote', 'add', 'origin', remote);
  git(live, 'push', '-qu', 'origin', 'main');
  const copy = path.join(scratch, 'claude-copy');
  execFileSync('git', ['clone', '-q', live, copy]);
  const r = { base, home, live, scratch, remote, copy, sha: git(live, 'rev-parse', 'HEAD') };
  r.change = (paths, over = {}) => ({ dir: copy, base: r.sha, paths, ...over });
  r.propose = (paths, over = {}) => proposeClaudeChange({ configDir: live, dirs: claudeWritable(live).dirs, scratch, change: r.change(paths, over), cardId: ID, title: 'change', check: () => {} });
  r.land = (change) => landClaudeChange({ configDir: live, dirs: claudeWritable(live).dirs, change });
  r.untouched = () => {
    assert.equal(git(live, 'rev-parse', 'HEAD'), r.sha);
    assert.equal(git(remote, 'rev-parse', 'main'), r.sha);
    assert.equal(git(live, 'status', '--porcelain'), '');
  };
  return r;
}

/** The review floor with a live claude-config repo; the card has no branch of its own unless `opts` gives it one. */
async function claudeFloor(t, opts = {}) {
  const f = await floor(t, { branches: [], ...opts });
  const r = repos(t, f.scratch);
  // A card with no branch of its own: the reviewer names the ~/.claude commit it read.
  const { accept, sendBack } = f;
  const named = (review) => ({ ...review, head: review.head ?? f.card().claudeChange.head });
  f.accept = (extra) => named(accept(extra));
  f.sendBack = () => named(sendBack());
  const wire = (hive) => { hive.claudeConfigDir = r.live; return hive; };
  wire(f.hive);
  const restart = f.restart;
  f.restart = async () => wire(await restart());
  const propose = (text, extra = {}) => {
    put(r.copy, DIGEST, text);
    f.writeOut(AGENT, { to: 'boss', act: 'done', subject: `${ID}: new digest`, cardId: ID, body: f.doneBody(), claudeChange: r.change([DIGEST]), ...extra });
  };
  const reviewed = async (text, extra) => {
    propose(text, extra);
    await f.until(() => !!f.openReview(), 'the review card');
    return f.openReview();
  };
  const settled = () => f.until(() => { const c = f.card()?.claudeChange; return !!(c?.landed || c?.failed); }, 'the change to settle');
  return { f, r, propose, reviewed, settled };
}

const plan = (r, over = {}) => {
  const hive = path.join(r.base, 'hive');
  for (const d of [path.join(hive, 'bin'), path.join(hive, 'agents', AGENT)]) fs.mkdirSync(d, { recursive: true });
  const p = jailPlan({
    provider: 'claude', agentId: AGENT, home: r.home, agentDir: path.join(hive, 'agents', AGENT), hiveRoot: hive,
    scratchRoot: path.dirname(r.scratch), cwd: r.scratch, extraWritable: [], runtimeDirs: [path.dirname(process.execPath)], mainTrees: [], ...over
  });
  assert.ok(p.ok, p.error);
  return p.plan;
};

test('no jail profile can write the listed folder, for any provider', (t) => {
  const r = repos(t);
  for (const provider of ['claude', 'codex', 'antigravity']) {
    for (const profile of ['worker', 'reviewer']) {
      const { writable } = plan(r, { provider, profile });
      for (const no of ['', 'bin', REVIEW, DIGEST, '.git', 'settings.json']) assert.ok(!writable.includes(path.join(r.live, no)), `${provider} ${profile} ${no}`);
    }
  }
});

test('in a real jail the live folder is read-only and the clone is writable', { skip: liveJailSkip() }, (t) => {
  const r = repos(t);
  const script = [path.join(r.live, DIGEST), path.join(r.live, '.git/x'), path.join(r.copy, DIGEST)]
    .map((p) => `if (echo x >> '${p}') 2>/dev/null; then echo yes; else echo no; fi`).join('\n');
  const out = spawnSync(JAIL_BWRAP, jailArgv(plan(r), ['/bin/sh', '-c', script]), { encoding: 'utf8' });
  assert.equal(out.stdout, 'no\nno\nyes\n', out.stderr);
});

test('each bad setting value is refused', (t) => {
  const r = repos(t);
  const outside = path.join(r.base, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(r.live, 'out'));
  fs.symlinkSync(path.join(r.live, 'hooks'), path.join(r.live, 'bin', 'sneaky'));
  fs.symlinkSync(r.live, path.join(r.live, 'self'));
  fs.mkdirSync(path.join(r.live, 'memory'));
  const bad = ['', '.', '..', 'bin/..', '../x', '/etc', '~/x', 'out', 'bin/sneaky', 'self', 'hooks', 'settings.json', 'rules', 'skills/s', '.credentials.json', '.git', 'plugins', 'memory', 7];
  for (const entry of bad) {
    const s = claudeWritable(r.live, [entry]);
    assert.deepEqual(s.dirs, [], String(entry));
    assert.equal(s.refused.length, 1, String(entry));
  }
  assert.equal(claudeWritable(r.live, 'bin').refused.length, 1);
  assert.deepEqual(claudeWritable(r.live, ['not-there-yet']), { dirs: [], refused: [] });
  assert.deepEqual(claudeWritable(r.live, undefined).dirs, [path.join(r.live, REVIEW)]);
});

test('a bad proposal is refused, and the live repo is untouched', async (t) => {
  const r = repos(t);
  const secret = path.join(r.base, 'secret');
  fs.writeFileSync(secret, 'key\n');
  fs.symlinkSync(secret, path.join(r.copy, REVIEW, 'link'));
  fs.symlinkSync(r.base, path.join(r.copy, REVIEW, 'dirlink'));
  fs.mkdirSync(path.join(r.copy, REVIEW, 'sub'));
  execFileSync('mkfifo', [path.join(r.copy, REVIEW, 'pipe')]);
  put(r.copy, 'settings.json', 'v2\n');
  for (const [p, why] of [
    [`${REVIEW}/link`, /symlink/], [`${REVIEW}/dirlink/secret`, /leads outside/], [`${REVIEW}/sub`, /not a file/], [`${REVIEW}/pipe`, /not a file/],
    ['../settings.json', /not a file in/], [`${REVIEW}/../../../settings.json`, /not a file in/], [secret, /not a file in/], [`${REVIEW}/.git/config`, /not a file in/],
    [DIGEST, /unchanged/], [`${REVIEW}/typo.py`, /does not exist/]
  ]) await assert.rejects(r.propose([p]), why, p);
  // A folder in the base commit, gone from the copy: named next to a changed file, git would delete nothing and say so nowhere.
  put(r.live, `${REVIEW}/lib/x.py`, 'v1\n');
  git(r.live, 'add', REVIEW);
  git(r.live, 'commit', '-qm', 'lib');
  git(r.live, 'push', '-q');
  r.sha = git(r.live, 'rev-parse', 'HEAD');
  put(r.copy, DIGEST, 'v2\n');
  await assert.rejects(r.propose([DIGEST, `${REVIEW}/lib`]), /name each file/);
  await assert.rejects(r.propose([DIGEST], { dir: r.live }), /scratch folder/);
  await assert.rejects(r.propose([DIGEST], { base: '0'.repeat(40) }), /not a commit of the live/);
  r.untouched();
});

test('only the named files go live and are pushed; dirty and staged files of another session stay', async (t) => {
  const r = repos(t);
  put(r.live, `${REVIEW}/run.sh`, 'another session\n');
  put(r.live, 'settings.json', 'staged elsewhere\n');
  git(r.live, 'add', 'settings.json');
  put(r.live, 'bin/other/tool.sh', 'v2\n');
  git(r.live, 'commit', '-qm', 'another session', '--', 'bin/other/tool.sh');
  put(r.copy, DIGEST, 'v2\n');
  put(r.copy, `${REVIEW}/new.sh`, 'new\n');
  fs.chmodSync(path.join(r.copy, REVIEW, 'new.sh'), 0o755);
  put(r.copy, `${REVIEW}/run.sh`, 'not named\n');
  const change = await r.propose([`./${DIGEST}`, `${REVIEW}/new.sh`]);
  const done = await r.land(change);
  assert.equal(done.why, undefined);
  assert.equal(done.pushError, undefined);
  assert.deepEqual(git(r.live, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), [DIGEST, `${REVIEW}/new.sh`]);
  assert.equal(git(r.live, 'rev-parse', `HEAD:${DIGEST}`), git(r.live, 'rev-parse', `${change.head}:${DIGEST}`));
  assert.equal(read(r.live, DIGEST), 'v2\n');
  assert.ok(fs.statSync(path.join(r.live, REVIEW, 'new.sh')).mode & 0o100);
  assert.equal(git(r.remote, 'rev-parse', 'main'), git(r.live, 'rev-parse', 'HEAD'));
  assert.equal(read(r.live, `${REVIEW}/run.sh`), 'another session\n');
  assert.equal(git(r.live, 'diff', '--cached', '--name-only'), 'settings.json');
});

test('a deleted file is deleted live', async (t) => {
  const r = repos(t);
  fs.rmSync(path.join(r.copy, DIGEST));
  const done = await r.land(await r.propose([DIGEST]));
  assert.equal(done.why, undefined);
  assert.ok(!fs.existsSync(path.join(r.live, DIGEST)));
});

test('a newer live file stops the landing: committed, edited, staged or created since the copy', async (t) => {
  const file = `${REVIEW}/new.py`;
  const cases = {
    committed: (r) => { put(r.live, DIGEST, 'theirs\n'); git(r.live, 'commit', '-qam', 'theirs'); },
    edited: (r) => put(r.live, DIGEST, 'theirs\n'),
    staged: (r) => { put(r.live, DIGEST, 'theirs\n'); git(r.live, 'add', DIGEST); put(r.live, DIGEST, 'v1\n'); },
    created: (r) => put(r.live, file, 'theirs\n'),
    ignored: (r) => { put(r.live, '.git/info/exclude', 'new.py\n'); put(r.live, file, 'theirs\n'); }
  };
  for (const [name, change] of Object.entries(cases)) {
    const r = repos(t);
    put(r.copy, DIGEST, 'mine\n');
    put(r.copy, file, 'mine\n');
    const proposal = await r.propose([DIGEST, file]);
    change(r);
    const before = [git(r.live, 'rev-parse', 'HEAD'), git(r.live, 'status', '--porcelain')];
    const done = await r.land(proposal);
    assert.match(String(done.why), /live folder/, name);
    assert.deepEqual([git(r.live, 'rev-parse', 'HEAD'), git(r.live, 'status', '--porcelain')], before, name);
    assert.notEqual(read(r.live, DIGEST), 'mine\n', name);
    assert.equal(git(r.remote, 'rev-parse', 'main'), r.sha, name);
  }
});

test('a diverged repo stops the landing', async (t) => {
  const r = repos(t);
  put(r.copy, DIGEST, 'v2\n');
  const change = await r.propose([DIGEST]);
  const other = path.join(r.base, 'other-machine');
  execFileSync('git', ['clone', '-q', r.remote, other]);
  put(other, 'rules/r.md', 'v2\n');
  git(other, 'commit', '-qam', 'other machine');
  git(other, 'push', '-q');
  const done = await r.land(change);
  assert.match(String(done.why), /has commits the live main does not/);
  assert.equal(git(r.live, 'rev-parse', 'HEAD'), r.sha);
});

test('a failed push leaves the change live and is reported', async (t) => {
  const r = repos(t);
  put(r.copy, DIGEST, 'v2\n');
  const change = await r.propose([DIGEST]);
  put(r.remote, 'hooks/pre-receive', '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(r.remote, 'hooks/pre-receive'), 0o755);
  const done = await r.land(change);
  assert.ok(done.pushError);
  assert.equal(done.sha, git(r.live, 'rev-parse', 'HEAD'));
  assert.equal(git(r.remote, 'rev-parse', 'main'), r.sha);
});

test('the reviewer gets the exact commit, and an accepted change goes live as that commit', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  const rc = await reviewed('v2\n');
  const { head } = f.card().claudeChange;
  assert.equal(rc.reviewOf.claudeHead, head);
  assert.match(rc.description, new RegExp(`show ${head}`));
  assert.equal(git(r.live, 'diff', '--name-only', r.sha, head), DIGEST);
  r.untouched();
  f.report(f.accept());
  await settled();
  assert.ok(f.isDone());
  assert.equal(f.card().claudeChange.landed, head);
  assert.equal(git(r.live, 'rev-parse', 'HEAD'), head);
  assert.equal(git(r.remote, 'rev-parse', 'main'), head);
  assert.equal(read(r.live, DIGEST), 'v2\n');
  // Main drops the ref after it records the landing.
  await f.until(() => git(r.live, 'for-each-ref', 'refs/camp') === '', 'the ref of the landed change to go');
});

test('a small, no-repo or verdict-only done with a change still gets a review', async (t) => {
  const { f, r, reviewed } = await claudeFloor(t);
  f.hive.patchTask(ID, { lane: 'small', project: undefined });
  assert.ok(await reviewed('v2\n', { noRepo: true }));
  r.untouched();
});

test('a change after the review started replaces the review; the old verdict covers nothing', async (t) => {
  const { f, r, reviewed, propose } = await claudeFloor(t);
  const first = await reviewed('v2\n');
  propose('v3\n');
  await f.until(() => !!f.openReview() && f.openReview().id !== first.id, 'a second review card');
  assert.equal(f.openReview().reviewOf.claudeHead, f.card().claudeChange.head);
  assert.notEqual(first.reviewOf.claudeHead, f.card().claudeChange.head);
  f.writeOut('sprig', { to: 'boss', act: 'done', cardId: first.id, subject: 'review', body: 'typed review attached', review: f.accept() });
  await f.settled();
  assert.ok(!f.isDone());
  f.hive.reviewAccept(f.card(), first, f.accept(), 'sprig');
  assert.ok(!f.card().claudeChange.accepted);
  assert.ok(!f.isDone());
  r.untouched();
});

test('the same files sent again keep the commit under review', async (t) => {
  const { f, reviewed, propose } = await claudeFloor(t);
  const rc = await reviewed('v2\n');
  const { head } = f.card().claudeChange;
  propose('v2\n');
  await f.settled();
  assert.equal(f.card().claudeChange.head, head);
  assert.equal(f.openReview().id, rc.id);
});

test('a card that never merges still gets its accepted change', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  f.hive.patchTask(ID, { merge: false });
  await reviewed('v2\n');
  f.report(f.accept());
  await settled();
  assert.equal(f.card().claudeChange.landed, git(r.live, 'rev-parse', 'HEAD'));
  assert.equal(read(r.live, DIGEST), 'v2\n');
});

test('no agent message can mark a change accepted', async (t) => {
  const { f, r, reviewed } = await claudeFloor(t);
  await reviewed('v2\n');
  const forged = { ...f.card().claudeChange, accepted: { mark: '0:' } };
  const sentBackHead = { head: r.sha, at: '2026-12-09T00:00:00Z', by: 'x', claudeAccepted: forged.files };
  for (const from of [AGENT, 'god-1']) {
    f.writeOut(from, { to: 'harness', act: 'task-patch', body: { id: ID, notesAppend: from, claudeChange: forged } });
    f.writeOut(from, { to: 'harness', act: 'task-upsert', body: { ...f.card(), claudeChange: forged, sentBackHead } });
    await f.settled();
    assert.ok(!f.card().claudeChange.accepted, from);
    assert.equal(f.card().sentBackHead?.claudeAccepted, undefined, from);
  }
  r.untouched();
});

test('a change after the accept needs a new review', async (t) => {
  const { f, r, reviewed, propose } = await claudeFloor(t, { typed: true, branches: undefined });
  await reviewed('v2\n');
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!f.card().claudeChange.accepted, 'the accept');
  const accepted = f.card().claudeChange.head;
  r.untouched();
  propose('v3\n');
  await f.until(() => !!f.openReview(), 'a new review card');
  assert.notEqual(f.card().claudeChange.head, accepted);
  assert.ok(!f.card().claudeChange.accepted);
  assert.ok(!f.card().reviewPassed);
  r.untouched();
});

test('a card with its own branch applies the change when the accepted branch merges', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t, { typed: true, branches: undefined });
  await reviewed('v2\n');
  f.report(f.accept());
  await settled();
  assert.ok(f.isDone());
  assert.equal(git(r.live, 'rev-parse', 'HEAD'), f.card().claudeChange.landed);
  assert.equal(read(r.live, DIGEST), 'v2\n');
});

test('a send-back leaves the live folder untouched, before and after an accept', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  await reviewed('v2\n');
  f.report(f.sendBack());
  await f.until(() => (f.card().reviewHistory || []).length === 1, 'the send-back');
  await f.settled();
  r.untouched();
  const c = f.card();
  f.hive.patchTask(ID, { claudeChange: { ...c.claudeChange, accepted: { mark: 'an older send-back' } } });
  f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' });
  await settled();
  assert.match(f.card().claudeChange.failed, /no accepted review/);
  r.untouched();
});

const BRANCH = 'w1/task-a';
const refusedSentBack = async (f) => (await f.logs()).filter((x) => x.kind === 'done-refused-sent-back').length;

/** A card with a branch of its own, reviewed with `text` and sent back. */
async function sentBackFloor(t, commits = 1) {
  const c = await claudeFloor(t, { typed: true, branches: [{ name: BRANCH, commits }] });
  c.sendBack = async (n) => {
    c.f.report(c.f.sendBack());
    await c.f.until(() => (c.f.card().reviewHistory || []).length === n, 'the send-back');
    await c.f.settled();
    assert.equal(c.f.openReview(), undefined);
    // The send-back released the card; the worker takes it up again.
    c.f.hive.patchTask(ID, { assignee: AGENT, status: 'doing' });
  };
  await c.reviewed('v2\n');
  await c.sendBack(1);
  return c;
}

for (const commits of [0, 1]) {
  test(`a send-back answered only by new ~/.claude files gets round 2 and lands (branch commits: ${commits})`, async (t) => {
    const { f, r, reviewed, settled } = await sentBackFloor(t, commits);
    const [sent, tip] = [f.card().claudeChange.head, f.head(BRANCH)];
    assert.ok(!f.hive.hasStartedOnSendBack(f.card()));
    const rc = await reviewed('v3\n');
    assert.ok(f.hive.hasStartedOnSendBack(f.card()));
    assert.equal(f.head(BRANCH), tip);
    assert.notEqual(rc.reviewOf.claudeHead, sent);
    assert.equal(rc.reviewOf.claudeHead, f.card().claudeChange.head);
    assert.match(rc.description, new RegExp(`show ${rc.reviewOf.claudeHead}`));
    assert.equal(rc.reviewOf.round, 2);
    assert.match(f.card().claudeChange.mark, /^1:/);
    r.untouched();
    f.report(f.accept());
    await settled();
    assert.ok(f.isDone());
    assert.ok(f.onBase(tip));
    assert.equal(f.card().claudeChange.landed, rc.reviewOf.claudeHead);
    assert.equal(read(r.live, DIGEST), 'v3\n');
    assert.equal(await refusedSentBack(f), 0);
  });
}

test('the same patch re-sent beside a new commit after a send-back is stamped with that send-back', async (t) => {
  const { f, propose } = await sentBackFloor(t);
  commit(f.wts[BRANCH], 'src/after-sendback.txt', 'v2\n');
  propose('v2\n');
  await f.until(() => !!f.openReview(), 'the review card');
  assert.match(f.card().claudeChange.mark, /^1:/);
});

test('files already sent back at this git head stay refused: resent, on a newer base, or from an earlier round', async (t) => {
  const { f, r, propose, reviewed, sendBack } = await sentBackFloor(t);
  const refused = async (n, what) => {
    await f.until(async () => (await refusedSentBack(f)) === n, `the refusal of ${what}`);
    assert.equal(f.openReview(), undefined, what);
  };
  propose('v2\n');
  await refused(1, 'the same files');
  assert.match(f.workerText(), /no new ~\/\.claude files/);
  put(r.live, 'bin/other/tool.sh', 'v2\n');
  git(r.live, 'commit', '-qam', 'another session');
  propose('v2\n', { claudeChange: r.change([DIGEST], { base: git(r.live, 'rev-parse', 'HEAD') }) });
  await refused(2, 'the same files on a newer base');
  await reviewed('v3\n');
  await sendBack(2);
  propose('v2\n');
  await refused(3, 'the files of round 1');
});

test('a merge of the sent-back head waits for the accept of the new ~/.claude files', async (t) => {
  const { f, r, reviewed, propose } = await sentBackFloor(t);
  const tip = f.head(BRANCH);
  const cancelled = () => f.hive.cancelMergeForSendBack({ branch: BRANCH, cardId: ID, worktree: f.wts[BRANCH] }, tip, false);
  await reviewed('v3\n');
  assert.ok(cancelled(), 'proposed, not accepted');
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!f.card().claudeChange.accepted, 'the accept');
  assert.ok(!cancelled(), 'accepted');
  assert.ok(f.hive.reviewerPassedAtTip(ID));
  propose('v4\n');
  await f.until(() => !!f.openReview(), 'a new review card');
  assert.ok(cancelled(), 'replaced after the accept');
  r.untouched();
});

test('reviews of other ~/.claude files at this git head do not count as a review loop', async (t) => {
  const { f, reviewed } = await sentBackFloor(t);
  const [old] = f.reviewCards();
  const more = Array.from({ length: REVIEW_LOOP_LIMIT }, (_, i) => ({ ...old, id: `${old.id}-${i}` }));
  f.hive.writeTasks([...f.ledger(), ...more]);
  assert.ok(await reviewed('v3\n'));
});

test('withdrawing the change answers a send-back', async (t) => {
  const { f, r } = await sentBackFloor(t);
  const tip = f.head(BRANCH);
  f.writeOut(AGENT, { to: 'boss', act: 'done', subject: `${ID}: x`, cardId: ID, body: f.doneBody(), claudeChange: { paths: [] } });
  await f.until(() => !!f.openReview(), 'round 2');
  assert.equal(f.openReview().reviewOf.claudeHead, undefined);
  f.report(f.accept());
  await f.until(() => f.isDone(), 'the close');
  assert.ok(f.onBase(tip));
  r.untouched();
});

test('new ~/.claude files on a card whose branch already landed still get a review', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t, { typed: true, branches: [{ name: BRANCH, commits: 1 }] });
  // Work newer than the card, merged by hand: closeIfLanded would close the card on it.
  put(f.wts[BRANCH], 'late.txt', 'late\n');
  git(f.wts[BRANCH], 'add', '.');
  execFileSync('git', ['-C', f.wts[BRANCH], 'commit', '-qm', 'late'], { env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-10T10:00:00Z' } });
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);
  await reviewed('v3\n');
  r.untouched();
  f.report(f.accept());
  await settled();
  assert.equal(read(r.live, DIGEST), 'v3\n');
});

test('a dropped card leaves the live folder untouched and mails nobody', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  await reviewed('v2\n');
  f.hive.patchTask(ID, { claudeChange: { ...f.card().claudeChange, accepted: { mark: '0:' } } });
  f.hive.patchTask(ID, { status: 'done', merge: false }, { actor: 'lime' });
  await settled();
  assert.match(f.card().claudeChange.failed, /dropped/);
  assert.doesNotMatch(f.bossText(), /not applied/);
  r.untouched();
});

test('a card closed without a verdict applies nothing and mails the Boss', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  await reviewed('v2\n');
  f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' });
  await settled();
  await f.until(() => /change not applied/.test(f.bossText()), 'the Boss mail');
  r.untouched();
});

test('a conflict at the close mails the Boss', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  await reviewed('v2\n');
  put(r.live, DIGEST, 'theirs\n');
  f.report(f.accept());
  await settled();
  await f.until(() => /uncommitted edits/.test(f.bossText()), 'the Boss mail');
  assert.equal(read(r.live, DIGEST), 'theirs\n');
});

test('a restart between the close and the landing still lands it', async (t) => {
  const { f, r, reviewed, settled } = await claudeFloor(t);
  await reviewed('v2\n');
  f.hive.claudeOnClose = () => {};
  f.report(f.accept());
  await f.until(() => f.isDone(), 'the close');
  r.untouched();
  (await f.restart()).resumeClaudeChanges();
  await settled();
  assert.equal(read(r.live, DIGEST), 'v2\n');
});

test('a refused proposal refuses the done; an empty paths list withdraws an earlier one', async (t) => {
  const { f, r, reviewed } = await claudeFloor(t);
  put(r.copy, '.credentials.json', 'v2\n');
  f.writeOut(AGENT, { to: 'boss', act: 'done', subject: `${ID}: x`, cardId: ID, body: f.doneBody(), claudeChange: r.change(['.credentials.json']) });
  await f.until(() => /Done refused/.test(f.workerText()), 'the refusal');
  assert.match(f.workerText(), /\.credentials\.json/);
  assert.equal(f.reviewCards().length, 0);
  await reviewed('v2\n');
  f.writeOut(AGENT, { to: 'boss', act: 'done', subject: `${ID}: x`, cardId: ID, body: f.doneBody(), claudeChange: { paths: [] } });
  await f.until(() => !f.card().claudeChange && f.openReview() && !f.openReview().reviewOf.claudeHead, 'a review without the change');
  r.untouched();
});

/** The done left the outbox as a refusal the worker, the log, the receipt and the Boss all carry. */
const reportedLost = async (f, r, receiptId) => {
  const outbox = path.join(f.home, 'hive', 'agents', AGENT, 'outbox');
  await f.until(() => !fs.readdirSync(outbox).some((x) => x.endsWith('.json')), 'the done to leave the outbox');
  assert.match(f.bossText(), /~\/\.claude change not proposed/);
  assert.ok(f.bossText().includes(DIGEST));
  assert.ok(f.bossText().includes(r.copy));
  assert.match(f.workerText(), /~\/\.claude change/);
  const rows = (await f.logs()).filter((x) => x.kind === 'done-refused-claude-change');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].from, AGENT);
  assert.equal(JSON.parse(read(outbox, `.receipts/${receiptId}.json`)).outcome, 'refused');
  assert.equal(f.openReview(), undefined);
  r.untouched();
};

test('a done whose card is closed or not found reports its change as lost', async (t) => {
  for (const [name, patch] of [['closed', { status: 'done' }], ['not the sender\'s', { assignee: 'sprig' }]]) {
    await t.test(name, async (t) => {
      const { f, r, propose } = await claudeFloor(t);
      f.hive.patchTask(ID, patch, { actor: 'lime' });
      propose('v2\n', { receiptId: 'rcpt-1' });
      await reportedLost(f, r, 'rcpt-1');
    });
  }
});

test('a card closed while the commit is built reports the change as lost', async (t) => {
  const { f, r, propose } = await claudeFloor(t);
  const step = f.hive.claudeChangeStep.bind(f.hive);
  let closing = false;
  f.hive.claudeChangeStep = (...a) => {
    const s = step(...a);
    // After this pass, before any git child can answer.
    if (s === 'pending' && !closing) { closing = true; queueMicrotask(() => f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' })); }
    return s;
  };
  propose('v2\n', { receiptId: 'rcpt-1' });
  await reportedLost(f, r, 'rcpt-1');
  assert.ok(closing);
  assert.ok(!f.card().claudeChange);
});

test('a card closed after its change is recorded gets one Boss mail, from the close', async (t) => {
  const { f, r, propose, settled } = await claudeFloor(t);
  const step = f.hive.claudeChangeStep.bind(f.hive);
  let closing = false;
  f.hive.claudeChangeStep = (...a) => {
    const s = step(...a);
    if (s !== 'ok' || closing) return s;
    // A later gate holds the done for one pass, and the card closes in between.
    closing = true;
    queueMicrotask(() => f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' }));
    return 'pending';
  };
  propose('v2\n');
  await settled();
  await f.idle();
  assert.match(f.bossText(), /change not applied/);
  assert.doesNotMatch(f.bossText(), /change not proposed/);
  r.untouched();
});

test('a withdrawing done on a closed card reports nothing', async (t) => {
  const { f, r } = await claudeFloor(t);
  f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' });
  f.writeOut(AGENT, { to: 'boss', act: 'done', subject: `${ID}: x`, cardId: ID, body: f.doneBody(), claudeChange: { paths: [] } });
  await f.idle();
  assert.equal((await f.logs()).filter((x) => x.kind === 'done-refused-claude-change').length, 0);
  assert.doesNotMatch(f.bossText(), /change not proposed/);
  r.untouched();
});

test('finish_card refuses a malformed claudeChange before it writes anything', async (t) => {
  const r = repos(t);
  const hive = path.join(r.base, 'hive');
  put(hive, 'tasks.json', JSON.stringify({ tasks: [{ id: ID, title: 'x', assignee: AGENT, status: 'doing' }] }));
  const call = (extra) => finishCard({ cardId: ID, brief: 'b', summary: 's', ...extra }, { agentId: AGENT, hiveRoot: hive, cwd: r.scratch }, { timeoutMs: 0 });
  for (const [extra, why] of [
    [{ claudeChange: [DIGEST] }, /must be \{dir, base, paths\}/],
    [{ claudeChange: { dir: 'x', base: r.sha, paths: [DIGEST] } }, /full path/],
    [{ claudeChange: { dir: r.copy, base: 'main', paths: [DIGEST] } }, /full SHA/],
    [{ claudeChange: r.change([DIGEST]), uncovered: [] }, /not the tests-only handoff/]
  ]) {
    const res = await call(extra);
    assert.ok(res.isError);
    assert.match(res.content[0].text, why);
  }
  assert.ok(!fs.existsSync(path.join(hive, 'agents', AGENT, 'outbox')));
});
