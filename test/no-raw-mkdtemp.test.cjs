'use strict';

// Every temp folder Camp makes comes from campTempDir, so each carries an owner marker the sweep can judge by. A raw
// mkdtemp in src/ makes a folder with no owner, which a sweep can only guess about by its age: the class of leak this closes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const HELPER = path.join('src', 'main', 'campTempDir.ts');

/** Files that may call mkdtemp directly, each with the reason it is not a Camp scratch tree under the OS temp root. */
const ALLOWED = {
  'src/main/campAppImageLaunch.ts': 'holds only the stderr log of a detached AppImage launch, disposed by the launcher; no worktree',
  'src/main/codexHelperInspection.ts': 'private jail /tmp (asserted in the function), removed in the same finally; no worktree',
  'src/main/gitView.ts': 'must sit in the runtime folder the host fence hides, not the temp root; removed when its git command ends; no worktree',
  'src/main/hiveShot.ts': 'a Chrome profile whose socket path must stay short; no worktree',
  'src/main/mainServices.ts': 'review trees under the hive scratch root, reclaimed by scratchReclaim, not the temp root',
  'src/main/mergePreflight.ts': 'the preflight run-report folder under camp-preflight, kept 24 h on purpose as evidence',
  'src/main/promptRender.ts': 'md-render prompt trees and a render home; symlinks only, no worktree'
};

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.(ts|tsx|cjs|mjs|js)$/.test(e.name) ? [p] : [];
  });
}
const callsMkdtemp = (text) => text.split('\n').some((l) => !/^\s*(\*|\/\/|\/\*)/.test(l) && /\bmkdtemp(Sync)?\s*\(/.test(l));

test('no file in src/ calls mkdtemp outside campTempDir, except the allowlisted ones', () => {
  const offenders = sources(SRC).map((f) => path.relative(path.join(__dirname, '..'), f))
    .filter((rel) => rel !== HELPER && !(rel in ALLOWED))
    .filter((rel) => callsMkdtemp(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')));
  assert.deepEqual(offenders, [], 'make the folder with campTempDir(kind) from src/main/campTempDir.ts, or allowlist the file here with a reason');
});

test('every allowlisted file still calls mkdtemp, so the list cannot go stale', () => {
  for (const rel of Object.keys(ALLOWED)) {
    assert.ok(callsMkdtemp(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')), `${rel} no longer calls mkdtemp: drop it from ALLOWED`);
  }
});
