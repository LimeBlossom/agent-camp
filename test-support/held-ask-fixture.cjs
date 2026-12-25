'use strict';
// Card task-20261224195745-1002: a card with Lime's cost question open and the Boss's merge ask held behind it.
require('./fixture-identity.cjs');

const { floor, makeRepos, git, BRANCH, TARGET, Q } = require('./approved-merge-fixture.cjs');

const COST_Q = '**May the check cost about $4 a week?**\n\n- **Approve**\n- **Smaller**\n- **No**';
const HIGHER = { net: 'higher', adds: 'six review sessions a week', removes: 'nothing', payer: 'worker', reason: 'new reviews' };
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const LABELS = { answers: ['Approve', 'Smaller', 'No'], approves: ['Approve'], tokensAsk: true };
const HOUR = 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

/** The card as Camp had it: Lime's cost question open, and the Boss's merge ask written after it and held. */
async function heldFloor(t, { tokens = HIGHER, card = {} } = {}) {
  const repos = makeRepos(t);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const action = { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: tip, q: Q, tokensAtAsk: tokens };
  const f = await floor(t, repos, {
    action: null,
    card: {
      assignee: '', status: 'todo', tokens, ...(tokens.net === 'higher' ? { netHigherHeld: true, approvalRequired: true } : {}),
      handedOff: { by: 'w1', at: ago(3 * HOUR) },
      humanQA: [{ q: COST_Q, askedAt: ago(2 * HOUR), askedBy: 'god-1', ...LABELS }],
      // The incident's shape: the held ask is the cost question asked again, with the Token cost and the same labels.
      heldAsk: { entry: { q: Q, askedAt: ago(HOUR), askedBy: 'god-1', ...LABELS }, action, since: ago(HOUR) },
      ...card
    }
  });
  f.hive.setMergeReviewer({ reviewStatus: () => ({ state: 'clean' }), reviewBranch: async () => ({ ok: true, findings: [], blocking: [], nonBlocking: [], text: '' }) });
  const openAsks = () => (f.get().humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
  const drive = async () => { await f.hive.driveHeldAsk('c'); await f.idle(); };
  const before = f.head();
  return { ...f, repos, tip, before, openAsks, drive };
}
const mergeAsks = (f) => (f.get().humanQA ?? []).filter((e) => e.q.startsWith(Q));

module.exports = { heldFloor, mergeAsks, ago, COST_Q, HIGHER, SAME, LABELS, HOUR };
