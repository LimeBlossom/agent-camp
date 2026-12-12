'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-card-keyed-context step 7: the starting context's git state is the card clone's branch,
 * HEAD and dirty-file count, never a status dump, and never the hive repo, whose status is
 * every agent's churn (evidence 2026-11-29: 4.5k chars of hive git status in a WWR handoff).
 * Volatile content goes last so the cached prefix holds.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { buildHandoff } = loadTs('src/main/handoff.ts');
const { gatherHandoff } = loadTs('src/main/handoffGather.ts');
const { buildPack } = loadTs('src/main/contextPack.ts');

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
function initRepo(dir, branch) {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', branch);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  sh(dir, 'add', 'a.txt');
  sh(dir, 'commit', '-q', '-m', 'Base');
}

test('the handoff reports the card clone as branch, HEAD and a dirty count, and leaves the hive repo out', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-cardctx-git-')));
  try {
    const hiveRoot = path.join(tmp, 'hive');
    const scratchRoot = path.join(tmp, 'scratch');
    initRepo(hiveRoot, 'main');
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(hiveRoot, `churn-${i}.json`), '{}');
    fs.mkdirSync(path.join(hiveRoot, 'agents', 'fx-1'), { recursive: true });
    const clone = path.join(scratchRoot, 'fx-1', 'WWR-card-x');
    initRepo(clone, 'fx/card-x');
    for (let i = 0; i < 14; i++) fs.writeFileSync(path.join(clone, `wip-${i}.cs`), 'x');

    const nowMs = Date.parse('2026-11-30T03:00:00Z');
    const gathered = await gatherHandoff({
      hiveRoot, agentId: 'fx-1', scratchRoot, tasks: [], nowMs,
      extraDirs: [hiveRoot, path.join(hiveRoot, 'agents', 'fx-1')], fallbackDir: path.join(hiveRoot, 'agents', 'fx-1')
    });
    const note = buildHandoff({ agentName: 'Fixture', from: 'codex/x', nowMs, digest: { messages: [], tools: [] }, ...gathered });
    assert.ok(!note.includes(`## Git: ${hiveRoot}\n`), 'the hive repo is not the card\'s git state');
    assert.doesNotMatch(note, /churn-\d+\.json/);
    assert.match(note, new RegExp(`## Git: ${clone.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\nbranch fx/card-x, HEAD [0-9a-f]+ Base`));
    assert.match(note, /\b14 dirty files\b/);
    assert.doesNotMatch(note, /wip-\d+\.cs/, 'dirty files are counted, not listed');
  } finally { rmTree(tmp); }
});

test('the pack keeps volatile content after the core and the kind layer', () => {
  const index = '- [feedback_no_magic_numbers.md](feedback_no_magic_numbers.md) - Named constants, not magic numbers';
  const pack = buildPack({
    core: 'CORE-SENTINEL',
    layer: { memory: ['feedback_no_magic_numbers.md'], skills: [] },
    memoryIndex: index,
    volatile: 'RUNNING BUILD: Poke Camp v0.4.6 from /tmp/.mount_abc/resources/app.asar'
  });
  const at = (s) => pack.indexOf(s);
  assert.ok(at('CORE-SENTINEL') >= 0 && at('Named constants') >= 0 && at('RUNNING BUILD') >= 0, pack);
  assert.ok(at('CORE-SENTINEL') < at('Named constants') && at('Named constants') < at('RUNNING BUILD'), 'stable text first, volatile last');
  assert.ok(pack.trimEnd().endsWith('app.asar'), 'nothing stable follows the volatile tail');
});
