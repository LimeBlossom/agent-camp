'use strict';

/** A merged card the Boss sends back, shared by sent-back-close.test.cjs and sent-back-source-head.test.cjs. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CARD, git, floor, addCommit, floorOpen } = require('./accepted-review-5582-fixture.cjs');
const { logText } = require('./hive-log.cjs');

const BRANCH = `tepig/${CARD}`;
const FIX_LIST = 'redo the empty case';

/** A merged card with one finding, the fixture's tip merged into the target. */
async function mergedCard(t) {
  const f = await floor(t);
  floorOpen(f);
  f.hive.campSuiteRunner = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
  git(f.repo, 'merge', '-q', '--ff-only', f.tip);
  const finding = `${f.tip.slice(0, 9)}#1`;
  f.hive.writeTasks([{
    ...f.card(), assignee: 'tepig', steps: [{ title: 'implement', kind: 'code' }], stepsDone: [], branch: BRANCH,
    merges: [{ sha: f.tip, repo: f.repo, target: 'lime/local' }], coverage: [{ step: 1, evidence: 'the diff' }],
    mergeReview: { findings: [{ id: finding, text: 'fix the empty case' }] }
  }]);
  return { ...f, finding };
}

const rows = (f, kind) => logText(f.hive).split('\n').filter((l) => l.includes(`"${kind}"`));

const openReview = (f, head) => {
  const rc = f.hive.openReviewCard(CARD, { repo: f.repo, branch: BRANCH, target: 'lime/local', head, worktree: '' });
  assert.ok(rc, 'no review card opened');
  return typeof rc === 'string' ? rc : rc.id;
};

async function route(f, agent, name, message) {
  const outbox = path.join(f.hive.root(), 'agents', agent, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, name);
  fs.writeFileSync(file, JSON.stringify(message));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
}

const accept = (f, cardId, head) => route(f, 'sprig', 'report.json', { to: 'boss', act: 'done', cardId, subject: 'review', body: 'accept', review: {
  card: CARD, head, verdict: 'accept', fixes: [], escalate: false, findings: [], leftovers: [], coverage: [{ step: 1, evidence: 'read the diff' }], reviewVerdicts: { [f.finding]: 'fixed' }, tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change' }
} });

const sendBack = (f) => {
  const god = f.hive.registry().godId;
  return route(f, god, 'rework.json', { to: 'harness', act: 'task-patch', body: { id: CARD, rework: { fixes: FIX_LIST, escalate: false } } });
};

function assertStillSentBack(f) {
  assert.equal(f.card().status, 'todo', JSON.stringify(f.card()));
  assert.ok(String(f.card().notes).includes(FIX_LIST) || JSON.stringify(f.card()).includes(FIX_LIST), 'the fix list is gone');
  assert.equal(rows(f, 'verdicts-complete').filter((l) => l.includes('"closed"')).length, 0);
  assert.equal(rows(f, 'paperwork-auto-close').length, 0);
}

module.exports = { CARD, git, addCommit, BRANCH, FIX_LIST, mergedCard, rows, openReview, route, accept, sendBack, assertStillSentBack };
