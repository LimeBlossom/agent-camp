'use strict';

// FETCH_HEAD is one file shared by every fetch in a repo. A merge that fetched, then read it in a second git process,
// declined when another fetch emptied it in between (the close test in camp-close-merge-source went red under load).
// Every merge reader now pins its fetched tip in a ref of its own; these empty FETCH_HEAD after each fetch.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { BRANCH, TARGET, Q, git, makeRepos, test } = require('../test-support/approved-merge-fixture.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { mergePreflight } = loadTs('src/main/mergePreflight.ts');
const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');

const posixOnly = { skip: process.platform === 'win32' && 'the git wrapper is a shell script' };
const headOf = (repo, ref = 'HEAD') => git('-C', repo, 'rev-parse', ref);
const incomingRefs = (repo) => git('-C', repo, 'for-each-ref', 'refs/camp-merge');

/** Puts a git on PATH that runs the real one, then empties FETCH_HEAD after any fetch, as a concurrent fetch would. */
function emptyFetchHeadAfterEveryFetch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fetch-shim-'));
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh
'${real}' "$@"
status=$?
case " $* " in
  *" fetch "*) gitdir=$('${real}' -C "$2" rev-parse --absolute-git-dir) && : > "$gitdir/FETCH_HEAD" ;;
esac
exit $status
`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; rmTree(dir); });
}

test('ff-merge merges when a concurrent fetch empties FETCH_HEAD right after its own fetch', (t) => {
  const { repo, wt } = makeRepos(t);
  const tip = headOf(wt);
  const gitCmd = (cwd, args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    if (args[0] === 'fetch') fs.writeFileSync(path.join(cwd, '.git', 'FETCH_HEAD'), '');
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const green = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
  const out = evaluateAndExecuteFfMerge({ repo, kind: 'HoHo', branch: BRANCH, target: TARGET, text: green, worktree: wt, gitCmd });
  assert.equal(headOf(repo, TARGET), tip, JSON.stringify(out));
  assert.equal(incomingRefs(repo), '', 'the per-call ref is deleted');
});

test('preflight passes and pins the tip when a concurrent fetch empties FETCH_HEAD', posixOnly, (t) => {
  const { repo, wt } = makeRepos(t);
  emptyFetchHeadAfterEveryFetch(t);
  const r = mergePreflight({ repo, worktree: wt, branch: BRANCH, target: TARGET, skipTests: true });
  assert.equal(r.checks.find((c) => c.name === 'fast-forward')?.status, 'pass', JSON.stringify(r));
  assert.equal(r.tip, headOf(wt));
  assert.equal(incomingRefs(repo), '');
});

test('preflight falls back to the local branch when the worktree cannot be fetched', posixOnly, (t) => {
  const { tmp, repo, wt } = makeRepos(t);
  emptyFetchHeadAfterEveryFetch(t);
  const r = mergePreflight({ repo, worktree: path.join(tmp, 'gone'), branch: BRANCH, target: TARGET, skipTests: true });
  assert.match(r.checks.find((c) => c.name === 'fast-forward')?.detail ?? '', /fast-forwards by 1 commit/, JSON.stringify(r));
  assert.equal(r.tip, headOf(wt));
});

test('approved merge lands the preflight tip when FETCH_HEAD is emptied after preflight', posixOnly, (t) => {
  const { repo, wt } = makeRepos(t);
  const head = headOf(wt);
  emptyFetchHeadAfterEveryFetch(t);
  const r = attemptApprovedMerge({ type: 'merge', repo, worktree: wt, branch: BRANCH, target: TARGET, head, q: Q });
  assert.equal(r.kind, 'merged', JSON.stringify(r));
  assert.equal(headOf(repo, TARGET), head);
});

/** String and template literals under src/main that name FETCH_HEAD, other than a path part given to join(). */
function quotedFetchHead(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const hits = [];
  const walk = (node) => {
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
    const pathPart = ts.isCallExpression(node.parent ?? node) && node.parent.expression.getText() === 'join';
    if (literal && node.text.includes('FETCH_HEAD') && !pathPart) hits.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    ts.forEachChild(node, walk);
  };
  walk(source);
  return hits;
}

test('no source under src/main reads FETCH_HEAD', () => {
  const root = path.join(__dirname, '..', 'src', 'main');
  const files = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.ts')).map((f) => path.join(root, f));
  assert.ok(files.length, 'src/main was scanned');
  assert.deepEqual(files.flatMap(quotedFetchHead), [], 'fetch through gitFetchTip instead');
});
