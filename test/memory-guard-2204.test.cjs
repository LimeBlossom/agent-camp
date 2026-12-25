'use strict';
// Card 2204: merge-review follow-ups for the 2196 memory.md guards.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HIVE_ARCHIVE_CJS } = loadTs('src/main/hiveArchive.ts');
const { memoryInPlaceEditDeny, observeMemory, MEMORY_SNAPSHOT_FILE, MEMORY_WRITE_PENDING_FILE } = loadTs('src/main/memoryGuard.ts');
const { trimMemoryFile } = loadTs('src/main/memoryTrim.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const BIG = Array.from({ length: 400 }, (_, i) => 'line number ' + i);

function setup(t, lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-guard-2204-'));
  t.after(() => rmTree(root));
  const dir = path.join(root, 'agent');
  fs.mkdirSync(dir);
  const script = path.join(root, 'hive-archive.cjs');
  fs.writeFileSync(script, HIVE_ARCHIVE_CJS);
  const mem = path.join(dir, 'memory.md');
  fs.writeFileSync(mem, lines.join('\n') + '\n');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, AGENT_DIR: dir } });
  return { dir, mem, run, archive: path.join(dir, 'memory-archive.md') };
}

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-guard-2204-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'worker-a', name: 'A', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'worker-b', name: 'B', provider: 'claude', cwd: home });
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (agentId, event, tool_name, tool_input) => server.handle({
    hook_event_name: event, agent_id: agentId, session_id: 's1', cwd: home, tool_name, tool_input
  });
  const agentDir = (id) => path.join(home, 'hive', 'agents', id);
  const log = async () => {
    await hive.flushWrites();
    return logText(hive).trim().split('\n').map((l) => JSON.parse(l));
  };
  return { hive, fire, agentDir, log };
}

test('item 1: hive-archive --move --all that empties memory.md is not reverted and the lines are archived once', (t) => {
  const { dir, mem, run, archive } = setup(t, BIG);
  assert.equal(observeMemory(dir), null);
  const r = run('--move', 'line number', '--all');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(observeMemory(dir), null, 'an intended --move is not a wipe');
  assert.equal(fs.readFileSync(mem, 'utf8'), '');
  assert.equal(fs.readFileSync(path.join(dir, MEMORY_SNAPSHOT_FILE), 'utf8'), '');
  assert.equal(fs.readFileSync(archive, 'utf8').split('\n').filter((l) => l === 'line number 7').length, 1);
});

test('item 1: a Write tool compaction of memory.md under the floor is kept, even if the backstop looks before PostToolUse', async (t) => {
  const { fire, agentDir } = await floor(t);
  const dir = agentDir('worker-a');
  const mem = path.join(dir, 'memory.md');
  fs.writeFileSync(mem, BIG.join('\n') + '\n');
  assert.equal(observeMemory(dir), null);
  await fire('worker-a', 'PreToolUse', 'Write', { file_path: mem, content: 'short\n' });
  fs.writeFileSync(mem, 'short\n');
  assert.equal(observeMemory(dir), null, 'held while the Write is in flight');
  await fire('worker-a', 'PostToolUse', 'Write', { file_path: mem, content: 'short\n' });
  assert.equal(observeMemory(dir), null);
  assert.equal(fs.readFileSync(mem, 'utf8'), 'short\n');
  // A later shell wipe is still caught: the Write only moved the baseline.
  fs.writeFileSync(mem, BIG.join('\n'));
  assert.equal(observeMemory(dir), null);
  fs.writeFileSync(mem, '');
  assert.ok(observeMemory(dir));
});

test('item 1: an Edit of another file does not move the memory baseline', async (t) => {
  const { fire, agentDir } = await floor(t);
  const dir = agentDir('worker-a');
  const mem = path.join(dir, 'memory.md');
  fs.writeFileSync(mem, BIG.join('\n') + '\n');
  assert.equal(observeMemory(dir), null);
  await fire('worker-a', 'PreToolUse', 'Edit', { file_path: path.join(dir, 'notes.md'), old_string: 'a', new_string: 'b' });
  fs.writeFileSync(mem, '');
  assert.ok(observeMemory(dir), 'a wipe during an unrelated Edit is still restored');
});

test('item 2: one agent failing in observeMemoryFiles does not skip later agents; throttle and memory-shrunk log', async (t) => {
  const { hive, agentDir, log } = await floor(t);
  const a = agentDir('worker-a');
  const b = agentDir('worker-b');
  fs.writeFileSync(path.join(a, 'memory.md'), BIG.join('\n'));
  fs.mkdirSync(path.join(a, MEMORY_SNAPSHOT_FILE)); // snapshot write throws EISDIR for agent a
  const memB = path.join(b, 'memory.md');
  fs.writeFileSync(memB, BIG.join('\n'));
  const t0 = 1_000_000_000_000;
  hive.observeMemoryFiles(t0);
  fs.writeFileSync(memB, '');
  hive.observeMemoryFiles(t0 + 1000);
  assert.equal(fs.readFileSync(memB, 'utf8'), '', 'throttled: no observation within the interval');
  hive.observeMemoryFiles(t0 + 6000);
  assert.equal(fs.readFileSync(memB, 'utf8'), BIG.join('\n'), 'agent b restored despite agent a throwing');
  const shrunk = (await log()).filter((e) => e.kind === 'memory-shrunk');
  assert.equal(shrunk.length, 1);
  assert.equal(shrunk[0].agentId, 'worker-b');
  assert.equal(shrunk[0].restored, true);
  assert.equal(shrunk[0].to, 0);
  assert.equal(shrunk[0].from, Buffer.byteLength(BIG.join('\n')));
});

test('item 3: a failed temp write leaves the archive untouched; a failed archive append leaves no temp file', (t) => {
  const s1 = setup(t, ['a one', 'b two', 'c three']);
  const before = fs.readFileSync(s1.mem, 'utf8');
  fs.mkdirSync(s1.mem + '.move-tmp');
  const r1 = s1.run('--move', 'b two');
  assert.equal(r1.status, 1, r1.stderr);
  assert.equal(fs.existsSync(s1.archive), false, 'nothing archived when the rewrite cannot be staged');
  assert.equal(fs.readFileSync(s1.mem, 'utf8'), before);

  const s2 = setup(t, ['a one', 'b two', 'c three']);
  fs.mkdirSync(s2.archive);
  const r2 = s2.run('--move', 'b two');
  assert.equal(r2.status, 1, r2.stderr);
  assert.equal(fs.readFileSync(s2.mem, 'utf8'), before);
  assert.equal(fs.existsSync(s2.mem + '.move-tmp'), false, 'temp file cleaned up');
});

test('item 4: a flag given as the --move pattern is refused with a clear message', (t) => {
  const { mem, run, archive } = setup(t, ['a --all one', 'b two', 'c three']);
  const before = fs.readFileSync(mem, 'utf8');
  for (const args of [['--move', '--all'], ['--move', '--move', 'b two'], ['--move', '--all', 'x']]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /is a flag, not a pattern/, args.join(' '));
    assert.equal(fs.readFileSync(mem, 'utf8'), before);
    assert.equal(fs.existsSync(archive), false);
  }
});

test('item 5: quoted text that mentions > memory.md is not denied; heredocs and non-reading commands now are (lokveg fail closed)', () => {
  for (const c of [
    'echo "do not run > memory.md"',
    "git commit -m 'never sed -i memory.md or > memory.md'",
    'hive-send boss inform x "truncate -s 0 memory.md was the bug"',
    'grep -c "> memory.md" log.txt',
    'echo x >> memory.md',
    'mv /tmp/x.md notes.md',
    "cat <<'EOF' > notes.txt\nnever > memory.md\nnor sed -i 1d memory.md\nEOF",
    'echo hi 2>&1 | cat memory.md'
  ]) assert.equal(memoryInPlaceEditDeny(c), null, c);
  for (const c of [
    'tee -a memory.md < note.txt',
    'cp memory.md /tmp/backup.md',
    'dd if=memory.md of=/tmp/copy'
  ]) assert.ok(memoryInPlaceEditDeny(c), c);
});

test('wrapper options: a value option consumes its value, clustered or attached, and the wrapped edit is denied', () => {
  for (const c of [
    'sudo -u bob sed -i 1d memory.md',
    'sudo -Eu bob sed -i 1d memory.md',
    'sudo -uEbob sed -i 1d memory.md',
    'sudo -ubob sed -i 1d memory.md',
    'sudo --user=bob sed -i 1d memory.md',
    'sudo --user bob sed -i 1d memory.md',
    'sudo -u sed truncate -s 0 memory.md',
    'sudo -E -u bob -- sed -i 1d memory.md',
    'env -u HOME -C /tmp FOO=1 sed -i 1d memory.md',
    'env -S "sed -i 1d memory.md"',
    'env --split-string="sed -i 1d memory.md"',
    'nice -n 5 sed -i 1d memory.md',
    'nice -n5 sed -i 1d memory.md',
    'time -f %e -o /tmp/t sed -i 1d memory.md',
    'exec -a name sed -i 1d memory.md',
    'nohup sudo -Eu bob env FOO=1 sed -i 1d memory.md',
    'sudo --us bob sed -i 1d memory.md',
    "env --spl 'sed -i 1d memory.md'",
    'nice --adj 5 sed -i 1d memory.md',
    'sudo --c sed -i 1d memory.md',
    'sudo --zzz sed -i 1d memory.md'
  ]) assert.ok(memoryInPlaceEditDeny(c), c);
  for (const c of [
    'sudo cat memory.md',
    'sudo -Eu bob cat memory.md',
    'sudo -u sed cat memory.md',
    'sudo --us sed cat memory.md',
    'env FOO=1 cp memory.md /tmp/x',
    'env -u HOME cp memory.md /tmp/x',
    'nice -n 5 tee -a memory.md < note.txt'
  ]) assert.ok(memoryInPlaceEditDeny(c), c + ': a wrapper carries a command, refused (lokveg fail closed)');
});

test('item 5: tee without -a, cp /dev/null, &>, dd of=, mv/cp onto memory.md, quoted targets and nested shells are denied', () => {
  for (const c of [
    'echo x | tee memory.md',
    'echo x | tee -p /x/agents/y/memory.md',
    'cp /dev/null memory.md',
    'cp -f new.md "$AGENT_DIR/memory.md"',
    'mv draft.md memory.md',
    'ls &> memory.md',
    'ls &>memory.md',
    'ls >& memory.md',
    'ls 1> memory.md',
    'echo x > "memory.md"',
    "echo x >'memory.md'",
    'dd if=/dev/null of=memory.md',
    'dd of=/x/memory.md if=/dev/zero count=0',
    'sed -i.bak 1d memory.md',
    'sed --in-place 1d memory.md',
    'perl -pi -e s/a/b/ memory.md',
    'truncate --size=0 memory.md',
    'bash -c "echo x > memory.md"',
    'echo $(: > memory.md)',
    'true && echo x>memory.md'
  ]) assert.ok(memoryInPlaceEditDeny(c), c);
});

test('item 6: the hook denies an in-place memory.md edit and logs guard-deny memory-inplace', async (t) => {
  const { fire, log } = await floor(t);
  const r = await fire('worker-a', 'PreToolUse', 'Bash', { command: 'sed -i 1d memory.md' });
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /hive-archive --move/);
  assert.ok((await log()).some((e) => e.kind === 'guard-deny' && e.guard === 'memory-inplace' && e.agentId === 'worker-a'));
  const ok = await fire('worker-a', 'PreToolUse', 'Bash', { command: 'echo "never > memory.md" >> notes.txt' });
  assert.notEqual(ok && ok.hookSpecificOutput && ok.hookSpecificOutput.permissionDecision, 'deny');
});

test('item 6: trimMemoryFile refreshes the last-good snapshot to the trimmed file', (t) => {
  const { dir, mem } = setup(t, Array.from({ length: 50 }, (_, i) => '- line ' + i + ' ' + 'x'.repeat(40)));
  assert.equal(observeMemory(dir), null);
  assert.ok(trimMemoryFile(dir, '2026-12-09', 1000) > 0);
  assert.equal(fs.readFileSync(path.join(dir, MEMORY_SNAPSHOT_FILE), 'utf8'), fs.readFileSync(mem, 'utf8'));
  assert.equal(observeMemory(dir), null);
});

// Send-back 1 (rowlet review).
test('send-back 1.1: a deleted or moved-away memory.md is restored from a snapshot at or above the floor', (t) => {
  for (const gone of ['rm', 'mv']) {
    const { dir, mem } = setup(t, BIG);
    assert.equal(observeMemory(dir), null);
    if (gone === 'rm') fs.unlinkSync(mem); else fs.renameSync(mem, path.join(dir, 'x'));
    const r = observeMemory(dir);
    assert.ok(r, gone + ': the missing file is restored');
    assert.equal(r.to, 0);
    assert.equal(fs.readFileSync(mem, 'utf8'), BIG.join('\n') + '\n', gone);
    assert.ok(!fs.existsSync(mem + '.restore-tmp'), gone);
  }
});

test('send-back 1.1: a missing memory.md with no snapshot, or a small one, stays missing', (t) => {
  const { dir, mem } = setup(t, ['tiny']);
  assert.equal(observeMemory(dir), null);
  fs.unlinkSync(mem);
  assert.equal(observeMemory(dir), null);
  assert.ok(!fs.existsSync(mem));
  fs.unlinkSync(path.join(dir, MEMORY_SNAPSHOT_FILE));
  assert.equal(observeMemory(dir), null);
  assert.ok(!fs.existsSync(mem));
  assert.ok(!fs.existsSync(path.join(dir, MEMORY_SNAPSHOT_FILE)), 'no snapshot is made of a missing file');
});

test('send-back 1.2: eval and wrappers with option arguments are seen through', () => {
  for (const c of [
    "eval 'sed -i 1d memory.md'",
    'eval "echo x > memory.md"',
    'timeout 5 sed -i 1d memory.md',
    'timeout -s KILL -k 2 5s sed -i 1d memory.md',
    'nice -n 5 sed -i 1d memory.md',
    'nice -n5 sed -i 1d memory.md',
    'sudo -u bob sed -i 1d memory.md',
    'env -u FOO X=1 sed -i 1d memory.md',
    "sudo -u bob eval 'truncate -s 0 memory.md'",
    'nohup timeout 5 nice -n 5 tee memory.md'
  ]) assert.ok(memoryInPlaceEditDeny(c), c);
  for (const c of [
    'timeout 5 cat memory.md',
    "eval 'echo memory.md'",
    'nice -n 5 grep x memory.md',
    'sudo -u bob wc -l memory.md'
  ]) assert.ok(memoryInPlaceEditDeny(c), c + ': eval and wrappers are refused (lokveg fail closed)');
});

test('send-back 1.3: --move refreshes the snapshot before the rename while holding the backstop off', (t) => {
  const { dir, mem, archive } = setup(t, BIG);
  assert.equal(observeMemory(dir), null);
  const root = path.dirname(dir);
  const seen = path.join(root, 'seen.json');
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, [
    "const fs = require('node:fs'); const path = require('node:path');",
    'const real = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    "  const dir = process.env.AGENT_DIR;",
    "  fs.writeFileSync(" + JSON.stringify(seen) + ", JSON.stringify({",
    "    pending: fs.existsSync(path.join(dir, " + JSON.stringify(MEMORY_WRITE_PENDING_FILE) + ")),",
    "    snapIsStaged: fs.readFileSync(path.join(dir, " + JSON.stringify(MEMORY_SNAPSHOT_FILE) + ")).equals(fs.readFileSync(from))",
    '  }));',
    '  return real(from, to);',
    '};'
  ].join('\n'));
  const script = path.join(root, 'hive-archive.cjs');
  const r = spawnSync(process.execPath, ['-r', preload, script, '--move', 'line number', '--all'], { encoding: 'utf8', env: { ...process.env, AGENT_DIR: dir } });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.equal(s.pending, true, 'the backstop is held off across the rename');
  assert.equal(s.snapIsStaged, true, 'the snapshot is the staged rewrite before the rename');
  assert.ok(!fs.existsSync(path.join(dir, MEMORY_WRITE_PENDING_FILE)), 'the marker is cleared after');
  assert.equal(fs.readFileSync(path.join(dir, MEMORY_SNAPSHOT_FILE), 'utf8'), fs.readFileSync(mem, 'utf8'));
  assert.equal(observeMemory(dir), null);
  assert.ok(fs.readFileSync(archive, 'utf8').includes('line number 399'));
});

test('send-back 1.3: a snapshot refresh failure is surfaced and nothing moves', (t) => {
  const { dir, mem, run, archive } = setup(t, BIG);
  const before = fs.readFileSync(mem, 'utf8');
  fs.mkdirSync(path.join(dir, MEMORY_SNAPSHOT_FILE));
  const r = run('--move', 'line number 1', '--all');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /snapshot/);
  assert.equal(fs.readFileSync(mem, 'utf8'), before);
  assert.ok(!fs.existsSync(archive));
  assert.ok(!fs.existsSync(mem + '.move-tmp'));
  assert.ok(!fs.existsSync(path.join(dir, MEMORY_WRITE_PENDING_FILE)));
});
