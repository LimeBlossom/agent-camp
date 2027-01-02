'use strict';
// Card camp-rename-agent-moves-everything: the one search for an old value, and the sweep that ends a rename with it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../test-support/agent-rename-floor.cjs');
const { OLD, NEW, THIRD, OTHER, BOSS } = F;

const REQUIRED = ['repo', 'hive', 'roster', 'config', 'agent-folders', 'scratch', 'claude', 'codex', 'theme-packs', 'vault', 'palace', 'databases'];
const late = (f, name, id) => { const file = path.join(f.hive, name); F.put(file, { who: id }); return file; };
const named = (list, file) => list.some((x) => String(x.path).endsWith(path.basename(file)));
const search = async (f) => F.rename.searchDueSweeps(f.places);
const one = (list) => { assert.equal(list.length, 1, JSON.stringify(list)); return list[0]; };
const journals = (f) => fs.readdirSync(path.join(f.hive, 'agent-rename-journal')).filter((n) => n.endsWith('.json'));

test('the journal outlives the rename until its sweep is reported', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const j = F.json(f.journal(OLD));
  assert.deepEqual([j.phase, j.sweep], ['moved', 'due']);
  const result = one(await search(f));
  assert.ok(fs.existsSync(f.journal(OLD)), 'a search alone ends nothing');
  await F.rename.storeSweepResult(f.places, result);
  assert.equal(fs.existsSync(f.journal(OLD)), false);
  assert.ok(JSON.stringify(F.json(f.file.renames)).includes('"missed"'), 'the result is on the rename\'s record');
  assert.equal(F.bossMail(f).length, 1);
  assert.deepEqual(await search(f), []);
});

test('a sweep cut short by a quit runs again and reports the missed file', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  await search(f); // Camp quits before the result is stored
  assert.equal(F.bossMail(f).length, 0);
  const file = late(f, 'late.json', OLD);
  await F.run(f);
  await F.rename.runDueSweeps(f.places);
  assert.ok(one(F.bossMail(f)).body.includes(path.basename(file)));
  assert.equal(fs.existsSync(f.journal(OLD)), false);
});

test('a second rename takes over the unreported sweep of the first', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  await F.renamed(f, NEW, 'Empoleon');
  assert.deepEqual(journals(f), [OLD + '.json'], 'one file per agent, written over');
  const files = [late(f, 'late-a.json', OLD), late(f, 'late-b.json', NEW)];
  const result = one(await search(f));
  assert.deepEqual([...result.ids].sort(), [OLD, NEW].sort());
  for (const file of files) assert.ok(named(result.missed, file), file);
  await F.rename.storeSweepResult(f.places, result);
  assert.deepEqual(journals(f), []);
  assert.equal(F.bossMail(f).length, 1);
});

test('a stop right after the second journal is written leaves one journal and no stale sweep', async (t) => {
  for (const [name, id, ids] of [['Piplup', OLD, [NEW]], ['Empoleon', THIRD, [OLD, NEW]]]) {
    const f = F.floor(t);
    await F.renamed(f);
    await F.ask(f, NEW, name);
    await F.runUntil(f, (s) => s.name === 'journal');
    assert.deepEqual(journals(f), [OLD + '.json']);
    assert.deepEqual(await search(f), [], 'an unfinished rename is not swept');
    await F.run(f);
    assert.equal(F.json(f.file.registry).agents[id]?.name, name);
    const result = one(await search(f));
    assert.deepEqual([...result.ids].sort(), [...ids].sort());
    assert.deepEqual(result.missed, []);
    await F.rename.storeSweepResult(f.places, result);
    assert.equal(F.bossMail(f).length, 1);
  }
});

test('renaming back before the sweep reports searches only the id left behind', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  await F.renamed(f, NEW, 'Piplup');
  const result = one(await search(f));
  assert.deepEqual(result.ids, [NEW]);
  assert.deepEqual(result.missed, []);
});

test('an undone second rename leaves the first sweep due', async (t) => {
  // Without a restart, and with Camp stopped between the second journal write and the step that fails: what the second
  // journal carries of the first must be on disk, not in memory.
  for (const restart of [false, true]) {
    const f = F.floor(t);
    await F.renamed(f);
    const first = fs.readFileSync(f.journal(OLD), 'utf8');
    await F.ask(f, NEW, 'Empoleon');
    if (restart) await F.runUntil(f, (s) => s.name === 'journal');
    const [r] = await F.run(f, { beforeStep: (s) => { if (!s.undo && s.name.includes('registry')) throw new Error('disk full'); } });
    assert.equal(r.result, 'undone');
    assert.deepEqual(journals(f), [OLD + '.json']);
    assert.deepEqual(F.json(f.journal(OLD)), JSON.parse(first), 'the first rename\'s journal is back');
    const file = late(f, 'late.json', OLD);
    const result = one(await search(f));
    assert.deepEqual(result.ids, [OLD]);
    assert.ok(named(result.missed, file));
  }
});

test('a sweep result for a replaced journal is ignored', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  late(f, 'late.json', NEW); // the current id now, left behind after the next rename
  const stale = one(await search(f));
  await F.renamed(f, NEW, 'Empoleon');
  await F.rename.storeSweepResult(f.places, stale);
  assert.equal(F.bossMail(f).length, 0);
  assert.equal(F.json(f.journal(OLD)).sweep, 'due');
  await F.rename.runDueSweeps(f.places);
  assert.equal(F.bossMail(f).length, 1);
});

test('a repeated sweep sends the same result once', async (t) => {
  for (const read of [false, true]) {
    const f = F.floor(t);
    await F.renamed(f);
    const due = fs.readFileSync(f.journal(OLD), 'utf8');
    await F.rename.runDueSweeps(f.places);
    const box = path.join(f.agent(BOSS), 'inbox');
    if (read) for (const n of fs.readdirSync(box).filter((x) => x.endsWith('.json'))) fs.renameSync(path.join(box, n), path.join(box, '.done', n));
    F.put(f.journal(OLD), due); // the stop came after the mail and before the journal was deleted
    await F.rename.runDueSweeps(f.places);
    assert.equal(F.bossMail(f).length, 1, 'read: ' + read);
    F.put(f.journal(OLD), due);
    late(f, 'late.json', OLD);
    await F.rename.runDueSweeps(f.places);
    assert.equal(F.bossMail(f).length, 2, 'a different result is news');
  }
});

test('a sweep reports a pending store and runs again when it is done', async (t) => {
  const f = F.floor(t);
  const release = F.lock(t, f.file.palace);
  await F.renamed(f);
  const first = one(await search(f));
  assert.ok(first.pending.some((x) => x.place === 'palace'), JSON.stringify(first.pending));
  assert.ok(!first.missed.some((x) => x.place === 'palace'));
  await F.rename.storeSweepResult(f.places, first);
  assert.ok(fs.existsSync(f.journal(OLD)), 'still due');
  release();
  await F.run(f);
  const second = one(await search(f));
  assert.deepEqual(second.pending, []);
  await F.rename.storeSweepResult(f.places, second);
  assert.equal(fs.existsSync(f.journal(OLD)), false);
});

test('the sweep tells history, pending, missed and unsearched places apart', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const missed = late(f, 'late.json', OLD);
  fs.rmSync(path.join(f.userData, 'themes'), { recursive: true });
  const r = one(await search(f));
  for (const name of ['log.jsonl', 'cost-ledger.jsonl', 'board.md', 'report.md', 'tasks.json']) assert.ok(named(r.history, name), name + ' is history');
  assert.deepEqual(r.missed.map((x) => path.basename(x.path)), [path.basename(missed)], 'nothing else is left behind');
  assert.deepEqual(r.pending, []);
  assert.ok(r.unsearched.some((x) => x.place === 'theme-packs'), 'an absent place is named, never silent');
  assert.ok(!named(r.missed, 'log.jsonl'));
});

test('the live place list names every required place', () => {
  assert.deepEqual([...new Set(F.sweep.LIVE_PLACES.map((p) => p.id))].sort(), [...REQUIRED].sort());
});

test('the rename planner uses exactly the places marked as moved', async (t) => {
  const f = F.floor(t);
  const moved = F.sweep.LIVE_PLACES.filter((p) => p.moves).map((p) => p.id);
  for (const id of ['repo', 'theme-packs']) assert.ok(!moved.includes(id), id + ' is search-only');
  const plan = await F.rename.dryRunAgentRename(f.places, { id: OLD, name: 'Prinplup' });
  assert.deepEqual([...new Set([...plan.moves, ...plan.stores].map((x) => x.place))].sort(), [...new Set(moved)].sort());
});

test('the sweep reports an old value left in a tracked repo file', async (t) => {
  const f = F.floor(t);
  for (const repo of [f.campRepo, f.project]) {
    F.put(path.join(repo, 'docs', 'owner-' + path.basename(repo) + '.md'), 'Ask ' + OLD + '.\n');
    F.git(repo, 'add', '-A');
    F.put(path.join(repo, 'untracked.md'), OLD);
  }
  await F.renamed(f);
  const r = one(await search(f));
  const found = r.missed.filter((x) => x.place === 'repo').map((x) => path.basename(x.path)).sort();
  assert.deepEqual(found, ['owner-GameDevAssets.md', 'owner-camp.md']);
  assert.equal(fs.readFileSync(path.join(f.campRepo, 'docs', 'owner-camp.md'), 'utf8'), 'Ask ' + OLD + '.\n', 'reported, not changed');
});

test('the sweep reports an old value left in a theme pack', async (t) => {
  const f = F.floor(t);
  const file = path.join(f.userData, 'themes', 'pokemon', 'sprites.json');
  F.put(file, { [OLD]: 'sprite.png' });
  await F.renamed(f);
  const r = one(await search(f));
  assert.ok(r.missed.some((x) => x.place === 'theme-packs' && String(x.path).endsWith('sprites.json')));
  assert.deepEqual(F.json(file), { [OLD]: 'sprite.png' });
});

test('names and link targets under a linked scratch root are searched', async (t) => {
  const f = F.floor(t);
  assert.ok(fs.lstatSync(f.places.scratchRoot).isSymbolicLink());
  const VALUE = 'zz-old-value';
  F.put(path.join(f.scratch, OTHER, VALUE + '.txt'), 'x');
  fs.symlinkSync(path.join(f.scratch, VALUE, 'gone'), path.join(f.scratch, OTHER, 'pointer'));
  const r = await F.sweep.sweepOldValues(f.places, { values: [VALUE] });
  const found = r.missed.filter((x) => x.place === 'scratch').map((x) => path.basename(x.path)).sort();
  assert.deepEqual(found, ['pointer', VALUE + '.txt']);
});

test('the vault is searched once, as the vault, and its daily logs are history', async (t) => {
  const f = F.floor(t);
  const VALUE = 'zz-old-value';
  const vault = f.places.vault;
  F.put(path.join(vault, 'Daily Logs', '2026-09-27.md'), VALUE);
  F.put(path.join(vault, 'Software Design', 'Harness.md'), VALUE);
  F.git(vault, 'init', '-q'); F.git(vault, 'add', '-A'); F.git(vault, 'commit', '-qm', 'notes');
  // An agent works in the vault, which makes it a repository of the floor too.
  const registry = F.json(path.join(f.hive, 'registry.json'));
  registry.agents[BOSS] = { ...registry.agents[BOSS], cwd: vault };
  F.put(path.join(f.hive, 'registry.json'), registry);
  const r = F.sweep.sweepOldValues(f.places, { values: [VALUE] });
  const rows = (list) => list.filter((x) => String(x.path).startsWith(vault)).map((x) => x.place + ' ' + path.basename(x.path));
  assert.deepEqual(rows(r.missed), ['vault Harness.md']);
  assert.deepEqual(rows(r.history), ['vault 2026-09-27.md']);
});

// The first real rename search (2026-12-29, piplup-muejsgu8) gave 235 rows, 2 of them real: 54 were scratch copies and dumps,
// and the hive counted as not searched because of its socket.
test('a socket in the hive does not make the hive unsearched', async (t) => {
  const f = F.floor(t);
  const VALUE = 'zz-old-value';
  const server = require('node:net').createServer();
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(path.join(f.hive, 'hooks.sock'), ok); });
  t.after(() => server.close());
  const file = late(f, 'late.json', VALUE);
  for (const r of [F.sweep.sweepOldValues(f.places, { values: [VALUE] }), await F.sweep.searchOldValues(f.places, { values: [VALUE] })]) {
    assert.deepEqual(r.unsearched.filter((x) => x.place === 'hive' && /sock|device/i.test(x.why)), []);
    assert.ok(named(r.missed, file));
  }
});

test('scratch checkouts, saved output and folders set aside are not live', async (t) => {
  const f = F.floor(t);
  const VALUE = 'zz-old-value';
  for (const copy of ['work-a', 'work-b']) {
    const checkout = path.join(f.scratch, OTHER, copy);
    F.git(f.campRepo, 'worktree', 'add', '-q', '--detach', checkout);
    F.put(path.join(checkout, 'tools', 'decimate.py'), VALUE);
    F.put(path.join(checkout, VALUE + '.txt'), 'x');
  }
  F.put(path.join(f.scratch, OTHER, 'camp-tool-output', 'dump.txt'), VALUE);
  F.put(path.join(f.scratch, '.holding', '2026-12-23', OTHER, 'config.json.bak'), VALUE);
  F.put(path.join(f.scratch, OTHER, 'notes.txt'), VALUE);
  const inScratch = (list) => list.filter((x) => x.place === 'scratch').map((x) => path.basename(x.path)).sort();
  for (const r of [F.sweep.sweepOldValues(f.places, { values: [VALUE] }), await F.sweep.searchOldValues(f.places, { values: [VALUE] })]) {
    assert.deepEqual(inScratch(r.missed), ['notes.txt']);
    assert.deepEqual(inScratch(r.history), ['dump.txt']);
    assert.deepEqual(inScratch(r.unsearched), ['.holding', OTHER], 'set aside, never opened; the checkouts named');
    const row = r.unsearched.find((x) => x.place === 'scratch' && path.basename(x.path) === OTHER);
    assert.match(row.why, /^2 git checkouts whose own work is not searched[^]*work-a, work-b/, 'a branch, an uncommitted or an untracked file may hold it');
  }
});

test('a scratch checkout whose own folder name holds the value is found', async (t) => {
  const f = F.floor(t);
  const VALUE = 'zz-old-value';
  const read = path.join(f.scratch, OTHER, VALUE + '-work');
  F.git(f.campRepo, 'worktree', 'add', '-q', '--detach', read);
  const clone = path.join(f.scratch, THIRD, 'clone-' + VALUE);
  F.git(f.root, 'init', '-q', clone);
  fs.symlinkSync(path.join(f.root, VALUE), path.join(read, 'inside-link'));
  for (const r of [F.sweep.sweepOldValues(f.places, { values: [VALUE] }), await F.sweep.searchOldValues(f.places, { values: [VALUE] })]) {
    assert.deepEqual(r.missed.filter((x) => x.place === 'scratch').map((x) => path.join(fs.realpathSync(path.dirname(x.path)), path.basename(x.path))).sort(), [read, clone].map((c) => path.join(fs.realpathSync(path.dirname(c)), path.basename(c))).sort(), 'the folders, and nothing inside them');
  }
});

test('a scratch checkout of a repository the repo place does not read is listed as not searched', async (t) => {
  const f = F.floor(t);
  const VALUE = 'zz-old-value';
  const plant = (dir) => { F.put(path.join(dir, 'uses.md'), VALUE); return dir; };
  const clone = path.join(f.scratch, OTHER, 'clone');
  F.git(f.root, 'init', '-q', clone);
  const other = path.join(f.root, 'elsewhere');
  F.put(path.join(other, 'a.md'), 'a');
  F.git(other, 'init', '-q'); F.git(other, 'add', '-A'); F.git(other, 'commit', '-qm', 'a');
  F.git(other, 'worktree', 'add', '-q', '--detach', path.join(f.scratch, OTHER, 'branch'));
  F.put(path.join(f.scratch, THIRD, 'broken', '.git'), 'gitdir: /nowhere/at/all\n');
  F.git(f.campRepo, 'worktree', 'add', '-q', '--detach', path.join(f.scratch, THIRD, 'read'));
  for (const dir of [clone, path.join(f.scratch, OTHER, 'branch'), path.join(f.scratch, THIRD, 'broken')]) plant(dir);
  for (const r of [F.sweep.sweepOldValues(f.places, { values: [VALUE] }), await F.sweep.searchOldValues(f.places, { values: [VALUE] })]) {
    const rows = r.unsearched.filter((x) => x.place === 'scratch' && !x.path.endsWith('.holding'));
    const unread = rows.filter((x) => /repositories that are not searched/.test(x.why));
    assert.deepEqual(unread.map((x) => [path.basename(x.path), /^\d+/.exec(x.why)?.[0]]).sort(), [[OTHER, '2'], [THIRD, '1']].sort());
    assert.match(unread.find((x) => path.basename(x.path) === THIRD).why, /broken/);
    const own = rows.filter((x) => !unread.includes(x));
    assert.deepEqual(own.map((x) => [path.basename(x.path), x.why.split(': ')[1]]), [[THIRD, 'read']], 'a checkout of a repository that is read has its own row');
  }
});

test('the old value search finds a setting name in every place', async (t) => {
  const f = F.floor(t);
  const VALUE = 'fogDensityOld';
  F.put(path.join(f.campRepo, 'fog.md'), VALUE); F.git(f.campRepo, 'add', '-A');
  F.put(path.join(f.hive, 'late.json'), { note: VALUE });
  F.change(f.file.roster, (r) => { r.note = VALUE; });
  F.change(f.file.config, (c) => { c.note = VALUE; });
  F.put(path.join(f.agent(OTHER), 'note.md'), VALUE);
  F.put(path.join(f.scratch, OTHER, 'note.md'), VALUE);
  F.put(path.join(f.home, '.claude', 'rules', 'note.md'), VALUE);
  F.put(path.join(f.home, '.codex', 'config.toml'), 'x = "' + VALUE + '"\n');
  F.put(path.join(f.userData, 'themes', 'pokemon', 'note.json'), { note: VALUE });
  F.db(f.file.palace, [['INSERT INTO embedding_metadata (id, key, string_value) VALUES (?, ?, ?)', [3, 'wing', VALUE]]]);
  F.db(f.file.harnessDb, [['INSERT INTO command_history (agent_id, cwd, text, ts) VALUES (?, ?, ?, ?)', [OTHER, '/', VALUE, 3]]]);
  F.put(path.join(f.places.vault, 'Fog.md'), VALUE);
  const r = await F.sweep.sweepOldValues(f.places, { values: [VALUE] });
  const found = new Set([...r.missed, ...r.history].map((x) => x.place));
  assert.deepEqual(REQUIRED.filter((id) => !found.has(id)), []);
  const text = fs.readFileSync(path.join(__dirname, '..', 'src/main/oldValueSweep.ts'), 'utf8');
  assert.doesNotMatch(text, /^import .*(agentRename|hiveIdentity|identityGuard|registry)/m, 'the search knows nothing about agents');
});

test('the hive reached by a second path is not searched again as a repository', async (t) => {
  const f = F.floor(t);
  const { execFileSync } = require('node:child_process');
  execFileSync('git', ['init', '-q', f.hive]);
  const link = f.places.harnessHome + '-link';
  fs.symlinkSync(f.places.harnessHome, link);
  // The Boss works in the hive itself, which is a git repository.
  const registry = F.json(path.join(f.hive, 'registry.json'));
  registry.agents[BOSS] = { ...registry.agents[BOSS], cwd: f.hive };
  F.put(path.join(f.hive, 'registry.json'), registry);
  const found = F.sweep.LIVE_PLACES.find((p) => p.id === 'repo').read({ ...f.places, harnessHome: link }).repos;
  assert.ok(!found.includes(fs.realpathSync(f.hive)), found.join(', '));
});
