'use strict';

/** task-20261205140503-1891: an SDK worker's bottom-row card carries the same current-card tag (click opens the card) as a PTY worker's. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AgentStrip.tsx'), 'utf8');
const dormantStart = src.indexOf('restorableAgents.filter((a) => !a.isGod');
const dormantBlock = src.slice(dormantStart, src.indexOf('<PixelButton', dormantStart));

test('the dormant/SDK card gets the current-card tag props like the live card', () => {
  assert.match(dormantBlock, /doingCount=\{/);
  assert.match(dormantBlock, /cardName=\{/);
  assert.match(dormantBlock, /onTaskNoteClick=\{/);
  assert.match(dormantBlock, /openTaskDetail/);
});

test('card tags are computed over live and dormant agents through one path', () => {
  assert.match(src, /cardTagsFor\(tasks, subjectsRef\.current\)/);
  assert.match(src, /const tagSubjects = \[[\s\S]*restorableAgents/);
});

test('the dormant/SDK panel header shows the current-card link like the live panel', () => {
  const panel = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AgentDetailPanel.tsx'), 'utf8');
  const links = panel.match(/<AgentCardLink /g) || [];
  assert.equal(links.length, 2);
  assert.equal((panel.match(/useAgentCard\(/g) || []).length, 2);
});

const dormant = () => src.slice(src.indexOf('restorableAgents.filter((a) => !a.isGod'), src.indexOf('<PixelButton', src.indexOf('restorableAgents.filter((a) => !a.isGod')));

test('the dormant/SDK card shows the model line, the 7d usage title and note editing like a live card', () => {
  const d = dormant();
  assert.match(d, /modelLabel=\{a\.model \? shortModelName\(a\.model\)/);
  assert.match(d, /agentTitle\(a\)/);
  assert.match(d, /onEditNote=\{\(\) => setNoteEditId\(a\.id\)\}/);
  assert.match(d, /renderNoteEditor\(a\)/);
  assert.match(d, /cardRefs\.current\[a\.id\]/);
});

test('live and dormant cards share one title builder and one note editor', () => {
  assert.equal((src.match(/const agentTitle = /g) || []).length, 1);
  assert.equal((src.match(/const renderNoteEditor = /g) || []).length, 1);
  assert.equal((src.match(/renderNoteEditor\(a\)/g) || []).length, 2);
});

test('an SDK card shows n/a before a turn reports usage, in every locale', () => {
  assert.match(dormant(), /contextNa=\{sdk\.isSdk && !sdkCtx\}/);
  for (const l of ['en', 'zh-CN', 'ar']) {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', `src/renderer/src/i18n/locales/${l}.json`), 'utf8'));
    assert.ok(j.agentCard.contextNaTitle, l);
  }
});

test('1882: a freshly hired SDK worker is given no fake ptyId, so no terminal is mounted or killed for it', () => {
  const m = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AddAgentModal.tsx'), 'utf8');
  const at = m.indexOf("command: 'Agent SDK'");
  assert.ok(at > 0);
  const code = m.slice(at - 200, at + 40).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /\bptyId:/);
});
