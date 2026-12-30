'use strict';
// Card camp-rename-agent-moves-everything, requirement 8: an agent's name, id or character changes through the rename only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../test-support/agent-rename-floor.cjs');
const { OLD, NEW, OTHER, BOSS } = F;

const STRANGER = 'nobody-1';
function guarded(t) {
  const f = F.floor(t);
  const { HiveManager } = F.loadTs('src/main/hive.ts');
  const { HookServer } = F.loadTs('src/main/hooks.ts');
  const server = new HookServer(new HiveManager(() => f.harnessHome), () => null, () => ({ notifications: false }));
  const fire = (agentId, tool_name, tool_input) => server.handle({ hook_event_name: 'PreToolUse', agent_id: agentId, session_id: 's1', cwd: f.hive, tool_name, tool_input });
  const verdict = async (...call) => {
    const out = (await fire(...call))?.hookSpecificOutput;
    return out?.permissionDecision === 'deny' ? out.permissionDecisionReason : null;
  };
  f.refused = async (what, ...call) => {
    const reason = await verdict(...call);
    assert.ok(reason, 'should be refused: ' + what);
    assert.match(reason, /hive-rename-agent/, what);
  };
  f.passes = async (what, ...call) => assert.equal(await verdict(...call), null, 'should pass: ' + what);
  return f;
}
const FILES = ['registry', 'roster', 'fleet', 'config'];
const written = (f, name, fn) => { const v = F.json(f.file[name]); const next = fn(v) ?? v; return { file_path: f.file[name], content: JSON.stringify(next, null, 2) }; };
const swapId = (v) => JSON.parse(JSON.stringify(v).replaceAll(OLD, STRANGER));

test('a file tool edit of an agent identity is refused in all four files', async (t) => {
  const f = guarded(t);
  for (const who of [OTHER, BOSS]) {
    for (const name of FILES) await f.refused(who + ' swaps an id in ' + name, who, 'Write', written(f, name, swapId));
    await f.refused('registry name', who, 'Write', written(f, 'registry', (v) => { v.agents[OLD].name = 'Prinplup'; }));
    await f.refused('fleet name', who, 'Write', written(f, 'fleet', (v) => { v.agents[0].name = 'Prinplup'; }));
    await f.refused('roster name', who, 'Write', written(f, 'roster', (v) => { v.restorable[0].name = 'Prinplup'; }));
    await f.refused('the Boss\'s own name', who, 'Write', written(f, 'registry', (v) => { v.agents[BOSS].name = 'Raichu'; }));
    await f.refused('roster character by Edit', who, 'Edit', { file_path: f.file.roster, old_string: '"id": "' + OLD + '",\n      "name": "Piplup",\n      "character": "piplup"', new_string: '"id": "' + OLD + '",\n      "name": "Piplup",\n      "character": "prinplup"' });
    await f.refused('replace all by Edit', who, 'Edit', { file_path: f.file.config, old_string: OLD, new_string: NEW, replace_all: true });
    await f.refused('one of several edits', who, 'MultiEdit', { file_path: f.file.registry, edits: [
      { old_string: '"godId": "god"', new_string: '"godId": "god"' }, { old_string: '"name": "Pichu"', new_string: '"name": "Raichu"' }] });
    await f.refused('a result that does not parse', who, 'Write', { file_path: f.file.registry, content: '{"agents":' });
  }
  await f.refused('through the other spelling of the folder', OTHER, 'Write', { ...written(f, 'registry', swapId), file_path: path.join(f.harnessReal, 'hive', 'registry.json') });
});

test('a shell edit that changes an agent identity is refused', async (t) => {
  const f = guarded(t);
  const { registry, roster, config, fleet } = f.file;
  for (const c of [
    'jq \'.agents["' + OLD + '"].name = "Prinplup"\' ' + registry + ' > r.tmp && mv r.tmp ' + registry,
    'sed -i \'s/"character": "piplup"/"character": "prinplup"/\' ' + roster,
    'sed -i s/' + OLD + '/' + NEW + '/g ' + config,
    'jq \'(.sandboxedAgents[] | select(. == "' + OLD + '")) |= gsub("piplup"; "prinplup")\' ' + config + ' > c.tmp && mv c.tmp ' + config,
    'python3 -c \'import json; p="' + fleet + '"; d=json.load(open(p)); d["agents"][0]["name"] = "Prinplup"; json.dump(d, open(p, "w"))\'',
    'HIVE_GUARD_OVERRIDE="rename" sed -i s/' + OLD + '/' + NEW + '/g ' + registry
  ]) for (const who of [OTHER, BOSS]) await f.refused(c, who, 'Bash', { command: c });
});

test('an ordinary file tool edit of the four files passes', async (t) => {
  const f = guarded(t);
  const cases = {
    'another registry field': written(f, 'registry', (v) => { v.agents[OLD].role = 'Librarian'; }),
    'another roster field': written(f, 'roster', (v) => { v.restorable[0].tier = 'high'; v.selectedId = OTHER; }),
    'another fleet field': written(f, 'fleet', (v) => { v.ts = 9; }),
    'a new row': written(f, 'registry', (v) => { v.agents['marill-1'] = { id: 'marill-1', name: 'Marill' }; }),
    'a removed row': written(f, 'roster', (v) => { v.restorable = []; }),
    'a known id added to a list': written(f, 'config', (v) => { v.sandboxedAgents.push(BOSS); }),
    'a known id taken off a list': written(f, 'config', (v) => { v.sandboxedAgents = [OTHER]; }),
    'another setting': written(f, 'config', (v) => { v.theme = 'plain'; })
  };
  for (const [what, input] of Object.entries(cases)) for (const who of [OTHER, BOSS]) await f.passes(what, who, 'Write', input);
  await f.passes('a file of the same name elsewhere', OTHER, 'Write', { file_path: path.join(f.project, 'config.json'), content: '{"name":"x"}' });
  await f.passes('an Edit of another field', OTHER, 'Edit', { file_path: f.file.config, old_string: '"theme": "pokemon"', new_string: '"theme": "plain"' });
});

test('an ordinary shell edit that names an agent id passes', async (t) => {
  const f = guarded(t);
  const { registry, roster, config } = f.file;
  for (const c of [
    'jq \'.sandboxedAgents += ["' + BOSS + '"]\' ' + config + ' > c.tmp && mv c.tmp ' + config,
    'jq \'.sandboxedAgents -= ["' + OLD + '"]\' ' + config + ' > c.tmp && mv c.tmp ' + config,
    'jq \'(.restorable[] | select(.id == "' + OLD + '") | .tier) = "high"\' ' + roster + ' > r.tmp && mv r.tmp ' + roster,
    'jq -r \'.agents["' + OLD + '"].name\' ' + registry,
    'grep -n \'"character": "piplup"\' ' + roster,
    'sed -i \'s/"theme": "pokemon"/"theme": "plain"/\' ' + config
  ]) for (const who of [OTHER, BOSS]) await f.passes(c, who, 'Bash', { command: c });
});

test('a rename with a locked palace is not put back by the backstop', async (t) => {
  const f = F.floor(t);
  await F.identity.observeIdentities(f.places); // the identities Camp last wrote, before the rename
  F.lock(t, f.file.palace);
  await F.renamed(f);
  const was = F.snapshot(f);
  for (let i = 0; i < 2; i++) await F.identity.observeIdentities(f.places);
  assert.deepEqual(F.snapshot(f), was);
  assert.equal(F.json(f.file.registry).agents[NEW].name, 'Prinplup');
  assert.ok(!F.bossMail(f).some((m) => /put back/i.test(m.subject + m.body)));
});

test('an undone rename restores the last-written identities', async (t) => {
  const f = F.floor(t);
  await F.identity.observeIdentities(f.places);
  const identities = F.json(f.file.identities);
  const was = F.snapshot(f);
  const all = await (async () => { const g = F.floor(t); await F.identity.observeIdentities(g.places); await F.ask(g); return F.steps(g); })();
  const step = all.find((s) => s.name.includes('identities'));
  assert.ok(step, 'the identities have a step of their own: ' + all.map((s) => s.name).join(', '));
  assert.equal(step.kind, 'must');
  await F.ask(f);
  // Stopped with the registry already moved, before the identities: the backstop must leave both ids alone.
  await F.runUntil(f, (s) => s.name.includes('registry'));
  const halfway = F.snapshot(f);
  await F.identity.observeIdentities(f.places);
  assert.deepEqual(F.snapshot(f), halfway);
  const [r] = await F.run(f, { beforeStep: F.failAt(step.name) });
  assert.equal(r.result, 'undone');
  assert.deepEqual(F.json(f.file.identities), identities);
  await F.identity.observeIdentities(f.places);
  assert.deepEqual(F.snapshot(f), was);
});

test('a hidden script edit of an agent identity is put back', async (t) => {
  const f = F.floor(t);
  await F.identity.observeIdentities(f.places);
  F.change(f.file.registry, (r) => { r.agents[OLD].name = 'Sneaky'; r.agents[OLD].role = 'Kept'; });
  F.change(f.file.roster, (r) => { r.restorable[0].character = 'mew'; r.restorable[0].tier = 'high'; });
  for (let i = 0; i < 2; i++) await F.identity.observeIdentities(f.places);
  const agent = F.json(f.file.registry).agents[OLD];
  assert.deepEqual([agent.name, agent.role], ['Piplup', 'Kept']);
  const seat = F.json(f.file.roster).restorable[0];
  assert.deepEqual([seat.character, seat.tier], ['piplup', 'high']);
  const [mail, ...more] = F.bossMail(f);
  assert.ok(mail.body.includes(OLD));
  assert.deepEqual(more, [], 'told once');
});

test('a hire and an Edit Agent name change are not put back', async (t) => {
  const f = F.floor(t);
  await F.identity.observeIdentities(f.places);
  const { HiveManager } = F.loadTs('src/main/hive.ts');
  const m = new HiveManager(() => f.harnessHome);
  await m.ensureAgent({ id: 'marill-1', name: 'Marill', provider: 'claude', cwd: f.project });
  await m.renameAgent(BOSS, 'Raichu');
  await F.identity.observeIdentities(f.places);
  const { agents } = F.json(f.file.registry);
  assert.deepEqual([agents['marill-1']?.name, agents[BOSS].name], ['Marill', 'Raichu']);
  const kept = F.json(f.file.identities);
  assert.ok(JSON.stringify(kept).includes('marill-1'), 'the kept copy knows the hire');
  // The copy follows Camp's own writes, so an outside change goes back to the new name, not the first one.
  F.change(f.file.registry, (r) => { r.agents[BOSS].name = 'Sneaky'; });
  await F.identity.observeIdentities(f.places);
  assert.equal(F.json(f.file.registry).agents[BOSS].name, 'Raichu');
});
