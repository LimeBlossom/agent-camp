'use strict';

// A finished picture check has nothing to merge: its branch holds no commits, so no review card opens. When a
// PASS is still live and no FAIL is kept the harness closes it, releasing its dependents; otherwise it is the Boss's.

const test = require('node:test');
const { assert, fs, path, git, floor, ID, loadTs } = require('../test-support/size-skip-routing-1485-fixture.cjs');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { heldCards, settleHandoff } = loadTs('src/shared/settleHandoff.ts');

const VERDICT = 'VISUAL VERDICT: PASS on the Bobbin panel';
const OWN = `w1/${ID}`;
// The shape of a real checker: no branch typed on the card, no coverage, its own `<worker>/<card>` branch with no commits.
const JUDGED = 'task-judged';
const CHECK = { kind: 'visual-judgment', steps: undefined, coverage: undefined, result: VERDICT, related: [JUDGED] };
// What visual_verdict stores on the card it judges (visualVerdict.ts); w1 is the checker.
const record = (verdict = 'PASS', over = {}) => ({
  verdict, by: 'w1', head: 'a'.repeat(40), imagePath: 'still.png', imageSha256: 'b'.repeat(64), at: new Date().toISOString(), question: 'ok?', ...over
});

async function checkFloor(t, card = {}, judged = { visualVerdict: record() }) {
  const f = await floor(t, { card: { ...CHECK, ...card }, noBranch: true });
  f.hive.addTask({ id: JUDGED, title: 'the judged card', status: 'todo', assignee: 'w2', ...judged });
  git('-C', f.repo, 'branch', OWN);
  // The done body finish_card writes (workerTools.ts).
  f.finish = (said = VERDICT) => f.done(`${said}\nBranch ${OWN} @ ${git('-C', f.repo, 'rev-parse', OWN)}.\nBrief is on the card.`);
  return f;
}
const skips = (f) => f.logRows().filter((r) => r.kind === 'review-skipped-verdict-only' && r.id === ID);
const closes = (f) => f.logRows().filter((r) => r.kind === 'verdict-only-closed' && r.id === ID);

test('a check whose branch has no commits opens no review card and closes on its verdict', async (t) => {
  const f = await checkFloor(t);
  const tip = f.tip();
  const waiter = { id: 'task-waits-on-the-check', title: 'after', status: 'todo', assignee: 'w2', dependsOn: [ID] };
  assert.equal(computeWaitingOn(waiter, [f.card(), waiter]).length, 1, 'waits while the check is open');
  f.finish();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done');
  assert.equal(f.reviewCards().length, 0);
  assert.ok(skips(f).length >= 1);
  assert.equal(f.card().status, 'done');
  assert.equal(f.card().merge, false);
  assert.match(f.card().result, /VISUAL VERDICT: PASS/);
  assert.equal(closes(f).length, 1);
  // The Boss reads it in the digest (no wake of its own), told that nothing is left to do.
  const inbox = path.join(f.hive.root(), 'agents', 'god-1', 'inbox');
  const mail = () => [inbox, path.join(inbox, '.done')].filter((d) => fs.existsSync(d)).flatMap((d) => fs.readdirSync(d).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(d, n), 'utf8'))));
  await f.waitFor(() => mail().some((m) => m.act === 'done'));
  const done = mail().find((m) => m.act === 'done');
  assert.match(done.body, new RegExp(`Camp closed ${ID} on this verdict\\.`));
  assert.equal(done.digest, true);
  assert.equal(f.tip(), tip, 'nothing landed on the target');
  assert.deepEqual(computeWaitingOn(waiter, f.ledger().concat(waiter)), [], 'the dependent card is released');
});

test('a verdict recorded on the card that waits on the check closes it too', async (t) => {
  const f = await checkFloor(t, { related: undefined }, { dependsOn: [ID], visualVerdict: record() });
  f.finish();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done');
  assert.equal(f.card().status, 'done');
});

// Only the typed visual_verdict records decide; the done's prose does not. Each call below goes through the real
// recorder, which keeps one verdict in card.visualVerdict, so a later picture's PASS once hid an earlier FAIL.
const see = (...pictures) => async (f) => {
  await f.hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: f.home, role: 'Visual Critic' });
  fs.writeFileSync(path.join(f.hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }, { name: 'Judged', repo: f.repo, base: 'lime/local' }]));
  git('-C', f.repo, 'branch', `w2/${JUDGED}`);
  const head = git('-C', f.repo, 'rev-parse', `w2/${JUDGED}`);
  for (const [verdict, picture] of pictures) {
    const imagePath = path.join(f.tmp, `${picture}.png`);
    fs.writeFileSync(imagePath, picture);
    await f.hive.applyVisualVerdictMessage('w1', { id: JUDGED, head, imagePath, verdict, question: 'ok?', depicts: 'none: a panel layout' });
  }
  const recorded = f.logRows().filter((r) => r.kind === 'visual-verdict');
  assert.deepEqual(recorded.map((r) => r.verdict ?? r.reason), pictures.map(([verdict]) => verdict), 'every call was recorded');
};
const settled = (f) => !!f.openReview() || f.card().status === 'done' || !!f.card().bossTriage;
const bossMail = (f) => {
  const inbox = path.join(f.hive.root(), 'agents', 'god-1', 'inbox');
  return [inbox, path.join(inbox, '.done')].filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(d, n), 'utf8'))));
};
const waiterOf = () => ({ id: 'task-waits-on-the-check', title: 'after', status: 'todo', assignee: 'w2', dependsOn: [ID] });

async function judgedFloor(t, pictures, card = {}, judged = {}) {
  const f = await checkFloor(t, card, { project: 'Judged', ...judged });
  await f.flush();
  if (pictures.length) await see(...pictures)(f);
  return f;
}

for (const [name, pictures, said] of [
  ['one PASS', [['PASS', 'a']]],
  ['a PASS on each of three pictures', [['PASS', 'a'], ['PASS', 'b'], ['PASS', 'c']]],
  ['a FAIL then a PASS on the same picture', [['FAIL', 'a'], ['PASS', 'a']]],
  ['a PASS, under a done whose prose says FAIL', [['PASS', 'a']], 'VISUAL VERDICT: FAIL on the first round; could not capture it then. Tests: 5 passed, 1 failed.']
]) {
  test(`a check that recorded ${name} closes with no review card`, async (t) => {
    const f = await judgedFloor(t, pictures);
    f.finish(said);
    await f.waitFor(() => settled(f));
    assert.equal(f.reviewCards().length, 0);
    assert.equal(f.card().status, 'done');
    assert.equal(closes(f).length, 1);
    assert.deepEqual(computeWaitingOn(waiterOf(), f.ledger().concat(waiterOf())), []);
  });
}

async function assertHeld(f, told) {
  await f.waitFor(() => settled(f));
  assert.equal(f.reviewCards().length, 0, 'a code reviewer cannot judge a picture');
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
  assert.deepEqual(heldCards('w1', f.ledger()), [], 'the checker is free for other work');
  assert.equal(f.card().status, 'todo');
  assert.equal(f.card().handedOff?.by, 'w1', 'nothing restarts the checker on a card the Boss holds');
  assert.equal(computeWaitingOn(waiterOf(), f.ledger().concat(waiterOf())).length, 1, 'the dependent stays blocked');
  await f.waitFor(() => bossMail(f).some((m) => m.bossKind === 'check-held'));
  const mail = bossMail(f).filter((m) => m.bossKind === 'check-held');
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, told);
  assert.match(mail[0].body, /VISUAL VERDICT/, 'the check\'s result reaches the Boss');
  assert.equal(skips(f).length, 0);
}

for (const [name, pictures, told] of [
  ['a FAIL', [['FAIL', 'a']], /a\.png/],
  ['a FAIL on one picture and then a PASS on another', [['FAIL', 'a'], ['PASS', 'b']], /a\.png/],
  ['a PASS then a FAIL on the same picture', [['PASS', 'a'], ['FAIL', 'a']], /a\.png/],
  ['nothing', [], /no visual_verdict record/]
]) {
  test(`a check that recorded ${name} is held for the Boss`, async (t) => {
    const f = await judgedFloor(t, pictures);
    f.finish();
    await assertHeld(f, told);
  });
}

for (const [name, judged] of [
  ['only another agent\'s PASS', { visualVerdict: record('PASS', { by: 'w2' }) }],
  ['only a PASS older than the check', { visualVerdict: record('PASS', { at: '2026-12-01T00:00:00Z' }) }]
]) {
  test(`a check with ${name} is held for the Boss`, async (t) => {
    const f = await checkFloor(t, {}, judged);
    f.finish();
    await assertHeld(f, /no visual_verdict record/);
  });
}

test('a FAIL recorded before the check card opened is ignored', async (t) => {
  const old = record('FAIL', { at: '2026-12-01T00:00:00Z', imageSha256: 'c'.repeat(64) });
  const f = await checkFloor(t, {}, { visualVerdict: record(), visualVerdicts: [old] });
  f.finish();
  await f.waitFor(() => settled(f));
  assert.equal(f.card().status, 'done');
});

test('a check whose judged card moved on still counts its recorded FAIL', async (t) => {
  const f = await judgedFloor(t, [['FAIL', 'a']]);
  assert.equal(f.hive.voidVisualVerdict(JUDGED, 'head-moved'), true);
  f.finish();
  await assertHeld(f, /a\.png/);
});

// A voided PASS stays on the kept list, which is there to remember FAILs. Each void goes through its real path.
const ASK = '**Panel look: approve the merge?**\n\n![review](panel.png)\n\nAnswer yes to approve.';
for (const [name, voids] of [
  ['Lime does not approve', (f) => {
    f.hive.patchTask(JUDGED, { humanQA: [{ q: ASK, at: new Date().toISOString(), a: 'No, make the panel smaller', answeredAt: new Date().toISOString() }] });
    f.hive.routeHumanAnswer(JUDGED, ASK, 'No, make the panel smaller');
  }],
  ['the judged head moves', (f) => {
    // A drawn change: a move that adds no drawn patch carries the PASS to the new head instead.
    const wt = path.join(f.tmp, 'wt-judged');
    git('-C', f.repo, 'worktree', 'add', wt, `w2/${JUDGED}`);
    fs.writeFileSync(path.join(wt, 'panel.js'), 'bigger\n');
    git('-C', wt, 'add', '-A');
    git('-C', wt, 'commit', '-m', 'more work');
    f.hive.visualPassAtHead(f.ledger().find((c) => c.id === JUDGED));
  }],
  ['a reviewer sends the judged card back', (f) => {
    const msg = f.hive.normalize({ to: 'w2', act: 'inform', subject: 'Review send-back', body: 'Fix the panel', rework: JUDGED, escalate: false }, 'rowlet');
    assert.equal(f.hive.applyRework('rowlet', msg).ok, true);
  }]
]) {
  test(`a check whose PASS was cancelled because ${name} is held for the Boss`, async (t) => {
    const f = await judgedFloor(t, [['PASS', 'a']]);
    voids(f);
    assert.equal(f.ledger().find((c) => c.id === JUDGED).visualVerdict, undefined, 'the void cleared the live PASS');
    f.finish();
    await assertHeld(f, /its PASS was cancelled/);
  });
}

test('a held check closes when the checker records a PASS on the same picture and sends a new done', async (t) => {
  const f = await judgedFloor(t, [['FAIL', 'a']]);
  f.finish();
  await assertHeld(f, /a\.png/);
  const head = git('-C', f.repo, 'rev-parse', `w2/${JUDGED}`);
  await f.hive.applyVisualVerdictMessage('w1', { id: JUDGED, head, imagePath: path.join(f.tmp, 'a.png'), verdict: 'PASS', question: 'ok?', depicts: 'none: a panel layout' });
  f.finish(`${VERDICT} on a second look`);
  await f.waitFor(() => f.card().status === 'done' || !!f.openReview());
  assert.equal(f.card().status, 'done');
  assert.equal(f.card().bossTriage, undefined);
});

test('the Boss can close a held check by hand, which releases its dependent', async (t) => {
  const f = await judgedFloor(t, []);
  f.finish();
  await assertHeld(f, /no visual_verdict record/);
  const plan = loadTs('src/main/taskPatch.ts').planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: f.ledger(), now: new Date().toISOString(), body: { id: ID, status: 'done', result: VERDICT, merge: false, coverage: [{ step: 1, evidence: VERDICT }] } });
  assert.equal(plan.ok, true, plan.reason);
});

for (const sender of ['god-1', 'harness']) {
  test(`a send-back from ${sender} returns a held check to its checker as work`, async (t) => {
    const f = await judgedFloor(t, []);
    f.finish();
    await assertHeld(f, /no visual_verdict record/);
    const msg = f.hive.normalize({ to: 'w1', act: 'inform', subject: 'Look again', body: 'Record the verdict', rework: ID, escalate: false }, sender);
    assert.equal(f.hive.applyRework(sender, msg).ok, true);
    assert.equal(f.card().bossTriage, undefined);
    assert.equal(f.card().handedOff, undefined);
    assert.equal(f.card().status, 'todo');
  });
}

test('a hold that keeps no done, like the quiet-hold park, leaves the card with its worker', () => {
  const doing = { id: ID, status: 'doing', assignee: 'w1' };
  const parked = settleHandoff(doing, { ...doing, bossTriage: { at: new Date().toISOString(), reason: 'quiet', waitingOn: 'boss' } }, new Date().toISOString()).card;
  assert.equal(parked.status, 'doing');
  assert.equal(parked.handedOff, undefined);
});

test('only the harness writes the verdict list', async (t) => {
  const f = await checkFloor(t);
  const plan = loadTs('src/main/taskPatch.ts').planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: f.ledger(), now: new Date().toISOString(), body: { id: ID, visualVerdicts: [] } });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /visualVerdicts/);
});

test('a check that needs Lime\'s approval skips the review and stays open', async (t) => {
  const f = await checkFloor(t, { approvalRequired: true });
  f.finish();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done' || f.logRows().some((r) => r.kind === 'auto-merge-skip'));
  assert.equal(f.reviewCards().length, 0);
  assert.notEqual(f.card().status, 'done');
  assert.equal(closes(f).length, 0);
});

test('a check that still owes Lime a question stays open and is not reported closed', async (t) => {
  const f = await checkFloor(t, { owedQuestion: { question: 'Which look?', options: ['a', 'b'] } });
  f.finish();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done' || f.logRows().some((r) => r.kind === 'auto-merge-skip'));
  assert.equal(f.reviewCards().length, 0);
  assert.notEqual(f.card().status, 'done');
  assert.equal(closes(f).length, 0);
});

test('a check whose own branch holds a source change still goes to review', async (t) => {
  const f = await checkFloor(t);
  const wt = path.join(path.dirname(f.repo), 'check-wt');
  git('-C', f.repo, 'worktree', 'add', '-q', wt, OWN);
  fs.writeFileSync(path.join(wt, 'src/feature.txt'), 'changed\n');
  git('-C', wt, 'commit', '-qam', 'change');
  f.finish();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done');
  assert.ok(f.openReview());
  assert.equal(skips(f).length, 0);
});

test('a check whose done also claims another own branch with a source change goes to review', async (t) => {
  const f = await checkFloor(t);
  const wt = path.join(path.dirname(f.repo), 'side-wt');
  git('-C', f.repo, 'worktree', 'add', '-q', '-b', 'w1/side', wt);
  fs.writeFileSync(path.join(wt, 'src/feature.txt'), 'changed\n');
  git('-C', wt, 'commit', '-qam', 'change');
  f.done(`${VERDICT}\nBranch w1/side @ ${git('-C', wt, 'rev-parse', 'HEAD')}.`);
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done');
  assert.ok(f.openReview());
  assert.equal(skips(f).length, 0);
});

test('a check whose git diff read fails goes to review', async (t) => {
  const f = await checkFloor(t);
  const read = f.hive.gitRead.bind(f.hive);
  f.hive.gitRead = (repo, args) => (args[0] === 'diff' ? { status: 128, stdout: '' } : read(repo, args));
  f.finish();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done');
  assert.ok(f.openReview());
  assert.equal(skips(f).length, 0);
});

// A check is often a code card whose step is the look (send-back 4): the step makes it a picture check, as the kind does.
const LOOK = { title: 'look', kind: 'visual-judgment' };
const LOOK_CARD = { kind: 'code', steps: [LOOK] };

test('a code card whose only step is the look closes on its PASS with no review card', async (t) => {
  const f = await judgedFloor(t, [['PASS', 'a']], LOOK_CARD);
  f.finish();
  await f.waitFor(() => settled(f));
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.card().status, 'done');
  assert.equal(f.card().merge, false);
  assert.equal(closes(f).length, 1);
});

for (const [name, pictures, told] of [['a FAIL', [['FAIL', 'a']], /a\.png/], ['nothing', [], /no visual_verdict record/]]) {
  test(`a code card whose only step is the look, having recorded ${name}, is held for the Boss`, async (t) => {
    const f = await judgedFloor(t, pictures, LOOK_CARD);
    f.finish();
    await assertHeld(f, told);
  });
}

test('a code card with code still to come after its look step goes to review and keeps its merge', async (t) => {
  const f = await judgedFloor(t, [['PASS', 'a']], { kind: 'code', steps: [LOOK, { title: 'port it', kind: 'code' }] });
  f.finish();
  await f.waitFor(() => settled(f));
  assert.ok(f.openReview());
  assert.notEqual(f.card().merge, false);
  assert.equal(skips(f).length, 0);
});

// w2 did the code step and committed on their own branch; w1 only looks. The checker's branch says nothing about w2's commit.
for (const kind of ['code', 'visual-judgment']) {
  for (const [name, scratch] of [['no commits', false], ['only a scratch file', true]]) {
    test(`a ${kind} card with a code step before the look, the checker branch holding ${name}, goes to review`, async (t) => {
      const card = { kind, steps: [{ title: 'port it', kind: 'code' }, LOOK], stepsDone: [{ step: 1 }], coverage: [{ step: 1, evidence: 'ported' }] };
      const f = await judgedFloor(t, [['PASS', 'a']], card);
      const commit = (branch, file) => {
        const wt = path.join(f.tmp, `wt-${branch.replace(/\//g, '-')}`);
        git('-C', f.repo, 'worktree', 'add', wt, ...(branch === OWN ? [OWN] : ['-b', branch]));
        fs.mkdirSync(path.join(wt, path.dirname(file)), { recursive: true });
        fs.writeFileSync(path.join(wt, file), 'x\n');
        git('-C', wt, 'add', '-A');
        git('-C', wt, 'commit', '-m', file);
      };
      commit(`w2/${ID}`, 'src/port.js');
      if (scratch) commit(OWN, 'research/notes.md');
      f.finish();
      await f.waitFor(() => settled(f));
      assert.ok(f.openReview());
      assert.notEqual(f.card().merge, false);
      assert.notEqual(f.card().status, 'done');
      assert.equal(skips(f).length, 0);
    });
  }
}
