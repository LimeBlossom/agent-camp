'use strict';

// Card 4500: no src/main/*.ts may grow past the line ceiling, so no single file funnels every card's branch.
// Files already over it sit on an allowlist whose caps may only shrink: a cap raised or an entry added since the
// merge base with lime/local fails, and so does an entry whose file is back under the ceiling.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const MAIN_DIR = path.join(ROOT, 'src', 'main');
const ALLOWLIST_PATH = 'test-support/main-line-allowlist.json';
const BASE_REF = 'lime/local';

function lineCount(text) {
  if (text === '') return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

function git(...args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
}

const allowlist = JSON.parse(fs.readFileSync(path.join(ROOT, ALLOWLIST_PATH), 'utf8'));
const counts = Object.fromEntries(
  fs.readdirSync(MAIN_DIR)
    .filter((f) => f.endsWith('.ts') && fs.statSync(path.join(MAIN_DIR, f)).isFile())
    .map((f) => [f, lineCount(fs.readFileSync(path.join(MAIN_DIR, f), 'utf8'))])
);

test('lineCount matches wc -l semantics', () => {
  assert.equal(lineCount(''), 0);
  assert.equal(lineCount('a\n'), 1);
  assert.equal(lineCount('a\nb'), 2);
  assert.equal(lineCount('a\nb\n'), 2);
});

test('no src/main/*.ts passes the line ceiling unless allowlisted under its cap', () => {
  const over = [];
  for (const [file, lines] of Object.entries(counts)) {
    const cap = Object.hasOwn(allowlist.caps, file) ? allowlist.caps[file] : allowlist.ceiling;
    if (lines > cap) over.push(`${file}: ${lines} lines > ${cap}`);
  }
  assert.deepEqual(over, [], 'split these files (card 4500 module plan) instead of raising a cap');
});

test('allowlist entries name files still over the ceiling', () => {
  const stale = Object.keys(allowlist.caps)
    .filter((file) => !Object.hasOwn(counts, file) || counts[file] <= allowlist.ceiling)
    .map((file) => `${file}: ${counts[file] ?? 'gone'}`);
  assert.deepEqual(stale, [], 'remove these entries from ' + ALLOWLIST_PATH);
});

test('allowlist only shrinks against the merge base', (t) => {
  const base = git('merge-base', 'HEAD', BASE_REF);
  if (!base) return t.skip(`no merge base with ${BASE_REF}`);
  const baseText = git('show', `${base.trim()}:${ALLOWLIST_PATH}`);
  if (baseText === null) return t.skip('allowlist not on the merge base yet');
  const before = JSON.parse(baseText);
  assert.ok(allowlist.ceiling <= before.ceiling, `ceiling raised from ${before.ceiling} to ${allowlist.ceiling}`);
  const grown = Object.entries(allowlist.caps)
    .filter(([file, cap]) => !Object.hasOwn(before.caps, file) || cap > before.caps[file])
    .map(([file, cap]) => `${file}: ${before.caps[file] ?? 'not listed'} -> ${cap}`);
  assert.deepEqual(grown, [], 'allowlist caps may only go down');
});
