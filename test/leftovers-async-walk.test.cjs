'use strict';

// The leftover scan walks the scratch root from the hourly standup on Camp's main process; a sync walk froze Camp for 201 s.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { findProjects } = loadTs('src/main/leftovers.ts');

test('findProjects returns a promise and lets timers run while it walks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(root, `d${i}`, 'a', 'b'), { recursive: true });
  fs.mkdirSync(path.join(root, 'd3', 'a', 'repo', '.git'), { recursive: true });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 0);
  const pending = findProjects([{ path: root, depth: 4 }]);
  assert.ok(pending instanceof Promise);
  const found = await pending;
  clearInterval(timer);
  assert.deepEqual(found.repos, [path.join(root, 'd3', 'a', 'repo')]);
  assert.ok(ticks > 0, 'the walk never yielded to the event loop');
});

test('findProjects stats only its root and symlinks, and still follows a symlinked folder', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-stats-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(root, 'frames', `f${i}.png`), '');
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'worktree'));
  fs.writeFileSync(path.join(root, 'worktree', '.git'), 'gitdir: /elsewhere\n');
  fs.mkdirSync(path.join(root, 'game', 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'game', 'ProjectSettings'));
  fs.mkdirSync(path.join(base, 'outside', '.git'), { recursive: true });
  fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'link'));

  const fsp = require('node:fs/promises');
  const real = { stat: fsp.stat, lstat: fsp.lstat };
  const statted = [];
  for (const name of ['stat', 'lstat']) fsp[name] = (p, ...rest) => { statted.push(String(p)); return real[name](p, ...rest); };
  t.after(() => { Object.assign(fsp, real); });

  const found = await findProjects([{ path: root, depth: 4 }]);
  assert.deepEqual(found.repos, [path.join(root, 'link'), path.join(root, 'repo')]);
  assert.deepEqual(found.unity, [path.join(root, 'game')]);
  assert.deepEqual(statted.sort(), [root, path.join(root, 'link')].sort(), 'the folder listing already gives every other type');
});
