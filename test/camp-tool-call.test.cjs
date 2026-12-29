'use strict';

// Worker prompts, nudges and refusals named the camp tools bare (`finish_card`), which no engine can call: a Claude REPL
// needs mcp__camp__finish_card. Every text a worker reads must spell a tool the way that worker's engine calls it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { CAMP_TOOL_ENGINES, CAMP_WORKER_TOOL_NAMES, campToolCall, campToolEngine } = loadTs('src/shared/campToolCall.ts');
const { startPromptText } = loadTs('src/shared/dormantWake.ts');
const { reviewReportShape } = loadTs('src/shared/reviewReport.ts');
const { heldPieceHint } = loadTs('src/shared/heldPiece.ts');
const { baseRefNotice } = loadTs('src/main/baseRefNotice.ts');
const { coreProtocolEssentials } = loadTs('src/main/contextPack.ts');
const { doneTestsReadyRefusal } = loadTs('src/main/doneTestsReady.ts');
const { doneTokensRefusal } = loadTs('src/main/doneTokens.ts');
const { symptomCheckError } = loadTs('src/main/symptomCheck.ts');
const { notCatchingBugReason, taskPatchHowTo } = loadTs('src/main/taskPatch.ts');
const { cardStartRefusal, todoNudgeText, waitingCardLine } = loadTs('src/main/todoNudge.ts');
const { vaultPassBrief } = loadTs('src/main/vaultPass.ts');
const { KEEPER_MCP_TOOLS, REVIEWER_MCP_TOOLS, VISUAL_REVIEWER_MCP_TOOLS, WORKER_MCP_TOOLS, handleWorkerToolCall } = loadTs('src/main/workerTools.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const ROOT = path.join(__dirname, '..');
/** The spelling each engine must see, written out here so a wrong helper cannot agree with itself. */
const PREFIX = { 'claude-repl': 'mcp__camp__', 'claude-tool-use': 'mcp__camp__', codex: 'mcp__camp__', local: 'mcp__camp__', agy: 'mcp_camp_' };
const PROVIDER_PREFIX = { claude: 'mcp__camp__', codex: 'mcp__camp__', grok: 'mcp__camp__', antigravity: 'mcp_camp_' };

// `inform` is also a message act, so only its call form (`inform {`) counts as the tool.
const NAMED = CAMP_WORKER_TOOL_NAMES.filter((n) => n !== 'inform');
const MENTION = new RegExp(`(\\w*?)(${NAMED.join('|')}|inform(?= \\{))(?!\\w)`, 'g');

const mentions = (text) => [...text.matchAll(MENTION)];
const misspelled = (text, prefix) => mentions(text).filter((m) => m[1] !== prefix).map((m) => text.slice(Math.max(0, m.index - 30), m.index + m[0].length));

function assertSpelled(text, prefix, what) {
  assert.equal(typeof text, 'string', `${what} rendered`);
  assert.ok(mentions(text).length > 0, `${what} names a camp tool`);
  assert.deepEqual(misspelled(text, prefix), [], `${what} spells every camp tool as ${prefix}<tool>`);
}

const boss = (to) => to === 'boss';
const done = (id) => ({ act: 'done', to: 'boss', subject: `${id} done`, body: 'sha abc' });
const pokeCard = { id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', kind: 'code', brief: 'did it' };
const nudged = [{ id: 'c1', status: 'todo', title: 'T' }];

const TEXTS = {
  taskPatchHowTo: (e) => taskPatchHowTo(e),
  waitingCardLine: (e) => waitingCardLine(e),
  todoNudgeText: (e) => todoNudgeText(nudged, '/o', { engine: e }),
  residentTodoNudgeText: (e) => todoNudgeText(nudged, '/o', { engine: e, resident: true }),
  cardStartRefusal: (e) => cardStartRefusal('next', ['held'], e),
  startPromptText: (e) => startPromptText({
    isGod: false, engine: e, memoryPath: 'm', archivePath: 'a', memoryChars: 0, myTasksPath: 't', tasksPath: 'tj', inboxDir: 'i',
    tasks: [{ id: 'c1', status: 'todo', title: 'T', project: 'PokeCamp' }], messages: []
  }),
  coreProtocolEssentials: (e) => coreProtocolEssentials(e),
  doneTokensRefusal: (e) => doneTokensRefusal('w1', done('camp-1'), [pokeCard], boss, [], e)?.reason,
  doneTestsReadyRefusal: (e) => doneTestsReadyRefusal('w1', done('camp-1'), [pokeCard], boss, [], e)?.reason,
  baseRefNotice: (e) => baseRefNotice("error: cannot lock ref 'refs/heads/master': Read-only file system", ['master'], e),
  symptomCheckError: (e) => symptomCheckError(undefined, e),
  reviewReportShape: (e) => reviewReportShape('review-1', 'camp-1', [{ title: 'work' }], e),
  heldTestsHint: (e) => heldPieceHint({ from: 'w1', piece: 'testsReady' }, 'w1', undefined, e),
  heldRulesHint: (e) => heldPieceHint({ from: 'w1', piece: 'ruleCheck' }, 'w1', undefined, e),
  heldTokensHint: (e) => heldPieceHint({ from: 'w1', piece: 'tokens' }, 'w1', undefined, e),
  vaultPassBrief: (e) => vaultPassBrief({ id: 'c1', status: 'done', merges: [{ sha: 'abcdef1234567', repo: '/r', target: 'main' }] }, e),
  notCatchingBugReason: (e) => notCatchingBugReason({ red: false, testsOnly: true, files: ['test/a.test.cjs'], output: 'ok 1' }, e)
};

test('the checker catches a bare tool name and the wrong engine\'s spelling', () => {
  for (const bad of ['call finish_card once', 'park it with patch_my_card', 'use `inform {to, subject, body}`', 'call mcp_camp_finish_card', 'tools.finish_card(...)']) {
    assert.equal(misspelled(bad, 'mcp__camp__').length, 1, bad);
  }
  assert.deepEqual(misspelled('call mcp__camp__finish_card with mcp__camp__inform {to}', 'mcp__camp__'), []);
  assert.deepEqual(misspelled('never reply to inform or done', 'mcp__camp__'), [], 'the act is not the tool');
});

test('campToolCall spells every tool for every engine, and each provider maps to its engine', () => {
  assert.deepEqual([...CAMP_TOOL_ENGINES].sort(), Object.keys(PREFIX).sort());
  for (const engine of CAMP_TOOL_ENGINES) {
    for (const name of CAMP_WORKER_TOOL_NAMES) assert.equal(campToolCall(name, engine), PREFIX[engine] + name);
  }
  assert.equal(campToolEngine('antigravity'), 'agy');
  assert.equal(campToolEngine('codex'), 'codex');
  assert.equal(campToolEngine('claude'), 'claude-repl');
  assert.equal(campToolEngine(undefined), 'claude-repl');
});

test('the name list is exactly the tools worker sessions list', () => {
  const listed = [...WORKER_MCP_TOOLS, ...REVIEWER_MCP_TOOLS, ...KEEPER_MCP_TOOLS, ...VISUAL_REVIEWER_MCP_TOOLS].map((x) => x.name);
  assert.deepEqual([...CAMP_WORKER_TOOL_NAMES].sort(), listed.sort());
});

for (const [name, render] of Object.entries(TEXTS)) {
  test(`${name} spells the camp tools for each engine`, () => {
    for (const engine of Object.keys(PREFIX)) assertSpelled(render(engine), PREFIX[engine], `${name} (${engine})`);
  });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-tool-call-'));
  t.after(() => rmTree(dir));
  return dir;
}

test('the worker role prompt spells the camp tools for the worker\'s provider', (t) => {
  const home = tempDir(t);
  const root = path.join(home, 'hive');
  fs.mkdirSync(root, { recursive: true });
  const hive = new HiveManager(() => home);
  for (const [provider, prefix] of Object.entries(PROVIDER_PREFIX)) {
    const prompt = hive.injectedPrompt({ id: 'w1', name: 'W', provider, cwd: home }, path.join(root, 'agents', 'w1'), root, false, false, undefined, '');
    assertSpelled(prompt, prefix, `role prompt (${provider})`);
  }
});

test('a tool\'s own refusal spells the tools for the provider in the registry', async (t) => {
  const calls = [
    ['finish_card', {}],
    ['finish_card', { cardId: 'c1' }],
    ['finish_card', { cardId: 'c1', brief: 'b' }],
    ['patch_my_card', {}],
    ['patch_my_card', { id: 'c1' }],
    ['patch_my_card', { id: 'c1', assignee: 'x' }],
    ['inform', { act: 'request' }],
    ['report_friction', {}],
    ['review_verdict', {}],
    ['vault_pass', {}],
    ['visual_verdict', {}]
  ];
  for (const [provider, prefix] of Object.entries(PROVIDER_PREFIX)) {
    const hiveRoot = tempDir(t);
    fs.writeFileSync(path.join(hiveRoot, 'registry.json'), JSON.stringify({ agents: { w1: { provider, role: 'Developer' } } }));
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'c1', assignee: 'w1', status: 'doing' }] }));
    const ctx = { hiveRoot, agentId: 'w1', cwd: hiveRoot };
    for (const [name, args] of calls) {
      const res = await handleWorkerToolCall(name, args, ctx);
      const text = res.content[0].text;
      const what = `${name} ${JSON.stringify(args)} (${provider})`;
      assert.equal(res.isError, true, what);
      assert.ok(text.startsWith(prefix + name + ' '), `${what}: ${text}`);
      assert.deepEqual(misspelled(text, prefix), [], what);
    }
    const closed = await handleWorkerToolCall('patch_my_card', { id: 'c1', status: 'done' }, ctx);
    assertSpelled(closed.content[0].text, prefix, `status done (${provider})`);
  }
});

test('the Stop block spells finish_card for the stopping worker\'s provider', async (t) => {
  for (const [provider, prefix] of Object.entries(PROVIDER_PREFIX)) {
    const home = tempDir(t);
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    hive.setLiveAgentSource(() => ['w1']);
    hive.agentProvider = () => provider;
    hive.writeTasks([{ id: 'A', title: 'Card A', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-21T00:00:00Z', project: 'PokeCamp' }]);
    const server = new HookServer(hive, () => null, () => ({ notifications: false }));
    const res = await server.handle({ agent_id: 'w1', session_id: 's1', hook_event_name: 'Stop' });
    assert.equal(res.decision, 'block', provider);
    assertSpelled(res.reason, prefix, `Stop block (${provider})`);
  }
});

test('a merge refusal spells finish_card for the done\'s sender', (t) => {
  const repo = tempDir(t);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'master');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  const card = { id: 'wwr-task-1', project: 'WWR', assignee: 'w1', status: 'doing', steps: [{ title: 'work', kind: 'code' }] };
  const msg = { to: 'boss', act: 'done', subject: 'wwr-task-1 done', body: 'Branch worker/feature-1' };
  for (const [provider, prefix] of Object.entries(PROVIDER_PREFIX)) {
    for (const c of [card, { ...card, branch: 'w1/gone' }]) {
      const out = handleHarnessFfMerge('w1', msg, [c], { repos: { GT: repo, HoHo: repo } }, [{ id: 'w1', provider }]);
      assert.equal(out.refused, true, JSON.stringify(out));
      assertSpelled(out.reason, prefix, `merge refusal (${provider})`);
    }
  }
});

test('the merge refusal spells finish_card from the roster the hive builds', async (t) => {
  const repo = tempDir(t);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'master');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  const card = { id: 'wwr-task-1', project: 'WWR', assignee: 'w1', status: 'doing', steps: [{ title: 'work', kind: 'code' }] };
  const msg = { to: 'boss', act: 'done', subject: 'wwr-task-1 done', body: 'Branch worker/feature-1' };
  for (const [provider, prefix] of Object.entries(PROVIDER_PREFIX)) {
    const home = tempDir(t);
    fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
    fs.writeFileSync(path.join(home, 'hive', 'registry.json'), JSON.stringify({ agents: { w1: { name: 'Worker', provider } } }));
    const hive = new HiveManager(() => home);
    const repos = { GT: repo, HoHo: repo };
    hive.setFfMergeDeps({ repos });
    const { roster } = hive.ffMergeInput('w1', msg, [card], false, undefined, false);
    const child = handleHarnessFfMerge('w1', msg, [card], { repos }, roster);
    assert.equal(child.refused, true, JSON.stringify(child));
    assertSpelled(child.reason, prefix, `merge child refusal (${provider})`);
    hive.ffEvalInPlace = () => true;
    const inPlace = await hive.ffMergeOffMain('w1', msg, [card], false, undefined, false);
    assert.equal(inPlace.refused, true, JSON.stringify(inPlace));
    assertSpelled(inPlace.reason, prefix, `in-place merge refusal (${provider})`);
  }
});

// Text that tells one agent about another agent's tool, or records who made a commit: nobody calls a tool from it.
// Exempt by exact phrase, so a new bare "call finish_card" in the same file still fails.
const NOT_A_CALL = {
  'src/main/askMedia.ts': 'only a new visual_verdict PASS on another image',
  'src/main/cardRepoWork.ts': 'the worker sends the files with finish_card claudeChange',
  'src/main/harnessFfMerge.ts': '(finish_card takes neither)',
  'src/main/hiveVerdictOnly.ts': 'no visual_verdict record for it',
  'src/main/mergeReview.ts': 'sets a verdict with its review_verdict camp tool',
  'src/main/taskPatch.ts': 'Snivy records them via the visual_verdict tool',
  'src/main/taskPatchAppends.ts': 'Result before finish_card:',
  'src/main/taskPatchGates.ts': 'records them with its review_verdict tool',
  'src/main/visualVerdict.ts': "get Snivy's visual_verdict PASS on it",
  'src/main/workerTools.ts': '(committed by finish_card)'
};

/** Every string and template piece of a source file; comments and regex literals are left out. */
function literalTexts(file, src) {
  const out = [];
  const visit = (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) { out.push(n.head.text); for (const s of n.templateSpans) out.push(s.literal.text); }
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true));
  return out;
}

test('the shared protocol and bundled skills name the callable spellings', () => {
  const { PROTOCOL_MD } = loadTs('src/main/hiveDocs.ts');
  assert.match(PROTOCOL_MD, /call `mcp__camp__finish_card` \(Antigravity: `mcp_camp_finish_card`\) once/);
  const skills = path.join(ROOT, 'resources/skills');
  for (const f of fs.readdirSync(skills, { recursive: true })) {
    if (!String(f).endsWith('.md')) continue;
    const bare = mentions(fs.readFileSync(path.join(skills, String(f)), 'utf8')).filter((m) => !Object.values(PREFIX).includes(m[1]));
    assert.deepEqual(bare.map((m) => m[0]), [], String(f));
  }
});

test('no other source text names a worker tool without campToolCall', () => {
  const hits = [];
  for (const dir of ['src/main', 'src/shared']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true })) {
      if (!/\.tsx?$/.test(f)) continue;
      const file = `${dir}/${String(f).split(path.sep).join('/')}`;
      const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
      if (!NAMED.some((n) => src.includes(n))) continue;
      for (const literal of literalTexts(file, src)) {
        const text = literal.replace(NOT_A_CALL[file] ?? '', '');
        // A literal that is only the name is an identifier: a campToolCall argument, a tool definition or a switch case.
        if (CAMP_WORKER_TOOL_NAMES.includes(text)) continue;
        for (const m of mentions(text)) {
          if (m[2] !== 'inform') hits.push(`${file}: ${text.slice(Math.max(0, m.index - 40), m.index + 40)}`);
        }
      }
    }
  }
  assert.deepEqual(hits, [], 'spell it with campToolCall(name, engine)');
});
