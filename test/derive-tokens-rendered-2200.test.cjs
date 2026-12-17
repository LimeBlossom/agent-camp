'use strict';

// Card 2200: the harness prices prompt growth by rendering the prompts the models receive (worker start prompt for a
// sample card, Boss prompt, camp MCP tool descriptions) at the merge base and at the branch tip, not by scanning source
// lines. Wake detection reads the parsed diff, every parsed git diff pins its prefixes, and the merge re-derives the
// tokens against the exact head it merges.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { renderableRepo, commitEdits, git, HIVE, bossPromptGrows, deadTemplate, startPromptGrows, memoryLineGrows, handoffGrows, idleLineGrows, toolDescriptionGrows, toolDescriptionShrinks, toolEnumGrows, toolCodeOnly, messageTemplateGrows, setupPromptGrows, workerLaunchGrows, toolDetailGrows, wakeCallAdded } = require('../test-support/renderable-repo.cjs');

const { deriveDiffTokens, diffTouchesWakeCalls, promptTextDelta, handleHarnessFfMerge, renderBrokenByBranch, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');
const { tokensError } = loadTs('src/shared/closeFields.ts');

const derive = (r) => deriveDiffTokens(r.repo, 'lime/local', r.branch);

// Step 1: render, then diff lengths.

test('a multi-line template literal added to the hive.ts role prompt derives net higher', (t) => {
  const d = derive(renderableRepo(t, bossPromptGrows));
  assert.equal(tokensError(d), undefined);
  assert.equal(d.net, 'higher');
});

test('the same multi-line literal in hive.ts that no prompt renders derives net same', (t) => {
  const d = derive(renderableRepo(t, deadTemplate));
  assert.equal(tokensError(d), undefined);
  assert.equal(d.net, 'same', 'priced by what the model receives, not by literals in source');
});

test('short concatenated strings added to the worker start prompt measure a positive rendered delta', (t) => {
  // dormantWake.ts is wake code by path, so deriveDiffTokens leaves this card to the worker; the merge gate still measures it.
  const r = renderableRepo(t, startPromptGrows);
  assert.ok(promptTextDelta(r.repo, 'lime/local', r.branch) > 0);
});

test('growth in a branch only a flag, a handoff or an empty pick reaches still measures a positive rendered delta', (t) => {
  for (const [name, edit] of Object.entries({ memoryLineGrows, handoffGrows, idleLineGrows })) {
    const r = renderableRepo(t, edit);
    assert.ok(promptTextDelta(r.repo, 'lime/local', r.branch) > 0, name);
  }
});

test('camp MCP tool descriptions: growth and enum values derive higher, a shrink lower, a code-only change same', (t) => {
  assert.equal(derive(renderableRepo(t, toolDescriptionGrows)).net, 'higher', 'description grows');
  assert.equal(derive(renderableRepo(t, toolEnumGrows)).net, 'higher', 'enum value added');
  assert.equal(derive(renderableRepo(t, toolDescriptionShrinks)).net, 'lower', 'description shrinks');
  assert.equal(derive(renderableRepo(t, toolCodeOnly)).net, 'same', 'code outside the schema');
});

test('growth in a bundled message template, the setup prompt or a worker launch derives net higher', (t) => {
  for (const [name, edit] of Object.entries({ messageTemplateGrows, setupPromptGrows, workerLaunchGrows })) {
    const d = derive(renderableRepo(t, edit));
    assert.equal(d?.net, 'higher', name);
  }
});

test('a thought-bubble phrase in toolDetail reaches only the UI and derives net same', (t) => {
  assert.equal(derive(renderableRepo(t, toolDetailGrows))?.net, 'same');
});

test('promptTextDelta is the rendered length difference: positive, negative or zero', (t) => {
  const up = renderableRepo(t, bossPromptGrows);
  assert.ok(promptTextDelta(up.repo, 'lime/local', up.branch) > 0);
  const down = renderableRepo(t, toolDescriptionShrinks);
  assert.ok(promptTextDelta(down.repo, 'lime/local', down.branch) < 0);
  const none = renderableRepo(t, deadTemplate);
  assert.equal(promptTextDelta(none.repo, 'lime/local', none.branch), 0);
});

test('when the renderers cannot run on the repo, nothing is derived and the worker owes tokens', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-render-none-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', 'lime/local', repo);
  fs.mkdirSync(path.join(repo, 'src', 'main'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'main', 'messageTemplates.ts'), "export const A = 'hello';\n");
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-qm', 'base');
  git('-C', repo, 'checkout', '-q', '-b', 'worker/camp-1');
  fs.writeFileSync(path.join(repo, 'src', 'main', 'hive.ts'), "export const x = 'a prompt nobody can render here';\n");
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-qm', 'tip');
  assert.equal(deriveDiffTokens(repo, 'lime/local', 'worker/camp-1'), undefined);
  assert.equal(promptTextDelta(repo, 'lime/local', 'worker/camp-1'), undefined);
});

// Step 2: wake detection on the parsed diff.

const fileDiff = (rel, lines, prefix = ['a/', 'b/']) => [
  'diff --git ' + prefix[0] + rel + ' ' + prefix[1] + rel,
  'index 1111111..2222222 100644',
  '--- ' + prefix[0] + rel,
  '+++ ' + prefix[1] + rel,
  '@@ -10,1 +10,1 @@',
  ...lines
].join('\n') + '\n';

test('diffTouchesWakeCalls reads content lines whose text starts with + or -', () => {
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+++n && this.startFresh(a);'])), true, 'added line ++n');
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['---n || nudgeWorker(x);'])), true, 'removed line --n');
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+  this.sendTodoNudge(a);'])), true);
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['-  await spawnAgentCore(o, null);'])), true);
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, [' this.startFresh(a);', '+const y = 2;'])), false, 'context line');
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+  // startFresh(a)'])), false, 'comment');
  for (const code of ["fetch('h://x'); this.startFresh(a);", 'fetch("h://x"); this.startFresh(a);', 'fetch(`h://x`); this.startFresh(a);', "g('/* x'); this.startFresh(a);", "g('it\\'s //'); startFresh(a);"]) {
    assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+' + code])), true, code);
  }
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ["+fetch('h://x'); // startFresh(a)"])), false, 'comment after a string');
  for (const code of ['const r = /[//]/.test(s); this.startFresh(a);', 'const r = /[/*]/.test(s); this.startFresh(a);']) {
    assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+' + code])), true, code);
  }
  for (const code of ['*x && startFresh(a)', '/* c */ this.startFresh(a);', '/* c */ startFresh(a);', '* startFresh(a)']) {
    assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+' + code])), true, code);
  }
  for (const code of ['foo(); // startFresh(a)', 'foo(); /* startFresh(a) */', '/* startFresh(a)']) {
    assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+' + code])), false, code);
  }
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+++n && this.startFresh(a);'], ['i/', 'w/'])), true, 'mnemonic prefixes');
  assert.equal(diffTouchesWakeCalls(fileDiff(HIVE, ['+++n && this.startFresh(a);'], ['', ''])), true, 'no prefixes');
  const two = fileDiff('src/main/a.ts', ['+const a = 1;']) + fileDiff('src/main/b.ts', ['+const b = 2;']);
  assert.equal(diffTouchesWakeCalls(two), false, 'the second file header is a header, not content');
});

test('a wake call on an added line that starts with ++ derives nothing', (t) => {
  const bump = { [HIVE]: (s) => s + '\nexport function bump2200(h: Record<string, (n: number) => void>, n: number): number {\n++n && h.startFresh(n);\nreturn n;\n}\n' };
  assert.equal(derive(renderableRepo(t, bump)), undefined);
});

test('a wake, mail, nudge or inbox keyword anywhere in a src path, .ts or .tsx, derives nothing', (t) => {
  for (const rel of ['src/main/wake/foo.ts', 'src/main/wake/x.tsx', 'src/renderer/inboxPanel.tsx', 'src/main/mail/route.ts']) {
    assert.equal(derive(renderableRepo(t, { [rel]: 'export const x2200 = 1;\n' })), undefined, rel);
  }
});

// Step 3: pinned diff prefixes.

test('diff.mnemonicPrefix or diff.noprefix in the repo config does not change what is derived', (t) => {
  for (const [name, edits] of [['prompt growth', bossPromptGrows], ['wake path', { 'src/main/wake/x.tsx': 'export const x = 1;\n' }], ['code only', toolCodeOnly]]) {
    const r = renderableRepo(t, edits);
    const plain = derive(r);
    git('-C', r.repo, 'config', 'diff.mnemonicPrefix', 'true');
    assert.deepEqual(derive(r), plain, name + ' with diff.mnemonicPrefix');
    git('-C', r.repo, 'config', 'diff.noprefix', 'true');
    assert.deepEqual(derive(r), plain, name + ' with diff.noprefix');
  }
  assert.equal(derive(renderableRepo(t, bossPromptGrows)).net, 'higher');
});

const PREFIX_FREE = /^--(name-only|name-status|quiet|exit-code|stat|numstat|shortstat)$/;
const pinsPrefixes = (args) => args.includes('--no-prefix') || (args.some((a) => a.startsWith('--src-prefix')) && args.some((a) => a.startsWith('--dst-prefix')));

test('every git diff deriveDiffTokens parses pins its prefixes', (t) => {
  const r = renderableRepo(t, bossPromptGrows);
  const calls = [];
  const spy = (cwd, args) => {
    calls.push(args);
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  };
  deriveDiffTokens(r.repo, 'lime/local', r.branch, spy);
  const diffs = calls.filter((a) => a[0] === 'diff' && !a.some((x) => PREFIX_FREE.test(x)));
  for (const a of diffs) assert.ok(pinsPrefixes(a), 'unpinned: git ' + a.join(' '));
});

test('every git diff in src/main whose output carries file headers pins its prefixes', () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(d, e.name)] : []));
  const bad = [];
  for (const file of walk(dir)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\[\s*'diff'\s*,([^\]]*)\]/g)) {
      if (/new Set\(\s*$/.test(src.slice(0, m.index))) continue; // a list of git subcommands, not a call
      const args = m[1];
      if (/'--(name-only|name-status|quiet|exit-code|stat|numstat|shortstat)'/.test(args)) continue;
      if (/'--no-prefix'/.test(args) || (/--src-prefix/.test(args) && /--dst-prefix/.test(args))) continue;
      bad.push(path.relative(dir, file) + ': ' + m[0].replace(/\s+/g, ' ').slice(0, 120));
    }
  }
  assert.deepEqual(bad, []);
});

// Step 4: re-derive at merge against the head being merged.

const doneMsg = { act: 'done', to: 'boss', subject: 'camp-1 done', body: 'camp-1 done. Branch worker/camp-1' };
const mergeCard = (tokens) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', brief: 'b', branch: 'worker/camp-1', tokens });
const merge = (r, card) => handleHarnessFfMerge('w1', doneMsg, [card], r.deps, undefined, false, undefined, true);

test('an amend after the done that adds prompt text is re-priced at merge and held for Lime', (t) => {
  const r = renderableRepo(t, { 'test/red-2200.test.cjs': "require('node:assert').ok(false);\n" });
  const atDone = derive(r);
  assert.equal(atDone.net, 'same', 'priced at done');
  const card = mergeCard(atDone);
  assert.notEqual(merge(r, card)?.reason, APPROVAL_PENDING, 'the head the done priced is not held');
  commitEdits(r.wt, bossPromptGrows, { amend: true });
  const out = merge(r, card);
  assert.equal(out.reason, APPROVAL_PENDING, 'the amended head is held');
  assert.equal(out.tokens?.net, 'higher', 'the merge hands back the tokens it re-derived for the card');
});

test('an amend after the done that adds wake code holds at merge when the card net was harness-derived', (t) => {
  const r = renderableRepo(t, { 'test/red-2200.test.cjs': "require('node:assert').ok(false);\n" });
  const card = mergeCard(derive(r));
  assert.notEqual(merge(r, card)?.reason, APPROVAL_PENDING, 'the head the done priced is not held');
  commitEdits(r.wt, wakeCallAdded, { amend: true });
  assert.equal(derive(r), undefined, 'wake code is not derivable');
  assert.equal(merge(r, card)?.reason, APPROVAL_PENDING, 'a stale harness-derived net does not ride through');
});

test('wake code under worker-typed tokens is not held by the re-derive', (t) => {
  const r = renderableRepo(t, wakeCallAdded);
  const card = mergeCard({ net: 'same', adds: 'one startFresh call', removes: 'nothing', payer: 'worker', reason: 'replaces an existing wake' });
  assert.notEqual(merge(r, card)?.reason, APPROVAL_PENDING);
});

// Card lorz8z: a head that breaks the render through a non-TS input (src .cjs/.json, resources, tsconfig) is held at merge
// even with worker-typed tokens. The hold needs a base that renders: a base that cannot render either (a fixture repo that is
// not Camp's tree) is never held, and neither is a head whose diff touches no render input.
const workerTyped = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no prompt text changes' };
const BROKEN_CJS = { 'src/main/reviewVerdictRules.cjs': "throw new Error('lorz8z broken render');\n" };

test('a head that breaks the render through a src .cjs is held at merge despite worker-typed tokens', (t) => {
  const r = renderableRepo(t, BROKEN_CJS);
  assert.equal(promptTextDelta(r.repo, 'lime/local', r.branch), undefined);
  assert.equal(renderBrokenByBranch(r.repo, 'lime/local', r.branch, undefined), true);
  assert.equal(renderBrokenByBranch(r.repo, 'lime/local', r.branch, 0), false, 'a measured head is never broken');
  assert.equal(merge(r, mergeCard(workerTyped))?.reason, APPROVAL_PENDING);
});

for (const changed of ['src/main/data.json', 'resources/r.json', 'tsconfig.node.json']) {
  test('an unmeasured head changing ' + changed + ' over a renderable base counts as broken by the branch', (t) => {
    const r = renderableRepo(t, { [changed]: '{}\n' });
    assert.equal(renderBrokenByBranch(r.repo, 'lime/local', r.branch, undefined), true);
  });
}

test('a head that moves a src file out of src (the render breaks) counts as broken by the branch', (t) => {
  const r = renderableRepo(t, {});
  fs.mkdirSync(path.join(r.wt, 'lib'), { recursive: true });
  git('-C', r.wt, 'mv', 'src/main/promptRender.ts', 'lib/promptRender.ts');
  git('-C', r.wt, 'commit', '-qm', 'move promptRender out of src');
  assert.equal(promptTextDelta(r.repo, 'lime/local', r.branch), undefined);
  assert.equal(renderBrokenByBranch(r.repo, 'lime/local', r.branch, undefined), true);
});

test('an unmeasured head that changes no render input is not held for the render', (t) => {
  const r = renderableRepo(t, { 'docs/lorz8z-notes.json': '{}\n' });
  assert.equal(renderBrokenByBranch(r.repo, 'lime/local', r.branch, undefined), false);
});

test('a render input change over a base that cannot render is not held for the render', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lorz8z-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', 'lime/local', repo);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'base\n');
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-qm', 'base');
  git('-C', repo, 'checkout', '-q', '-b', 'worker/camp-1');
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'tip\n');
  git('-C', repo, 'commit', '-qam', 'tip');
  assert.equal(renderBrokenByBranch(repo, 'lime/local', 'worker/camp-1', undefined), false);
  const out = handleHarnessFfMerge('w1', doneMsg, [mergeCard(workerTyped)], { repos: { GT: repo, HoHo: repo, Camp: repo } }, undefined, false, undefined, true);
  assert.notEqual(out?.reason, APPROVAL_PENDING);
});

// Card lo2vzc: the render child runs the commit under review, so it gets an allow-listed environment, not process.env.

test('the render child environment drops secrets and keeps only the allow-listed variables', () => {
  const { renderChildEnv } = loadTs('src/main/promptRender.ts');
  const env = renderChildEnv({ PATH: '/bin', TMPDIR: '/t', ANTHROPIC_API_KEY: 'sk-x', GITHUB_TOKEN: 'g', HOME: '/home/lime', AGENT_ID: 'a' }, '/scratch');
  assert.deepEqual(env, { PATH: '/bin', TMPDIR: '/t', HOME: '/scratch', ELECTRON_RUN_AS_NODE: '1' });
});
