'use strict';

// patch_card said "not applied, withdrawn" for a close Camp was already applying, and the sender then got a refusal
// mail for an edit that had landed. Camp and the tool now take the outbox file with the same rename, and the answer
// does not wait for the closed card's worktree to be removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { nodeHiveStore } = loadTs('src/main/hiveSeams.ts');
const { patchCard } = loadTs('src/main/campTools.ts');
const { claimOutboxFile } = loadTs('src/main/outboxClaim.ts');

const CARD = 'camp-claim-card';
const BRANCH = `bulbasaur/${CARD}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const LOADER = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');
/** The tool process giving up on a queued edit at once: its real withdrawal, run to the end while the router is stopped mid-step. */
const TOOL_GIVES_UP = `require(process.argv[1])('src/main/campTools.ts')
  .awaitQueuedEdit(process.argv[3], { content: [{ type: 'text', text: process.argv[2] }] }, {}, { timeoutMs: 0, graceMs: 0 })
  .then((r) => process.stdout.write(r.content[0].text));`;

function toolGivesUp(queued, tool = 'patch_card') {
  return JSON.parse(execFileSync(process.execPath, ['-e', TOOL_GIVES_UP, LOADER, JSON.stringify(queued), tool], { encoding: 'utf8' }));
}

async function floor(t, card = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-claim-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushWrites(); rmTree(root); });
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Claimed edit', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', priority: 'low',
    dependsOn: [], createdAt: '2026-11-30T01:00:00.000Z', ...card
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  const patch = (fields) => {
    const res = patchCard({ hiveRoot: path.join(home, 'hive'), id: CARD, outboxDir: outbox, ...fields });
    assert.equal(res.ok, true, res.error);
    return res;
  };
  return {
    root, home, hive, outbox, patch,
    receiptPath: (res) => path.join(outbox, '.receipts', `${res.patchPayload.receiptId}.json`),
    sentPath: (res) => path.join(outbox, '.sent', path.basename(res.outboxPath)),
    claimedPath: (res) => path.join(outbox, '.claimed', path.basename(res.outboxPath)),
    /** The card as tasks.json holds it, not the manager's memory. */
    onDisk: () => JSON.parse(fs.readFileSync(path.join(home, 'hive', 'tasks.json'), 'utf8')).tasks.find((c) => c.id === CARD),
    assertNotRefused: () => {
      assert.deepEqual(hive.logTail(500).filter((r) => r.kind === 'drop'), []);
      assert.deepEqual(hive.inbox('god').filter((m) => /refused/.test(m.subject)).map((m) => m.subject), []);
    }
  };
}

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** A Camp repo whose card branch has a worktree, and what each worktree cleanup found already done when it started. */
function worktreeFloor(f) {
  const repo = path.join(f.root, 'camp-repo');
  const scratch = path.join(f.root, 'scratch');
  const wt = path.join(scratch, 'bulbasaur', 'MD-bulbasaur');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'fix: the thing');
  const tip = git(wt, 'rev-parse', 'HEAD');
  const atCleanup = [];
  const watch = { receipt: '' };
  const wire = (hive) => {
    hive.setFfMergeDeps({ repos: { Camp: repo } });
    hive.setApprovedMergeDeps({
      scratchRoot: scratch,
      cleanup: () => { atCleanup.push({ answered: fs.existsSync(watch.receipt), status: f.onDisk().status }); return true; }
    });
  };
  wire(f.hive);
  return { repo, wt, tip, atCleanup, watch, wire };
}

/** The card with its branch and worktree named, as a finished code card holds them. */
const namesBranch = (f, w) => ({ ...f.onDisk(), branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], brief: `Branch ${BRANCH} @ ${w.tip} (worktree ${w.wt}).` });
/** A tests-first handoff on the card: what a drop removes. */
const handoff = (w) => ({ branch: BRANCH, worktree: w.wt, head: w.tip, uncovered: [], declaredAt: '2026-11-30T01:00:00.000Z' });
const OTHER = { id: 'camp-claim-other', title: 'Other card', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', priority: 'low', dependsOn: [], createdAt: '2026-11-30T01:00:00.000Z' };
const otherOnDisk = (f) => JSON.parse(fs.readFileSync(path.join(f.home, 'hive', 'tasks.json'), 'utf8')).tasks.find((c) => c.id === OTHER.id);
const patchOther = (f, fields) => {
  const res = patchCard({ hiveRoot: path.join(f.home, 'hive'), id: OTHER.id, outboxDir: f.outbox, ...fields });
  assert.equal(res.ok, true, res.error);
  return res;
};
const jsonIn = (dir) => { try { return fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; } };
const claimedIn = (outbox) => jsonIn(path.join(outbox, '.claimed'));
/** A file as an agent's tool leaves it in its own outbox. */
function queue(f, agent, name, message) {
  const outbox = path.join(f.home, 'hive', 'agents', agent, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, name);
  fs.writeFileSync(file, JSON.stringify(message));
  return { outbox, file, sent: path.join(outbox, '.sent', name) };
}
/** The next ledger write fails, as a full disk would; the writes after it succeed. */
function failNextLedgerWrite(hive) {
  hive.atomicWriteLedgerKeep = () => { delete hive.atomicWriteLedgerKeep; throw new Error('disk full'); };
}
const inboxSubjects = (hive, id, subject) => hive.inbox(id).filter((m) => m.subject === subject);

test('closing a merged card is answered and on disk before its worktree removal starts', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([{ ...f.onDisk(), branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], brief: `Branch ${BRANCH} @ ${w.tip} (worktree ${w.wt}).` }]);
  git(w.repo, 'merge', '-q', '--ff-only', BRANCH);
  const res = f.patch({ status: 'done', result: 'Merged.', tokens: TOKENS });
  w.watch.receipt = f.receiptPath(res);

  await f.hive.routeSettled();

  assert.ok(w.atCleanup.length > 0, 'the close must reach the cleanup');
  assert.deepEqual(w.atCleanup[0], { answered: true, status: 'done' });
  assert.equal(JSON.parse(fs.readFileSync(f.receiptPath(res), 'utf8')).outcome, 'applied');
  assert.equal(fs.existsSync(w.wt), false, 'the worktree is still removed');
  f.assertNotRefused();
});

test('closing a dropped card is answered and on disk before its worktree removal starts', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([{ ...f.onDisk(), testsReady: { branch: BRANCH, worktree: w.wt, head: w.tip, uncovered: [], declaredAt: '2026-11-30T01:00:00.000Z' } }]);
  const res = f.patch({ status: 'done', result: 'Dropped', merge: false, tokens: TOKENS });
  w.watch.receipt = f.receiptPath(res);

  await f.hive.routeSettled();

  assert.ok(w.atCleanup.length > 0, 'the close must reach the cleanup');
  assert.deepEqual(w.atCleanup[0], { answered: true, status: 'done' });
  assert.equal(fs.existsSync(w.wt), false, 'the worktree is still removed');
});

test('a withdrawal that comes after the claim loses: the edit lands, the tool never says not applied, nobody is refused', async (t) => {
  const f = await floor(t);
  const res = f.patch({ priority: 'high' });
  const apply = f.hive.applyTaskMessage.bind(f.hive);
  let answer;
  f.hive.applyTaskMessage = (...a) => { answer = toolGivesUp(res); return apply(...a); };

  f.hive.routeOnce();

  assert.equal(answer.ok, false);
  assert.equal(answer.unconfirmed, true);
  assert.doesNotMatch(answer.reason, /not applied|withdrawn; resend/);
  assert.equal(f.onDisk().priority, 'high');
  assert.equal(fs.existsSync(f.sentPath(res)), true, 'archived as a routed edit');
  assert.equal(fs.existsSync(f.claimedPath(res)), false);
  f.assertNotRefused();
});

for (const moment of ['readdir', 'readText']) {
  test(`a withdrawal that comes before the claim wins (after the router's ${moment}): the edit never lands and nobody is refused`, async (t) => {
    const f = await floor(t);
    const res = f.patch({ priority: 'high' });
    const target = moment === 'readdir' ? f.outbox : res.outboxPath;
    let answer;
    f.hive.setStore({
      ...nodeHiveStore,
      [moment]: (p) => {
        const out = nodeHiveStore[moment](p);
        if (p === target && !answer) answer = toolGivesUp(res);
        return out;
      }
    });

    f.hive.routeOnce();

    assert.equal(answer.ok, false);
    assert.match(answer.reason, /not applied/);
    assert.equal(f.onDisk().priority, 'low', 'an edit reported as not applied must not land');
    assert.deepEqual(fs.readdirSync(f.outbox).filter((n) => /\.json|withdrawn/.test(n)), []);
    f.assertNotRefused();
  });
}

test('an edit claimed and applied in memory by a Camp that died before writing the ledger lands at the next start', async (t) => {
  const f = await floor(t);
  const res = f.patch({ priority: 'high' });
  // What a Camp killed between its claim and its ledger write leaves behind: the claimed file, and a ledger without it.
  assert.ok(claimOutboxFile(nodeHiveStore, res.outboxPath));
  assert.equal(f.onDisk().priority, 'low');

  const next = new HiveManager(() => f.home);
  next.routeOnce();
  await next.flushWrites();

  assert.equal(f.onDisk().priority, 'high');
  assert.equal(fs.existsSync(f.claimedPath(res)), false);
  assert.equal(fs.existsSync(f.sentPath(res)), true);
  assert.equal(next.logTail(500).filter((r) => r.kind === 'outbox-claim-recovered').length, 1);
});

const receiptOf = (f, res) => JSON.parse(fs.readFileSync(f.receiptPath(res), 'utf8'));
const failedSteps = (f) => f.hive.logTail(500).filter((r) => r.kind === 'outbox-after-apply-failed').map((r) => r.reason);

test('an edit whose follow-up step throws is answered as applied and never refused', async (t) => {
  const f = await floor(t);
  f.hive.setCardPatchedObserver(() => { throw new Error('observer broke'); });
  const res = f.patch({ priority: 'high' });

  f.hive.routeOnce();

  assert.equal(f.onDisk().priority, 'high');
  assert.equal(receiptOf(f, res).outcome, 'applied');
  assert.match(receiptOf(f, res).note, /observer broke/);
  assert.deepEqual(failedSteps(f), ['observer broke']);
  assert.equal(fs.existsSync(f.sentPath(res)), true, 'archived as a routed edit');
  f.assertNotRefused();
});

test('an edit whose own ledger write is followed by an error is answered as applied', async (t) => {
  const f = await floor(t);
  // Runs inside patchTask, after its write; it breaks once, then the class method is back.
  f.hive.autoUnblockDependents = () => { delete f.hive.autoUnblockDependents; throw new Error('unblock broke'); };
  const res = f.patch({ status: 'done', result: 'Dropped', merge: false, tokens: TOKENS });

  f.hive.routeOnce();

  assert.equal(f.onDisk().status, 'done');
  assert.equal(receiptOf(f, res).outcome, 'applied');
  assert.deepEqual(failedSteps(f), ['unblock broke']);
  f.assertNotRefused();
});

test('a Camp close whose merge step throws is refused and the card and its dependents are put back', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  const card = { ...f.onDisk(), branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], brief: `Branch ${BRANCH} @ ${w.tip} (worktree ${w.wt}).` };
  f.hive.writeTasks([card, { id: 'waits-on-it', title: 'Dependent', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', priority: 'low', dependsOn: [CARD], createdAt: '2026-11-30T01:00:00.000Z' }]);
  f.hive.autoFfMergeOnDone = () => { throw new Error('merge broke'); };
  const res = f.patch({ status: 'done', result: 'Merged.', tokens: TOKENS });

  f.hive.routeOnce();

  assert.equal(receiptOf(f, res).outcome, 'refused');
  assert.match(receiptOf(f, res).reason, /stays open.*merge broke/);
  assert.equal(f.onDisk().status, 'blocked', 'an unmerged card is not left done');
  assert.equal(f.onDisk().result, undefined, 'a refused close applies nothing');
  assert.equal(f.hive.cardRecord('waits-on-it').status, 'blocked');
  assert.deepEqual(failedSteps(f), ['merge broke']);
});

test('a Camp close that throws after its merge landed stays closed and is answered as applied', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([{ ...f.onDisk(), branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], brief: `Branch ${BRANCH} @ ${w.tip} (worktree ${w.wt}).` }]);
  git(w.repo, 'merge', '-q', '--ff-only', BRANCH);
  f.hive.postMergeCloseout = () => { throw new Error('closeout broke'); };
  const res = f.patch({ status: 'done', result: 'Merged.', tokens: TOKENS });

  await f.hive.routeSettled();

  assert.equal(f.onDisk().status, 'done');
  assert.equal(receiptOf(f, res).outcome, 'applied');
  assert.deepEqual(failedSteps(f), ['closeout broke']);
  f.assertNotRefused();
});

test('an error after a message was delivered is logged and never mailed back as a refusal', async (t) => {
  const f = await floor(t);
  fs.writeFileSync(path.join(f.outbox, 'note.json'), JSON.stringify({ to: 'bulbasaur', act: 'inform', subject: 'landed note', body: 'b' }));
  f.hive.fileRepliedInbox = () => { throw new Error('filing broke'); };

  f.hive.routeOnce();

  assert.equal(f.hive.inbox('bulbasaur').filter((m) => m.subject === 'landed note').length, 1);
  assert.equal(f.hive.logTail(500).filter((r) => r.kind === 'outbox-after-apply-failed' && r.reason === 'filing broke').length, 1);
  assert.equal(fs.existsSync(path.join(f.outbox, '.sent', 'note.json')), true);
  f.assertNotRefused();
});

test('a claimed edit that cannot be archived is removed so it never applies twice', async (t) => {
  const f = await floor(t);
  const store = f.hive.store;
  f.hive.store = { ...store, rename: (from, to) => {
    if (path.basename(path.dirname(to)) === '.sent') throw new Error('archive broke');
    return store.rename(from, to);
  } };
  const res = f.patch({ priority: 'high' });

  f.hive.routeOnce();

  assert.equal(f.onDisk().priority, 'high');
  assert.equal(fs.existsSync(f.claimedPath(res)), false, 'left in .claimed it would apply again at the next start');
  assert.equal(f.hive.logTail(500).filter((r) => r.kind === 'outbox-archive-failed').length, 1);
  f.assertNotRefused();
});

test('no router branch archives an outbox file under its own name without claiming it first', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'hiveRouting.ts'), 'utf8');
  // A drop renames to a prefixed name (bad-, forged-, superseded-). The plain name means the file was acted on, and a
  // tool could still have withdrawn it: take it with claim() and finish with settle() or settleFirst().
  assert.doesNotMatch(src, /rename\(full, join\(outbox, '\.sent', f\)\)/);
});

test('the router hands every handler that saves later to settleWhen', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', name), 'utf8');
  const router = read('hiveRouting.ts');
  const handlers = fs.readdirSync(path.join(__dirname, '..', 'src', 'main')).filter((n) => /^hive.*\.ts$/.test(n)).map(read).join('\n');
  const later = [...handlers.matchAll(/^export (?:async )?function (apply\w+)\(.*\): Promise<.*\{$/gm)].map((m) => m[1]);
  assert.ok(later.includes('applyVisualVerdictMessage'));
  for (const name of later) {
    const calls = router.match(new RegExp(`.*this\\.${name}\\(.*`, 'g')) ?? [];
    for (const call of calls) assert.match(call, /settleWhen\(this\./, `${name} archived before it has saved`);
  }
});

test('a capture_page that times out withdraws through the claim rename, so Camp cannot take it too', async (t) => {
  const f = await floor(t);
  const shot = (name) => {
    const q = queue(f, 'god', name, { to: 'god', act: 'capture-page', body: {} });
    return { q, res: { outboxPath: q.file, receiptId: name, payload: {} } };
  };
  const gone = shot('1-capture-page.json');
  assert.match(toolGivesUp(gone.res, 'capture_page').reason, /not applied/);
  assert.equal(claimOutboxFile(nodeHiveStore, gone.q.file), null, 'a withdrawn file cannot be claimed');
  assert.deepEqual(fs.readdirSync(gone.q.outbox).filter((n) => /1-capture-page/.test(n)), []);

  const taken = shot('2-capture-page.json');
  assert.ok(claimOutboxFile(nodeHiveStore, taken.q.file));
  const answer = toolGivesUp(taken.res, 'capture_page');
  assert.equal(answer.unconfirmed, true);
  assert.doesNotMatch(answer.reason, /not applied/);
});

test('a taken edit that is never answered reports unconfirmed, not withdrawn', async (t) => {
  const f = await floor(t);
  const res = f.patch({ priority: 'high' });
  const claimed = claimOutboxFile(nodeHiveStore, res.outboxPath);

  const answer = toolGivesUp(res);

  assert.equal(answer.ok, false);
  assert.equal(answer.unconfirmed, true);
  assert.doesNotMatch(answer.reason, /not applied|resend it/);
  assert.equal(fs.existsSync(claimed), true, 'the claim is left to Camp');
});

/** A Camp that died between its merge and its ledger write, then the next start. `moveTarget`: the merge was a rebase. */
async function replayAfterMerge(t, moveTarget) {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([namesBranch(f, w)]);
  if (moveTarget) {
    fs.writeFileSync(path.join(w.repo, 'other.txt'), 'other\n');
    git(w.repo, 'add', 'other.txt');
    git(w.repo, 'commit', '-qm', 'other work on the target');
  }
  const res = f.patch({ status: 'done', result: 'Merged.', tokens: TOKENS });
  // What a Camp that died between its merge and its ledger write leaves: the close claimed, the work on the target.
  assert.ok(claimOutboxFile(nodeHiveStore, res.outboxPath));
  if (moveTarget) git(w.repo, 'cherry-pick', BRANCH);
  else git(w.repo, 'merge', '-q', '--ff-only', BRANCH);
  assert.equal(git(w.repo, 'show', 'lime/local:fix.txt'), 'fix', 'the merge landed');
  assert.equal(f.onDisk().status, 'blocked');

  const next = new HiveManager(() => f.home);
  w.wire(next);
  await next.routeSettled();
  await next.flushWrites();

  assert.equal(f.onDisk().status, 'done');
  assert.equal(receiptOf(f, res).outcome, 'applied', receiptOf(f, res).reason);
  assert.deepEqual(claimedIn(f.outbox), []);
  f.assertNotRefused();
}

test('a close replayed after its fast-forward merge closes the card and is never refused', (t) => replayAfterMerge(t, false));
test('a close replayed after its rebased merge closes the card and is never refused', (t) => replayAfterMerge(t, true));

test('a failed ledger write returns the claimed edit for the next pass, which applies and archives it', async (t) => {
  const f = await floor(t);
  const res = f.patch({ priority: 'high' });
  failNextLedgerWrite(f.hive);
  assert.throws(() => f.hive.routeOnce(), /disk full/);
  assert.deepEqual(claimedIn(f.outbox), [], 'left claimed, only a restart would apply it');
  assert.equal(jsonIn(f.outbox).length, 1);

  f.hive.routeOnce();

  assert.equal(f.onDisk().priority, 'high');
  assert.equal(receiptOf(f, res).outcome, 'applied');
  assert.deepEqual(jsonIn(f.outbox), []);
  assert.deepEqual(claimedIn(f.outbox), []);
  assert.equal(jsonIn(path.join(f.outbox, '.sent')).length, 1);
  f.assertNotRefused();
});

test('a claimed edit that a failed ledger write returned to the outbox is never reported as not applied', async (t) => {
  const f = await floor(t);
  const res = f.patch({ priority: 'high' });
  failNextLedgerWrite(f.hive);
  assert.throws(() => f.hive.routeOnce(), /disk full/);
  // The tool's last read came before Camp wrote its answer: it now gives up on an edit Camp has already worked.
  fs.rmSync(f.receiptPath(res), { force: true });

  const answer = toolGivesUp(res);
  f.hive.routeOnce();

  assert.doesNotMatch(String(answer.reason), /not applied|resend it/);
  assert.equal(f.onDisk().priority, 'high', 'the edit Camp took still lands');
});

test('a failed ledger write removes no worktree, and the replayed close removes it', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([namesBranch(f, w)]);
  git(w.repo, 'merge', '-q', '--ff-only', BRANCH);
  f.patch({ status: 'done', result: 'Merged.', tokens: TOKENS });
  failNextLedgerWrite(f.hive);

  await assert.rejects(f.hive.routeSettled(), /disk full/);

  assert.deepEqual(w.atCleanup, [], 'the queued removal is dropped with the batch it came from');
  assert.equal(fs.existsSync(w.wt), true);

  await f.hive.routeSettled();

  assert.equal(f.onDisk().status, 'done');
  assert.equal(fs.existsSync(w.wt), false);
});

test('a refused edit is archived at once and never applied at a later start', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([f.onDisk(), OTHER]);
  f.patch({ priority: 'high' });
  const refused = patchOther(f, { priority: 'high' });
  f.hive.writeTasks([f.onDisk()]);
  const sendBack = queue(f, 'god', '9-send-back.json', { to: 'bulbasaur', act: 'inform', subject: 'rework', body: 'fix it', rework: 'no-such-card', escalate: false });
  failNextLedgerWrite(f.hive);
  assert.throws(() => f.hive.routeOnce(), /disk full/);
  assert.equal(receiptOf(f, refused).outcome, 'refused');
  assert.equal(fs.existsSync(f.claimedPath(refused)), false, 'a refusal has nothing to wait for');
  assert.equal(fs.existsSync(f.sentPath(refused)), true);
  assert.deepEqual(claimedIn(sendBack.outbox), []);
  assert.equal(fs.existsSync(sendBack.file), false, 'a refused send-back is not queued again');

  f.hive.writeTasks([f.onDisk(), OTHER]);
  const next = new HiveManager(() => f.home);
  next.routeOnce();
  await next.flushWrites();

  assert.equal(otherOnDisk(f).priority, 'low', 'the sender was told it was refused');
  assert.equal(f.onDisk().priority, 'high');
});

test('an edit that throws before landing after a landed one is refused, not answered as applied', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([f.onDisk(), OTHER]);
  const landed = f.patch({ priority: 'high' });
  const broke = patchOther(f, { priority: 'high' });
  f.hive.patchTask = function (id, ...rest) {
    if (id === OTHER.id) throw new Error('patch broke');
    return HiveManager.prototype.patchTask.call(this, id, ...rest);
  };

  f.hive.routeOnce();

  assert.equal(receiptOf(f, landed).outcome, 'applied');
  assert.equal(receiptOf(f, broke).outcome, 'refused');
  assert.match(receiptOf(f, broke).reason, /patch broke/);
  assert.equal(otherOnDisk(f).priority, 'low');
});

test('a message whose follow-up throws is archived and not redelivered, and its sender is not told it was refused', async (t) => {
  const f = await floor(t);
  const q = queue(f, 'bulbasaur', '1-ask.json', { to: 'god', act: 'query', subject: 'which way', body: 'left or right', requires_reply: true });
  f.hive.recordExit = () => { throw new Error('exit row broke'); };

  f.hive.routeOnce();

  assert.equal(inboxSubjects(f.hive, 'god', 'which way').length, 1);
  assert.equal(fs.existsSync(q.sent), true, 'archived under its own name, not quarantined');
  assert.deepEqual(claimedIn(q.outbox), []);
  assert.deepEqual(f.hive.logTail(500).filter((r) => r.kind === 'drop'), []);
  assert.deepEqual(f.hive.inbox('bulbasaur').filter((m) => /refused/.test(m.subject)), []);

  const next = new HiveManager(() => f.home);
  next.routeOnce();
  await next.flushWrites();
  assert.equal(inboxSubjects(next, 'god', 'which way').length, 1);
});

test('a message claimed by a Camp that died is delivered at the next start', async (t) => {
  const f = await floor(t);
  const q = queue(f, 'bulbasaur', '1-note.json', { to: 'god', act: 'inform', subject: 'kept', body: 'still here' });
  assert.ok(claimOutboxFile(nodeHiveStore, q.file));

  const next = new HiveManager(() => f.home);
  next.routeOnce();
  await next.flushWrites();

  assert.equal(inboxSubjects(next, 'god', 'kept').length, 1);
  assert.equal(fs.existsSync(q.sent), true);
  assert.deepEqual(claimedIn(q.outbox), []);
});

for (const [act, setHook, body] of [
  ['restart-agent', 'setRestartAgentHook', { agentId: 'bulbasaur', reason: 'stuck' }],
  ['interrupt-agent', 'setInterruptAgentHook', { agentId: 'bulbasaur', message: 'stop and read' }]
]) {
  test(`an act on a page or session is archived before it runs: ${act}`, async (t) => {
    const f = await floor(t);
    const q = queue(f, 'god', `1-${act}.json`, { to: 'god', act, body });
    const seen = [];
    f.hive[setHook](async () => {
      seen.push({ claimed: claimedIn(q.outbox), sent: fs.existsSync(q.sent) });
      return { ok: true, outcome: 'interrupted', killedPids: [] };
    });

    f.hive.routeOnce();

    assert.deepEqual(seen, [{ claimed: [], sent: true }], 'still claimed, a Camp that dies here runs it again at the next start');
  });
}

test('a card dropped and reopened in one pass keeps its worktree', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([{ ...f.onDisk(), testsReady: handoff(w) }]);
  f.patch({ status: 'done', result: 'Dropped', merge: false, tokens: TOKENS });
  const reopened = f.patch({ status: 'doing' });

  await f.hive.routeSettled();

  assert.equal(receiptOf(f, reopened).outcome, 'applied', receiptOf(f, reopened).reason);
  assert.equal(f.onDisk().status, 'doing');
  assert.equal(fs.existsSync(w.wt), true, 'the reopened card still works in it');
});

test('a queued worktree removal keeps a tree with uncommitted work', async (t) => {
  const f = await floor(t);
  const w = worktreeFloor(f);
  f.hive.writeTasks([{ ...f.onDisk(), testsReady: handoff(w) }]);
  fs.writeFileSync(path.join(w.wt, 'unsaved.txt'), 'work\n');
  f.patch({ status: 'done', result: 'Dropped', merge: false, tokens: TOKENS });

  await f.hive.routeSettled();

  assert.equal(f.onDisk().status, 'done');
  assert.equal(fs.readFileSync(path.join(w.wt, 'unsaved.txt'), 'utf8'), 'work\n');
});
