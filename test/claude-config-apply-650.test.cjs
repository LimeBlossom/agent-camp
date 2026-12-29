'use strict';

// Card 650: a change to the claude-config repo (~/.claude) lands only through Lime's own approval of the exact diff.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { askLime, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { writeAskAnswer, applyAskAnswers, BOSS_CHAT_VIA, BOSS_RECORDED_VIA, RELAY_VIA } = loadTs('src/main/askRelay.ts');
const applyModule = () => loadTs('src/main/claudeConfigApply.ts');
const { parsePhoneMarkdown } = loadTs('src/main/phoneMarkdown.ts');

const Q = '**Add the new rule?**';
const WHY = 'add the new rule';
const MARK = 'ZZNEWLINE';
const SETTINGS = ['{', '  "a": 1,', '  "b": 2,', '  "c": 3,', '  "d": 4,', '  "e": 5,', '  "f": 6,', '  "g": 7,', '  "h": 8,', '  "i": 9,', '  "j": 10', '}', ''].join('\n');

function gitRaw(cwd, args, env) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}
const git = (cwd, ...args) => gitRaw(cwd, args).trim();
const put = (root, file, text, mode) => {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  if (mode) fs.chmodSync(full, mode);
};
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const commitAll = (root, message) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };
const sansIndex = (diff) => diff.split('\n').filter((l) => !l.startsWith('index ')).join('\n').trim();

/** A claude-config repo with a bare remote, standing in for ~/.claude. */
function configRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-config-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'config');
  const remote = path.join(tmp, 'remote.git');
  fs.mkdirSync(repo);
  fs.mkdirSync(remote);
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, 'CLAUDE.md', 'one\n');
  put(repo, 'settings.json', SETTINGS);
  put(repo, 'hooks/guard.sh', '#!/bin/sh\nexit 0\n', 0o755);
  put(repo, 'rules/old.md', 'old rule\n');
  put(repo, '.gitignore', '.credentials.json\n*.key\n*.pem\n.env\n');
  commitAll(repo, 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = repo;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });

  let seq = 0;
  /** The patch a worker makes: clone, edit, `git diff HEAD`. */
  const patch = (edit) => {
    const work = path.join(tmp, `work-${++seq}`);
    git(tmp, 'clone', '-q', repo, work);
    edit(work);
    git(work, 'add', '-N', '.');
    const text = gitRaw(work, ['diff', 'HEAD']);
    const file = path.join(tmp, `change-${seq}.patch`);
    fs.writeFileSync(file, text);
    return { file, text };
  };
  const newRule = () => patch((w) => put(w, 'rules/new.md', `${MARK} rule\n`));
  const head = () => git(repo, 'rev-parse', 'HEAD');
  const remoteHead = () => git(remote, 'rev-parse', 'main');
  const status = () => gitRaw(repo, ['status', '--porcelain']);
  const rejectPush = () => put(remote, 'hooks/pre-receive', '#!/bin/sh\nexit 1\n', 0o755);
  const acceptPush = () => fs.rmSync(path.join(remote, 'hooks', 'pre-receive'));
  return { tmp, repo, remote, patch, newRule, head, remoteHead, status, rejectPush, acceptPush };
}

async function floor(t, { card = {} } = {}) {
  const config = configRepo(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-config-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Second', provider: 'claude', cwd: home });
  const hiveRoot = path.join(home, 'hive');
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }],
    dependsOn: [], createdAt: '2026-12-01T00:00:00Z', humanQA: [], ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const entry = () => get()?.humanQA.at(-1);
  const change = () => entry()?.configChange;
  const setCard = (fields) => hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, ...fields } : x)));
  const setEntry = (fields) => setCard({ humanQA: get().humanQA.map((e, i, all) => (i === all.length - 1 ? { ...e, ...fields } : e)) });

  const tryAsk = (patchFile, why = WHY) => askLime({
    hiveRoot, agentId: 'god-1', cardId: 'c', kind: 'decision', questionMd: Q,
    onApprove: { type: 'claude-config', patch: patchFile, why }
  });
  const ask = async (p, why) => {
    const r = tryAsk(p.file, why);
    assert.equal(r.ok, true, r.error);
    await hive.routeSettled();
    assert.ok(change(), 'the ask put a configChange on the card');
    return entry();
  };
  const idle = async () => { await hive.configApplyIdle(); await hive.flushWrites(); };
  const route = async (q, a) => { hive.routeHumanAnswer('c', q, a); await idle(); };
  /** Lime answers on their own surface (no via), as the desktop and phone do. */
  const answer = async (a, extra = {}) => {
    const { q } = entry();
    setEntry({ a, answeredAt: new Date().toISOString(), ...extra });
    await route(q, a);
  };
  const sweep = async () => { await hive.configApplySweep(); await idle(); };

  /** Every mail to an agent. None may ever carry the diff: it would sit in that agent's context. */
  const mails = (id) => {
    const all = hive.inbox(id);
    for (const m of all) assert.doesNotMatch(`${m.subject}\n${m.body}`, new RegExp(`${MARK}|^@@ `, 'm'), `mail to ${id} carries the diff`);
    return all;
  };
  const resultMails = (id) => mails(id).filter((m) => /config[ -]change/i.test(`${m.subject}\n${m.body}`));
  return { ...config, config, hive, hiveRoot, get, entry, change, setCard, setEntry, tryAsk, ask, route, answer, sweep, mails, resultMails };
}

/** Nothing reached the repo: not a commit, not a file, not the remote. */
function untouched(f, base, what = 'repo untouched') {
  assert.equal(f.head(), base, what);
  assert.equal(f.remoteHead(), base, what);
  assert.equal(fs.existsSync(path.join(f.repo, 'rules/new.md')), false, what);
}
function applied(f, base) {
  assert.equal(git(f.repo, 'rev-list', '--count', `${base}..HEAD`), '1', 'exactly one commit');
  assert.equal(read(f.repo, 'rules/new.md'), `${MARK} rule\n`);
  assert.equal(f.status(), '', 'index and worktree match the commit');
  assert.equal(f.remoteHead(), f.head(), 'pushed');
  assert.equal(f.change().state, 'pushed');
  assert.equal(f.change().commit, f.head());
}

// ── The ask ──────────────────────────────────────────────────────────────────

test("ask_lime takes on_approve claude-config | valid ask stores patch, q renders it; cap / disallowed path / symlink / ignored / stale refused", async (t) => {
  const f = await floor(t);
  const p = f.patch((w) => put(w, 'rules/new.md', `\`\`\`sh\n${MARK}\n\`\`\`\n`));
  const e = await f.ask(p);
  const { diff, ...rest } = e.configChange;
  assert.equal(sansIndex(diff), sansIndex(p.text));
  assert.deepEqual(rest, { base: f.head(), tree: rest.tree, why: WHY, digest: rest.digest });
  assert.match(rest.tree, /^[0-9a-f]{40}$/);
  assert.equal(e.answers, 'yes_no');
  assert.ok(!e.q.includes(MARK), 'the diff stays behind "Show the code"');
  assert.ok(e.q.includes('rules/new.md') && e.q.includes(WHY), 'files and why are shown');
  assert.equal(f.get().approveAction, undefined, 'not the merge approval path');
});

test('the ask_lime schema offers claude-config', () => {
  const schema = CAMP_MCP_TOOLS.find((x) => x.name === 'ask_lime').inputSchema.properties.on_approve;
  assert.match(JSON.stringify(schema), /claude-config/);
  assert.match(JSON.stringify(schema), /"patch"/);
});

test("memory/ takes a reviewed .md file only | memory/<name>.md is asked; other names and nested folders refused", async (t) => {
  const f = await floor(t);
  const refused = (p, why) => {
    const r = f.tryAsk(p.file);
    assert.equal(r.ok, false, String(why));
    assert.match(r.error, why);
  };
  refused(f.patch((w) => put(w, 'memory/notes.txt', 'x\n')), /memory\/notes\.txt/);
  refused(f.patch((w) => put(w, 'memory/.hidden.md', 'x\n')), /memory\/\.hidden\.md/);
  refused(f.patch((w) => put(w, 'memory/sub/deep.md', 'x\n')), /memory\/sub\/deep\.md/);
  refused(f.patch((w) => { fs.mkdirSync(path.join(w, 'memory'), { recursive: true }); fs.symlinkSync('/etc/passwd', path.join(w, 'memory/link.md')); }), /symlink|mode|120000/i);
  const e = await f.ask(f.patch((w) => put(w, 'memory/new.md', `${MARK} memory\n`)));
  assert.equal(e.answers, 'yes_no');
  assert.ok(e.q.includes('memory/new.md'), 'the ask shows the memory file');
});

test("ask_lime refusals | valid ask stores patch, q renders it; cap / disallowed path / symlink / ignored / stale refused", async (t) => {
  const f = await floor(t);
  const refused = (p, why) => {
    const r = f.tryAsk(p.file);
    assert.equal(r.ok, false, String(why));
    assert.match(r.error, why);
  };
  refused(f.patch((w) => put(w, 'rules/big.md', 'x'.repeat(30000))), /split|20000/i);
  refused(f.patch((w) => put(w, 'README.md', 'hi\n')), /README\.md/);
  refused(f.patch((w) => put(w, '.gitignore', '')), /\.gitignore/);
  refused(f.patch((w) => fs.symlinkSync('/etc/passwd', path.join(w, 'rules/link.md'))), /symlink|mode|120000/i);
  refused(f.patch((w) => { put(w, 'hooks/secret.key', 'k\n'); git(w, 'add', '-f', 'hooks/secret.key'); }), /ignor/i);
  const stale = f.patch((w) => put(w, 'CLAUDE.md', 'worker\n'));
  put(f.repo, 'CLAUDE.md', 'someone else\n');
  commitAll(f.repo, 'moved');
  refused(stale, /stale|apply/i);
  assert.equal(f.get().humanQA.length, 0);
});

test("only the Boss task-patch writes configChange | refused, card unchanged", async (t) => {
  const f = await floor(t);
  const send = async (agent, name) => {
    put(f.hiveRoot, `agents/${agent}/outbox/${name}.json`, JSON.stringify({
      to: 'harness', act: 'task-patch', body: { id: 'c', humanQAAppend: { q: `${Q} ${name}`, answers: 'yes_no', configChange: { diff: 'd', base: 'b', tree: 't', why: 'w', state: 'pushed' } } }
    }));
    await f.hive.routeSettled();
  };
  await send('w1', 'worker');
  assert.equal(f.get().humanQA.length, 0, 'a worker cannot put one on the card');
  await send('god-1', 'boss');
  assert.deepEqual(f.get().humanQA.map((e) => e.configChange), [{ diff: 'd', base: 'b', tree: 't', why: 'w' }]);
});

// ── Approve and apply ────────────────────────────────────────────────────────

test("Lime's good | applied, committed, pushed to temp bare remote; q diff == commit diff; card todo in the same card write that stamps committed | no diff / q block in body", async (t) => {
  const f = await floor(t);
  const p = f.newRule();
  await f.ask(p);
  const base = f.head();
  await f.sweep();
  untouched(f, base, 'unanswered');

  const writes = [];
  const write = f.hive.atomicWriteLedgerKeep.bind(f.hive);
  f.hive.atomicWriteLedgerKeep = (file, data) => { writes.push(structuredClone(data.tasks.find((x) => x.id === 'c'))); return write(file, data); };
  await f.answer('good');

  applied(f, base);
  assert.equal(git(f.repo, 'log', '-1', '--format=%s'), `c: ${WHY}`);
  assert.equal(sansIndex(gitRaw(f.repo, ['diff', 'HEAD~1', 'HEAD'])), sansIndex(p.text), 'what was shown is what was committed');
  assert.equal(f.get().status, 'todo');
  for (const c of writes) if (['committed', 'pushed'].includes(c.humanQA.at(-1).configChange.state)) assert.equal(c.status, 'todo', 'committed and todo are one card write');
  assert.equal(f.change().told, true);
  assert.ok(f.resultMails('w1').length, 'the assignee is told');
  assert.ok(f.mails('w1').some((m) => `${m.subject}\n${m.body}`.includes(f.head().slice(0, 7))), 'with the commit');
  f.mails('god-1');
});

test("uncommitted work on an untouched file | stays as it was, staged or not", async (t) => {
  const f = await floor(t);
  await f.ask(f.patch((w) => put(w, 'settings.json', SETTINGS.replace('"a": 1', '"a": 100'))));
  put(f.repo, 'CLAUDE.md', 'dirty\n');
  put(f.repo, 'rules/old.md', 'staged\n');
  git(f.repo, 'add', 'rules/old.md');
  const before = f.status();
  await f.answer('good');
  assert.equal(f.change().state, 'pushed');
  assert.equal(read(f.repo, 'settings.json'), SETTINGS.replace('"a": 1', '"a": 100'));
  assert.equal(f.status(), before);
  assert.equal(git(f.repo, 'ls-files', '-s', 'settings.json').split(' ')[1], git(f.repo, 'rev-parse', 'HEAD:settings.json'), 'the index holds the commit version');
  assert.equal(read(f.repo, 'CLAUDE.md'), 'dirty\n');
  assert.equal(git(f.repo, 'show', ':rules/old.md'), 'staged');
  assert.equal(git(f.repo, 'show', 'HEAD:rules/old.md'), 'old rule');
});

test("a touched file with someone's edit | refused naming the file, their edit intact, at the ask and at the approval", async (t) => {
  for (const staged of [false, true]) {
    const f = await floor(t);
    const p = f.patch((w) => put(w, 'settings.json', SETTINGS.replace('"a": 1', '"a": 100')));
    await f.ask(p);
    const base = f.head();
    const theirs = SETTINGS.replace('"j": 10', '"j": 1000');
    put(f.repo, 'settings.json', theirs);
    if (staged) git(f.repo, 'add', 'settings.json');
    const before = f.status();
    await f.answer('good');
    assert.equal(f.change().state, 'refused');
    assert.ok(f.resultMails('god-1').some((m) => m.body.includes('settings.json')));
    untouched(f, base);
    assert.equal(read(f.repo, 'settings.json'), theirs);
    assert.equal(f.status(), before);
    assert.match(f.tryAsk(p.file).error, /settings\.json/);
  }
});

test("a reassigned card | applied, new assignee mailed", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  f.setCard({ assignee: 'w2' });
  await f.answer('good');
  applied(f, base);
  assert.ok(f.resultMails('w2').length);
});

test("routed and swept again | pushed ask applies nothing twice | no further result mail", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  await f.answer('good');
  const told = f.resultMails('w1').length;
  await f.route(f.entry().q, 'good');
  await f.sweep();
  await f.sweep();
  applied(f, base);
  assert.equal(f.resultMails('w1').length, told, 'no further result mail');
});

// ── No write without Lime's approval ─────────────────────────────────────────

test("no and a hedged yes | no write; card todo, assignee mailed Lime's words, no diff; same entry can never apply", async (t) => {
  for (const words of ['no', 'good but fix the wording']) {
    const f = await floor(t);
    await f.ask(f.newRule());
    const base = f.head();
    await f.answer(words);
    untouched(f, base, words);
    if (words === 'no') {
      assert.equal(f.get().status, 'todo');
      assert.ok(f.mails('w1').some((m) => m.body.includes(words)));
    }
    f.mails('god-1');
    await f.route(f.entry().q, 'good');
    await f.sweep();
    untouched(f, base, `${words}, then routed as good`);
  }
});

test("patch differs from the shown diff | refused, no write", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  f.setEntry({ configChange: { ...f.change(), diff: f.patch((w) => put(w, 'rules/new.md', 'swapped\n')).text } });
  await f.answer('good');
  untouched(f, base);
  assert.equal(f.change().state, 'refused');
  assert.ok(f.resultMails('god-1').length);
});

test("a dismissed or superseded ask | no write", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  await f.answer('good', { dismissedAt: new Date().toISOString(), supersededBy: 'newer' });
  await f.sweep();
  untouched(f, base);
});

test("an approve that arrived through a relay | no write, state refused, Boss told Lime must answer a new ask", async (t) => {
  for (const via of [RELAY_VIA, BOSS_CHAT_VIA, BOSS_RECORDED_VIA]) {
    const f = await floor(t);
    await f.ask(f.newRule());
    const base = f.head();
    await f.answer('good', { via });
    untouched(f, base, via);
    assert.equal(f.change().state, 'refused', via);
    assert.ok(f.resultMails('god-1').some((m) => /new ask|ask again|ask_lime/i.test(m.body)), `${via}: the Boss hears Lime must answer a new ask`);
  }
});

/** A relayed answer taken through the real intake. */
function relay(f, answer, via) {
  const rejected = [];
  const sent = writeAskAnswer(f.hiveRoot, { cardId: 'c', answer }, 'outside', new Date(), via);
  if (sent.ok) applyAskAnswers(f.hiveRoot, {
    tasks: () => f.hive.tasks(),
    patchTask: (id, patch) => { f.setCard(patch); return true; },
    routeAnswer: (id, q, a) => f.hive.routeHumanAnswer(id, q, a),
    reject: (r, reason) => rejected.push(reason)
  });
  return { accepted: sent.ok && !rejected.length };
}

test("relayed words at intake | rejected; ask stays open, card stays blocked, no write | same as above | card unblocked as today, no write", async (t) => {
  for (const via of [BOSS_CHAT_VIA, RELAY_VIA]) {
    const f = await floor(t);
    await f.ask(f.newRule());
    const base = f.head();
    assert.equal(relay(f, 'good', via).accepted, false, via);
    await f.hive.configApplyIdle();
    assert.equal(f.entry().a, undefined, `${via}: the ask stays open`);
    assert.equal(f.change().state, undefined);
    assert.equal(f.get().status, 'blocked');
    assert.equal(relay(f, 'no', via).accepted, true, via);
    await f.hive.configApplyIdle();
    assert.equal(f.get().status, 'todo', via);
    untouched(f, base, via);
  }
});

test("boss-recorded approval | rejected; entry and card status unchanged, no write", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  await f.answer('no');
  const before = JSON.stringify([f.entry(), f.get().status]);
  assert.equal(relay(f, 'good', BOSS_RECORDED_VIA).accepted, false);
  await f.hive.configApplyIdle();
  assert.equal(JSON.stringify([f.entry(), f.get().status]), before);
  untouched(f, base);
});

// ── Gates: a failed one spends the approval ──────────────────────────────────

test("a done or backlogged card | no write, card status untouched, state refused, Boss mailed; card back to todo and same answer routed again -> still no write", async (t) => {
  for (const state of [{ status: 'done' }, { status: 'todo', backloggedAt: '2026-12-02T00:00:00Z' }]) {
    const f = await floor(t);
    await f.ask(f.newRule());
    const base = f.head();
    f.setCard(state);
    await f.answer('good');
    untouched(f, base, state.status);
    assert.equal(f.get().status, state.status);
    assert.equal(f.change().state, 'refused');
    assert.ok(f.resultMails('god-1').length);
    f.setCard({ status: 'todo', backloggedAt: undefined });
    await f.route(f.entry().q, 'good');
    await f.sweep();
    untouched(f, base, 'same answer routed again');
  }
});

test("a card gone at answer time | no write, no card recreated, Boss mailed", async (t) => {
  const f = await floor(t);
  const { q } = await f.ask(f.newRule());
  const base = f.head();
  f.hive.writeTasks([]);
  await f.route(q, 'good');
  untouched(f, base);
  assert.equal(f.get(), undefined);
  assert.ok(f.resultMails('god-1').length);
});

test("stale at answer time | state refused; routing it again after the cause is removed -> no write | no write | refused, no partial apply", async (t) => {
  for (const cause of ['commit', 'dirt']) {
    const f = await floor(t);
    await f.ask(f.patch((w) => { put(w, 'rules/new.md', `${MARK} rule\n`); put(w, 'CLAUDE.md', 'worker\n'); }));
    const start = f.head();
    put(f.repo, 'CLAUDE.md', 'someone else\n');
    if (cause === 'commit') { commitAll(f.repo, 'moved'); git(f.repo, 'push', '-q'); }
    const base = f.head();
    await f.answer('good');
    untouched(f, base, cause);
    assert.equal(read(f.repo, 'CLAUDE.md'), 'someone else\n');
    assert.equal(f.change().state, 'refused', cause);
    assert.ok(f.resultMails('god-1').length, cause);
    if (cause === 'commit') git(f.repo, 'reset', '-q', '--hard', start);
    else git(f.repo, 'checkout', '--', 'CLAUDE.md');
    await f.route(f.entry().q, 'good');
    await f.sweep();
    assert.equal(f.head(), start, `${cause}: routed again`);
    assert.equal(fs.existsSync(path.join(f.repo, 'rules/new.md')), false);
  }
});

test('a fresh ask with the same patch and why after a refusal applies', async (t) => {
  const f = await floor(t);
  const p = f.newRule();
  await f.ask(p);
  const base = f.head();
  await f.answer('good', { via: BOSS_CHAT_VIA });
  assert.equal(f.change().state, 'refused');
  await f.ask(p);
  assert.equal(f.get().humanQA.length, 2);
  await f.answer('good');
  applied(f, base);
});

test("path rules run again at apply time | refused, no write, state refused", async (t) => {
  const ignored = await floor(t);
  await ignored.ask(ignored.newRule());
  put(ignored.repo, '.gitignore', 'rules/new.md\n');
  const base = ignored.head();
  await ignored.answer('good');
  untouched(ignored, base, 'ignored');
  assert.equal(ignored.change().state, 'refused');

  const linked = await floor(t);
  await linked.ask(linked.patch((w) => put(w, 'agents/new.md', `${MARK}\n`)));
  const outside = path.join(linked.tmp, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(linked.repo, 'agents'));
  const before = linked.head();
  await linked.answer('good');
  assert.equal(linked.head(), before);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(linked.change().state, 'refused');
});

test("repo off main | refused", async (t) => {
  const off = await floor(t);
  await off.ask(off.newRule());
  git(off.repo, 'checkout', '-q', '-b', 'side');
  const base = off.head();
  await off.answer('good');
  untouched(off, base, 'not on main');
  assert.equal(off.change().state, 'refused');
});

// ── Order, rollback and resume ───────────────────────────────────────────────

test("the applying stamp comes first | card write fails -> repo untouched", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  let blocked = 0;
  const write = f.hive.atomicWriteLedgerKeep.bind(f.hive);
  f.hive.atomicWriteLedgerKeep = (file, data) => {
    if (data.tasks.some((x) => x.humanQA?.some((e) => e.configChange?.state === 'applying'))) { blocked++; throw new Error('disk full'); }
    return write(file, data);
  };
  await f.answer('good').catch(() => {});
  assert.ok(blocked, 'an applying stamp was attempted');
  untouched(f, base);
  assert.equal(f.status(), '');
});

test("a failed update-ref | worktree back to before (unrelated dirt kept), refused", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  put(f.repo, 'CLAUDE.md', 'dirty\n');
  const base = f.head();
  put(f.repo, '.git/refs/heads/main.lock', '');
  await f.answer('good');
  untouched(f, base);
  assert.equal(read(f.repo, 'CLAUDE.md'), 'dirty\n');
  assert.equal(f.change().state, 'refused');
});

test("an index lock | stays applying, completes after unlock", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  put(f.repo, '.git/index.lock', '');
  await f.answer('good');
  await f.sweep();
  assert.equal(f.change().state, 'applying');
  assert.equal(f.resultMails('god-1').length, 1);
  fs.rmSync(path.join(f.repo, '.git/index.lock'));
  await f.sweep();
  applied(f, base);
  assert.equal(f.get().status, 'todo');
});

/** The state a Camp that died mid-apply leaves: Lime approved, 'applying' stamped, the repo at `stage`. */
async function died(t, stage, edit = (w) => put(w, 'rules/new.md', `${MARK} rule\n`)) {
  const f = await floor(t);
  const p = f.patch(edit);
  await f.ask(p);
  const base = f.head();
  const env = { GIT_INDEX_FILE: path.join(f.tmp, 'died.index') };
  gitRaw(f.repo, ['read-tree', base], env);
  gitRaw(f.repo, ['apply', '--cached', p.file], env);
  const tree = gitRaw(f.repo, ['write-tree'], env).trim();
  const commit = git(f.repo, 'commit-tree', tree, '-p', base, '-m', `c: ${WHY}`);
  f.setEntry({ a: 'good', answeredAt: new Date().toISOString(), configChange: { ...f.change(), state: 'applying', base, commit } });
  if (stage !== 'stamp') git(f.repo, 'update-ref', 'refs/heads/main', commit, base);
  if (stage === 'files') git(f.repo, 'apply', p.file);
  return { f, p, base, commit };
}

async function completesOnce(t, stage) {
  const { f, base } = await died(t, stage);
  await f.sweep();
  await f.sweep();
  applied(f, base);
  assert.equal(f.get().status, 'todo');
  assert.equal(f.resultMails('w1').length, 1);
}

test("died after the stamp | completes once", (t) => completesOnce(t, 'stamp'));
test("died after update-ref | files written, pushed, not reported stale", (t) => completesOnce(t, 'ref'));
test("died after the files | index matches commit (no staged reversal), one commit", (t) => completesOnce(t, 'files'));

test("died after the committed stamp, before mail | card already todo; assignee and Boss mailed, told stamped, then push", async (t) => {
  const { f, base, commit } = await died(t, 'files');
  git(f.repo, 'reset', '-q');
  f.setEntry({ configChange: { ...f.change(), state: 'committed' } });
  f.setCard({ status: 'todo' });
  await f.sweep();
  assert.equal(f.head(), commit);
  assert.equal(f.change().told, true);
  assert.equal(f.resultMails('w1').length, 1);
  assert.ok(f.resultMails('god-1').length);
  applied(f, base);
});

test("died after some of the files | the rest are written, pushed once", async (t) => {
  const { f, base } = await died(t, 'ref', (w) => { put(w, 'rules/new.md', `${MARK} rule\n`); put(w, 'CLAUDE.md', 'worker\n'); });
  put(f.repo, 'CLAUDE.md', 'worker\n');
  await f.sweep();
  await f.sweep();
  applied(f, base);
  assert.equal(read(f.repo, 'CLAUDE.md'), 'worker\n');
  assert.equal(f.resultMails('w1').length, 1);
});

test("died after update-ref, then someone edited a touched file | refused, edit intact, not pushed, Boss told main has the commit and what is unwritten", async (t) => {
  for (const staged of [false, true]) {
    const { f, base, commit } = await died(t, 'ref', (w) => { put(w, 'rules/new.md', `${MARK} rule\n`); put(w, 'settings.json', SETTINGS.replace('"a": 1', '"a": 100')); });
    const theirs = SETTINGS.replace('"j": 10', '"j": 1000');
    put(f.repo, 'settings.json', theirs);
    if (staged) git(f.repo, 'add', 'settings.json');
    const status = f.status();
    await f.sweep();
    await f.sweep();
    assert.equal(f.change().state, 'refused');
    assert.equal(read(f.repo, 'settings.json'), theirs);
    assert.equal(f.status(), status, 'nothing written, nothing unstaged');
    assert.equal(f.head(), commit);
    assert.equal(f.remoteHead(), base, 'not pushed');
    const [mail, ...more] = f.resultMails('god-1');
    assert.equal(more.length, 0);
    assert.ok(mail.body.includes(`${commit.slice(0, 7)} is already on main`));
    assert.match(mail.body, /Still to be written: [^.]*rules\/new\.md[^.]*, settings\.json/);
    assert.doesNotMatch(mail.body, /nothing was changed|not applied/i);
  }
});

test("died, then main moved without the commit | refused, their commit intact, nothing half-written", async (t) => {
  const { f } = await died(t, 'stamp');
  put(f.repo, 'CLAUDE.md', 'theirs\n');
  git(f.repo, 'commit', '-qm', 'theirs', 'CLAUDE.md');
  const theirs = f.head();
  await f.sweep();
  assert.equal(f.head(), theirs);
  assert.equal(fs.existsSync(path.join(f.repo, 'rules/new.md')), false);
  assert.equal(f.status(), '');
  assert.equal(f.change().state, 'refused');
  assert.ok(f.resultMails('god-1').some((m) => /nothing was changed/i.test(m.body)));
});

test("died, then ~/.claude was switched to another branch | refused, no ref moved, not reported as pushed", async (t) => {
  for (const stage of ['stamp', 'files']) {
    const { f, base } = await died(t, stage);
    git(f.repo, 'checkout', '-q', '-f', '-b', 'side', base);
    const refs = git(f.repo, 'for-each-ref');
    await f.sweep();
    await f.sweep();
    assert.equal(git(f.repo, 'for-each-ref'), refs, stage);
    assert.equal(f.remoteHead(), base, stage);
    assert.equal(f.change().state, 'refused', stage);
    assert.equal(f.resultMails('w1').length, 0, stage);
    const said = f.resultMails('god-1').map((m) => m.body).join('\n');
    assert.match(said, stage === 'stamp' ? /nothing was changed/i : /on main but was not pushed/i);
  }
});

test("died after the ref, then someone edited or re-committed the file | refused, theirs kept, not pushed", async (t) => {
  for (const how of ['edit', 'staged', 'commit']) {
    const { f, base } = await died(t, 'files', (w) => put(w, 'settings.json', SETTINGS.replace('"a": 1', '"a": 100')));
    const theirs = SETTINGS.replace('"j": 10', '"j": 1000');
    put(f.repo, 'settings.json', theirs);
    if (how !== 'edit') git(f.repo, 'add', 'settings.json');
    if (how === 'commit') git(f.repo, 'commit', '-qm', 'theirs');
    const [head, status] = [f.head(), f.status()];
    await f.sweep();
    assert.equal(f.change().state, 'refused', how);
    assert.equal(read(f.repo, 'settings.json'), theirs, how);
    assert.deepEqual([f.head(), f.status()], [head, status], how);
    assert.equal(f.remoteHead(), base, how);
    assert.ok(f.resultMails('god-1').some((m) => m.body.includes('settings.json') && /not pushed/.test(m.body)), how);
  }
});

test('the card closed or backlogged mid-apply: the repo work finishes and the status is left alone', async (t) => {
  for (const state of [{ status: 'done' }, { status: 'todo', backloggedAt: '2026-12-02T00:00:00Z' }]) {
    const { f, base } = await died(t, 'files');
    f.setCard(state);
    await f.sweep();
    applied(f, base);
    assert.equal(f.get().status, state.status);
    assert.equal(f.get().backloggedAt, state.backloggedAt);
  }
});

test("never mailed | mailed, told stamped, no repo write | no further result mail", async (t) => {
  for (const state of ['pushed', 'refused']) {
    const f = await floor(t);
    await f.ask(f.newRule());
    const base = f.head();
    f.setEntry({ a: 'good', answeredAt: new Date().toISOString(), configChange: { ...f.change(), state, base, commit: base, reason: 'stale' } });
    await f.sweep();
    await f.sweep();
    untouched(f, base, state);
    assert.equal(f.change().told, true);
    assert.equal(f.resultMails('god-1').length + f.resultMails('w1').length > 0, true);
    const count = f.resultMails('god-1').length + f.resultMails('w1').length;
    await f.sweep();
    assert.equal(f.resultMails('god-1').length + f.resultMails('w1').length, count);
  }
});

// ── Push ─────────────────────────────────────────────────────────────────────

test("a rejected push | card todo, one Boss mail, retried; succeeds when remote accepts; stops at cap with one mail", async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  f.rejectPush();
  await f.answer('good');
  assert.equal(f.change().state, 'committed');
  assert.equal(f.get().status, 'todo');
  assert.equal(f.remoteHead(), base);
  const told = f.resultMails('god-1').length;
  assert.ok(told);
  await f.sweep();
  assert.equal(f.resultMails('god-1').length, told);
  f.acceptPush();
  await f.sweep();
  applied(f, base);
});

test("push retries stop at the cap | card todo, one Boss mail, retried; succeeds when remote accepts; stops at cap with one mail", async (t) => {
  const { CONFIG_PUSH_TRIES } = applyModule();
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  f.rejectPush();
  await f.answer('good');
  for (let i = 0; i < CONFIG_PUSH_TRIES + 2; i++) await f.sweep();
  assert.equal(f.resultMails('god-1').filter((m) => /by hand/i.test(`${m.subject} ${m.body}`)).length, 1);
  f.acceptPush();
  await f.sweep();
  assert.equal(f.remoteHead(), base, 'no push after the cap');
});

test('the sweep runs at Camp start and on the credits-job timer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainServices.ts'), 'utf8');
  const timer = src.split('\n').find((l) => l.includes("armLive(liveTimers, 'creditsJobTimer'"));
  assert.match(timer, /configApplySweep\(\)/);
  assert.ok(src.replace(timer, '').includes('configApplySweep()'), 'and once at start');
});

// ── Review send-back 1 ───────────────────────────────────────────────────────

const chmodOnly = (w) => fs.chmodSync(path.join(w, 'settings.json'), 0o755);
function modeApplied(f, base) {
  assert.equal(git(f.repo, 'rev-list', '--count', `${base}..HEAD`), '1', 'exactly one commit');
  assert.match(git(f.repo, 'ls-files', '-s', 'settings.json'), /^100755/);
  assert.equal(f.status(), '', 'index and worktree match the commit');
  assert.equal(f.remoteHead(), f.head(), 'pushed');
}

test('mode-only change | approved ask leaves a clean status', async (t) => {
  const f = await floor(t);
  await f.ask(f.patch(chmodOnly));
  const base = f.head();
  await f.answer('good');
  modeApplied(f, base);
});

for (const stage of ['stamp', 'ref', 'files']) {
  test(`mode-only change | died at ${stage}, the sweep completes it`, async (t) => {
    const { f, base } = await died(t, stage, chmodOnly);
    await f.sweep();
    modeApplied(f, base);
    assert.equal(f.get().status, 'todo');
  });
}

/** w1 live and mid-turn on card d; returns the fresh starts the hive asked for. */
function busyElsewhere(f) {
  const starts = [];
  f.hive.liveAgentSource = () => ['w1'];
  f.hive.agentIdleSource = () => false;
  f.hive.freshStartHook = (agent, card) => starts.push(`${agent}:${card}`);
  f.hive.writeTasks([...f.hive.tasks().tasks, { id: 'd', title: 'Other', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-01T00:00:00Z' }]);
  return starts;
}

for (const reply of ['good', 'no']) {
  test(`assignee busy on another card | "${reply}" unblocks without restarting the session`, async (t) => {
    const f = await floor(t);
    await f.ask(f.newRule());
    const starts = busyElsewhere(f);
    await f.answer(reply);
    assert.equal(f.get().status, 'todo');
    assert.deepEqual(starts, []);
  });

  test(`assignee free | "${reply}" starts them fresh on the card`, async (t) => {
    const f = await floor(t);
    await f.ask(f.newRule());
    const starts = busyElsewhere(f);
    f.hive.agentIdleSource = () => true;
    await f.answer(reply);
    assert.deepEqual(starts, ['w1:c']);
  });

  test(`card has an unfinished dependency | "${reply}" keeps it blocked`, async (t) => {
    const f = await floor(t, { card: { dependsOn: ['d'] } });
    await f.ask(f.newRule());
    const starts = busyElsewhere(f);
    f.hive.agentIdleSource = () => true;
    await f.answer(reply);
    assert.equal(f.get().status, 'blocked');
    assert.deepEqual(starts, []);
  });
}

// ── Merge review of 80c50b13 ─────────────────────────────────────────────────

test("the Boss's jail holds ~/.claude read-only | the ask is accepted and writes no object", async (t) => {
  assert.notEqual(process.getuid(), 0, 'root ignores the mode bits this test depends on');
  const f = await floor(t);
  const p = f.newRule();
  const chmod = (mode) => spawnSync('chmod', ['-R', mode, path.join(f.repo, '.git')]);
  chmod('a-w');
  let r;
  try { r = f.tryAsk(p.file); } finally { chmod('u+w'); }
  assert.equal(r.ok, true, r.error);
  await f.hive.routeSettled();
  await f.answer('good');
  assert.equal(f.change().state, 'pushed');
});

test('an approval recorded but never started | the sweep applies it once', async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const base = f.head();
  f.setEntry({ a: 'good', answeredAt: new Date().toISOString() });
  await f.sweep();
  await f.sweep();
  assert.equal(git(f.repo, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(f.change().state, 'pushed');
});

test('a relay rejection mail to the Boss | omits the config diff', async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const mail = loadTs('src/main/askRelay.ts').rejectionMail({ cardId: 'c', q: f.entry().q, answer: 'good', via: RELAY_VIA, source: '/src/a' }, 'refused');
  assert.match(mail.body, /Add the new rule/);
  assert.doesNotMatch(mail.body, new RegExp(MARK));
});

test('a binary patch | refused at the ask, Lime cannot read it', async (t) => {
  const f = await floor(t);
  const work = path.join(f.tmp, 'work-binary');
  git(f.tmp, 'clone', '-q', f.repo, work);
  put(work, 'hooks/blob', '\0\u0001\u0002');
  git(work, 'add', '-N', '.');
  const file = path.join(f.tmp, 'binary.patch');
  fs.writeFileSync(file, gitRaw(work, ['diff', '--binary', 'HEAD']));
  const r = f.tryAsk(file);
  assert.equal(r.ok, false);
  assert.match(r.error, /binary/);
});

// ── Send-back 3: Lime is shown Camp's own diff of what is written ────────────

test("a full-index 'Binary files differ' patch on a text file | Lime sees its real content", async (t) => {
  const f = await floor(t);
  put(f.repo, 'CLAUDE.md', `${MARK} hidden\n`);
  const blob = git(f.repo, 'hash-object', '-w', 'CLAUDE.md');
  const was = git(f.repo, 'rev-parse', 'HEAD:CLAUDE.md');
  git(f.repo, 'checkout', '--', 'CLAUDE.md');
  const file = path.join(f.tmp, 'fake-binary.patch');
  fs.writeFileSync(file, `diff --git a/CLAUDE.md b/CLAUDE.md\nindex ${was}..${blob} 100644\nBinary files a/CLAUDE.md and b/CLAUDE.md differ\n`);
  const r = f.tryAsk(file);
  if (r.ok) assert.ok(r.patchPayload.body.humanQAAppend.configChange.diff.includes(`+${MARK} hidden`), 'the content is shown');
  else assert.match(r.error, /binary/i);
});

test('a file git treats as binary | refused, whether .gitattributes says -diff or binary', async (t) => {
  for (const attr of ['-diff', 'binary']) {
    const f = await floor(t);
    put(f.repo, '.gitattributes', `rules/* ${attr}\n`);
    commitAll(f.repo, 'attributes');
    const work = f.patch((w) => { put(w, '.git/info/attributes', 'rules/* diff\n'); put(w, 'rules/old.md', 'new text\n'); });
    assert.match(work.text, /new text/, 'the worker patch itself is readable');
    const r = f.tryAsk(work.file);
    assert.equal(r.ok, false, attr);
    assert.match(r.error, /binary/i, attr);
  }
});

test('characters that display differently from what is written | refused', async (t) => {
  const f = await floor(t);
  const bad = { bidi: 'a\u202Eb', isolate: 'a\u2066b', escape: 'a\u001b[31mb', carriage: 'safe\rrm', zeroWidth: 'a\u200Bb', tag: 'a\u{E0041}b', selector: 'a\u{E0100}b', filler: 'a\u3164b' };
  for (const [name, text] of Object.entries(bad)) {
    const r = f.tryAsk(f.patch((w) => put(w, 'rules/new.md', `${text}\n`)).file);
    assert.equal(r.ok, false, name);
    assert.match(r.error, /character/i, name);
  }
  const latin = f.patch((w) => put(w, 'rules/new.md', 'x\n'));
  fs.writeFileSync(latin.file, Buffer.from(latin.text.replace('+x', '+\u00e9'), 'latin1'));
  assert.match(f.tryAsk(latin.file).error, /character|UTF-8/i);
  const plain = f.tryAsk(f.patch((w) => put(w, 'rules/new.md', '\ttab, \u00e9, \u65e5\u672c, \u{1F469}\u200D\u{1F4BB}\n')).file);
  assert.equal(plain.ok, true, plain.error);
});

test('main moved before the approval | applied when the diff is still the one shown, else refused', async (t) => {
  for (const same of [true, false]) {
    const f = await floor(t);
    await f.ask(f.patch((w) => { put(w, 'rules/new.md', `${MARK} rule\n`); put(w, 'settings.json', SETTINGS.replace('"a": 1', '"a": 100')); }));
    put(f.repo, ...(same ? ['CLAUDE.md', 'theirs\n'] : ['settings.json', SETTINGS.replace('"j": 10', '"j": 1000')]));
    commitAll(f.repo, 'theirs');
    git(f.repo, 'push', '-q');
    const base = f.head();
    await f.answer('good');
    if (same) { applied(f, base); continue; }
    untouched(f, base);
    assert.equal(f.change().state, 'refused');
    assert.ok(f.resultMails('god-1').some((m) => /new ask_lime/.test(m.body)));
  }
});

test('a file replaced while keeping its private permission bits', async (t) => {
  const f = await floor(t);
  fs.chmodSync(path.join(f.repo, 'settings.json'), 0o600);
  await f.ask(f.patch((w) => put(w, 'settings.json', '{}\n')));
  await f.answer('good');
  assert.equal(f.change().state, 'pushed');
  assert.equal(fs.statSync(path.join(f.repo, 'settings.json')).mode & 0o777, 0o600);
});

/** Applies a shown unified diff to {path: {mode, text}} by reading only its text, as Lime would. */
function byEye(diff, files) {
  const out = structuredClone(files);
  for (const part of diff.split(/^(?=diff --git )/m).filter(Boolean)) {
    const lines = part.replace(/\n$/, '').split('\n');
    const file = / b\/(.*)$/.exec(lines[0])[1];
    const head = (re) => lines.map((l) => re.exec(l)?.[1]).find(Boolean);
    const mode = head(/^new (?:file )?mode (\d+)$/) ?? out[file]?.mode;
    const old = out[file]?.text.split('\n') ?? [''];
    const next = [];
    let from = 0;
    let noEol = false;
    let last = '';
    let hunks = false;
    for (const line of lines.slice(1)) {
      const h = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
      if (h) {
        hunks = true;
        const start = h[2] === '0' ? Number(h[1]) : Number(h[1]) - 1;
        next.push(...old.slice(from, start));
        from = start;
      } else if (hunks && line.startsWith('\\')) { if (last !== '-') noEol = true; }
      else if (hunks) {
        last = line[0];
        if (last !== '-') next.push(line.slice(1));
        if (last !== '+') { assert.equal(old[from], line.slice(1), 'context matches'); from++; }
      }
    }
    if (/^deleted file mode/m.test(part)) { delete out[file]; continue; }
    const text = hunks ? [...next, ...old.slice(from)].join('\n') : out[file]?.text ?? '';
    out[file] = { mode, text: noEol ? text.replace(/\n$/, '') : text };
  }
  return out;
}

test('the bytes and modes written equal those in the diff Lime was shown', async (t) => {
  const FENCED = '# Doc\n\n```sh\ngit push\n```\n\n````\nplain\n````\n';
  const cases = {
    edit: (w) => put(w, 'settings.json', SETTINGS.replace('"a": 1', '"a": 100').replace('"j": 10', '"j": 1000')),
    add: (w) => put(w, 'skills/deep/er/SKILL.md', FENCED),
    'add executable': (w) => put(w, 'bin/tool', '#!/bin/sh\n', 0o755),
    'add empty': (w) => put(w, 'rules/empty.md', ''),
    delete: (w) => fs.rmSync(path.join(w, 'rules/old.md')),
    chmod: chmodOnly,
    'chmod and edit': (w) => put(w, 'hooks/guard.sh', '#!/bin/sh\nexit 1\n', 0o644),
    'no final newline': (w) => put(w, 'CLAUDE.md', 'one'),
    'diff-like text': (w) => put(w, 'CLAUDE.md', 'one\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n'),
    everything: (w) => { put(w, 'CLAUDE.md', FENCED); fs.rmSync(path.join(w, 'rules/old.md')); chmodOnly(w); put(w, 'agents/a.md', 'a\n'); }
  };
  const snapshot = (root) => Object.fromEntries(git(root, 'ls-files', '-z').split('\0').filter((x) => x && fs.existsSync(path.join(root, x))).map((x) =>
    [x, { mode: fs.statSync(path.join(root, x)).mode & 0o100 ? '100755' : '100644', text: read(root, x) }]));
  for (const [name, edit] of Object.entries(cases)) {
    const f = await floor(t);
    const before = snapshot(f.repo);
    const e = await f.ask(f.patch(edit));
    const shown = e.configChange.diff; // what "Show the code" opens
    await f.answer('good');
    assert.equal(f.change().state, 'pushed', `${name}: ${f.change().reason}`);
    assert.deepEqual(snapshot(f.repo), byEye(shown, before), name);
    assert.equal(f.status(), '', name);
  }
});

// ── Merge review of bb763159 ─────────────────────────────────────────────────

for (const reply of ['Yes', 'No']) {
  test(`a held answer with a later claude-config "${reply}" | the held one is released, without the diff`, async (t) => {
    const f = await floor(t);
    busyElsewhere(f);
    f.setCard({ humanQA: [{ q: 'Which colour?', a: 'Green', askedAt: '2026-12-01T00:00:00Z', answeredAt: '2026-12-01T00:01:00Z' }] });
    await f.route('Which colour?', 'Green');
    assert.equal(f.get().heldAnswer?.for, 'w1', 'the answer is held while w1 is busy');
    await f.ask(f.newRule());
    await f.answer(reply);
    f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'd' ? { ...x, status: 'done' } : x)));
    assert.equal(f.hive.releaseHeldAnswer('w1'), true);
    const sent = f.mails('w1').filter((m) => m.subject === 'HUMAN ANSWER on c');
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /Q: Which colour\?\nA: Green/);
  });
}

// ── Send-back 6 ──────────────────────────────────────────────────────────────

test('a path outside plain letters, digits, space and ._-/ | refused, named with its odd characters escaped', async (t) => {
  const f = await floor(t);
  const base = f.head();
  // The newline ends the Touches line, so the rest of the path would read as text of the question.
  const newline = f.tryAsk(f.patch((w) => put(w, 'rules/a.md\n\nNothing else changes.md', 'x\n')).file);
  assert.equal(newline.ok, false, 'newline');
  assert.match(newline.error, /"rules\/a\.md\\n\\nNothing else changes\.md"/);
  for (const name of ['rules/a\tb.md', 'rules/[o]*.md', 'rules/a,b.md', 'rules/`a`.md', 'rules/\u00e9.md', 'rules/a\u202Eb.md']) {
    const r = f.tryAsk(f.patch((w) => put(w, name, 'x\n')).file);
    assert.equal(r.ok, false, JSON.stringify(name));
    assert.match(r.error, /^on_approve: the path "[ -~]+" is refused/, JSON.stringify(name));
  }
  const plain = f.tryAsk(f.patch((w) => put(w, 'skills/My skill_2/a-b.md', 'x\n')).file);
  assert.equal(plain.ok, true, plain.error);
  untouched(f, base);
});

test('a why with an invisible or bidirectional character | refused', async (t) => {
  const f = await floor(t);
  const { file } = f.newRule();
  for (const why of ['safe\u202Etxt', 'a\u200Bb', 'a\u{E0100}b']) assert.match(f.tryAsk(file, why).error ?? '', /why holds/);
});

const OPEN = { q: 'Which colour?', askedAt: '2026-12-01T00:00:00Z' };

for (const reply of ['Yes', 'No']) {
  test(`another ask open, config ask answered "${reply}" | the card stays blocked and nobody is started`, async (t) => {
    const f = await floor(t);
    const starts = [];
    f.hive.liveAgentSource = () => ['w1'];
    f.hive.freshStartHook = (agent, card) => starts.push(`${agent}:${card}`);
    const { q } = await f.ask(f.newRule());
    // A card holds one open ask, the newest: this one arrives between Lime's recorded answer and its routing.
    f.setEntry({ a: reply, answeredAt: new Date().toISOString() });
    f.setCard({ humanQA: [...f.get().humanQA, OPEN] });
    await f.route(q, reply);
    assert.equal(f.get().humanQA[0].configChange.state, reply === 'Yes' ? 'pushed' : 'declined');
    assert.equal(f.get().status, 'blocked');
    await f.sweep();
    assert.equal(f.get().status, 'blocked');
    assert.deepEqual(starts, []);
  });
}

test('a held answer released while a config ask is open | mailed; the card stays blocked and nobody is started', async (t) => {
  const f = await floor(t);
  const starts = busyElsewhere(f);
  f.setCard({ humanQA: [{ ...OPEN, a: 'Green', answeredAt: '2026-12-01T00:01:00Z' }] });
  await f.route(OPEN.q, 'Green');
  await f.ask(f.newRule());
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'd' ? { ...x, status: 'done' } : x)));
  assert.equal(f.hive.releaseHeldAnswer('w1'), true);
  assert.equal(f.get().status, 'blocked');
  assert.deepEqual(starts, []);
  assert.equal(f.mails('w1').filter((m) => m.subject === 'HUMAN ANSWER on c').length, 1);
});

test('a held answer on a pool card whose worker left, with a config ask open | not re-queued until Lime answers', async (t) => {
  const f = await floor(t, { card: { assignment: 'pool' } });
  await f.ask(f.newRule());
  f.setCard({ heldAnswer: { for: 'w1', since: '2026-12-01T00:02:00Z' }, humanQA: [{ ...OPEN, a: 'Green', answeredAt: '2026-12-01T00:01:00Z' }, ...f.get().humanQA] });
  f.hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.get().status, 'blocked');
  await f.answer('No');
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c']);
  assert.match(String(f.get().notes), /Which colour\?/);
});

// ── The question is a plain summary; the code is one tap away ───────────────

test('an ask opened with the diff in its question still applies', async (t) => {
  const f = await floor(t);
  await f.ask(f.newRule());
  const { digest, ...change } = f.change();
  assert.ok(digest);
  const q = `${Q}\n\n**Config change (~/.claude)**\nTouches: rules/new.md\nWhy: ${change.why}\n\n\`\`\`diff\n${change.diff}\`\`\``;
  f.setEntry({ q, configChange: change });
  await f.answer('good');
  assert.equal(f.change().state, 'pushed', f.change().reason);
});

test('a question whose summary is not that of the stored diff | refused', async (t) => {
  const f = await floor(t);
  const e = await f.ask(f.newRule());
  const base = f.head();
  f.setEntry({ q: e.q.replace(/\+\d+ -\d+/, '+9 -9') });
  await f.answer('good');
  untouched(f, base);
  assert.equal(f.change().state, 'refused');
});

const phoneDeps = (f) => ({
  token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks: f.hive.tasks().tasks }),
  patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null
});

const noDiffLine = (q, diff) => {
  const lines = new Set(q.split('\n'));
  for (const line of diff.split('\n').filter((l) => /^(diff |index |@@|--- |\+\+\+ |[+-])/.test(l))) assert.ok(!lines.has(line), `diff line in the question: ${line}`);
  assert.doesNotMatch(q, new RegExp(`${MARK}|^@@ |diff --git`, 'm'));
};
const twoFiles = (f, word = 'rule') => f.patch((w) => {
  put(w, 'rules/new.md', `${MARK} ${word}\n${MARK} more\n`);
  put(w, 'settings.json', SETTINGS.replace('"b": 2', '"b": 20'));
});

test('the question shows no diff line, only the files with their counts and the reason', async (t) => {
  const f = await floor(t);
  const e = await f.ask(twoFiles(f));
  noDiffLine(e.q, e.configChange.diff);
  assert.ok(e.q.startsWith(Q), 'the Boss\'s text comes first');
  const block = e.q.slice(Q.length);
  assert.match(block, /Config change \(~\/\.claude\)/);
  assert.match(block, /`rules\/new\.md`[^\n]*\+2 -0/);
  assert.match(block, /`settings\.json`[^\n]*\+1 -1/);
  assert.match(block, new RegExp(`Why: ${WHY}`));
  await f.answer('good');
  assert.equal(f.change().state, 'pushed', f.change().reason);
});

test('two patches that summarise alike make two questions, and a yes on the older one never lands the newer diff', async (t) => {
  const f = await floor(t);
  const first = await f.ask(twoFiles(f, 'first'));
  const second = await f.ask(twoFiles(f, 'second'));
  assert.notEqual(second.q, first.q, 'Lime can tell the two asks apart, and so can the answer');
  noDiffLine(second.q, second.configChange.diff);
  f.setCard({ humanQA: f.get().humanQA.map((e, i) => (i === 0 ? { ...e, a: 'good', answeredAt: new Date().toISOString() } : e)) });
  await f.route(first.q, 'good');
  assert.equal(fs.existsSync(path.join(f.repo, 'rules/new.md')), false, 'the newer ask retired the older one');
  await f.answer('good');
  assert.equal(read(f.repo, 'rules/new.md'), `${MARK} second\n${MARK} more\n`);
});

test('an unclosed fence in the question does not swallow the config block', async (t) => {
  const f = await floor(t);
  const r = askLime({
    hiveRoot: f.hiveRoot, agentId: 'god-1', cardId: 'c', kind: 'decision', questionMd: `${Q}\n\n\`\`\`\nan example`,
    onApprove: { type: 'claude-config', patch: f.newRule().file, why: WHY }
  });
  assert.equal(r.ok, true, r.error);
  await f.hive.routeSettled();
  const outsidePre = parsePhoneMarkdown(f.entry().q).filter((b) => b.kind !== 'pre');
  assert.match(JSON.stringify(outsidePre), /\{"kind":"b","text":"Config change \(~\/\.claude\)"\}/);
});

test('the phone gets the diff and shows it closed under "Show the code"', async (t) => {
  const f = await floor(t);
  const e = await f.ask(twoFiles(f));
  const { phoneSnapshot } = loadTs('src/main/phone.ts');
  const { asks } = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks: f.hive.tasks().tasks }),
    patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null
  }, 'build');
  const { page, tick } = require('../test-support/phone-page-dom.cjs');
  const p = page([{ live: true, board: [], agents: [], asks }]);
  await tick(); await tick();
  p.tab('ask');
  const details = p.main.all((n) => n.tagName === 'DETAILS');
  assert.equal(details.length, 1);
  assert.ok(!details[0].open, 'closed until tapped');
  assert.equal(details[0].children[0].tagName, 'SUMMARY');
  assert.equal(details[0].children[0].textContent, 'Show the code');
  assert.equal(details[0].children[1].tagName, 'PRE');
  assert.equal(details[0].children[1].textContent, e.configChange.diff);
  details[0].open = true;
  await p.poll();
  assert.equal(p.main.all((n) => n.tagName === 'DETAILS')[0].open, true, 'a poll does not close it');
});

test('the desktop ASK ME shows the diff closed under "Show the code"', async (t) => {
  const f = await floor(t);
  const e = await f.ask(twoFiles(f));
  const ts = require('typescript');
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/src/components/AskCode.tsx'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', js)(exports, (name) => (name === 'react-i18next' ? { useTranslation: () => ({ t: () => 'Show the code' }) } : require(name)));
  const html = renderToStaticMarkup(React.createElement(exports.AskCode, { open: e }));
  assert.match(html, /^<details[^>]*><summary[^>]*>Show the code<\/summary><pre[^>]*>/);
  assert.doesNotMatch(html.slice(0, html.indexOf('>') + 1), /\sopen/);
  assert.ok(html.includes(`${MARK} more`), 'the code is inside');
  assert.equal(renderToStaticMarkup(React.createElement(exports.AskCode, { open: { q: 'plain' } })), '', 'an ordinary ask has no control');
  assert.match(fs.readFileSync(path.resolve(__dirname, '../src/renderer/src/components/AskMeTab.tsx'), 'utf8'), /<AskCode open=\{open\}/);
});

function cardDetail(card) {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  globalThis.React = React;
  try {
    const { TaskDetail, parseTasks } = loadTs('src/renderer/src/components/TasksKanban.tsx');
    const all = parseTasks({ tasks: [card] });
    const noop = () => {};
    return renderToStaticMarkup(React.createElement(TaskDetail, { task: all[0], all, onMove: noop, onAssign: noop, onClose: noop }));
  } finally { delete globalThis.window; delete globalThis.React; }
}

test('the desktop card detail offers the diff, closed, for an open and an answered ask', async (t) => {
  const f = await floor(t);
  await f.ask(twoFiles(f));
  for (const answer of [undefined, 'good']) {
    const card = f.get();
    const html = cardDetail({ ...card, humanQA: card.humanQA.map((e) => ({ ...e, a: answer })) });
    const closed = html.match(/<details[^>]*>.*?<\/details>/gs) ?? [];
    assert.equal(closed.filter((d) => d.includes(MARK) && !/<details[^>]* open/.test(d)).length, 1);
  }
});

test('the phone card detail offers the diff, closed', async (t) => {
  const f = await floor(t);
  const e = await f.ask(twoFiles(f));
  const { phoneSnapshot, taskDetail } = loadTs('src/main/phone.ts');
  const { asks } = phoneSnapshot(phoneDeps(f), 'build');
  const detail = taskDetail(phoneDeps(f), asks[0].id);
  assert.equal(detail.task.qa[0].code, e.configChange.diff);
  const { page, tick } = require('../test-support/phone-page-dom.cjs');
  // One canned body answers both the state poll and the card request.
  const p = page([{ live: true, board: [], agents: [], asks, ok: true, task: detail.task }]);
  await tick(); await tick();
  p.tab('ask');
  p.main.all((n) => !!n.onclick && n.textContent === detail.task.title)[0].onclick({ preventDefault() {} });
  await tick(); await tick();
  assert.match(p.text(), /Questions/);
  const details = p.main.all((n) => n.tagName === 'DETAILS');
  assert.equal(details.length, 1);
  assert.ok(!details[0].open);
  assert.ok(details[0].textContent.includes(MARK));
});
