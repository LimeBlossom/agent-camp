'use strict';

// A review floor for one card that changes ~/.claude: a temp live repo with a bare remote, a worker's copy, the review and
// Lime's answers. Nothing here touches the real ~/.claude. Every wait ends when the harness is quiet, never on a state the
// code under test may not reach, so a missing behaviour fails an assertion instead of hanging the file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { jailFixtureRoot } = require('./jail-test-env.cjs');
const { ID, REVIEWER, floor } = require('./merge-every-project-1240-review-fixture.cjs');

const { finishCard } = loadTs('src/main/workerTools.ts');

const AGENT = 'w1';
const OTHER = 'w2';
const RULE = 'rules/r.md';
const HOOK = 'hooks/guard.py';
const HOOK_TEST = 'tests/guard.test.py';
/** In claudeWritableDirs by default: a reviewer's accept is enough. */
const OPEN = 'bin/daily-review/digest.py';
const CLAUDE_FENCE = ['~/.claude/**'];
const FINISH_OPTS = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitOk = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args]).status === 0;
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const text = (mails) => mails.map((m) => `${m.subject}\n${m.body}`).join('\n');

function setEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const prior = process.env[k];
    process.env[k] = v;
    t.after(() => { if (prior === undefined) delete process.env[k]; else process.env[k] = prior; });
  }
}

/** The live claude-config repo and its bare remote. */
function liveRepo(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(jailFixtureRoot(), 'claude-config-floor-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'home');
  const live = path.join(home, '.claude');
  const remote = path.join(base, 'remote.git');
  for (const f of [RULE, HOOK, OPEN, 'rules/other.md', 'settings.json', 'CLAUDE.md']) put(live, f, 'v1\n');
  put(live, '.gitignore', 'ignored/\n');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(live, 'init', '-q', '-b', 'main');
  git(live, 'add', '.');
  git(live, 'commit', '-qm', 'base');
  git(live, 'remote', 'add', 'origin', remote);
  git(live, 'push', '-qu', 'origin', 'main');
  return { base, home, live, remote, sha: git(live, 'rev-parse', 'HEAD') };
}

/** opts are the review fixture's; `fence: null` gives a project card with no fence. */
async function configFloor(t, opts = {}) {
  const { fence = CLAUDE_FENCE, ...rest } = opts;
  const f = await floor(t, { branches: [], ...(fence ? { fence } : {}), ...rest });
  const r = liveRepo(t);
  setEnv(t, { CLAUDE_CONFIG_DIR: r.live, MD_HIVE_SCRATCH_ROOT: f.scratch });
  const wire = (hive) => { hive.claudeConfigDir = r.live; return hive; };
  wire(f.hive);
  await f.hive.ensureAgent({ id: OTHER, name: 'Second', provider: 'claude', cwd: f.home });
  const restart = f.restart;
  f.restart = async () => wire(await restart());
  const hiveRoot = path.join(f.home, 'hive');
  const outbox = (agent) => path.join(hiveRoot, 'agents', agent, 'outbox');
  const waiting = (agent) => fs.readdirSync(outbox(agent)).filter((n) => n.endsWith('.json'));

  const c = { f, r, hiveRoot, ID, scratch: (agent = AGENT) => path.join(f.scratch, agent) };
  /** Routes until `agent` has no message left and the harness is quiet. */
  c.quiet = async (agent = AGENT) => {
    await f.until(() => !waiting(agent).length, `the outbox of ${agent} to be handled`);
    await f.settled();
  };

  // ── The copy ──
  c.start = (agent = AGENT) => f.hive.workerContext(f.hive.registry().agents[agent], hiveRoot, false);
  c.assign = (agent) => assert.ok(f.hive.patchTask(ID, { assignee: agent, status: 'doing' }));
  fs.mkdirSync(c.scratch(), { recursive: true });
  /** A copy the test makes itself, for tests of the steps after the copy. */
  c.copy = path.join(c.scratch(), 'test-copy');
  execFileSync('git', ['clone', '-q', r.live, c.copy]);
  c.edit = (files, dir = c.copy) => { for (const [rel, body] of Object.entries(files)) put(dir, rel, body); };

  // ── The done ──
  c.change = (paths, over = {}) => ({ dir: c.copy, base: r.sha, paths, ...over });
  /** A done; `paths` undefined sends it without a claudeChange. */
  c.send = async (paths, over = {}, extra = {}) => {
    f.writeOut(AGENT, { to: 'boss', act: 'done', subject: `${ID}: change`, cardId: ID, body: f.doneBody(extra.branches), ...(paths ? { claudeChange: c.change(paths, over) } : {}), ...extra.fields });
    await c.quiet();
  };
  c.edited = async (files, over) => { c.edit(files); await c.send(Object.keys(files), over); };
  /** finish_card as the worker's MCP server runs it, with the harness routing beside it. */
  c.finish = async (cwd, args = {}, agent = AGENT) => {
    let res;
    const run = finishCard({ cardId: ID, brief: 'b', summary: 's', ...args }, { hiveRoot, agentId: agent, cwd }, FINISH_OPTS).then((x) => { res = x; });
    await f.until(() => !!res, 'finish_card to answer');
    await run;
    await c.quiet(agent);
    return { isError: !!res.isError, text: res.content.map((x) => x.text).join('\n') };
  };
  c.refusals = async () => (await f.logs()).filter((x) => /^done-refused/.test(x.kind));
  /** Runs `act` and returns what the worker was told; fails unless a done was refused. */
  c.refused = async (act, why) => {
    const before = [(await c.refusals()).length, f.inbox(AGENT).length];
    await act();
    assert.equal((await c.refusals()).length, before[0] + 1, 'the done was refused once');
    const told = text(f.inbox(AGENT).slice(before[1]));
    assert.match(told, why);
    return told;
  };
  c.card = () => f.card();
  c.claude = () => f.card()?.claudeChange;

  // ── The review ──
  c.verdict = async (review) => {
    f.report({ ...review, head: review.head ?? c.claude()?.head });
    await c.quiet(REVIEWER);
  };
  c.accept = () => c.verdict(f.accept());
  c.sendBack = async () => {
    await c.verdict(f.sendBack());
    assert.equal((c.card().reviewHistory ?? []).length > 0, true, 'the send-back is on the card');
    c.assign(AGENT);
  };
  c.proposed = async (files, over) => {
    await c.edited(files, over);
    assert.ok(c.claude(), 'the done put a claudeChange on the card');
    assert.ok(f.openReview(), 'a review is open');
    return c.claude();
  };

  // ── Lime's ask ──
  c.asks = () => (c.card()?.humanQA ?? []).filter((e) => e.configChange);
  c.openAsks = () => c.asks().filter((e) => !e.a && !e.dismissedAt);
  c.ask = () => c.asks().at(-1);
  /** Files edited, sent, reviewed and accepted: the ask is open. */
  c.asked = async (files, over) => {
    const change = await c.proposed(files, over);
    await c.accept();
    assert.equal(c.openAsks().length, 1, 'the accept posted one ask');
    assert.equal(c.ask().configChange.head, change.head, 'the ask is bound to the accepted commit');
    return c.ask();
  };
  c.setAsk = (fields, at = -1) => {
    const qa = c.card().humanQA;
    const target = c.asks().at(at);
    assert.ok(f.hive.patchTask(ID, { humanQA: qa.map((e) => (e === target || JSON.stringify(e) === JSON.stringify(target) ? { ...e, ...fields } : e)) }));
  };
  c.idle = async () => { await f.hive.configApplyIdle(); await f.settled(); };
  /** Lime answers on their own surface: the entry is stamped, then the answer is routed. */
  c.answer = async (a, at = -1, extra = {}) => {
    const { q } = c.asks().at(at);
    c.setAsk({ a, answeredAt: new Date().toISOString(), ...extra }, at);
    f.hive.routeHumanAnswer(ID, q, a);
    await c.idle();
  };
  /** Lime closes the question on the phone without an answer (phone.ts dismissAsk). */
  c.dismiss = async () => { c.setAsk({ dismissedAt: new Date().toISOString() }); await c.idle(); };
  c.sweep = async () => { await f.hive.configApplySweep(); await c.idle(); };
  c.drop = async () => { assert.ok(f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' })); await c.idle(); };
  c.reopen = () => assert.ok(f.hive.patchTask(ID, { status: 'doing', assignee: AGENT }, { actor: 'lime' }));
  /** The state a Camp that died mid-apply leaves: 'applying' stamped, main moved only when `moved`. */
  c.died = (moved) => {
    const parent = git(r.live, 'rev-parse', 'HEAD');
    const tree = git(r.live, 'rev-parse', `${c.claude().head}^{tree}`);
    const commit = git(r.live, 'commit-tree', tree, '-p', parent, '-m', `${ID}: change`);
    c.setAsk({ a: 'good', answeredAt: new Date().toISOString(), configChange: { ...c.ask().configChange, state: 'applying', base: parent, tree, commit } });
    if (moved) git(r.live, 'update-ref', 'refs/heads/main', commit, parent);
    return commit;
  };

  // ── What happened ──
  c.mails = (agent, from = 0) => text(f.inbox(agent).slice(from));
  c.mailCount = (agent) => f.inbox(agent).length;
  c.liveHead = () => git(r.live, 'rev-parse', 'refs/heads/main');
  c.remoteHead = () => git(r.remote, 'rev-parse', 'main');
  c.untouched = (sha = r.sha) => {
    assert.equal(c.liveHead(), sha, 'live main is unmoved');
    assert.equal(c.remoteHead(), sha, 'the remote is unmoved');
    assert.equal(git(r.live, 'status', '--porcelain'), '', 'no live file changed');
  };
  /** The card's change is on main as one commit, in the files and on the remote, and the card is closed. */
  c.applied = (files, base = r.sha) => {
    assert.equal(git(r.live, 'rev-list', '--count', `${base}..main`), '1', 'exactly one commit');
    for (const [rel, body] of Object.entries(files)) {
      assert.equal(read(r.live, rel), body);
      assert.equal(git(r.live, 'show', `main:${rel}`), body.trim());
    }
    assert.deepEqual(git(r.live, 'show', '--no-renames', '--name-only', '--format=', 'main').split('\n').sort(), Object.keys(files).sort());
    assert.equal(c.remoteHead(), c.liveHead(), 'pushed');
    assert.equal(c.claude().landed, c.liveHead(), 'the landing is on the card');
    assert.ok(f.isDone(), 'the card is closed');
  };
  /** The change was refused: recorded, no longer accepted, the card open with its worker, who was told once. */
  c.failedOpen = (mailsBefore) => {
    assert.ok(c.claude().failed, 'the refusal is on the card');
    assert.ok(!f.isDone(), 'the card is open');
    assert.ok(['todo', 'doing'].includes(c.card().status), 'the worker can take the card up');
    assert.equal(c.openAsks().length, 0, 'no ask is open');
    assert.equal(c.mailCount(AGENT), mailsBefore + 1, 'the worker is told once');
  };
  c.cardRef = () => git(r.live, 'for-each-ref', '--format=%(objectname)', 'refs/camp/claude');
  /** A commit for this card in its project repo, on the card's branch. */
  c.repoBranch = () => {
    const branch = `${AGENT}/${ID}`;
    const wt = path.join(c.scratch(), 'project-wt');
    git(f.repo, 'worktree', 'add', '-q', '-b', branch, wt);
    put(wt, 'src/work.txt', 'work\n');
    git(wt, 'add', 'src/work.txt');
    git(wt, 'commit', '-qm', 'project work');
    return { branch, wt, head: git(wt, 'rev-parse', 'HEAD') };
  };
  /** Every ledger write of this card from now on, in order. */
  c.recordWrites = () => {
    const writes = [];
    const write = f.hive.atomicWriteLedgerKeep.bind(f.hive);
    f.hive.atomicWriteLedgerKeep = (file, data) => {
      const card = data.tasks.find((x) => x.id === ID);
      if (card) writes.push(structuredClone(card));
      return write(file, data);
    };
    return writes;
  };
  return c;
}

module.exports = { configFloor, git, gitOk, put, read, text, ID, AGENT, OTHER, REVIEWER, RULE, HOOK, HOOK_TEST, OPEN };
