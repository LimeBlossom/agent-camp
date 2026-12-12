'use strict';

// Card lovaz2: promptRender renders off the main thread (prewarm) and caches a failed sha, so a commit that cannot
// render costs one attempt, and a sha warmed ahead of time answers the sync callers without rendering on their thread.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { renderableRepo, git, bossPromptGrows } = require('../test-support/renderable-repo.cjs');

const { renderedPromptChars, prewarmRenderedPrompt, peekRenderedPromptChars, clearRenderedPromptCache } = loadTs('src/main/promptRender.ts');

const counting = () => {
  const calls = [];
  const fn = (cwd, args) => {
    calls.push(args[0]);
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { fn, calls };
};

test('a sha that cannot render is cached: the second ask runs no git at all', (t) => {
  clearRenderedPromptCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-render-fail-'));
  t.after(() => rmTree(tmp));
  git('init', '-q', '-b', 'main', tmp);
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.writeFileSync(path.join(tmp, 'src', 'a.ts'), 'export {};\n');
  git('-C', tmp, 'add', '-A');
  git('-C', tmp, 'commit', '-qm', 'x');
  const sha = git('-C', tmp, 'rev-parse', 'HEAD').trim();
  const { fn, calls } = counting();
  assert.equal(peekRenderedPromptChars(sha), 'unknown');
  assert.equal(renderedPromptChars(tmp, sha, fn), undefined);
  const first = calls.length;
  assert.ok(first > 0);
  assert.equal(peekRenderedPromptChars(sha), undefined, 'failure is remembered');
  assert.equal(renderedPromptChars(tmp, sha, fn), undefined);
  assert.equal(calls.length, first, 'no second attempt');
});

test('prewarm renders without blocking the event loop, then sync callers answer from the cache', async (t) => {
  clearRenderedPromptCache();
  const r = renderableRepo(t, bossPromptGrows);
  const sha = git('-C', r.repo, 'rev-parse', r.branch).trim();
  const { fn, calls } = counting();
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  const warm = prewarmRenderedPrompt(r.repo, sha, fn);
  assert.equal(prewarmRenderedPrompt(r.repo, sha, fn), warm, 'a second ask joins the render under way');
  await warm;
  clearInterval(timer);
  assert.ok(ticks >= 2, `the event loop kept running during the render (ticks ${ticks})`);
  const total = peekRenderedPromptChars(sha);
  assert.equal(typeof total, 'number');
  const before = calls.length;
  assert.equal(renderedPromptChars(r.repo, sha, fn), total);
  assert.equal(calls.length, before, 'cache hit runs no git');
});
