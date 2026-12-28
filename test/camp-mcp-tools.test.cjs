'use strict';

require('../test-support/fixture-identity.cjs');

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const {
  validateAskLimeQuestion,
  copyAndEmbedImages,
  askLime,
  askHuman,
  createCard,
  patchCard,
  dispatchTask,
  sendMsg,
  floorSummary,
  mergeBranch,
  VALID_PROJECTS,
  CAMP_MCP_TOOLS,
  handleCampMcpCall
} = loadTs('src/main/campTools.ts');

test('validateAskLimeQuestion refuses an ask that points at media elsewhere', () => {
  const pointers = [
    'Stills and video are in the previous question on this card.',
    'See the earlier question for the clip.',
    'The screenshots are above.',
    'Look at the last ask for the video.'
  ];
  for (const p of pointers) {
    const res = validateAskLimeQuestion(`**Which look?**\n\n${p}\n\n- A\n- B`);
    assert.equal(res.valid, false, p);
    assert.match(res.error, /embed/i);
  }
  const own = validateAskLimeQuestion('**Which look?**\n\nSame as the previous question.\n\n![a](/x/a.png)');
  assert.equal(own.valid, true);
  const withMedia = validateAskLimeQuestion('**Which look?**\n\nSee the previous question.', true);
  assert.equal(withMedia.valid, true);
  const plain = validateAskLimeQuestion('**Pick one?**\n\nThe above plan is fine.');
  assert.equal(plain.valid, true);
});

test('validateAskLimeQuestion enforces bold first sentence and under ~700 char length', () => {
  // Valid ask
  const validAsk = '**Which button color should we use for the primary CTA?**\n\n- Option A: Coral (`#FF6B6B`)\n- Option B: Amber (`#F59E0B`)';
  const res1 = validateAskLimeQuestion(validAsk);
  assert.equal(res1.valid, true);

  // Missing bold opener
  const noBold = 'Which button color should we use for the primary CTA?\n\n- Option A: Coral';
  const res2 = validateAskLimeQuestion(noBold);
  assert.equal(res2.valid, false);
  assert.match(res2.error, /bold/i, 'Error must indicate first sentence must be bold');

  // Too long (> 700 chars)
  const longAsk = '**Which approach do you prefer?**\n\n' + 'A'.repeat(750);
  const res3 = validateAskLimeQuestion(longAsk);
  assert.equal(res3.valid, false);
  assert.match(res3.error, /700|too long|short/i, 'Error must indicate ask is too long');

  // Empty question
  const emptyRes = validateAskLimeQuestion('   ');
  assert.equal(emptyRes.valid, false);
});

test('validateAskLimeQuestion refuses a gap line and names it, so the worker fixes it', () => {
  const gaps = [
    'Not checked: the merged build on Android.',
    '- Not verified: the fix on the phone layout',
    '**Untested:** the migration path for old saves.',
    '1. Untested: the empty-state copy',
    '* **Not checked**: whether the tooltip clips at 4K'
  ];
  for (const line of gaps) {
    const q = `**Merge the branch?**\n\nTests pass.\n\n${line}\n\n- Merge\n- Hold`;
    const res = validateAskLimeQuestion(q);
    assert.equal(res.valid, false, line);
    assert.match(res.error, /unchecked gap/i, line);
    assert.ok(res.error.includes(line.trim()), `error must name the line: ${line}`);
    assert.match(res.error, /worker/i, line);
  }
  const mid = validateAskLimeQuestion('**Merge the branch?**\n\nThe build was not checked on Android.\n\n- Merge\n- Hold');
  assert.equal(mid.valid, true, 'a gap word mid-sentence is prose, not a gap line');
});

test('validateAskLimeQuestion allows a gap only Lime can check, when it carries a reason', () => {
  const escaped = validateAskLimeQuestion('**Keep the new hue?**\n\nOnly Lime can check: whether the teal reads as calm on his monitor.\n\n- Keep\n- Revert');
  assert.equal(escaped.valid, true);
  const bulleted = validateAskLimeQuestion('**Keep the new hue?**\n\n- **Only Lime can check:** the teal on his own display.\n\n- Keep\n- Revert');
  assert.equal(bulleted.valid, true);
  const noReason = validateAskLimeQuestion('**Keep the new hue?**\n\nOnly Lime can check:\n\n- Keep\n- Revert');
  assert.equal(noReason.valid, false, 'the escape needs a reason after the colon');
  assert.match(noReason.error, /reason/i);
});

const ASK_OPTS = '\n\n- Keep\n- Hold';

test('gap label behind a prefix is still refused (blockquote, checkbox, emoji, italics, numbered)', () => {
  const lines = [
    '> Not checked: Android build.',
    '- [ ] Not checked: Android build.',
    '- [x] Untested: Android build.',
    'Still not checked: Android build.',
    'Gap - not checked: Android build.',
    '⚠️ Not checked: Android build.',
    '_Not checked: Android build._',
    '*Not checked: Android build.*',
    '- __Not checked:__ Android build.',
    '1) Not checked: Android build.',
    '2. > Untested: Android build.'
  ];
  for (const line of lines) {
    const res = validateAskLimeQuestion(`**Merge?**\n\n${line}${ASK_OPTS}`);
    assert.equal(res.valid, false, line);
    assert.match(res.error, /unchecked gap/i, line);
  }
  const repro = validateAskLimeQuestion('**Merge?**\n\n> Not checked: Android build.\n\n- Merge\n- Hold');
  assert.equal(repro.valid, false, 'the blockquote gap that used to pass');
});

test('gap label: the colon after the phrase, inside or outside bold, is what makes it a gap', () => {
  const lines = [
    '**Not checked:** Android build.',
    '**Not checked**: Android build.',
    '**Untested**: Android build.',
    '__Untested__: Android build.'
  ];
  for (const line of lines) {
    const res = validateAskLimeQuestion(`**Merge?**\n\n${line}${ASK_OPTS}`);
    assert.equal(res.valid, false, line);
    assert.match(res.error, /unchecked gap/i, line);
  }
});

test('gap words that open an ordinary sentence are prose, not a gap label', () => {
  const prose = [
    'Untested code paths were removed.',
    '- Untested, merge anyway',
    '- Still untested paths were removed.',
    'Not checked out the branch yet, so the diff stands.',
    'Not verified against the old save file on device.',
    'Gap analysis: the merge is clean.'
  ];
  for (const line of prose) {
    const res = validateAskLimeQuestion(`**Merge?**\n\n${line}${ASK_OPTS}`);
    assert.equal(res.valid, true, line);
  }
});

test('lines inside a fenced code block are not scanned', () => {
  const backtick = validateAskLimeQuestion('**Show the log?**\n\n```\nNot checked: this is a log line\n```\n\n- Show\n- Hide');
  assert.equal(backtick.valid, true, 'a gap-shaped line inside ``` is code, not a claim');
  const tilde = validateAskLimeQuestion('**Show the log?**\n\n~~~text\nUntested: fixture row\n~~~\n\n- Show\n- Hide');
  assert.equal(tilde.valid, true, 'a gap-shaped line inside ~~~ is code too');
  const after = validateAskLimeQuestion('**Merge?**\n\n```\nlog\n```\n\nNot checked: Android build.\n\n- Merge\n- Hold');
  assert.equal(after.valid, false, 'a gap after the fence is still refused');
  const escapeInFence = validateAskLimeQuestion('**Show the log?**\n\n```\nOnly Lime can check:\n```\n\n- Show\n- Hide');
  assert.equal(escapeInFence.valid, true, 'an escape-shaped line inside a fence needs no reason');
});

test('escape colon placement matches the gap colon: inside or outside the bold', () => {
  const ok = [
    '**Only Lime can check**: the teal on his monitor.',
    '**Only Lime can check:** the teal on his monitor.',
    '- **Only Lime can check**: the teal on his monitor.',
    '__Only Lime can check__: the teal on his monitor.',
    '1) **Only Lime can check**: the teal on his monitor.'
  ];
  for (const line of ok) {
    assert.equal(validateAskLimeQuestion(`**Keep the hue?**\n\n${line}${ASK_OPTS}`).valid, true, line);
  }
  const noReason = [
    '**Only Lime can check**:',
    '**Only Lime can check:**',
    '__Only Lime can check:__',
    '1) **Only Lime can check**:'
  ];
  for (const line of noReason) {
    const res = validateAskLimeQuestion(`**Keep the hue?**\n\n${line}${ASK_OPTS}`);
    assert.equal(res.valid, false, line);
    assert.match(res.error, /reason/i, line);
  }
});

test('escape reason must sit on the escape line (decided: a reason on the next line is refused)', () => {
  const sameLine = validateAskLimeQuestion('**Keep the hue?**\n\nOnly Lime can check: the teal on his monitor.' + ASK_OPTS);
  assert.equal(sameLine.valid, true);
  const nextLine = validateAskLimeQuestion('**Keep the hue?**\n\nOnly Lime can check:\nthe teal on his monitor.' + ASK_OPTS);
  assert.equal(nextLine.valid, false, 'the label line carries its reason; a following line does not count');
  assert.match(nextLine.error, /reason/i);
});

test('CRLF line endings are scanned the same as LF', () => {
  const gap = validateAskLimeQuestion('**Merge?**\r\n\r\nNot checked: Android build.\r\n\r\n- Merge\r\n- Hold');
  assert.equal(gap.valid, false);
  assert.match(gap.error, /unchecked gap/i);
  const escaped = validateAskLimeQuestion('**Keep the hue?**\r\n\r\nOnly Lime can check: the teal on his monitor.\r\n\r\n- Keep\r\n- Hold');
  assert.equal(escaped.valid, true);
  const noReason = validateAskLimeQuestion('**Keep the hue?**\r\n\r\nOnly Lime can check:\r\n\r\n- Keep\r\n- Hold');
  assert.equal(noReason.valid, false);
  assert.match(noReason.error, /reason/i);
});

test('a gap next to a valid escape is still refused, and named', () => {
  const q = '**Keep the hue?**\n\nOnly Lime can check: the teal on his monitor.\n\nNot checked: the Android build.\n\n- Keep\n- Revert';
  const res = validateAskLimeQuestion(q);
  assert.equal(res.valid, false);
  assert.match(res.error, /unchecked gap/i);
  assert.ok(res.error.includes('Not checked: the Android build.'));
});

test('__bold__ markers around the escape and the gap label', () => {
  assert.equal(validateAskLimeQuestion('**Keep the hue?**\n\n__Only Lime can check__: the teal.' + ASK_OPTS).valid, true);
  const noReason = validateAskLimeQuestion('**Keep the hue?**\n\n__Only Lime can check:__' + ASK_OPTS);
  assert.equal(noReason.valid, false);
  assert.match(noReason.error, /reason/i);
  const gap = validateAskLimeQuestion('**Merge?**\n\n- __Not checked__: Android build.' + ASK_OPTS);
  assert.equal(gap.valid, false);
  assert.match(gap.error, /unchecked gap/i);
});

test('numbered 1) lists: a gap is refused, an escape with a reason passes, prose passes', () => {
  assert.equal(validateAskLimeQuestion('**Merge?**\n\n1) Not checked: Android build.' + ASK_OPTS).valid, false);
  assert.equal(validateAskLimeQuestion('**Keep the hue?**\n\n1) **Only Lime can check**: the teal.' + ASK_OPTS).valid, true);
  assert.equal(validateAskLimeQuestion('**Merge?**\n\n1) Untested code paths were removed.' + ASK_OPTS).valid, true);
});

test('numbered references need their list in the ask', () => {
  const v = (body) => validateAskLimeQuestion('**Which fix?**\n\n' + body + ASK_OPTS);
  // refused: no list
  assert.equal(v('Items 3 and 4 look risky.').valid, false);
  assert.equal(v('Do step 2 first.').valid, false);
  assert.match(v('See option 2.').error, /option 2/i);
  // valid: list shown, references into it (lists and ranges)
  const list = '1. Rename\n2. Split\n3. Drop\n4. Merge\n5. Hold\n\n';
  assert.equal(v(list + 'Items 3 and 4 look risky; options 1, 2 or 5 are safe.').valid, true);
  assert.equal(v(list + 'Points 3-5, items 1\u20133 and steps 2 to 4 all apply.').valid, true);
  // ranges expand to every number between the ends
  assert.equal(v('1. A\n2. B\n4. D\n\nItems 1-4 matter.').valid, false);
  assert.equal(v('1. A\n2. B\n4. D\n\nItems 1 to 4 matter.').valid, false);
  assert.equal(v('1. A\n5. E\n\nItems 1\u20135 matter.').valid, false);
  // huge or reversed ranges are not expanded or refused
  assert.equal(v('1. A\n\nItems 1-99999999 and steps 1 to 5000.').valid, true);
  assert.equal(v('3. C\n2. B\n\nItems 3-2 differ.').valid, true);
  // fenced text is not prose: not scanned, and its list is not shown
  assert.equal(v('```\nstep 2 failed at item 3\n```').valid, true);
  assert.equal(v('~~~\nstep 2 failed\n~~~').valid, true);
  assert.equal(v('```\n1. A\n2. B\n```\n\nItem 2 is bad.').valid, false);
  // other list shapes count as listed
  for (const shape of ['### Step 3 Drop', 'Option 3 - Drop', '(3) Foo', '#3 Foo', 'Option 3 \u2013 Drop', 'Option 3 \u2014 Drop']) {
    assert.equal(v(shape + '\n\nStep 3 looks risky.').valid, true, shape);
  }
  // inline code is not prose
  assert.equal(v('The log says `step 2` and ``item 3`` failed.').valid, true);
  assert.equal(v('The log says `step 2` but step 3 is bad.').valid, false);
  // CRLF
  assert.equal(validateAskLimeQuestion('**Which?**\r\n\r\n1. A\r\n2. B\r\n\r\nOption 2 is safer.\r\n\r\n- Keep\r\n- Hold').valid, true);
});

test('createCard refuses a question_md with a gap line too', () => {
  const res = createCard({
    title: 'Merge?', assignee: 'charmander-xyz', project: 'PokeCamp', ...HARM,
    questionMd: '**Merge the branch?**\n\nNot checked: the save migration.\n\n- Merge\n- Hold',
    answers: ['Merge', 'Hold'],
    outboxDir: '/tmp/no-outbox', writeFileFn: () => {}
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /unchecked gap/i);
});

test('copyAndEmbedImages copies files to hive/agents/<id>/shots and embeds markdown images and backticked video paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-tools-'));
  try {
    const hiveRoot = path.join(tmpDir, 'hive');
    const agentId = 'quaxly-mvnvoaig';
    const shotsDir = path.join(hiveRoot, 'agents', agentId, 'shots');

    // Create a dummy source screenshot and video
    const srcShot = path.join(tmpDir, 'before_after.png');
    fs.writeFileSync(srcShot, Buffer.from('fake-png-data'));
    const srcVideo = path.join(tmpDir, 'demo_gameplay.mp4');
    fs.writeFileSync(srcVideo, Buffer.from('fake-mp4-data'));

    const questionMd = '**Do these pulse colors look right?**\n\nCheck the contrast against the background.';
    const result = copyAndEmbedImages({
      hiveRoot,
      agentId,
      questionMd,
      images: [srcShot],
      videos: [srcVideo]
    });

    // Verify copy destinations
    const destShot = path.join(shotsDir, 'before_after.png');
    assert.ok(fs.existsSync(destShot), 'Image must be copied to hive/agents/<id>/shots/before_after.png');
    assert.deepEqual(fs.readFileSync(destShot), Buffer.from('fake-png-data'));

    const destVideo = path.join(shotsDir, 'demo_gameplay.mp4');
    assert.ok(fs.existsSync(destVideo), 'Video must be copied to hive/agents/<id>/shots/demo_gameplay.mp4');
    assert.deepEqual(fs.readFileSync(destVideo), Buffer.from('fake-mp4-data'));

    // Verify markdown embed for image: ![label](path)
    assert.ok(result.formattedMd.includes(`![before_after](${destShot})`), 'Image embed must use ![label](path)');

    // Verify video is backticked absolute path, NEVER [label](path)
    assert.ok(result.formattedMd.includes(`\`${destVideo}\``), 'Video embed must be backticked absolute path');
    assert.ok(!result.formattedMd.includes(`](${destVideo})`), 'Video embed must never be markdown link syntax');
  } finally {
    rmTree(tmpDir);
  }
});

test('copyAndEmbedImages keeps each attachment\'s bytes when basenames collide, in one call and across calls', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-shot-collide-'));
  try {
    const hiveRoot = path.join(tmpDir, 'hive');
    const agentId = 'astra-test';
    const write = (dir, name, bytes) => { fs.mkdirSync(path.join(tmpDir, dir), { recursive: true }); const p = path.join(tmpDir, dir, name); fs.writeFileSync(p, bytes); return p; };
    const a = write('research-a', 'form-before-after.png', 'astra-bytes');
    const b = write('research-b', 'form-before-after.png', 'charmander-bytes');
    const va = write('research-a', 'clip.mp4', 'video-a');
    const vb = write('research-b', 'clip.mp4', 'video-b');
    const embedded = (md) => [...md.matchAll(/!\[[^\]]*\]\(([^)]+)\)|`([^`]+)`/g)].map((m) => m[1] ?? m[2]);

    const first = copyAndEmbedImages({ hiveRoot, agentId, questionMd: '**Which?**', images: [a, b], videos: [va, vb] });
    const paths = embedded(first.formattedMd);
    assert.equal(paths.length, 4);
    assert.equal(new Set(paths).size, 4, 'each attachment must get its own file');
    assert.deepEqual(paths.map((p) => fs.readFileSync(p, 'utf8')), ['astra-bytes', 'charmander-bytes', 'video-a', 'video-b']);

    // A later ask reuses the name with new bytes: the open ask's shot must survive.
    const c = write('research-c', 'form-before-after.png', 'third-bytes');
    const second = copyAndEmbedImages({ hiveRoot, agentId, questionMd: '**Again?**', images: [c] });
    const [p3] = embedded(second.formattedMd);
    assert.equal(fs.readFileSync(p3, 'utf8'), 'third-bytes');
    assert.deepEqual(paths.map((p) => fs.readFileSync(p, 'utf8')), ['astra-bytes', 'charmander-bytes', 'video-a', 'video-b'], 'an older ask\'s shots must not be overwritten');

    // Re-asking with the identical file reuses its shot rather than piling up copies.
    const again = copyAndEmbedImages({ hiveRoot, agentId, questionMd: '**Once more?**', images: [a] });
    assert.deepEqual(embedded(again.formattedMd), [paths[0]]);
  } finally {
    rmTree(tmpDir);
  }
});

test('askLime generates status: blocked and humanQAAppend task-patch with images and videos', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ask-lime-'));
  try {
    const hiveRoot = path.join(tmpDir, 'hive');
    const agentId = 'quaxly-mvnvoaig';
    const outboxDir = path.join(tmpDir, 'outbox');
    fs.mkdirSync(outboxDir, { recursive: true });

    const srcShot = path.join(tmpDir, 'overlay.png');
    fs.writeFileSync(srcShot, Buffer.from('fake-overlay-png'));
    const srcVideo = path.join(tmpDir, 'preview.mp4');
    fs.writeFileSync(srcVideo, Buffer.from('fake-video-mp4'));

    const question = '**Should the overlay darken the background?**\n\n- Option 1: 50% black\n- Option 2: 70% blur';
    const res = askLime({
      kind: 'decision',
      answers: ['Option 1', 'Option 2'],
      hiveRoot,
      agentId,
      cardId: 'camp-feedback-board',
      questionMd: question,
      images: [srcShot],
      videos: [srcVideo],
      outboxDir
    });

    assert.equal(res.ok, true);
    assert.ok(res.patchPayload, 'Must return patchPayload');
    assert.equal(res.patchPayload.to, 'harness');
    assert.equal(res.patchPayload.act, 'task-patch');
    assert.equal(res.patchPayload.body.id, 'camp-feedback-board');
    assert.equal(res.patchPayload.body.status, undefined);
    assert.ok(res.patchPayload.body.humanQAAppend, 'Must set humanQAAppend');
    assert.ok(res.patchPayload.body.humanQAAppend.q.includes('overlay.png'), 'Question must embed image');
    assert.ok(res.patchPayload.body.humanQAAppend.q.includes('`' + path.join(hiveRoot, 'agents', agentId, 'shots', 'preview.mp4') + '`'), 'Question must embed backticked video');

    // Check outbox file written
    assert.ok(res.outboxPath && fs.existsSync(res.outboxPath), 'Outbox patch file must be written');
    const written = JSON.parse(fs.readFileSync(res.outboxPath, 'utf8'));
    assert.equal(written.body.id, 'camp-feedback-board');
    assert.equal(written.body.status, undefined);
  } finally {
    rmTree(tmpDir);
  }
});

test('createCard enforces required assignee and valid project from VALID_PROJECTS', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-create-card-'));
  try {
    const outboxDir = path.join(tmpDir, 'outbox');
    fs.mkdirSync(outboxDir, { recursive: true });

    // Missing assignee
    const missingAssignee = createCard({
      title: 'Fix health bar jitter',
      project: 'PokeCamp', ...HARM,
      outboxDir
    });
    assert.equal(missingAssignee.ok, false);
    assert.match(missingAssignee.error, /assignee/i);

    // Missing project
    const missingProject = createCard({
      title: 'Fix health bar jitter',
      assignee: 'charmander-xyz',
      outboxDir
    });
    assert.equal(missingProject.ok, false);
    assert.match(missingProject.error, /project/i);

    // Invalid project
    const invalidProject = createCard({
      title: 'Fix health bar jitter',
      project: 'InvalidProjectName',
      assignee: 'charmander-xyz',
      outboxDir
    });
    assert.equal(invalidProject.ok, false);
    assert.match(invalidProject.error, /Invalid project/i);

    // Valid create
    const res = createCard({
      title: 'Fix health bar jitter on boss encounter',
      description: 'Clamp interpolation delta time when frame rate drops',
      project: 'PokeCamp', ...HARM,
      priority: 'high',
      assignee: 'charmander-xyz',
      difficulty: 'normal',
      outboxDir
    });

    assert.equal(res.ok, true);
    assert.ok(res.createPayload, 'Must return createPayload');
    assert.equal(res.createPayload.to, 'harness');
    assert.equal(res.createPayload.act, 'task-create');
    assert.equal(res.createPayload.body.title, 'Fix health bar jitter on boss encounter');
    assert.equal(res.createPayload.body.project, 'PokeCamp');
    assert.equal(res.createPayload.body.assignee, 'charmander-xyz');
    assert.equal(res.createPayload.body.priority, 'high');

    assert.ok(res.outboxPath && fs.existsSync(res.outboxPath), 'Outbox create file must be written');
  } finally {
    rmTree(tmpDir);
  }
});

test('patchCard validates project and prevents clearing assignee', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-patch-card-'));
  try {
    const outboxDir = path.join(tmpDir, 'outbox');
    fs.mkdirSync(outboxDir, { recursive: true });

    // Missing id
    const missingId = patchCard({
      status: 'doing',
      outboxDir
    });
    assert.equal(missingId.ok, false);
    assert.match(missingId.error, /id/i);

    // Invalid project
    const invalidProj = patchCard({
      id: 'hoho-123',
      project: 'BadProject',
      outboxDir
    });
    assert.equal(invalidProj.ok, false);
    assert.match(invalidProj.error, /Invalid project/i);

    // Clearing assignee
    const clearedAssignee = patchCard({
      id: 'hoho-123',
      assignee: '',
      outboxDir
    });
    assert.equal(clearedAssignee.ok, false);
    assert.match(clearedAssignee.error, /assignee/i);

    // Valid patch
    const res = patchCard({
      id: 'hoho-123',
      status: 'doing',
      project: 'HoverboardHostile',
      notesAppend: 'Investigating jump curves',
      outboxDir
    });
    assert.equal(res.ok, true);
    assert.equal(res.patchPayload.to, 'harness');
    assert.equal(res.patchPayload.act, 'task-patch');
    assert.equal(res.patchPayload.body.id, 'hoho-123');
    assert.equal(res.patchPayload.body.status, 'doing');
    assert.equal(res.patchPayload.body.project, 'HoverboardHostile');
    assert.equal(res.patchPayload.body.notesAppend, 'Investigating jump curves');
    assert.ok(res.outboxPath && fs.existsSync(res.outboxPath));
  } finally {
    rmTree(tmpDir);
  }
});

test('dispatchTask writes contract into card description/brief and sends NO direct message', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dispatch-'));
  try {
    const outboxDir = path.join(tmpDir, 'outbox');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'projects.json'), JSON.stringify([{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }]));

    const contractObj = {
      objective: 'Add pulse bloom',
      output: 'Shader update',
      tools: 'Batch Unity broker',
      boundaries: 'No gameplay script changes'
    };

    // Dispatch with new card object
    const newCard = {
      id: 'mana-vein-bloom',
      title: 'Add pulse bloom to mana veins',
      project: 'WWR',
      priority: 'medium'
    };

    const res = dispatchTask({
      card: newCard,
      assignee: 'charmander-xyz',
      contract: contractObj,
      project: 'WWR',
      hiveRoot: tmpDir,
      outboxDir
    });

    assert.equal(res.ok, true);
    assert.equal(res.cardId, 'mana-vein-bloom');
    // NO direct message: exactly 1 action (task-create)
    assert.equal(res.actions.length, 1, 'Must generate exactly 1 action (card write, NO direct message)');
    assert.equal(res.actions[0].kind, 'create');
    assert.equal(res.actions[0].payload.to, 'harness');
    assert.equal(res.actions[0].payload.act, 'task-create');
    assert.equal(res.actions[0].payload.body.assignee, 'charmander-xyz');
    assert.equal(res.actions[0].payload.body.project, 'WWR');
    assert.ok(res.actions[0].payload.body.brief.includes('OBJECTIVE'), 'brief must contain contract');
    assert.ok(res.actions[0].payload.body.description.includes('OBJECTIVE'), 'description must contain contract');

    // Only 1 file written to outbox (task-create), NO request message
    const files = fs.readdirSync(outboxDir).sort();
    assert.equal(files.length, 1, 'Must write only 1 outbox file');
    const msg = JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8'));
    assert.equal(msg.act, 'task-create');

    // Dispatch existing card ID
    const res2 = dispatchTask({
      card: 'existing-card-456',
      assignee: 'bulbasaur-abc',
      contract: '(1) OBJECTIVE: Rebake maps\n(2) OUTPUT: Prefabs\n(3) TOOLS: Unity\n(4) BOUNDARIES: No scene edits',
      project: 'PokeCamp', ...HARM,
      hiveRoot: tmpDir,
      outboxDir
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.actions.length, 1);
    assert.equal(res2.actions[0].kind, 'patch');
    assert.equal(res2.actions[0].payload.act, 'task-patch');
    assert.equal(res2.actions[0].payload.body.assignee, 'bulbasaur-abc');
    assert.equal(res2.actions[0].payload.body.brief, '(1) OBJECTIVE: Rebake maps\n(2) OUTPUT: Prefabs\n(3) TOOLS: Unity\n(4) BOUNDARIES: No scene edits');
  } finally {
    rmTree(tmpDir);
  }
});

test('sendMsg writes outbox JSON, refuses "scheduler", and refuses reply to inform or done', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-send-'));
  try {
    const hiveRoot = path.join(tmpDir, 'hive');
    const agentId = 'god';
    const inboxDir = path.join(hiveRoot, 'agents', agentId, 'inbox');
    const inboxDoneDir = path.join(inboxDir, '.done');
    const outboxDir = path.join(hiveRoot, 'agents', agentId, 'outbox');
    fs.mkdirSync(inboxDoneDir, { recursive: true });
    fs.mkdirSync(outboxDir, { recursive: true });

    // Seed messages in inbox and inbox/.done
    fs.writeFileSync(path.join(inboxDoneDir, 'inform-msg-1.json'), JSON.stringify({
      id: 'inform-msg-1',
      act: 'inform',
      from: 'worker-1',
      subject: 'build finished',
      body: 'everything green'
    }));
    fs.writeFileSync(path.join(inboxDoneDir, 'done-msg-2.json'), JSON.stringify({
      id: 'done-msg-2',
      act: 'done',
      from: 'quaxly-mvnvoaig',
      subject: 'tests done',
      body: 'commit 12345'
    }));
    fs.writeFileSync(path.join(inboxDir, 'request-msg-3.json'), JSON.stringify({
      id: 'request-msg-3',
      act: 'request',
      from: 'bulbasaur-abc',
      subject: 'clarification needed',
      body: 'which prefab to bake?'
    }));

    // 1. Refuse to scheduler
    const resScheduler = sendMsg({
      to: 'scheduler',
      act: 'inform',
      subject: 'Standup done',
      body: 'All good',
      hiveRoot,
      agentId,
      outboxDir,
      inboxDir
    });
    assert.equal(resScheduler.ok, false);
    assert.match(resScheduler.error, /scheduler/i);

    // 2. Refuse reply to inform
    const resInform = sendMsg({
      to: 'worker-1',
      act: 'inform',
      subject: 'Re: build finished',
      body: 'thanks',
      in_reply_to: 'inform-msg-1',
      hiveRoot,
      agentId,
      outboxDir,
      inboxDir
    });
    assert.equal(resInform.ok, false);
    assert.match(resInform.error, /inform/i);

    // 3. Refuse reply to done
    const resDone = sendMsg({
      to: 'quaxly-mvnvoaig',
      act: 'inform',
      subject: 'Re: tests done',
      body: 'acknowledged',
      in_reply_to: 'done-msg-2',
      hiveRoot,
      agentId,
      outboxDir,
      inboxDir
    });
    assert.equal(resDone.ok, false);
    assert.match(resDone.error, /done/i);

    // 4. Valid reply to request
    const resValid = sendMsg({
      to: 'bulbasaur-abc',
      act: 'inform',
      subject: 'Re: clarification needed',
      body: 'Bake Prefab A',
      in_reply_to: 'request-msg-3',
      hiveRoot,
      agentId,
      outboxDir,
      inboxDir
    });
    assert.equal(resValid.ok, true);
    assert.equal(resValid.payload.to, 'bulbasaur-abc');
    assert.equal(resValid.payload.in_reply_to, 'request-msg-3');
    assert.ok(resValid.outboxPath && fs.existsSync(resValid.outboxPath));
  } finally {
    rmTree(tmpDir);
  }
});

test('floorSummary returns compact roster and open cards in a few hundred tokens', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-'));
  try {
    const hiveRoot = tmpDir;
    fs.writeFileSync(path.join(hiveRoot, 'fleet.json'), JSON.stringify({
      agents: [
        { id: 'god', name: 'Pikachu', role: 'orchestrator (boss)', status: 'idle', dormant: false, model: 'claude-opus-5-5[1m]', breaker: 'healthy', inboxBacklog: 1 },
        { id: 'worker-1', name: 'Charmander', role: 'gameplay code', status: 'busy', dormant: false, model: 'codex', breaker: 'healthy', inboxBacklog: 0 },
        { id: 'worker-2', name: 'Bulbasaur', role: 'level design', status: 'idle', dormant: true, model: 'claude-haiku', breaker: 'healthy', inboxBacklog: 0 }
      ]
    }));
    fs.writeFileSync(path.join(hiveRoot, 'registry.json'), JSON.stringify({
      agents: {
        god: { id: 'god', name: 'Pikachu', role: 'orchestrator (boss)' },
        'worker-1': { id: 'worker-1', name: 'Charmander', role: 'gameplay code' },
        'worker-2': { id: 'worker-2', name: 'Bulbasaur', role: 'level design' }
      }
    }));
    fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
      tasks: [
        { id: 'card-1', title: 'Fix bug', status: 'doing', project: 'PokeCamp', ...HARM, assignee: 'worker-1' },
        { id: 'card-2', title: 'Add feature', status: 'todo', project: 'WWR', assignee: 'worker-2' },
        { id: 'card-3', title: 'Old completed task', status: 'done', project: 'Studio', assignee: 'worker-1' }
      ]
    }));

    const res = floorSummary({ hiveRoot });
    assert.equal(res.ok, true);
    assert.ok(typeof res.summary === 'string');
    assert.ok(res.summary.includes('Pikachu'));
    assert.ok(res.summary.includes('Charmander'));
    assert.ok(res.summary.includes('Bulbasaur'));
    assert.ok(res.summary.includes('card-1'));
    assert.ok(res.summary.includes('card-2'));
    assert.ok(!res.summary.includes('Old completed task'), 'Must not list done tasks');
    // Ensure concise (under 2000 chars, ~500 tokens)
    assert.ok(res.summary.length < 2000, `Summary too long: ${res.summary.length} chars`);
  } finally {
    rmTree(tmpDir);
  }
});

test('mergeBranch merges worktree into target via ff-only or cherry-pick, refusing on dirty target paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-'));
  try {
    const repoDir = path.join(tmpDir, 'main-repo');
    const worktreeDir = path.join(tmpDir, 'worktree-repo');
    fs.mkdirSync(repoDir, { recursive: true });

    // Initialize main repo with initial commit
    spawnSync('git', ['init', '-b', 'main', repoDir], { encoding: 'utf8' });
    fs.writeFileSync(path.join(repoDir, 'fileA.txt'), 'version 1');
    spawnSync('git', ['-C', repoDir, 'add', 'fileA.txt']);
    spawnSync('git', ['-C', repoDir, 'commit', '-m', 'initial commit']);

    // Clone or create worktree branch
    spawnSync('git', ['clone', repoDir, worktreeDir], { encoding: 'utf8' });
    spawnSync('git', ['-C', worktreeDir, 'checkout', '-b', 'feature-branch']);

    // 1. Worker commits a change
    fs.writeFileSync(path.join(worktreeDir, 'fileB.txt'), 'feature B added');
    spawnSync('git', ['-C', worktreeDir, 'add', 'fileB.txt']);
    spawnSync('git', ['-C', worktreeDir, 'commit', '-m', 'add feature B']);

    // Case A: Dirty target path conflicts with incoming commit
    fs.writeFileSync(path.join(repoDir, 'fileB.txt'), 'local dirty uncommitted changes');
    const dirtyRes = mergeBranch({
      repo: repoDir,
      worktree: worktreeDir,
      branch: 'feature-branch',
      target: 'main'
    });
    assert.equal(dirtyRes.ok, false);
    assert.match(dirtyRes.error, /dirty/i);
    // Clean up dirty file
    fs.unlinkSync(path.join(repoDir, 'fileB.txt'));

    // Case B: Clean fast-forward merge
    const ffRes = mergeBranch({
      repo: repoDir,
      worktree: worktreeDir,
      branch: 'feature-branch',
      target: 'main'
    });
    assert.equal(ffRes.ok, true);
    assert.equal(ffRes.mode, 'fast-forward');
    assert.ok(ffRes.newHead, 'Must return newHead sha');
    assert.ok(fs.existsSync(path.join(repoDir, 'fileB.txt')));

    // Case C: Target moved (cherry-pick needed)
    // Worker adds commit in worktree
    fs.writeFileSync(path.join(worktreeDir, 'fileC.txt'), 'feature C added');
    spawnSync('git', ['-C', worktreeDir, 'add', 'fileC.txt']);
    spawnSync('git', ['-C', worktreeDir, 'commit', '-m', 'add feature C']);

    // Main repo adds its own commit
    fs.writeFileSync(path.join(repoDir, 'fileD.txt'), 'main diverged with feature D');
    spawnSync('git', ['-C', repoDir, 'add', 'fileD.txt']);
    spawnSync('git', ['-C', repoDir, 'commit', '-m', 'add main feature D']);

    // Merge when target moved
    const cpRes = mergeBranch({
      repo: repoDir,
      worktree: worktreeDir,
      branch: 'feature-branch',
      target: 'main'
    });
    assert.equal(cpRes.ok, true);
    assert.equal(cpRes.mode, 'cherry-pick');
    assert.ok(cpRes.newHead);
    assert.ok(fs.existsSync(path.join(repoDir, 'fileC.txt')));
    assert.ok(fs.existsSync(path.join(repoDir, 'fileD.txt')));
    assert.equal(cpRes.push, 'no-upstream');
  } finally {
    rmTree(tmpDir);
  }
});

test('mergeBranch pushes the target to its upstream and keeps the merge when the push is rejected (card 2232)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-push-'));
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
  const commit = (dir, file, text) => {
    fs.writeFileSync(path.join(dir, file), text);
    git('-C', dir, 'add', file);
    git('-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', file);
  };
  try {
    const remoteDir = path.join(tmpDir, 'remote.git');
    const repoDir = path.join(tmpDir, 'main-repo');
    const worktreeDir = path.join(tmpDir, 'worktree-repo');
    const otherDir = path.join(tmpDir, 'other-machine');
    git('init', '--bare', '-b', 'main', remoteDir);
    git('clone', remoteDir, repoDir);
    git('-C', repoDir, 'checkout', '-b', 'main');
    commit(repoDir, 'fileA.txt', 'v1');
    git('-C', repoDir, 'push', '-u', 'origin', 'main');
    git('clone', repoDir, worktreeDir);
    git('-C', worktreeDir, 'checkout', '-b', 'feature');
    commit(worktreeDir, 'fileB.txt', 'B');

    const pushed = mergeBranch({ repo: repoDir, worktree: worktreeDir, branch: 'feature', target: 'main' });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.push, 'pushed');
    assert.equal(git('-C', remoteDir, 'rev-parse', 'main').stdout.trim(), pushed.newHead);

    git('clone', remoteDir, otherDir);
    commit(otherDir, 'fileD.txt', 'remote moved');
    git('-C', otherDir, 'push', 'origin', 'main');
    commit(worktreeDir, 'fileC.txt', 'C');

    const rejected = mergeBranch({ repo: repoDir, worktree: worktreeDir, branch: 'feature', target: 'main' });
    assert.equal(rejected.ok, true, 'the merge stands');
    assert.equal(rejected.push, 'failed');
    assert.ok(rejected.pushError);
    assert.equal(git('-C', repoDir, 'rev-parse', 'main').stdout.trim(), rejected.newHead);
    assert.ok(fs.existsSync(path.join(repoDir, 'fileC.txt')));
  } finally {
    rmTree(tmpDir);
  }
});

test('CAMP_MCP_TOOLS exposes every tool with correct schemas', () => {
  const toolNames = CAMP_MCP_TOOLS.map((t) => t.name).sort();
  const expectedTools = [
    'save_opportunity',
    'ask_lime',
    'ask_human',
    'create_card',
    'patch_card',
    'dispatch',
    'send',
    'floor',
    'merge',
    'merge_preflight',
    'unarchive_agent',
    'who',
    'restart_agent',
    'interrupt_agent',
    'restart_camp',
    'archive_agent',
    'clear_pin',
    'friction_handled',
    'run_credits_card',
    'capture_page',
    'unity_hold',
    'set_focus',
    'answer_ask',
    'push_branch'
  ].sort();
  assert.deepEqual(toolNames, expectedTools);

  const createCardTool = CAMP_MCP_TOOLS.find((t) => t.name === 'create_card');
  assert.deepEqual(createCardTool.inputSchema.required, ['title', 'project']);
  assert.deepEqual(createCardTool.inputSchema.anyOf, [
    { required: ['assignee'] },
    { required: ['assignment'], properties: { assignment: { const: 'pool' } } }
  ]);

  const patchCardTool = CAMP_MCP_TOOLS.find((t) => t.name === 'patch_card');
  assert.deepEqual(patchCardTool.inputSchema.required, ['id']);

  const sendTool = CAMP_MCP_TOOLS.find((t) => t.name === 'send');
  assert.deepEqual(sendTool.inputSchema.required.sort(), ['to', 'act', 'subject', 'body'].sort());

  const mergeTool = CAMP_MCP_TOOLS.find((t) => t.name === 'merge');
  assert.deepEqual(mergeTool.inputSchema.required.sort(), ['repo', 'branch', 'target'].sort());
});

test('handleCampMcpCall dispatches to all tools correctly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-call-'));
  try {
    const hiveRoot = path.join(tmpDir, 'hive');
    const outboxDir = path.join(tmpDir, 'outbox');
    fs.mkdirSync(outboxDir, { recursive: true });

    const context = { hiveRoot, agentId: 'god', outboxDir };

    // create_card
    const createResp = handleCampMcpCall('create_card', {
      title: 'MCP card title',
      assignee: 'quaxly-mvnvoaig',
      project: 'PokeCamp', ...HARM
    }, context);
    assert.equal(createResp.isError, undefined);
    assert.equal(JSON.parse(createResp.content[0].text).ok, true);

    // patch_card
    const patchResp = handleCampMcpCall('patch_card', {
      id: 'some-card',
      status: 'blocked'
    }, context);
    assert.equal(patchResp.isError, undefined);
    assert.equal(JSON.parse(patchResp.content[0].text).ok, true);

    // send
    const sendResp = handleCampMcpCall('send', {
      to: 'scheduler',
      act: 'inform',
      subject: 'hi',
      body: 'hello'
    }, context);
    assert.equal(sendResp.isError, true);
    assert.match(sendResp.content[0].text, /scheduler/i);
  } finally {
    rmTree(tmpDir);
  }
});

test('create_card and patch_card describe kind from the shared list: a visual check is code', () => {
  const { WORK_KINDS } = loadTs('src/shared/workKind.ts');
  for (const name of ['create_card', 'patch_card']) {
    const tool = CAMP_MCP_TOOLS.find((t) => t.name === name);
    const desc = tool.inputSchema.properties.kind.description;
    for (const k of WORK_KINDS) assert.ok(desc.includes(k), `${name} names ${k}`);
    assert.doesNotMatch(desc, /\bvisual,/);
    assert.match(desc, /a visual check is code/i);
  }
});

function mediaAsk(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ask-media-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'research', 'c1'), { recursive: true });
  const base = { hiveRoot, agentId: 'a-1', cardId: 'c1', kind: 'decision', answers: 'yes_no', outboxDir: path.join(dir, 'out') };
  return { dir, hiveRoot, run: (o) => askLime({ ...base, ...extra, ...o }) };
}

test('an ask embedding a video from research/ is copied into card-attachments/<card>/ and relinked', () => {
  const { dir, hiveRoot, run } = mediaAsk();
  try {
    const mp4 = path.join(hiveRoot, 'research', 'c1', 'clip.mp4');
    const png = path.join(hiveRoot, 'research', 'c1', 'still.png');
    fs.writeFileSync(mp4, 'mp4-bytes');
    fs.writeFileSync(png, 'png-bytes');
    const res = run({ questionMd: `**Keep the teal lamp?**\n\n![still](${png})\n\n\`${mp4}\`` });
    assert.equal(res.ok, true, res.error);
    const dest = path.join(hiveRoot, 'card-attachments', 'c1');
    assert.equal(fs.readFileSync(path.join(dest, 'clip.mp4'), 'utf8'), 'mp4-bytes');
    assert.equal(fs.readFileSync(path.join(dest, 'still.png'), 'utf8'), 'png-bytes');
    assert.ok(res.formattedQuestion.includes(`![still](${path.join(dest, 'still.png')})`));
    assert.ok(res.formattedQuestion.includes('`' + path.join(dest, 'clip.mp4') + '`'));
    assert.ok(!res.formattedQuestion.includes('research'));
  } finally { rmTree(dir); }
});

test('media already under card-attachments/ or the agent shots folder is left alone', () => {
  const { dir, hiveRoot, run } = mediaAsk();
  try {
    const att = path.join(hiveRoot, 'card-attachments', 'c1');
    fs.mkdirSync(att, { recursive: true });
    fs.writeFileSync(path.join(att, 'a.png'), 'x');
    const res = run({ questionMd: `**Keep the teal lamp?**\n\n![a](${path.join(att, 'a.png')})` });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.formattedQuestion.includes(path.join(att, 'a.png')));
    assert.deepEqual(fs.readdirSync(att), ['a.png']);
  } finally { rmTree(dir); }
});

test('an ask whose embedded media file does not exist is refused, naming card-attachments/', () => {
  const { dir, hiveRoot, run } = mediaAsk();
  try {
    const res = run({ questionMd: `**Keep the teal lamp?**\n\n\`${path.join(hiveRoot, 'research', 'c1', 'gone.mp4')}\`` });
    assert.equal(res.ok, false);
    assert.match(res.error, /card-attachments/);
    assert.match(res.error, /gone\.mp4/);
  } finally { rmTree(dir); }
});

test('a relative media path resolves under the hive root and is copied', () => {
  const { dir, hiveRoot, run } = mediaAsk();
  try {
    fs.writeFileSync(path.join(hiveRoot, 'research', 'c1', 'rel.mp4'), 'r');
    const res = run({ questionMd: '**Keep the teal lamp?**\n\n`research/c1/rel.mp4`' });
    assert.equal(res.ok, true, res.error);
    assert.ok(fs.existsSync(path.join(hiveRoot, 'card-attachments', 'c1', 'rel.mp4')));
    assert.ok(res.formattedQuestion.includes(path.join(hiveRoot, 'card-attachments', 'c1', 'rel.mp4')));
  } finally { rmTree(dir); }
});
