'use strict';
// Card camp-rename-agent-moves-everything: every place that holds an agent's id moves with the rename.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../test-support/agent-rename-floor.cjs');
const { OLD, NEW, OTHER, BOSS, SESSION, HASH } = F;

const isOther = (p) => p.includes(OTHER) || p.includes(F.dashed(OTHER));

test('rename moves the agent folder by inode and leaves the other Piplup byte-identical', async (t) => {
  const f = F.floor(t);
  const ino = fs.statSync(f.agent(OLD)).ino;
  const report = fs.statSync(path.join(f.agent(OLD), 'research', 'report.md')).ino;
  const other = F.snapshot(f, { only: isOther });
  assert.ok(Object.keys(other).length > 10);
  await F.renamed(f);
  assert.equal(fs.existsSync(f.agent(OLD)), false);
  assert.equal(fs.statSync(f.agent(NEW)).ino, ino);
  assert.equal(fs.statSync(path.join(f.agent(NEW), 'research', 'report.md')).ino, report, 'renamed, not copied');
  assert.deepEqual(F.snapshot(f, { only: isOther }), other);
});

test('rename moves scratch once and both spellings resolve', async (t) => {
  const f = F.floor(t);
  const ino = fs.statSync(path.join(f.scratch, OLD)).ino;
  await F.renamed(f);
  for (const root of [f.scratch, f.scratchLink]) {
    assert.equal(fs.statSync(path.join(root, NEW)).ino, ino);
    assert.equal(fs.existsSync(path.join(root, OLD)), false);
  }
  assert.ok(fs.lstatSync(f.scratchLink).isSymbolicLink());
  assert.deepEqual(F.json(f.file.registry).agents[NEW].extraDirs, [path.join(f.scratchLink, NEW, 'art')], 'a record keeps the spelling it had');
});

test('rename moves the jail folder and accepts a missing one', async (t) => {
  const f = F.floor(t);
  const jail = path.join(f.scratch, '.jail-net');
  await F.renamed(f);
  assert.ok(fs.existsSync(path.join(jail, NEW, 'hosts')));
  assert.equal(fs.existsSync(path.join(jail, OLD)), false);

  const bare = F.floor(t);
  fs.rmSync(path.join(bare.scratch, '.jail-net', OLD), { recursive: true });
  await F.renamed(bare);
  assert.equal(fs.existsSync(path.join(bare.scratch, '.jail-net', NEW)), false, 'no empty folder is made up');
});

test('rename leaves no Codex link dangling that resolved before', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  for (const kind of ['sessions', 'archived_sessions']) {
    const link = path.join(f.agent(NEW), '.codex', kind);
    assert.equal(fs.readlinkSync(link), path.join(f.home, '.codex', kind, 'munder-difflin', HASH, NEW));
    assert.ok(fs.existsSync(path.join(link, 'rollout.jsonl')));
    assert.equal(fs.existsSync(path.join(f.home, '.codex', kind, 'munder-difflin', HASH, OLD)), false);
  }
});

test('rename lets a session resume from its transcript under the new cwd', async (t) => {
  const f = F.floor(t);
  const { projectDir } = F.loadTs('src/main/transcript.ts');
  const cwds = (id) => [f.agent(id), path.join(f.harnessReal, 'hive', 'agents', id), path.join(f.scratchLink, id)];
  const before = cwds(OLD).map((cwd) => fs.statSync(path.join(projectDir(cwd), SESSION + '.jsonl')).ino);
  const text = fs.readFileSync(path.join(projectDir(f.agent(OLD)), SESSION + '.jsonl'), 'utf8');
  await F.renamed(f);
  assert.deepEqual(cwds(NEW).map((cwd) => fs.statSync(path.join(projectDir(cwd), SESSION + '.jsonl')).ino), before, 'moved, never copied');
  for (const cwd of cwds(OLD)) assert.equal(fs.existsSync(path.join(f.home, '.claude', 'projects', F.dashed(cwd))), false);
  assert.equal(fs.readFileSync(path.join(projectDir(f.agent(NEW)), SESSION + '.jsonl'), 'utf8'), text, 'the transcript itself is history');
});

test('rename keeps memory staging sources unchanged for the next mine', async (t) => {
  const f = F.floor(t);
  const stage = (id) => path.join(f.harnessHome, 'palace-stage', id, 'memory.md');
  const was = fs.statSync(stage(OLD));
  await F.renamed(f);
  const now = fs.statSync(stage(NEW));
  assert.deepEqual([now.ino, now.mtimeMs, now.size], [was.ino, was.mtimeMs, was.size]);
  assert.equal(fs.existsSync(path.dirname(stage(OLD))), false);
});

test('rename repairs worktrees with the same branch and HEAD', async (t) => {
  const f = F.floor(t, { git: true });
  const healthy = (id) => {
    for (const w of f.worktrees) {
      const at = path.join(f.scratch, id, w.name);
      assert.equal(F.git(at, 'rev-parse', 'HEAD'), w.head);
      assert.equal(F.git(at, 'branch', '--show-current'), w.branch, 'branch names stay');
      assert.equal(F.git(at, 'status', '--porcelain'), '');
      assert.equal(F.git(path.join(at, 'pack'), 'status', '--porcelain'), '', 'the submodule finds its files');
      const list = F.git(w.repo, 'worktree', 'list', '--porcelain');
      assert.doesNotMatch(list, /prunable/);
      assert.ok(list.includes(path.join(id, w.name)), list);
    }
  };
  healthy(OLD);
  await F.ask(f);
  const seen = [];
  const [undone] = await F.run(f, { beforeStep: (s) => {
    if (s.undo) return;
    seen.push(s.name);
    // The registry is the last must store, so its failure undoes a rename whose worktrees were already repaired.
    if (s.name.includes('registry')) throw new Error('disk full');
  } });
  assert.equal(undone?.result, 'undone', 'steps seen: ' + seen.join(', '));
  healthy(OLD);
  await F.renamed(f);
  healthy(NEW);
});

test('rename leaves only the new id in the registry', async (t) => {
  const f = F.floor(t);
  const was = F.json(f.file.registry);
  await F.renamed(f);
  const now = F.json(f.file.registry);
  assert.deepEqual(Object.keys(now.agents).sort(), [BOSS, NEW, OTHER].sort());
  assert.deepEqual(now.agents[NEW], { ...was.agents[OLD], id: NEW, name: 'Prinplup', extraDirs: [path.join(f.scratchLink, NEW, 'art')] });
  assert.deepEqual([now.agents[OTHER], now.agents[BOSS], now.godId], [was.agents[OTHER], was.agents[BOSS], was.godId]);
});

test('rename changes only id, ptyId, name and character in the roster row', async (t) => {
  const f = F.floor(t);
  const was = F.json(f.file.roster);
  await F.renamed(f, OLD, 'Prinplup', { character: 'prinplup' });
  const now = F.json(f.file.roster);
  assert.deepEqual(now, {
    ...was,
    restorable: [{ ...was.restorable[0], id: NEW, ptyId: 'pty-' + NEW, name: 'Prinplup', character: 'prinplup' }],
    queues: { [NEW]: [], [OTHER]: [] },
    selectedId: NEW
  });

  const plain = F.floor(t);
  await F.renamed(plain);
  assert.equal(F.json(plain.file.roster).restorable[0].character, 'piplup', 'the character changes only when asked');
});

test('rename puts the new id in the jail list', async (t) => {
  const f = F.floor(t);
  const was = F.json(f.file.config);
  await F.renamed(f);
  assert.deepEqual(F.json(f.file.config), { ...was, sandboxedAgents: [OTHER, NEW], agentSdkModels: { [NEW]: 'claude-sonnet-5-6' } });
});

test('rename moves card ownership and leaves card prose unchanged', async (t) => {
  const f = F.floor(t);
  const was = F.json(f.file.tasks).tasks;
  await F.renamed(f);
  const now = F.json(f.file.tasks).tasks;
  assert.deepEqual(now[0], { ...was[0], assignee: NEW, handedOff: { by: NEW }, evidence: path.join(f.agent(NEW), 'research', 'report.md') });
  assert.ok(now[0].notes.includes(OLD));
  assert.deepEqual(now[1], was[1]);
});

test('rename walks a hive JSON file it has never heard of', async (t) => {
  const f = F.floor(t);
  const file = path.join(f.hive, 'made-up-by-a-later-build.json');
  const longer = OLD + '-helper';
  F.put(file, { byAgent: { [OLD]: 1, [OTHER]: 2 }, list: [{ who: OLD, pty: 'pty-' + OLD, dir: f.agent(OLD) + '/out' }], note: 'ask ' + OLD, longer });
  await F.renamed(f);
  assert.deepEqual(F.json(file), { byAgent: { [NEW]: 1, [OTHER]: 2 }, list: [{ who: NEW, pty: 'pty-' + NEW, dir: f.agent(NEW) + '/out' }], note: 'ask ' + OLD, longer });
  assert.deepEqual(F.json(path.join(f.hive, 'stuck-escalation.json')), { [NEW]: { at: 1 }, [OTHER]: { at: 2 } });
});

test('rename leaves no old path in the agent config and keeps memory prose', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const read = (name) => fs.readFileSync(path.join(f.agent(NEW), name), 'utf8');
  for (const name of ['settings.json', 'mcp.json', '.codex/config.toml', 'identity.md']) assert.ok(!read(name).includes(OLD), name + ' still names the old id');
  assert.ok(read('settings.json').includes(f.agent(NEW) + '/hooks'));
  assert.ok(read('.codex/config.toml').includes(path.join(f.scratch, NEW)));
  assert.ok(read('identity.md').includes('Prinplup') && read('identity.md').includes(f.agent(NEW)));
  const memory = read('memory.md').split('\n');
  assert.ok(memory[0].includes('Prinplup') && memory[0].includes(NEW) && !memory[0].includes(OLD), memory[0]);
  assert.equal(memory[2], 'Boss calls me ' + OLD + ' in old notes.');
  assert.equal(memory[3], 'Scratch: ' + path.join(f.scratchLink, NEW, 'art'));
  const archive = read('memory-archive.md').split('\n');
  assert.ok(archive[0].includes(NEW) && !archive[0].includes(OLD), archive[0]);
  assert.equal(archive[2], 'old line');
});

test('rename updates Codex thread paths', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const [thread] = F.rows(path.join(f.agent(NEW), '.codex', 'state_5.sqlite'), 'SELECT * FROM threads');
  assert.equal(thread.rollout_path, path.join(f.home, '.codex', 'sessions', 'munder-difflin', HASH, NEW, 'rollout.jsonl'));
  assert.ok(fs.existsSync(thread.rollout_path));
});

test('rename keeps folder trust and every other Claude key', async (t) => {
  const f = F.floor(t);
  const was = F.json(f.file.claude);
  const mode = fs.statSync(f.file.claude).mode;
  await F.renamed(f);
  const now = F.json(f.file.claude);
  assert.deepEqual({ ...now, projects: null }, { ...was, projects: null });
  assert.deepEqual(now.projects, {
    [f.agent(NEW)]: { hasTrustDialogAccepted: true }, [path.join(f.scratchLink, NEW)]: { hasTrustDialogAccepted: true },
    [f.agent(OTHER)]: was.projects[f.agent(OTHER)], [f.project]: was.projects[f.project]
  });
  assert.equal(fs.statSync(f.file.claude).mode, mode);
  const written = [fs.readFileSync(f.file.log, 'utf8'), JSON.stringify(F.bossMail(f)), fs.existsSync(f.journal(OLD)) ? fs.readFileSync(f.journal(OLD), 'utf8') : ''];
  for (const text of written) assert.ok(!text.includes('secret-of-the-test'), 'the file holds a login; its contents are never logged');
});

test('rename keeps prompt history under the new id', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  assert.deepEqual(F.rows(f.file.harnessDb, 'SELECT agent_id, text FROM command_history ORDER BY id'), [
    { agent_id: NEW, text: 'ask ' + OLD }, { agent_id: OTHER, text: 'hello' }
  ]);
});

test('rename lets memory search find old notes under the new wing', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const value = (key) => F.rows(f.file.palace, "SELECT id, string_value AS v FROM embedding_metadata WHERE key = '" + key + "' ORDER BY id").map((r) => r.v);
  assert.deepEqual(value('wing'), [NEW, OTHER]);
  assert.deepEqual(value('source_file'), [NEW, OTHER].map((id) => path.join(f.harnessHome, 'palace-stage', id, 'memory.md')), 'the next mine sees the source it already read');
  assert.deepEqual(value('chroma:document'), ['Note by ' + OLD, 'Note by ' + OTHER], 'memory text is history');
  assert.deepEqual(F.rows(f.file.hallways, 'SELECT * FROM hallways ORDER BY id').map((r) => [r.wing, JSON.parse(r.record).wing]), [[NEW, NEW], [OTHER, OTHER]]);
  const [tunnel] = F.json(f.file.tunnels);
  assert.deepEqual([tunnel.source.wing, tunnel.target.wing], [NEW, OTHER]);
});

test('rename walks fleet and userData JSON', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  assert.deepEqual(F.json(f.file.fleet).agents.map((a) => a.id), [NEW, OTHER]);
  assert.deepEqual(F.json(path.join(f.userData, 'agent-sdk-cost-totals.json')), { [NEW]: 1.5, [OTHER]: 2 });
});
