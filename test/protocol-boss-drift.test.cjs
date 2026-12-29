'use strict';

// PROTOCOL-BOSS.md is generated from protocolBossMarkdown() in hive.ts, the same file that holds the
// injected Boss prompt. These tests fail when the two (or the camp tool schema) disagree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const hiveTs = hiveSource();
const { UNCOVERED_CLAIM } = loadTs('src/main/taskPatchGates.ts');

const docStart = hiveTs.indexOf('function protocolBossMarkdown');
// Template-literal escapes (backslash before a backtick or quote) are dropped so the text reads as an agent sees it.
const unescape = (s) => s.replace(/\\(.)/g, '$1');
const doc = unescape(hiveTs.slice(docStart, hiveTs.indexOf('return PROTOCOL_BOSS_MD;', docStart)));
const promptLine = unescape(hiveTs.split('\n').find((l) => l.includes('You are the BOSS / ORCHESTRATOR')) || '').replace('${UNCOVERED_CLAIM}', () => UNCOVERED_CLAIM);

test('both Boss texts were found', () => {
  assert.ok(doc.length > 1000, 'protocolBossMarkdown body');
  assert.ok(promptLine, 'injected Boss prompt line');
});

test('neither text asks for a free-text Coverage: or Tokens: line (typed fields only)', () => {
  for (const [name, text] of [['PROTOCOL-BOSS', doc], ['Boss prompt', promptLine]]) {
    assert.doesNotMatch(text, /`Coverage:`|"Coverage:"|`Tokens:`|"Tokens:"/, name + ' still names a free-text line');
  }
});

test('both texts name the typed coverage field', () => {
  assert.match(doc, /typed `coverage` field/);
  assert.match(promptLine, /typed `coverage`/);
});

test('PROTOCOL-BOSS sends applications to the Opportunities page, by the field names the ask tools take', () => {
  const line = doc.split('\n').find((l) => l.includes('`save_opportunity`')) ?? '';
  for (const field of ['opportunity', 'noOpportunity']) {
    assert.ok(line.includes(`\`${field}\``), field);
    for (const name of ['ask_lime', 'create_card']) assert.ok(CAMP_MCP_TOOLS.find((t) => t.name === name).inputSchema.properties[field], `${name} ${field}`);
  }
});

test('restart_agent parameters in PROTOCOL-BOSS match the camp tool schema', () => {
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'restart_agent');
  const props = Object.keys(tool.inputSchema.properties);
  const required = tool.inputSchema.required;
  const m = doc.match(/restart_agent\(\{ ([^}]*) \}\)/);
  assert.ok(m, 'restart_agent signature in PROTOCOL-BOSS');
  const documented = m[1].split(',').map((s) => s.trim());
  assert.deepEqual(documented.map((s) => s.replace('?', '')).sort(), props.slice().sort());
  assert.deepEqual(documented.filter((s) => !s.endsWith('?')).sort(), required.slice().sort());
});
