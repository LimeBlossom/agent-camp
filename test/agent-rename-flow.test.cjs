'use strict';
// Card camp-rename-agent-moves-everything: asking, refusing, stopping halfway, undoing, and a second rename on top of the first.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const F = require('../test-support/agent-rename-floor.cjs');
const { OLD, NEW, THIRD, OTHER, BOSS } = F;

const names = (f) => { const a = F.json(f.file.registry).agents; return Object.fromEntries(Object.keys(a).map((id) => [id, a[id].name])); };
const FULLY_OLD = { [BOSS]: 'Pichu', [OLD]: 'Piplup', [OTHER]: 'Piplup' };
const manager = (f) => new (F.loadTs('src/main/hive.ts').HiveManager)(() => f.harnessHome);
const journals = (f) => F.fileCount(path.join(f.hive, 'agent-rename-journal'));
const only = (list) => { assert.equal(list.length, 1, JSON.stringify(list)); return list[0]; };

/** What a clean rename leaves, to compare a stopped one with. */
async function cleanResult(t) { const f = F.floor(t); await F.renamed(f); return F.snapshot(f); }
async function stepNames(t) {
  const f = F.floor(t);
  await F.ask(f);
  const seen = await F.steps(f);
  assert.ok(seen.length >= 10, 'one step per store: ' + seen.map((s) => s.name).join(', '));
  assert.equal(new Set(seen.map((s) => s.name)).size, seen.length, 'each step has its own name');
  return seen;
}

test('rename request can be set, replaced and cancelled before the restart', async (t) => {
  const f = F.floor(t);
  const was = F.snapshot(f);
  const first = await F.ask(f);
  assert.deepEqual([first.ok, first.queued, first.newId], [true, true, NEW]);
  assert.ok(fs.existsSync(f.request(OLD)));
  const second = await F.ask(f, OLD, 'Empoleon');
  assert.equal(second.newId, THIRD);
  assert.equal(F.fileCount(path.dirname(f.request(OLD))), 1, 'one request per agent');
  await F.ask(f, OTHER, 'Marill');
  assert.equal(F.fileCount(path.dirname(f.request(OLD))), 2, 'two agents cannot lose each other\'s request');
  const back = await F.ask(f, OLD, 'Piplup');
  assert.deepEqual([back.ok, back.queued], [true, false]);
  assert.equal(fs.existsSync(f.request(OLD)), false);
  assert.ok(fs.existsSync(f.request(OTHER)));
  assert.equal(journals(f), 0);
  assert.deepEqual(F.snapshot(f), was, 'asking changes nothing else');
});

/** The first use: the name was changed by hand long ago, so only the id still has to follow it. */
const namedAhead = (f) => {
  F.change(f.file.registry, (v) => { v.agents[OLD].name = 'Prinplup'; });
  F.change(f.file.roster, (v) => { for (const row of v.agents) if (row.id === OLD) row.name = 'Prinplup'; });
};

test('an agent whose id does not match its name can take a rename back', async (t) => {
  const f = F.floor(t);
  namedAhead(f);
  const waiting = () => fs.existsSync(f.request(OLD));
  await F.ask(f, OLD, 'Empoleon');
  const back = await F.ask(f, OLD, 'Prinplup');
  assert.deepEqual([back.ok, back.queued, waiting()], [true, false, false], 'naming back takes the other name back');
  const idOnly = await F.ask(f, OLD, 'Prinplup');
  assert.deepEqual([idOnly.queued, idOnly.newId, waiting()], [true, NEW, true], 'with nothing waiting it asks for the id');
  assert.equal((await F.ask(f, OLD, 'Prinplup')).queued, true, 'asking twice is not a cancel');
  for (const name of ['Prinplup', 'Empoleon']) {
    await F.ask(f, OLD, name);
    assert.equal(waiting(), true);
    assert.equal(manager(f).cancelRename(OLD).ok, true);
    assert.equal(waiting(), false, 'cancel removes a waiting rename to ' + name);
  }
  assert.equal(manager(f).cancelRename(OLD).ok, true, 'nothing waiting is fine');
  const modal = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/EditAgentModal.tsx'), 'utf8');
  assert.match(modal, /cancelRename = async[\s\S]{0,120}hiveCancelRename\(agent\.id\)/);
});

test('a second rename keeps the waiting character until another is asked for', async (t) => {
  const f = F.floor(t);
  const waiting = () => F.json(f.request(OLD));
  await F.ask(f, OLD, 'Empoleon', { character: 'empoleon' });
  await manager(f).renameAgent(OLD, 'Lucario');
  assert.deepEqual([waiting().name, waiting().character], ['Lucario', 'empoleon'], 'no new character keeps the waiting one');
  await F.ask(f, OLD, 'Lucario', { character: 'lucario' });
  assert.equal(waiting().character, 'lucario', 'a new character replaces it');
  await F.ask(f, OLD, 'Lucario', { character: 'piplup' });
  assert.equal(waiting().character, undefined, 'the character the agent has takes it back');
  await F.ask(f, OLD, 'Empoleon', { character: 'empoleon' });
  assert.equal(manager(f).cancelRename(OLD).ok, true);
  await F.ask(f, OLD, 'Lucario');
  assert.equal(waiting().character, undefined, 'cancel removes the name and the character');
  await F.ask(f, OLD, 'Empoleon', { character: 'empoleon' });
  assert.equal((await F.ask(f, OLD, 'Piplup')).queued, false);
  assert.equal(fs.existsSync(f.request(OLD)), false, 'naming back removes both');
});

test('Edit Agent says a rename waits only when one is queued or saving would queue one', () => {
  const { waitingRename } = F.loadTs('src/shared/agentRenameId.ts');
  const agent = { id: OLD, name: 'Prinplup', character: 'piplup' }; // the id does not match the name
  const queued = { name: 'Empoleon', character: 'empoleon' };
  const form = (name, character = 'piplup') => ({ name, character });
  assert.equal(waitingRename(agent, form('Prinplup'), null), null, 'an untouched name queues nothing');
  assert.equal(waitingRename(agent, form(' Prinplup '), null), null);
  assert.equal(waitingRename(agent, form(''), null), null, 'an empty name saves as the old one');
  assert.equal(waitingRename(agent, form('Piplup'), null), null, 'a name that keeps the id is written at once');
  assert.deepEqual(waitingRename(agent, form('Lucario'), null), { name: 'Lucario' });
  assert.deepEqual(waitingRename(agent, form('Prinplup'), queued), queued);
  assert.deepEqual(waitingRename(agent, form('Lucario'), queued), { name: 'Lucario', character: 'empoleon' }, 'the waiting character stays');
  assert.deepEqual(waitingRename(agent, form('Lucario', 'lucario'), queued), { name: 'Lucario', character: 'lucario' });
  const modal = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/EditAgentModal.tsx'), 'utf8');
  assert.match(modal, /const renameNotice = waitingRename\(agent, \{ name, character \}, queued\);/);
  assert.match(modal, /\{renameNotice && \(\s*<div[^\n]*agent-rename-queued/);
});

test('Edit Agent rename keeps the old name until the id moves', async (t) => {
  const f = F.floor(t);
  const asked = await manager(f).renameAgent(OLD, 'Prinplup');
  assert.deepEqual([asked.ok, asked.queued, asked.newId], [true, true, NEW]);
  assert.deepEqual(names(f), FULLY_OLD);
  assert.equal(F.json(f.file.fleet).agents[0].name, 'Piplup');
  await F.run(f);
  assert.deepEqual(names(f), { [BOSS]: 'Pichu', [NEW]: 'Prinplup', [OTHER]: 'Piplup' });
  const modal = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/EditAgentModal.tsx'), 'utf8');
  assert.match(modal, /Renames at next restart/);
});

test('a dropped rename leaves the old name and the old id', async (t) => {
  const f = F.floor(t);
  await manager(f).renameAgent(OLD, 'Prinplup');
  fs.mkdirSync(f.agent(NEW));
  const was = F.snapshot(f);
  assert.equal(only(await F.run(f)).result, 'dropped');
  assert.deepEqual(F.snapshot(f), was);
  assert.deepEqual(names(f), FULLY_OLD);
  assert.equal(F.json(f.file.roster).restorable[0].name, 'Piplup');
  assert.equal(F.bossMail(f).length, 1);
  fs.rmdirSync(f.agent(NEW));
  await F.renamed(f);
});

test('a rename that keeps the id changes the name at once', async (t) => {
  const f = F.floor(t);
  const m = manager(f);
  for (const [id, name] of [[BOSS, 'Raichu'], [OLD, 'PIPLUP']]) {
    const r = await m.renameAgent(id, name);
    assert.deepEqual([r.ok, r.queued ?? false], [true, false]);
    assert.equal(m.registry().agents[id].name, name);
  }
  assert.equal(F.fileCount(path.dirname(f.request(OLD))), 0);
});

test('a request already in the journal is not run twice', async (t) => {
  const f = F.floor(t);
  await F.ask(f);
  const request = fs.readFileSync(f.request(OLD), 'utf8');
  await F.run(f);
  assert.equal(fs.existsSync(f.request(OLD)), false);
  F.put(f.request(OLD), request); // the stop came between the journal write and the delete
  const was = F.snapshot(f);
  const mails = F.bossMail(f).length;
  await F.run(f);
  assert.equal(fs.existsSync(f.request(OLD)), false);
  assert.deepEqual(F.snapshot(f), was);
  assert.equal(F.bossMail(f).length, mails);
});

test('an unreadable rename file stops renames and not Camp', async (t) => {
  for (const kind of ['request', 'journal']) {
    const f = F.floor(t);
    await F.ask(f, OTHER, 'Marill');
    F.put(f[kind](OLD), '{"half":');
    const was = F.snapshot(f);
    await F.run(f); // returns: a throw here would stop Camp from starting
    assert.deepEqual(F.snapshot(f), was, kind + ': no rename runs');
    assert.equal(fs.readFileSync(f[kind](OLD), 'utf8'), '{"half":', 'the file stays');
    assert.ok(fs.existsSync(f.request(OTHER)));
    assert.ok(F.rename.renameHold(f.hive, OLD), kind + ': the agent is held');
    await F.run(f);
    assert.equal(F.bossMail(f).length, 1, kind + ': the Boss is told once');
    F.change(f.file.registry, (r) => { r.agents[OTHER].name = 'Edited'; });
    await F.identity.observeIdentities(f.places);
    assert.equal(names(f)[OTHER], 'Edited', 'the backstop does nothing until the file is readable');
  }
});

test('a stop after any step ends fully new or fully old', async (t) => {
  const clean = await cleanResult(t);
  const all = await stepNames(t);
  for (const step of all) {
    const f = F.floor(t);
    await F.ask(f);
    await F.runUntil(f, (s) => s.name === step.name);
    await F.run(f);
    assert.deepEqual(F.snapshot(f), clean, 'stopped after ' + step.name);
    assert.equal(F.renames.currentAgentId(f.hive, OLD), NEW);
    assert.equal(fs.existsSync(f.request(OLD)), false);
  }
  // The same for the way back: the registry fails last, so every store has something to undo.
  const last = all.filter((s) => s.kind === 'must').find((s) => s.name.includes('registry'));
  assert.ok(last, all.map((s) => s.name).join(', '));
  const undoSteps = [];
  const probe = F.floor(t);
  await F.ask(probe);
  await F.run(probe, { beforeStep: F.failAt(last.name), afterStep: (s) => { if (s.undo) undoSteps.push(s.name); } });
  assert.ok(undoSteps.length >= 5, undoSteps.join(', '));
  for (const name of undoSteps) {
    const f = F.floor(t);
    const was = F.snapshot(f);
    await F.ask(f);
    await F.runUntil(f, (s) => s.undo && s.name === name, F.failAt(last.name));
    await F.run(f);
    assert.deepEqual(F.snapshot(f), was, 'undo stopped after ' + name);
    assert.equal(F.renames.currentAgentId(f.hive, OLD), OLD);
  }
});

test('a failed must step undoes every store to its starting bytes', async (t) => {
  for (const step of (await stepNames(t)).filter((s) => s.kind === 'must' && s.name !== 'journal')) {
    const f = F.floor(t);
    const was = F.snapshot(f);
    await F.ask(f);
    const r = only(await F.run(f, { beforeStep: F.failAt(step.name) }));
    assert.equal(r.result, 'undone', step.name);
    assert.match(r.reason, /disk full/);
    assert.deepEqual(F.snapshot(f), was, 'failed at ' + step.name);
    assert.deepEqual([journals(f), fs.existsSync(f.request(OLD))], [0, false]);
    assert.match(only(F.bossMail(f)).body, /disk full/);
    assert.equal(F.rename.renameHold(f.hive, OLD), null);
  }
});

/** A rename whose undo cannot finish: the registry step fails, then so does every step back. */
async function stuck(t) {
  const f = F.floor(t);
  f.was = F.snapshot(f);
  await F.ask(f);
  f.block = { beforeStep: (s) => { if (s.undo || s.name.includes('registry')) throw new Error('read-only drive'); } };
  assert.equal(only(await F.run(f, f.block)).result, 'held');
  return f;
}

test('a stuck undo holds the agent and is retried', async (t) => {
  const f = await stuck(t);
  assert.equal(F.json(f.journal(OLD)).phase, 'undoing');
  for (const id of [OLD, NEW]) assert.ok(F.rename.renameHold(f.hive, id), id + ' may not spawn: it would make an empty folder');
  assert.equal(F.rename.renameHold(f.hive, OTHER), null);
  const spawn = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainSpawn.ts'), 'utf8');
  assert.match(spawn, /renameHold\(/, 'the spawn path asks');
  await F.run(f, f.block);
  assert.equal(F.json(f.journal(OLD)).phase, 'undoing');
  assert.equal(F.bossMail(f).length, 1, 'told once');
  await F.run(f);
  assert.deepEqual(F.snapshot(f), f.was);
  assert.equal(journals(f), 0);
  assert.equal(F.rename.renameHold(f.hive, OLD), null);
});

test('naming back during a stuck undo keeps the journal and the hold', async (t) => {
  const f = await stuck(t);
  const journal = fs.readFileSync(f.journal(OLD), 'utf8');
  await F.ask(f, OLD, 'Empoleon');
  await F.ask(f, OLD, 'Piplup');
  assert.equal(fs.existsSync(f.request(OLD)), false, 'naming back deletes the waiting request');
  assert.equal(fs.readFileSync(f.journal(OLD), 'utf8'), journal);
  assert.ok(F.rename.renameHold(f.hive, OLD));
  await F.ask(f, OLD, 'Empoleon');
  await F.run(f, f.block);
  assert.ok(fs.existsSync(f.request(OLD)), 'a new request waits');
  await F.run(f);
  assert.deepEqual(names(f), { [BOSS]: 'Pichu', [THIRD]: 'Empoleon', [OTHER]: 'Piplup' });
});

test('a locked side store is retried until it is done', async (t) => {
  const f = F.floor(t);
  const release = F.lock(t, f.file.palace);
  await F.renamed(f);
  const wings = () => F.rows(f.file.palace, "SELECT string_value AS v FROM embedding_metadata WHERE key = 'wing' ORDER BY id").map((r) => r.v);
  assert.deepEqual(names(f)[NEW], 'Prinplup', 'the rename stands');
  assert.deepEqual(wings(), [OLD, OTHER]);
  assert.equal(F.json(f.journal(OLD)).phase, 'moved');
  const again = await F.steps(f);
  assert.ok(again.every((s) => s.kind === 'side'), 'only side stores rerun: ' + again.map((s) => s.name).join(', '));
  assert.deepEqual(wings(), [OLD, OTHER]);
  release();
  await F.run(f);
  assert.deepEqual(wings(), [NEW, OTHER]);
});

test('a second rename waits for the first one to finish its side stores', async (t) => {
  for (const [name, id] of [['Empoleon', THIRD], ['Piplup', OLD]]) {
    const f = F.floor(t);
    const release = F.lock(t, f.file.palace);
    await F.renamed(f);
    await F.ask(f, NEW, name);
    assert.ok((await F.run(f)).every((r) => r.result !== 'renamed'));
    assert.ok(fs.existsSync(f.request(NEW)));
    assert.equal(names(f)[NEW], 'Prinplup');
    release();
    await F.run(f);
    assert.equal(names(f)[id], name);
    assert.deepEqual(F.rows(f.file.palace, "SELECT string_value AS v FROM embedding_metadata WHERE key = 'wing' AND id = 1"), [{ v: id }]);
  }
});

test('a pending side store of one agent does not block another rename', async (t) => {
  const f = F.floor(t);
  F.lock(t, f.file.palace);
  await F.renamed(f);
  const marill = OTHER.replace('piplup', 'marill');
  await F.ask(f, OTHER, 'Marill');
  assert.ok((await F.run(f)).some((r) => r.newId === marill && r.result === 'renamed'));
  assert.equal(names(f)[marill], 'Marill');
  assert.equal(journals(f), 2, 'each agent has its own journal');
});

test('an agent with a stuck undo cannot be archived or removed', async (t) => {
  const f = await stuck(t);
  const m = manager(f);
  assert.equal(m.setArchived(OLD, true, { caller: 'act:archive-agent', reason: 'test' }), false);
  assert.equal(m.registry().agents[OLD]?.archived, false);
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainIpc.ts'), 'utf8');
  assert.match(ipc.slice(ipc.indexOf("'hive:setArchived'"), ipc.indexOf("'hive:setArchived'") + 900), /renameHold\(/, 'the window is told the reason');

  const g = F.floor(t);
  F.lock(t, g.file.palace);
  await F.renamed(g);
  assert.equal(manager(g).setArchived(NEW, true, { caller: 'act:archive-agent', reason: 'test' }), true, 'a pending side store holds nothing');
});

test('the mail after a rename says what still uses the old id, names a failed place in one line and leaves the rest to the record', async (t) => {
  const NOTHING = 'Nothing found in the places read. This does not prove that nothing is left.';
  const waiting = [{ place: 'hive', path: '/locked/store' }];
  for (const [what, change, says] of [
    ['no hit', { missed: [], pending: [] }, true],
    ['a store that waits still holds the old id', { missed: [], pending: waiting }, false],
    ['a hit', { missed: waiting, pending: [] }, false]
  ]) {
    const f = F.floor(t);
    await F.renamed(f);
    fs.rmSync(f.scratch, { recursive: true });
    const due = only(F.rename.searchDueSweeps(f.places));
    F.rename.storeSweepResult(f.places, { ...due, ...change });
    const { body } = only(F.bossMail(f));
    const failed = body.split('\n').filter((l) => /\bscratch\b/.test(l));
    assert.equal(failed.length, 1, what + ': a place that was not read is said in one line\n' + body);
    assert.match(failed[0], /^Could not be read, or did not finish: /, what);
    assert.equal(body.includes(NOTHING), says, what);
    assert.doesNotMatch(body, /Every live store|Nothing live|Places read: |Not searched:|keep it as history/, what);
    assert.ok(body.includes(f.file.renames), what + ': the mail names the saved report');
    assert.ok(body.split('\n').filter(Boolean).length <= (says ? 3 : 4), what + ': no more lines than the result needs\n' + body);
    const saved = F.json(f.file.renames).renames.at(-1).sweep;
    assert.ok(saved.read.includes('hive'), what + ': the record says what was read');
    assert.ok(!saved.read.some((p) => /\bscratch\b/.test(p)), what + ': a missing place was not read');
    assert.ok(saved.unsearched.some((u) => u.failed && u.place === 'scratch'), what);
  }
});

test('a rename with nothing found and every place read sends no mail, and a result after a mailed one closes it', async (t) => {
  const NOTHING = 'Nothing found in the places read. This does not prove that nothing is left.';
  const whole = async () => {
    const f = F.floor(t);
    await F.renamed(f);
    for (const u of only(F.rename.searchDueSweeps(f.places)).unsearched.filter((x) => x.failed)) fs.mkdirSync(u.path, { recursive: true });
    const due = only(F.rename.searchDueSweeps(f.places));
    assert.deepEqual(due.unsearched.filter((x) => x.failed), [], 'every place of this floor is read');
    return { f, due };
  };
  const quiet = await whole();
  F.rename.storeSweepResult(quiet.f.places, { ...quiet.due, missed: [], pending: [] });
  assert.deepEqual(F.bossMail(quiet.f), [], 'nothing to act on, so no mail');
  const saved = F.json(quiet.f.file.renames).renames.at(-1).sweep;
  assert.deepEqual([saved.missed, saved.pending, saved.read.includes('vault')], [[], [], true], 'the result is on the record');
  assert.equal(fs.existsSync(quiet.f.journal(OLD)), false, 'the sweep is over');

  const later = await whole();
  F.rename.storeSweepResult(later.f.places, { ...later.due, missed: [], pending: [{ place: 'hive', path: '/locked/store' }] });
  assert.equal(F.bossMail(later.f).length, 1, 'a store that waits is said');
  F.rename.storeSweepResult(later.f.places, { ...later.due, missed: [], pending: [] });
  const mails = F.bossMail(later.f);
  assert.equal(mails.length, 2, 'the Boss was told of a waiting store, so he is told when it is over');
  assert.ok(mails.some((m) => m.body.includes(NOTHING)));
});

test('a queued rename of a removed agent changes nothing', async (t) => {
  const f = F.floor(t);
  await F.ask(f);
  F.change(f.file.registry, (r) => { delete r.agents[OLD]; });
  const was = F.snapshot(f);
  assert.equal(only(await F.run(f)).result, 'dropped');
  assert.deepEqual(F.snapshot(f), was);
  assert.equal(fs.existsSync(f.request(OLD)), false);
  assert.equal(F.bossMail(f).length, 1);
});

test('a queued rename of an archived agent changes nothing', async (t) => {
  const f = F.floor(t);
  await F.ask(f);
  F.change(f.file.registry, (r) => { r.agents[OLD].archived = true; });
  const was = F.snapshot(f);
  assert.equal(only(await F.run(f)).result, 'dropped');
  assert.deepEqual(F.snapshot(f), was);
  assert.equal(F.bossMail(f).length, 1);
  const asked = await F.ask(f);
  assert.equal(asked.ok, false);
  assert.match(asked.error, /restore/i);
  assert.equal(fs.existsSync(f.request(OLD)), false);
});

test('a busy agent keeps its rename request and is reported once', async (t) => {
  const busy = {
    'living session': (f) => {
      const child = spawn('cat', [], { env: { ...process.env, AGENT_ID: OLD }, stdio: ['pipe', 'ignore', 'ignore'] });
      const gone = new Promise((done) => child.once('exit', done));
      const start = Number(fs.readFileSync('/proc/' + child.pid + '/stat', 'utf8').split(') ')[1].split(' ')[19]);
      F.put(path.join(f.hive, 'agent-sessions.json'), [{ agent: OLD, pid: child.pid, start, startedAt: 1, owner: { pid: 1, start: 1 } }]);
      const end = () => { child.stdin.end(); return gone; };
      t.after(end);
      return async () => { await end(); };
    },
    'roster queue': (f) => {
      F.change(f.file.roster, (r) => { r.queues[OLD] = [{ id: 'q-1', text: 'work' }]; });
      return () => F.change(f.file.roster, (r) => { r.queues[OLD] = []; });
    },
    'wake request': (f) => {
      const file = path.join(f.hive, 'wake-requests', OLD + '.json');
      F.put(file, { reason: 'work' });
      return () => fs.rmSync(file);
    }
  };
  for (const [what, occupy] of Object.entries(busy)) {
    const f = F.floor(t);
    await F.ask(f);
    const free = await occupy(f);
    const was = F.snapshot(f);
    for (let start = 0; start < 2; start++) {
      assert.equal(only(await F.run(f)).result, 'waiting', what);
      assert.deepEqual(F.snapshot(f), was, what);
      assert.ok(fs.existsSync(f.request(OLD)), what);
      assert.equal(F.bossMail(f).length, 1, what + ': told once');
    }
    await free();
    assert.equal(only(await F.run(f)).result, 'renamed', what);
  }
});

test('a rename that can never run is dropped with nothing changed', async (t) => {
  const never = {
    'open merge': (f) => F.change(f.file.tasks, (v) => { v.tasks.push({ id: 'm', status: 'blocked', title: 'm', assignee: OLD, mergeWait: { since: 1 } }); }),
    'new id in the registry': (f) => F.change(f.file.registry, (r) => { r.agents[NEW] = { ...r.agents[OTHER], id: NEW, name: 'Taken' }; }),
    'new id in the roster': (f) => F.change(f.file.roster, (r) => { r.archived.push({ id: NEW, name: 'Taken' }); }),
    'handed-off card in review': (f) => F.change(f.file.tasks, (v) => { v.tasks.push({ id: 'h', status: 'blocked', title: 'h', handedOff: { by: OLD }, review: { state: 'pending' } }); }),
    'handed-off card in merge': (f) => F.change(f.file.tasks, (v) => { v.tasks.push({ id: 'h', status: 'blocked', title: 'h', handedOff: { by: OLD }, mergeWait: { since: 1 } }); }),
    'agent folder exists': (f) => fs.mkdirSync(f.agent(NEW)),
    'scratch folder exists': (f) => fs.mkdirSync(path.join(f.scratch, NEW)),
    'an id starting with the old one': (f) => F.change(f.file.registry, (r) => { r.agents[OLD + '-two'] = { ...r.agents[OTHER], id: OLD + '-two' }; })
  };
  for (const [what, block] of Object.entries(never)) {
    const f = F.floor(t);
    await F.ask(f);
    block(f);
    const was = F.snapshot(f);
    const r = only(await F.run(f));
    assert.equal(r.result, 'dropped', what);
    assert.ok(r.reason, what);
    assert.deepEqual(F.snapshot(f), was, what);
    assert.deepEqual([fs.existsSync(f.request(OLD)), journals(f)], [false, 0], what);
    assert.equal(F.bossMail(f).length, 1, what);
  }
});

test('a folder Camp may not read moves with its parent and holds nothing', { skip: process.getuid?.() === 0 && 'root reads every folder' }, async (t) => {
  const READ_ONLY = 0o400; // listed, but nothing in it can be reached
  for (const mode of [0, READ_ONLY]) {
    const f = F.floor(t);
    const shut = (base) => path.join(base, 'shut');
    const places = [[f.agent(OLD), f.agent(NEW)], [path.join(f.scratch, OLD), path.join(f.scratch, NEW)]];
    try {
      for (const [from] of places) {
        fs.mkdirSync(shut(from), { recursive: true });
        fs.symlinkSync(from, path.join(shut(from), 'link'));
        fs.chmodSync(shut(from), mode);
      }
      fs.symlinkSync(path.join(f.scratch, OLD), path.join(f.scratch, OLD, 'z-link'));
      const plan = await F.rename.dryRunAgentRename(f.places, { id: OLD, name: 'Prinplup' });
      assert.deepEqual([plan.ok, plan.refusals], [true, []]);
      await F.ask(f);
      assert.equal(only(await F.run(f)).result, 'renamed');
      assert.equal(F.rename.renameHold(f.hive, NEW), null);
      assert.equal(fs.readlinkSync(path.join(f.scratch, NEW, 'z-link')), path.join(f.scratch, NEW), 'the links it can reach are repaired');
      await F.rename.runDueSweeps(f.places);
      assert.match(only(F.bossMail(f)).body, /^Could not be read, or did not finish: .*\bagent-folders, scratch\b/m, 'the Boss is told in one line which places were not read');
      assert.equal(F.json(f.file.renames).renames.at(-1).sweep.unsearched.filter((u) => u.failed && /shut/.test(u.path)).length, 2, 'the record names the folders');
    } finally {
      // Here and not in t.after: the temp folder's own removal runs first there and needs these open.
      for (const dir of places.flat().map(shut)) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
    }
  }
});

/** One path reports another drive from lstat or stat, as a mount or a link from another drive would. */
function onAnotherDrive(t, call, at) {
  const real = fs[call];
  t.mock.method(fs, call, (p, ...rest) => {
    const st = real.call(fs, p, ...rest);
    if (p === at) st.dev += 1;
    return st;
  });
}

test('a scratch root that is a link from another drive is renamed', async (t) => {
  const f = F.floor(t);
  onAnotherDrive(t, 'lstatSync', f.places.scratchRoot); // the link's own drive, not the folder's
  const plan = await F.rename.dryRunAgentRename(f.places, { id: OLD, name: 'Prinplup' });
  assert.deepEqual([plan.ok, plan.refusals], [true, []]);
  await F.renamed(f);
  assert.equal(fs.existsSync(path.join(f.scratch, NEW, 'art', 'a.txt')), true);
});

test('a folder on another drive than its new place is refused', async (t) => {
  const f = F.floor(t);
  onAnotherDrive(t, 'lstatSync', path.join(f.places.scratchRoot, OLD));
  const plan = await F.rename.dryRunAgentRename(f.places, { id: OLD, name: 'Prinplup' });
  assert.equal(plan.ok, false);
  assert.match(plan.refusals.join('\n'), /another drive/);
});

test('a dry run writes nothing', async (t) => {
  const f = F.floor(t);
  const was = F.snapshot(f);
  const plan = await F.rename.dryRunAgentRename(f.places, { id: OLD, name: 'Prinplup' });
  assert.deepEqual([plan.ok, plan.refusals], [true, []]);
  const move = plan.moves.find((m) => m.to === f.agent(NEW) || m.to === path.join(f.harnessReal, 'hive', 'agents', NEW));
  assert.ok(move && move.bytes > 0, JSON.stringify(plan.moves));
  assert.ok(plan.stores.some((s) => s.rows === 1), JSON.stringify(plan.stores));
  assert.ok(Array.isArray(plan.idleScratch));
  assert.deepEqual(F.snapshot(f), was);
  assert.deepEqual([fs.existsSync(f.request(OLD)), journals(f), F.bossMail(f).length], [false, 0, 0]);
  fs.mkdirSync(f.agent(NEW));
  const refused = await F.rename.dryRunAgentRename(f.places, { id: OLD, name: 'Prinplup' });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusals.length, 1);
});
