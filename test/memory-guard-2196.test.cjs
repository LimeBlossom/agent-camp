'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HIVE_ARCHIVE_CJS } = loadTs('src/main/hiveArchive.ts');
const { memoryInPlaceEditDeny, observeMemory, snapshotMemory } = loadTs('src/main/memoryGuard.ts');

function setup(t, lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-guard-'));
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
const LINES = ['a one', 'b two', 'c three', 'd four', 'e five'];

test('--move with no match, an empty pattern, or over half the file is refused and the file is unchanged', (t) => {
  const { mem, run, archive } = setup(t, LINES);
  const before = fs.readFileSync(mem, 'utf8');
  for (const args of [['--move', 'zzz'], ['--move', ''], ['--move', 'o'], ['--move']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.equal(fs.readFileSync(mem, 'utf8'), before, args.join(' '));
    assert.equal(fs.existsSync(archive), false);
  }
  assert.match(run('--move', 'o').stderr, /more than half/);
});

test('--move rewrites the file, appends the archive, and --all lifts the half limit', (t) => {
  const { mem, run, archive } = setup(t, LINES);
  const r = run('--move', 'b two', '--move', 'e five');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /moved 2 lines/);
  assert.equal(fs.readFileSync(mem, 'utf8'), 'a one\nc three\nd four\n');
  assert.match(fs.readFileSync(archive, 'utf8'), /^## Archived \d{4}-\d{2}-\d{2}\n\nb two\ne five\n$/);
  assert.equal(run('--move', 'o').status, 2);
  assert.equal(run('--move', 'o', '--all').status, 0);
});

test('the hook refuses the incident command, in-place edits and truncation; allows appends, reads and hive-archive', () => {
  const incident = 'n=$(grep -n "x" memory.md | cut -d: -f1); sed -n "${n}p" memory.md | hive-archive && sed -i "${n}d" memory.md';
  for (const c of [incident, 'sed -i 1d /x/agents/y/memory.md', 'perl -pi -e "s/a/b/" memory.md', '> memory.md', 'echo hi > /x/memory.md', ': >memory.md', 'truncate -s 0 memory.md']) {
    assert.ok(memoryInPlaceEditDeny(c), c);
  }
  assert.match(memoryInPlaceEditDeny('sed -i d memory.md'), /hive-archive --move/);
  for (const c of ['echo x >> memory.md', 'cat memory.md', 'sed -n 3p memory.md', 'hive-archive --move "old" memory.md', 'sed -i s/a/b/ notes.md', 'echo x > memory-archive.md', 'grep a memory.md 2>&1', 'cat a >/dev/null; cat memory.md']) {
    assert.equal(memoryInPlaceEditDeny(c), null, c);
  }
});

test('the shrink backstop restores a wiped memory.md and leaves normal edits alone', (t) => {
  const { dir, mem } = setup(t, Array.from({ length: 400 }, (_, i) => 'line number ' + i));
  assert.equal(observeMemory(dir), null);
  const good = fs.readFileSync(mem, 'utf8');
  fs.writeFileSync(mem, good + 'appended\n');
  assert.equal(observeMemory(dir), null);
  const good2 = fs.readFileSync(mem, 'utf8');
  fs.writeFileSync(mem, '');
  const shrunk = observeMemory(dir);
  assert.deepEqual(shrunk, { from: good2.length, to: 0 });
  assert.equal(fs.readFileSync(mem, 'utf8'), good2);
  fs.writeFileSync(mem, good2.slice(0, Math.floor(good2.length * 0.5)));
  assert.equal(observeMemory(dir), null, 'a half-size trim is not a wipe');
  fs.writeFileSync(mem, good2.slice(0, Math.floor(good2.length * 0.15)));
  assert.equal(observeMemory(dir), null, 'a heavy trim above the floor is kept, not reverted');
  fs.writeFileSync(mem, good2.slice(0, 150));
  assert.ok(observeMemory(dir), 'under 200 bytes restores');
  fs.writeFileSync(mem, 'x');
  snapshotMemory(dir);
  assert.equal(observeMemory(dir), null, 'a harness snapshot sets the new baseline');
});
