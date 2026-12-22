'use strict';

// Lime's UserPromptSubmit hook inject-commit-rules.sh matches \b(commit|ship it|merge|pull request|pr)\b and then
// injects ~5 KB of commit rules into the session. A Claude PTY agent's kickoff is its first prompt, so Camp's own
// kickoff text must not contain those words: the fixed template lines cost every worker start ~1.2k tokens otherwise.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

loadTs('src/main/messageTemplates.ts'); // registers the hiveRoot template loader
const { startPromptText } = loadTs('src/shared/dormantWake.ts');
const { START_PACKET_PART_CAP, START_PACKET_BRIEF_CAP } = loadTs('src/shared/startPacket.ts');
const HOOK_WORDS = ['commit', 'ship it', 'merge', 'pull request', 'pr'];
const HOOK = new RegExp(`\\b(${HOOK_WORDS.join('|')})\\b`, 'i');

// The hook lives outside the repo (~/.claude), so the word list above is a copy. Compare it to the script's own grep -E
// pattern when the script is present; skip on machines without it.
const hookScript = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'hooks', 'inject-commit-rules.sh');
test('HOOK_WORDS matches the grep pattern in inject-commit-rules.sh', { skip: !fs.existsSync(hookScript) && 'hook script not on this machine' }, () => {
  const m = fs.readFileSync(hookScript, 'utf8').match(/grep\s+-iqE\s+'([^']+)'/);
  assert.ok(m, 'no grep -iqE pattern found in the hook script');
  const group = m[1].match(/^\\b\((.*)\)\\b$/);
  assert.ok(group, `unexpected pattern shape: ${m[1]}`);
  const words = group[1].split('|').map((w) => w.replace(/\\b/g, '')).sort();
  assert.deepEqual(words, [...HOOK_WORDS].sort());
});

const base = {
  memoryPath: '/m/memory.md', archivePath: '/m/archive.md', memoryChars: 100, myTasksPath: '/m/my-tasks.md', tasksPath: '/t.json',
  inboxDir: '/m/inbox', isGod: false, messages: [{ id: 'm1', from: 'god', subject: 'hello' }], owned: []
};
const card = (project) => ({ id: 'task-1', status: 'todo', title: 'Fix the widget', project, description: 'Fix it.' });
const packet = { cardText: 'c', cardPath: '/c', history: '', informs: [], inboxDir: '/m/inbox', git: { branch: 'b', base: 'lime/local', ahead: 1, behind: 0, dirty: [], commits: ['abc1234 a change'] } };

test('the added branches are the ones under test', () => {
  const rendered = (extra) => startPromptText({ ...base, ...extra });
  assert.match(rendered({ tasks: [card('PokeCamp')], handoff: 'It stopped mid-edit.' }), /<handoff>/);
  assert.match(rendered({ tasks: [card('PokeCamp')], bossReason: 'check the build' }), /The Boss woke you: check the build/);
  const withPacket = rendered({ tasks: [card('PokeCamp')], packet: { ...packet, cardText: '# task-1 [todo] Fix the widget' }, handoff: 'H' });
  assert.match(withPacket, /START PACKET below/);
  assert.doesNotMatch(withPacket, /<handoff>|description:/);
  assert.match(rendered({ tasks: [], messages: [], owned: [{ id: 'task-2', waitingOn: ['squirtle'] }] }), /all wait on someone else/);
  assert.match(rendered({ tasks: [], messages: [] }), /Nothing is assigned to you yet/);
});

for (const [name, extra] of [
  ['a PokeCamp worker', { tasks: [card('PokeCamp')] }],
  ['a PokeCamp worker with a start packet', { tasks: [card('PokeCamp')], packet }],
  ['a PokeCamp worker resuming a handoff', { tasks: [card('PokeCamp')], handoff: 'It stopped mid-edit.' }],
  ['a PokeCamp worker woken by the Boss', { tasks: [card('PokeCamp')], bossReason: 'check the build' }],
  ['a PokeCamp worker with a packet carrying card text, brief and handoff', {
    tasks: [card('PokeCamp')], bossReason: 'go',
    packet: { ...packet, cardText: '# task-1 [todo] Fix the widget', brief: 'Brief text.', briefPath: '/m/brief.md', handoff: 'Left off here.' } }],
  ['a worker whose open cards all wait', { tasks: [], messages: [], owned: [{ id: 'task-2', waitingOn: ['squirtle'] }] }],
  ['a worker with nothing assigned', { tasks: [], messages: [] }],
  ['a worker on another project', { tasks: [card('WWR')] }],
  ['the Boss', { isGod: true, tasks: [card('PokeCamp')] }]
]) {
  test(`${name}: Camp's kickoff text carries no word that fires the commit-rules hook`, () => {
    const text = startPromptText({ ...base, ...extra });
    const hit = text.match(HOOK);
    assert.equal(hit, null, hit ? `"${hit[0]}" in: ${text.slice(Math.max(0, hit.index - 60), hit.index + 40)}` : '');
  });
}

// Real dynamic values: titles, commit subjects and a Boss wake reason of the length and shape Camp really sends.
const realCard = { id: 'task-20261210075122-losqo2', status: 'todo', title: 'Scan hook words in kickoff text with real dynamic values (card titles, subjects, bossReason) and the hiveRoot template override', project: 'PokeCamp', description: 'Leftover from review.' };
const realPacket = { ...packet, cardText: '# task-20261210075122-losqo2 [todo] Scan hook words', commits: [], git: { ...packet.git, commits: ['c62915a10 test(session-card): await the async log flush in the 2273 switch test', '51abed3bc finish_card refuses when worktree is on another card branch'] } };
const realReason = 'The Boss woke you after the review of task-20261210073852-loai84 found leftover work on the hook word test';

test('real card titles, commit subjects and bossReason add no hook word of their own', () => {
  const text = startPromptText({ ...base, tasks: [realCard], packet: realPacket, bossReason: realReason, handoff: 'Left off at step 2.' });
  assert.match(text, /The Boss woke you: The Boss woke you after the review/);
  assert.equal(text.match(HOOK), null);
  const noPacket = startPromptText({ ...base, tasks: [realCard], bossReason: realReason });
  assert.match(noPacket, /Scan hook words in kickoff text/);
  assert.equal(noPacket.match(HOOK), null);
});

test('a hook word inside a dynamic value does reach the kickoff text (the scan sees dynamic text)', () => {
  const text = startPromptText({ ...base, tasks: [{ ...realCard, title: 'Merge the widget' }] });
  assert.match(text.match(HOOK)?.[0] ?? '', /merge/i);
});

function withTemplate(body, fn) {
  const hiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kickoff-hook-'));
  try {
    if (body !== null) {
      fs.mkdirSync(path.join(hiveRoot, 'prompts', 'messages'), { recursive: true });
      fs.writeFileSync(path.join(hiveRoot, 'prompts', 'messages', 'startPrompt.md'), body, 'utf8');
    }
    fn(hiveRoot);
  } finally { fs.rmSync(hiveRoot, { recursive: true, force: true }); }
}

test('a hiveRoot template wrapping {{bundled}} keeps the dynamic text and stays free of hook words', () => {
  withTemplate('Role {{role}}. Memory {{memoryPath}}.\n{{bundled}}', (hiveRoot) => {
    const text = startPromptText({ ...base, hiveRoot, tasks: [realCard], packet: realPacket, bossReason: realReason, handoff: 'H' });
    assert.match(text, /^Role worker\. Memory \/m\/memory\.md\./);
    assert.match(text, /The Boss woke you:/);
    assert.equal(text.match(HOOK), null);
  });
});

test('a hiveRoot template without {{bundled}} drops card titles and bossReason; a missing or unknown-placeholder template falls back to bundled', () => {
  withTemplate('Read {{memoryPath}} then {{inboxDir}}.', (hiveRoot) => {
    const text = startPromptText({ ...base, hiveRoot, tasks: [realCard], bossReason: realReason });
    assert.equal(text, 'Read /m/memory.md then /m/inbox.');
    assert.equal(text.match(HOOK), null);
  });
  const work = { ...base, tasks: [realCard], bossReason: realReason };
  const bundled = startPromptText(work);
  withTemplate(null, (hiveRoot) => assert.equal(startPromptText({ ...work, hiveRoot }), bundled));
  withTemplate('Hi {{nope}}', (hiveRoot) => assert.equal(startPromptText({ ...work, hiveRoot }), bundled));
});


// START PACKET bodies: brief, handoff, notes, send-back history and inform bodies are user-authored, so the scan
// uses realistic hook-word-free text (long enough to hit the cut marker) and proves Camp's own wrapper adds none.
const longBody = (s, cap = START_PACKET_PART_CAP) => (s + ' ').repeat(Math.ceil((cap + 400) / (s.length + 1)));
const fullPacket = {
  ...realPacket,
  brief: longBody('EXPLORATION: extend the scan test over the packet parts and the cut marker path.', START_PACKET_BRIEF_CAP),
  briefPath: '/m/agent/start-packet.md',
  handoff: longBody('Left off at step 2 after the review found the gap.'),
  handoffPath: '/m/agent/handoff.md',
  history: longBody('[12-10 23:20 CST] boss: review found leftover work.'),
  historyPath: '/m/agent/history.md',
  sendBackHistory: '- 12-10 20:52 CST: the scan missed the packet bodies',
  sendBackHistoryPath: '/m/agent/sendback.md',
  informs: Array.from({ length: 7 }, (_, i) => ({ id: `inform-${i}`, from: 'boss', subject: 'Review result', body: longBody('The review found nothing else to fix.') }))
};

test('START PACKET wrapper (brief, handoff, notes, send-back history, informs, cut marker, "and N more") adds no hook word', () => {
  const text = startPromptText({ ...base, tasks: [realCard], packet: fullPacket, bossReason: realReason, handoff: 'H' });
  for (const part of ['Brief:', 'Handoff from the last session:', 'Card notes (newest last):', 'Send-back history (newest last):', 'Unread informs about this card']) assert.ok(text.includes(part), part);
  assert.match(text, /\[cut: \d+ more chars; all of it is in \/m\/agent\/start-packet\.md\]/);
  assert.match(text, /and 2 more in the inbox directory/);
  assert.equal(text.match(HOOK), null);
});

test('a hook word inside a packet body (brief, handoff, notes, inform) reaches the kickoff text', () => {
  for (const key of ['brief', 'handoff', 'history']) {
    const text = startPromptText({ ...base, tasks: [realCard], packet: { ...fullPacket, [key]: 'Please merge it.' } });
    assert.match(text.match(HOOK)?.[0] ?? '', /merge/i, key);
  }
  const text = startPromptText({ ...base, tasks: [realCard], packet: { ...fullPacket, informs: [{ id: 'i', subject: 's', body: 'open a PR' }] } });
  assert.match(text.match(HOOK)?.[0] ?? '', /pr/i);
});
