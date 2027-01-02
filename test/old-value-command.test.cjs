'use strict';
// Card camp-old-value-check: hive-old-value, the search any agent runs by hand. Exit 0 nothing found, 1 uses, 2 a place failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
require('../test-support/agent-rename-floor.cjs'); // SQLite and electron stand-ins, before any module is loaded
const loadTs = require('../test-support/load-ts.cjs');
const RF = require('../test-support/review-floor.cjs');
const { git } = RF;
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const VALUE = 'combatModeOld';
/**
 * Only a test that wants a stop passes a limit. A test that wants every place read passes none: a loaded host can
 * take longer than any short limit, and the merge queue turned this file down for that (28a87cb747, 5 s).
 * SHORT: a hanging search runs into it at once. STOP: the live part of the small floor is read before the hang is cut.
 */
const SHORT_LIMIT_MS = 300;
const STOP_LIMIT_MS = 5000;
const report = async (f, values = [VALUE], o = {}) => loadTs('src/main/oldValueCli.ts').oldValueReport(f.places, values, o);
const F = {
  put: (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text)); return file; },
  /** A Camp repo and a hive, with a home folder outside them. Nothing here reads the live hive. */
  floor: async (t) => {
    const f = await RF.floor(t, { project: 'PokeCamp', base: 'lime/local', typed: true, branches: [{ name: 'w1/task-a', commits: 1 }] });
    f.user = path.join(f.tmp, 'user');
    f.places = { harnessHome: f.home, home: f.user, userData: path.join(f.user, '.config', 'munder-difflin'), scratchRoot: f.scratch, campRepo: f.repo, vault: path.join(f.user, 'vault') };
    for (const dir of [path.join(f.user, '.claude', 'rules'), path.join(f.places.userData, 'themes'), f.places.vault]) fs.mkdirSync(dir, { recursive: true });
    return f;
  }
};
/** Every place exists, so nothing is unsearched only because it is absent. */
async function whole(t) {
  const f = await F.floor(t);
  for (const file of ['roster.json', 'tunnels.json']) F.put(path.join(f.home, file), {});
  for (const dir of [path.join(f.user, '.codex'), path.join(f.home, 'palace-stage')]) fs.mkdirSync(dir, { recursive: true });
  F.put(path.join(f.user, '.claude.json'), {});
  for (const file of [path.join(f.places.userData, 'harness.db'), path.join(f.home, 'hallways.sqlite3'), path.join(f.home, 'palace', 'chroma.sqlite3')]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE embedding_metadata (id INTEGER, key TEXT, string_value TEXT)');
    db.close();
  }
  F.put(path.join(f.places.userData, 'config.json'), {});
  return f;
}
const NOTHING_FOUND = 'Nothing found in the places read. This does not prove that nothing is left.';
const FAILED = 'Could not be read, or did not finish:';
const place = (text, name) => text.split('\n').filter((l) => l.includes(name)).join('\n');

test('the command prints path, line and text of every live use', async (t) => {
  const f = await whole(t);
  F.put(path.join(f.user, '.claude', 'rules', 'modes.md'), 'one\ntwo\nSet combatModeOld to on.\n');
  F.put(path.join(f.repo, 'docs', 'modes.md'), 'one\ncombatModeOld\n');
  git('-C', f.repo, 'add', '-A');
  F.put(path.join(f.places.vault, 'Modes.md'), 'combatModeOld\n');
  F.put(path.join(f.home, 'hive', 'log.jsonl'), '{"note":"combatModeOld"}\n');
  const r = await report(f);
  assert.equal(r.code, 1);
  assert.match(r.text, /rules\/modes\.md:3: Set combatModeOld to on\./);
  assert.match(r.text, /docs\/modes\.md:2: combatModeOld/);
  assert.match(r.text, /vault\/Modes\.md:1: combatModeOld/);
  assert.doesNotMatch(place(r.text, 'log.jsonl'), /:1:/, 'history is counted, not listed');
  assert.match(r.text, /history[^\n]*1/i);
});

test('the command takes more than one value and lists at most 5 lines per file', async (t) => {
  const f = await whole(t);
  F.put(path.join(f.user, '.claude', 'rules', 'modes.md'), 'questModeOld\n' + 'combatModeOld\n'.repeat(9));
  const { text } = await report(f, [VALUE, 'questModeOld']);
  assert.equal(place(text, 'modes.md').split('\n').filter((l) => /modes\.md:\d+:/.test(l)).length, 5);
  assert.match(text, /questModeOld/);
});

test('a place that cannot be opened gives exit 2 and its name', async (t) => {
  const f = await whole(t);
  const themes = path.join(f.places.userData, 'themes');
  fs.rmSync(themes, { recursive: true });
  fs.symlinkSync(path.join(themes, 'nowhere'), themes); // there, and cannot be opened by any user
  const r = await report(f);
  assert.equal(r.code, 2, r.text);
  assert.match(r.text, /Could not be read, or did not finish:\n[^]*  theme-packs: /);
  assert.doesNotMatch(place(r.text, 'Places read: '), /theme-packs/);
  assert.ok(r.text.startsWith(NOTHING_FOUND), r.text);
});

test('a place past its time limit is stopped and named with the reason', async (t) => {
  const f = await whole(t);
  const bin = path.join(f.tmp, 'bin');
  for (const tool of ['grep', 'find']) fs.chmodSync(F.put(path.join(bin, tool), '#!/bin/sh\nexec tail -f /dev/null\n'), 0o755);
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  const r = await report(f, [VALUE], { limitMs: SHORT_LIMIT_MS });
  assert.equal(r.code, 2);
  assert.match(r.text, /Could not be read, or did not finish:[^]*scratch[^]*0\.3 s/);
  assert.doesNotMatch(place(r.text, 'Places read: '), /scratch/);
});

test('a search stopped by the time limit keeps the uses it had found', async (t) => {
  const f = await whole(t);
  const hit = F.put(path.join(f.scratch, 'w1', 'notes.md'), 'one\ncombatModeOld\n');
  const bin = path.join(f.tmp, 'bin');
  // Half a second path follows the whole one: a stopped grep can end in the middle of a name.
  fs.chmodSync(F.put(path.join(bin, 'grep'), `#!/bin/sh\nprintf '%s\\0%s' '${hit}' '${hit.slice(0, -4)}'\nexec tail -f /dev/null\n`), 0o755);
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  const r = await report(f, [VALUE], { limitMs: SHORT_LIMIT_MS });
  assert.equal(r.code, 1, r.text);
  assert.match(place(r.text, 'notes.md'), /notes\.md:2: combatModeOld/);
  assert.doesNotMatch(r.text, /w1\/no[: ]/, 'half a path is no path');
  assert.match(r.text, /Could not be read, or did not finish:[^]*scratch[^]*stopped after/);
});

/** Puts a fake tool first on PATH for one test. */
function fakeTool(t, f, name, script) {
  const bin = path.join(f.tmp, 'bin');
  fs.chmodSync(F.put(path.join(bin, name), '#!/bin/sh\n' + script), 0o755);
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
}
const realTool = (name) => spawnSync('sh', ['-c', 'command -v ' + name], { encoding: 'utf8' }).stdout.trim();
/** A git that prints one row for the named command and then hangs; every other command is the real git. */
const hangingGit = (command, row) => `for a in "$@"; do case "$a" in ${command}) printf '${row}\\0'; exec tail -f /dev/null;; esac; done\nexec ${realTool('git')} "$@"\n`;

test('a git grep stopped by the time limit keeps the uses it had found', async (t) => {
  const f = await whole(t);
  F.put(path.join(f.repo, 'src', 'held.ts'), 'one\ncombatModeOld\n');
  fakeTool(t, f, 'git', hangingGit('grep', 'src/held.ts'));
  const r = await report(f, [VALUE], { limitMs: STOP_LIMIT_MS });
  assert.equal(r.code, 1, r.text);
  assert.match(place(r.text, 'held.ts'), /held\.ts:2: combatModeOld/);
  assert.match(r.text, /Could not be read, or did not finish:[^]*repo[^]*stopped after/);
  assert.equal(r.text.split('\n').filter((l) => /repo/.test(l) && /stopped after/.test(l)).length, 1, 'the stopped place is named once');
});

test('a git ls-files stopped by the time limit keeps the names it had found', async (t) => {
  const f = await whole(t);
  F.put(path.join(f.repo, 'src', 'combatModeOld.ts'), 'nothing\n');
  fakeTool(t, f, 'git', hangingGit('ls-files', '100644 0000000000000000000000000000000000000000 0\\tsrc/combatModeOld.ts'));
  const r = await report(f, [VALUE], { limitMs: STOP_LIMIT_MS });
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /src\/combatModeOld\.ts[^\n]*its name/);
  assert.match(r.text, /Could not be read, or did not finish:[^]*repo[^]*stopped after/);
});

test('a link to a folder is not opened in scratch: its name and target are read, what it leads to is not', async (t) => {
  const f = await whole(t);
  const outside = path.join(f.tmp, 'outside');
  F.put(path.join(outside, 'big.md'), 'combatModeOld\n');
  fs.mkdirSync(path.join(f.scratch, 'w1'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.scratch, 'w1', 'kit'));
  fs.symlinkSync(outside, path.join(f.scratch, 'linked-agent'));
  const r = await report(f);
  assert.doesNotMatch(r.text, /big\.md/, r.text);
  const swept = loadTs('src/main/oldValueSweep.ts').sweepOldValues(f.places, { values: [VALUE] });
  assert.deepEqual([...swept.missed, ...swept.history].filter((h) => h.path.includes('big.md')), []);
  fs.symlinkSync(outside, path.join(f.scratch, 'w1', 'combatModeOld-kit'));
  const named = await report(f);
  assert.match(named.text, /w1\/combatModeOld-kit/);
  assert.doesNotMatch(named.text, /big\.md/, named.text);
});

test("an agent's links to its transcripts are not opened by the live search", async (t) => {
  const f = await whole(t);
  const sessions = path.join(f.tmp, 'sessions');
  F.put(path.join(sessions, 'rollout.jsonl'), 'combatModeOld\n');
  const codex = path.join(f.home, 'hive', 'agents', 'w1', '.codex');
  fs.mkdirSync(codex, { recursive: true });
  for (const name of ['sessions', 'archived_sessions']) fs.symlinkSync(sessions, path.join(codex, name));
  // A grep that is handed a transcript link hangs, as the real one does on every transcript there is.
  fakeTool(t, f, 'grep', `for a in "$@"; do case "$a" in */.codex/sessions|*/.codex/archived_sessions) exec tail -f /dev/null;; esac; done\nexec ${realTool('grep')} "$@"\n`);
  const r = await report(f);
  assert.doesNotMatch(r.text, /rollout\.jsonl/, r.text);
  assert.doesNotMatch(r.text, /stopped after/, r.text);
});

test('saved command output is read after everything live, so it cannot stop the live search', async (t) => {
  const f = await whole(t);
  F.put(path.join(f.scratch, 'w1', 'notes.md'), 'combatModeOld\n');
  F.put(path.join(f.scratch, 'w1', 'camp-tool-output', 'dump.txt'), 'combatModeOld\n');
  const bin = path.join(f.tmp, 'bin');
  const real = spawnSync('sh', ['-c', 'command -v grep'], { encoding: 'utf8' }).stdout.trim();
  fs.chmodSync(F.put(path.join(bin, 'grep'), `#!/bin/sh\nfor a in "$@"; do case "$a" in */camp-tool-output) exec tail -f /dev/null;; esac; done\nexec ${real} "$@"\n`), 0o755);
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  const r = await report(f, [VALUE], { limitMs: STOP_LIMIT_MS });
  assert.match(place(r.text, 'notes.md'), /notes\.md:1: combatModeOld/);
  // Scratch alone: on a loaded host another place may run into the limit, and that is not what this test is about.
  assert.doesNotMatch(r.text, /^\s*scratch: [^\n]*stopped after/m, r.text);
  assert.match(r.text, /not all counted: [^\n]*scratch/);
});

test('nothing found is exit 0 and names the places read; a checkout that is not read is listed', async (t) => {
  const f = await whole(t);
  F.put(path.join(f.home, 'hive', 'backups', 'old.json'), { note: VALUE });
  F.put(path.join(f.places.vault, 'Daily', '2026-12-28.md'), 'combatModeOld\n');
  // The floor's worker has a checkout in scratch. Its branch and its own files are not read, and no place failed.
  const checkout = path.join(f.scratch, 'w1', 'w1-task-a');
  F.put(path.join(checkout, 'untracked.md'), 'combatModeOld\n');
  const held = await report(f);
  assert.equal(held.code, 0, held.text);
  assert.ok(held.text.startsWith(NOTHING_FOUND), held.text);
  const { LIVE_PLACES } = loadTs('src/main/oldValueSweep.ts');
  const named = place(held.text, 'Places read: ');
  for (const { id } of LIVE_PLACES) assert.ok(named.includes(id), `${id} in ${named}`);
  assert.ok(named.includes(f.repo), named);
  assert.doesNotMatch(held.text, /Nothing live holds it|clean\b|everything was searched/i);
  assert.ok(!held.text.includes(FAILED), held.text);
  assert.match(held.text, /Not searched:\n  scratch: [^\n]*\/w1 \(1 git checkout whose own work is not searched[^\n]*: w1-task-a\)\n$/);
  git('-C', f.repo, 'worktree', 'remove', '--force', checkout);
  const r = await report(f);
  assert.equal(r.code, 0, r.text);
  assert.doesNotMatch(r.text, /Not searched/);
});

/** Every way a path can be left out, one floor for each. `hit`: the use is found. `row`: "Not searched" names it, exit 0.
 *  `failed`: it is named as not read or not finished, exit 2.  `fixed`: the row of what is never read counts it. plant() returns what the answer must name. */
const outside = (f, name = 'uses.md') => { F.put(path.join(f.tmp, 'outside', name), VALUE); return path.join(f.tmp, 'outside'); };
const linked = (target, at) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(target, at); return at; };
const claudeDir = (f) => path.join(f.user, '.claude');
const LEFT_OUT = {
  'a linked folder whose target a place reads': ['hit', (f) => { const uses = F.put(path.join(f.home, 'hive', 'skills', 'uses.md'), VALUE); linked(path.dirname(uses), path.join(claudeDir(f), 'skills')); return uses; }],
  "a linked folder that leads into an agent's folder, whose deeper files are not read": ['row', (f) => linked(path.dirname(F.put(path.join(f.home, 'hive', 'agents', 'w1', 'skills', 'uses.md'), VALUE)), path.join(claudeDir(f), 'skills'))],
  "a link in Camp's home that leads into an agent's folder": ['row', (f) => linked(path.dirname(F.put(path.join(f.home, 'hive', 'agents', 'w1', 'skills', 'uses.md'), VALUE)), path.join(f.home, 'kit'))],
  "a tracked link that leads into an agent's folder": ['row', (f) => { const at = linked(path.dirname(F.put(path.join(f.home, 'hive', 'agents', 'w1', 'skills', 'uses.md'), VALUE)), path.join(f.repo, 'kit')); git('-C', f.repo, 'add', '-A'); return at; }],
  'a linked folder that leads outside, directly under a place': ['row', (f) => linked(outside(f), path.join(claudeDir(f), 'skills'))],
  'a linked folder that leads outside, deeper in a place': ['row', (f) => linked(outside(f), path.join(claudeDir(f), 'rules', 'more'))],
  'a linked folder that leads outside, in the hive': ['row', (f) => linked(outside(f), path.join(f.home, 'hive', 'kit'))],
  'a linked folder that leads outside, in scratch': ['row', (f) => linked(outside(f), path.join(f.scratch, 'w1', 'kit'))],
  "a linked folder that leads outside, an agent's transcripts": ['row', (f) => linked(outside(f), path.join(f.home, 'hive', 'agents', 'w1', '.codex', 'sessions'))],
  'a linked file that leads outside, deeper in a place': ['row', (f) => linked(path.join(outside(f), 'uses.md'), path.join(claudeDir(f), 'rules', 'more.md'))],
  'a tracked link that leads outside': ['row', (f) => { const at = linked(outside(f), path.join(f.repo, 'kit')); git('-C', f.repo, 'add', '-A'); return at; }],
  'a broken link': ['hit', (f) => linked(path.join(f.tmp, 'nowhere', VALUE), path.join(claudeDir(f), 'gone'))],
  "a broken link deeper in Camp's home": ['hit', (f) => linked(path.join('/gone', VALUE), path.join(f.home, 'palace', 'old-' + VALUE))],
  "a list of agents that cannot be read, so an agent's repository is unknown": ['failed', (f) => {
    const work = path.join(f.tmp, 'agent-work');
    git('init', '-q', work);
    F.put(path.join(work, 'uses.md'), VALUE);
    git('-C', work, 'add', '-A');
    return F.put(path.join(f.home, 'hive', 'registry.json'), JSON.stringify({ agents: { w9: { cwd: work } } }).replace(/}$/, ',}'));
  }],
  "Camp's own repository that git cannot read, beside one it can": ['failed', (f) => {
    const work = path.join(f.tmp, 'agent-work');
    git('init', '-q', work);
    withAgentIn(f, work);
    fs.writeFileSync(path.join(f.repo, '.git', 'HEAD'), 'no head\n');
    return f.repo;
  }],
  'a folder an agent works in whose repository git refuses to open': ['failed', (f, t) => {
    const work = path.join(f.tmp, 'agent-work');
    git('init', '-q', work);
    withAgentIn(f, work);
    fakeTool(t, f, 'git', `case "$*" in *"${work} rev-parse"*) echo "fatal: detected dubious ownership in repository at '${work}'" >&2; exit 128;; esac\nexec ${realTool('git')} "$@"\n`);
    return work;
  }],
  'a folder an agent works in whose .git leads nowhere': ['failed', (f) => {
    const work = path.join(f.tmp, 'agent-work');
    F.put(path.join(work, '.git'), 'gitdir: /gone/nowhere\n');
    return withAgentIn(f, work);
  }],
  'a folder an agent works in, in no repository': ['row', (f) => withAgentIn(f, path.dirname(F.put(path.join(f.tmp, 'agent-plain', 'uses.md'), VALUE)))],
  'a checkout of a repository that is read': ['row', (f) => { const at = path.join(f.scratch, 'w1', 'work'); git('-C', f.repo, 'worktree', 'add', '-q', '--detach', at); F.put(path.join(at, 'uses.md'), VALUE); return at; }],
  'a checkout of another repository': ['row', (f) => { const at = path.join(f.scratch, 'w1', 'clone'); git('init', '-q', at); F.put(path.join(at, 'uses.md'), VALUE); return at; }],
  'a folder that cannot be read, directly under a place': ['failed', (f) => path.dirname(F.put(path.join(claudeDir(f), 'closed', 'uses.md'), VALUE)), true],
  'a folder that cannot be read, deeper in a place': ['failed', (f) => path.dirname(F.put(path.join(f.scratch, 'w1', 'a', 'closed', 'uses.md'), VALUE)), true],
  "a folder that cannot be read, an agent's own": ['failed', (f) => path.dirname(F.put(path.join(f.home, 'hive', 'agents', 'w9', 'settings.json'), VALUE)), true],
  'a socket': ['fixed', async (f, t) => { const at = path.join(claudeDir(f), 'rules', 'a.sock'); const s = require('node:net').createServer(); await new Promise((ok, no) => { s.once('error', no); s.listen(at, ok); }); t.after(() => s.close()); return 'sockets, pipes and devices'; }],
  'a .git folder': ['fixed', (f) => { F.put(path.join(claudeDir(f), 'rules', '.git', 'uses'), VALUE); return '.git'; }],
  'a node_modules folder': ['fixed', (f) => { F.put(path.join(claudeDir(f), 'node_modules', 'uses'), VALUE); return 'node_modules'; }],
  "Unity's Library": ['fixed', (f) => { F.put(path.join(f.scratch, 'w1', 'game', 'Assets', 'a'), 'a'); F.put(path.join(f.scratch, 'w1', 'game', 'Library', 'uses'), VALUE); return 'Library'; }],
  'any other Library': ['row', (f) => path.dirname(F.put(path.join(f.places.vault, 'Library', 'uses.md'), VALUE))],
  'a file named Library': ['hit', (f) => F.put(path.join(claudeDir(f), 'Library'), VALUE)],
  'a file git does not track': ['row', (f) => F.put(path.join(f.repo, 'untracked.md'), VALUE)],
  "a file beside Camp's own": ['row', (f) => F.put(path.join(f.places.userData, 'Local Storage', 'uses'), VALUE) && path.join(f.places.userData, 'Local Storage')],
  'a search over the time limit': ['failed', (f, t) => { F.put(path.join(claudeDir(f), 'rules', 'uses.md'), VALUE); fakeTool(t, f, 'grep', 'exec tail -f /dev/null\n'); return claudeDir(f); }, false, SHORT_LIMIT_MS]
};
/** Adds an agent that works in `cwd` to the list of agents, which stays readable. */
function withAgentIn(f, cwd) {
  const registry = path.join(f.home, 'hive', 'registry.json');
  const v = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')) : {};
  F.put(registry, { ...v, agents: { ...v.agents, w9: { cwd } } });
  return cwd;
}
/** A floor on which the command finds nothing and lists nothing, so that what a case adds is all there is to see. */
async function quiet(t) {
  const f = await whole(t);
  git('-C', f.repo, 'worktree', 'remove', '--force', path.join(f.scratch, 'w1', 'w1-task-a'));
  return f;
}
for (const [name, [want, plant, closed, limitMs]] of Object.entries(LEFT_OUT)) {
  test('left out, and never in silence: ' + name, async (t) => {
    const f = await quiet(t);
    const counted = (text) => Number(text.split(named + ' (')[1]?.split(')')[0]);
    const before = await report(f);
    assert.equal(before.code, 0, before.text);
    const named = await plant(f, t);
    const search = async () => [await report(f, [VALUE], limitMs ? { limitMs } : {}), limitMs ? null : loadTs('src/main/oldValueSweep.ts').sweepOldValues(f.places, { values: [VALUE] })];
    if (closed) fs.chmodSync(named, 0);
    const [r, swept] = await search().finally(() => { if (closed) fs.chmodSync(named, 0o755); }); // or the floor cannot be removed
    const [read, unread = ''] = r.text.split('Not searched:');
    const [found, failed = ''] = read.split(FAILED);
    if (want === 'fixed') { assert.equal(r.code, 0, r.text); assert.equal(counted(read), counted(before.text) + 1, r.text); } else {
      assert.equal(r.code, { hit: 1, row: 0, failed: 2 }[want], r.text);
      assert.ok({ hit: found, row: unread, failed }[want].includes(want === 'hit' ? named : path.basename(named)), r.text);
    }
    if (!swept) return; // the search after a rename has no limit
    if (want === 'hit') assert.ok(swept.missed.some((x) => x.path === named), JSON.stringify(swept.missed));
    else assert.ok(swept.leftOut.some((x) => (want === 'fixed' ? x.as === 'fixed' && x.why === named : x.as === 'gap' && x.path === named)), JSON.stringify(swept.leftOut));
  });
}

test("a link to an agent's own config is read there, so it is no gap", async (t) => {
  const f = await quiet(t);
  const config = F.put(path.join(f.home, 'hive', 'agents', 'w1', 'settings.json'), {});
  linked(config, path.join(claudeDir(f), 'rules', 'w1.json'));
  const r = await report(f);
  assert.equal(r.code, 0, r.text);
});

test('no value, an empty one or a flag prints the usage and is exit 2', async (t) => {
  const f = await F.floor(t);
  const load = `require(${JSON.stringify(require.resolve('../test-support/load-ts.cjs'))})('src/main/oldValueCommand.ts')`;
  for (const args of [[], [''], [VALUE, '--help'], [VALUE, '--all']]) {
    const r = spawnSync(process.execPath, ['-e', load, 'hive-old-value', f.home, f.places.userData, ...args], { encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [2, ''], JSON.stringify(args) + r.stderr);
    assert.match(r.stderr, /^usage: hive-old-value /);
  }
});

test('--help says what the command reads and each exit code, and PROTOCOL.md leaves that to it', async (t) => {
  const f = await F.floor(t);
  const load = `require(${JSON.stringify(require.resolve('../test-support/load-ts.cjs'))})('src/main/oldValueCommand.ts')`;
  const r = spawnSync(process.execPath, ['-e', load, 'hive-old-value', f.home, f.places.userData, '--help'], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr], [0, ''], r.stdout);
  for (const part of [/^usage: hive-old-value /, /the repos, the hive, scratch, ~\/\.claude, the theme packs and the vault/, /changes nothing/, /about a minute/,
    /Exit 0: nothing found in the places read, which does not prove that nothing is left\./, /Exit 1: uses found/, /Exit 2: nothing found, and a place could not be read or did not finish/]) assert.match(r.stdout, part);
  const docs = fs.readFileSync(path.join(__dirname, '..', 'src/main/hiveDocs.ts'), 'utf8');
  const lines = docs.split('\n').filter((l) => l.includes('hive-old-value'));
  assert.equal(lines.length, 1, 'one line in PROTOCOL.md');
  assert.match(lines[0], /--help/);
  assert.doesNotMatch(lines[0], /Exit \d|theme packs/, 'what --help says is not said twice');
});

test("the command is written beside hive-rename-agent and gets this hive's folders", async (t) => {
  const f = await F.floor(t);
  f.hive.oldValueCli = { script: '/app/oldValueCli.js', userData: f.places.userData };
  f.hive.writeRuntimeShims();
  const shim = path.join(f.hive.runtimeBinDir(), 'hive-old-value');
  const text = fs.readFileSync(shim, 'utf8');
  for (const part of ['ELECTRON_RUN_AS_NODE=1', '/app/oldValueCli.js', f.home, f.places.userData, '"$@"']) assert.ok(text.includes(part), part);
  assert.ok(fs.statSync(shim).mode & 0o100, 'it can be run');
});
