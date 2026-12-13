'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 1842 and 1869: a tests-only card whose tests pass on the base is accepted with the worker's pasted run as evidence; a card that changes src keeps the gate. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage, redOnBaseReopen } = loadTs('src/main/taskPatch.ts');
const { redOnBase } = loadTs('src/main/redOnBase.ts');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const PASSING_TEST = "const t=require('node:test');const a=require('node:assert');t('v',()=>a.equal(require('../src/v.cjs')(),1));\n";
const TESTS_ONLY_GREEN = { red: false, files: ['test/a.test.cjs'], output: 'ok 1 - passes', testsOnly: true };
const SRC_GREEN = { red: false, files: ['test/a.test.cjs'], output: 'ok 1 - passes', testsOnly: false };
const EVIDENCE_MAX_CHARS = 8000;

const ready = (over = {}) => ({ branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [], ...over });
const send = (over) => planTaskMessage({
  act: 'task-patch', sender: 'charmander', isBoss: false, now: '2026-12-06T10:00:00Z',
  tasks: [{ id: 'c1', title: 'T', status: 'doing', assignee: 'charmander', dependsOn: [] }],
  body: { id: 'c1', testsReady: ready() },
  headOnBranch: () => HEAD, ...over
});
const card = (testsReady = ready({ declaredAt: '2026-12-06T09:00:00Z' })) => ({ id: 'c1', status: 'doing', testsReady });

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rob-evidence-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  return { dir, g };
}

test('a diff of only test files is tests-only; one that also touches src is not', async () => {
  const { dir, g } = repo();
  try {
    g('checkout', '-q', '-b', 'w');
    fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), PASSING_TEST);
    g('add', '-A'); g('commit', '-q', '-m', 'test only');
    const only = await redOnBase(dir, g('rev-parse', 'HEAD'));
    assert.equal(only.testsOnly, true);
    assert.equal(only.red, false);
    fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 2;\n');
    g('add', '-A'); g('commit', '-q', '-m', 'src too');
    const mixed = await redOnBase(dir, g('rev-parse', 'HEAD'));
    assert.equal(mixed.testsOnly, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a tests-only card whose base run is green is accepted once it carries pasted evidence', () => {
  const r = redOnBaseReopen(card(ready({ declaredAt: 'x', evidence: 'not ok 1 - hangs\n# 60000 ms' })), HEAD, TESTS_ONLY_GREEN);
  assert.equal(r, null);
});

test('a tests-only card whose base run is green with no evidence is reopened, and the reason asks for the run', () => {
  const r = redOnBaseReopen(card(), HEAD, TESTS_ONLY_GREEN);
  assert.ok(r);
  assert.match(r.reason, /these tests do not catch the bug/);
  assert.match(r.reason, /evidence/);
  assert.match(r.reason, /finish_card's evidence field/);
});

test('a card that changes src is reopened even with evidence: the gate stays', () => {
  const r = redOnBaseReopen(card(ready({ declaredAt: 'x', evidence: 'pasted run' })), HEAD, SRC_GREEN);
  assert.ok(r);
  assert.match(r.reason, /these tests do not catch the bug/);
});

test('testsReady takes the evidence as text and stores it on the card', () => {
  const p = send({ body: { id: 'c1', testsReady: ready({ evidence: 'not ok 1 - hangs' }) } });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.testsReady.evidence, 'not ok 1 - hangs');
});

test('evidence must be non-empty text within the size cap', () => {
  assert.equal(send({ body: { id: 'c1', testsReady: ready({ evidence: '   ' }) } }).ok, false);
  assert.equal(send({ body: { id: 'c1', testsReady: ready({ evidence: 5 }) } }).ok, false);
  const over = send({ body: { id: 'c1', testsReady: ready({ evidence: 'x'.repeat(EVIDENCE_MAX_CHARS + 1) }) } });
  assert.equal(over.ok, false);
  assert.match(over.reason, /evidence/);
});
