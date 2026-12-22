'use strict';

// Card 615: the bug origin report. Record and report only: it counts confirmed origins by the agent, model and step
// kind that wrote the commit, weighted by what the fix cost, next to that agent's own spend.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { buildBugOriginReport } = loadTs('src/main/bugOriginReport.ts');

const cand = (card, agent, model, stepKind) => ({ sha: card.repeat(40).slice(0, 40), card: 'task-' + card, agent, model, stepKind });
const fix = (id, bugOrigin, extra = {}) => ({ id, title: 'Fix ' + id, status: 'done', dependsOn: [], priority: 'high', bugOrigin, ...extra });

const A = cand('a', 'bulbasaur', 'claude/claude-opus-5-5', 'code');
const B = cand('b', 'bulbasaur', 'claude/claude-sonnet-5-6', 'design');
const C = cand('c', 'squirtle', 'claude/claude-sonnet-5-6', 'code');

const input = (cards) => ({
  cards,
  cardUsd: new Map([['fix-1', 2], ['fix-2', 3], ['fix-3', 5], ['fix-4', 7], ['fix-5', 11], ['fix-6', 13]]),
  agentUsd: new Map([['bulbasaur', 100], ['squirtle', 40]])
});

test('bug origin report totals fix spend per agent model and step kind', () => {
  const r = buildBugOriginReport(input([
    fix('fix-1', { candidates: [A, B], confirmed: A.sha, declinedCard: 'task-x' }),
    fix('fix-2', { candidates: [B], confirmed: B.sha }),
    fix('fix-3', { candidates: [C], confirmed: C.sha }),
    { id: 'task-x', title: 'declined', status: 'done', dependsOn: [], priority: 'low', sendBackHistory: [{ at: 'x' }, { at: 'y' }] }
  ]));
  assert.deepEqual(r.byAgent.bulbasaur, { bugs: 2, fixUsd: 5, declined: 1, reworks: 2, ownUsd: 100 });
  assert.deepEqual(r.byAgent.squirtle, { bugs: 1, fixUsd: 5, declined: 0, reworks: 0, ownUsd: 40 });
  assert.equal(r.byModel['claude/claude-sonnet-5-6'].bugs, 2);
  assert.equal(r.byModel['claude/claude-sonnet-5-6'].fixUsd, 8);
  assert.equal(r.byModel['claude/claude-opus-5-5'].fixUsd, 2);
  assert.equal(r.byStepKind.code.bugs, 2);
  assert.equal(r.byStepKind.design.bugs, 1);
  assert.equal(r.byStepKind.design.fixUsd, 3);
});

test('bug origin report counts an unconfirmed fix card apart from confirmed', () => {
  const r = buildBugOriginReport(input([
    fix('fix-4', { candidates: [A, B] }),
    fix('fix-5', { candidates: [C], unknown: 'predates the merge index' })
  ]));
  assert.equal(r.unconfirmed.bugs, 1);
  assert.equal(r.unconfirmed.fixUsd, 7);
  assert.equal(r.byAgent.bulbasaur, undefined, 'candidates[0] is a guess and is never blamed');
  assert.deepEqual(r.unknown, { bugs: 1, fixUsd: 11 });
});

test('bug origin report puts a confirmed sha in no merge link under unattributed', () => {
  const orphan = { sha: 'f'.repeat(40), card: null, agent: null, model: null, stepKind: null };
  const r = buildBugOriginReport(input([fix('fix-6', { candidates: [orphan], confirmed: orphan.sha })]));
  assert.deepEqual(r.unattributed, { bugs: 1, fixUsd: 13 });
  assert.equal(Object.keys(r.byAgent).length, 0, 'no null agent row');
  assert.equal(r.byModel.null, undefined);
});

test('bug origin report ignores cards without bugOrigin', () => {
  const r = buildBugOriginReport(input([{ id: 'plain', title: 'plain', status: 'done', dependsOn: [], priority: 'low' }]));
  assert.deepEqual(r.byAgent, {});
  assert.deepEqual(r.unattributed, { bugs: 0, fixUsd: 0 });
});

test('bug origin report counts a pre-existing unknown card apart from agents', () => {
  const r = buildBugOriginReport(input([fix('fix-5', { candidates: [C], unknown: 'pre-existing/unknown: predates the merge index' })]));
  assert.deepEqual(r.unknown, { bugs: 1, fixUsd: 11 });
  assert.deepEqual(r.byAgent, {}, 'an unknown origin is never charged to an agent');
  assert.equal(r.unconfirmed.bugs, 0);
});

test('bug origin report charges a confirmed commit that was not among the candidates, through the resolver', () => {
  const far = 'd'.repeat(40);
  const resolve = (o, sha) => (sha === far ? { sha, card: 'task-d', agent: 'squirtle', model: 'claude/claude-opus-5-5', stepKind: 'code' } : null);
  const r = buildBugOriginReport({ ...input([fix('fix-3', { candidates: [A], confirmed: far })]), resolve });
  assert.equal(r.byAgent.squirtle.bugs, 1);
  assert.equal(r.byAgent.squirtle.fixUsd, 5);
  assert.equal(r.byModel['claude/claude-opus-5-5'].bugs, 1);
  assert.equal(r.byStepKind.code.bugs, 1);
  assert.equal(r.unattributed.bugs, 0);
});

test('foldSpend sums a card from its sessions peak, not from every cumulative ledger row', () => {
  const { foldSpend } = loadTs('src/main/bugOriginReport.ts');
  const row = (agent, session, usd) => JSON.stringify({ agent_id: agent, session_id: session, usd });
  const text = [row('bulbasaur', 's1', 1), row('bulbasaur', 's1', 3), row('bulbasaur', 's2', 2), row('squirtle', 's3', 4), row('squirtle', 's3', 1), 'not json'].join('\n');
  const { cardUsd, agentUsd } = foldSpend(text, [{ id: 'c1', models: [{ session: 's1' }, { session: 's2' }] }, { id: 'c2', models: [{ session: 's3' }] }, { id: 'c3' }]);
  assert.equal(cardUsd.get('c1'), 5);
  assert.equal(cardUsd.get('c2'), 5, 'a counter that went back to 1 closes the 4 segment and opens a new one');
  assert.equal(cardUsd.get('c3'), 0);
  assert.equal(agentUsd.get('bulbasaur'), 5);
});

test('reportFromHive maps a confirmed ancestor outside the candidates through the merge links', () => {
  const { reportFromHive } = loadTs('src/main/bugOriginReport.ts');
  const x = 'e'.repeat(40);
  const git = { ancestors: () => ['0'.repeat(40), x], addedIn: () => null, touching: () => [], isAncestor: () => true };
  const cards = [
    { id: 'task-x', title: 'X', status: 'done', assignee: 'bulbasaur', dependsOn: [], priority: 'high', merges: [{ sha: x, repo: '/r', target: 'main' }] },
    fix('fix-1', { candidates: [], repo: '/r', target: 'main', confirmed: x })
  ];
  const logText = JSON.stringify({ kind: 'model-pick', agentId: 'bulbasaur', card: 'task-x', step: { number: 1, title: 'implement', kind: 'code' }, chosen: 'claude/claude-opus-5-5' });
  const ledgerText = JSON.stringify({ agent_id: 'bulbasaur', session_id: 'sx', usd: 9 });
  const fixCards = cards.map((c) => (c.id === 'fix-1' ? { ...c, models: [{ session: 'sx' }] } : c));
  const r = reportFromHive({ cards: fixCards, ledgerText, logText, git });
  assert.equal(r.byAgent.bulbasaur.bugs, 1);
  assert.equal(r.byAgent.bulbasaur.ownUsd, 9);
  assert.equal(r.byAgent.bulbasaur.fixUsd, 9);
  assert.equal(r.byModel['claude/claude-opus-5-5'].bugs, 1);
  assert.equal(r.unattributed.bugs, 0);
});

test('COMMANDS.md names the bug origin report script', () => {
  const { renderCommandsMd } = loadTs('src/main/hiveDocs.ts');
  assert.match(renderCommandsMd(), /scripts\/bug-origin-report\.cjs/);
});
