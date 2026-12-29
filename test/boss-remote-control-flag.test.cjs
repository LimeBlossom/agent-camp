'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { withBossRemoteControl } = loadTs('src/main/agentSessionName.ts');

const boss = { id: 'god', name: 'Michael', isGod: true };
const valueAfter = (args, flag) => (args.indexOf(flag) < 0 ? undefined : args[args.indexOf(flag) + 1]);
const count = (args, flag) => args.filter((a) => a === flag).length;

test('a fresh Boss launches with Remote Control named after it, exactly once', () => {
  const args = withBossRemoteControl(['--model', 'm'], boss);
  assert.equal(valueAfter(args, '--remote-control'), 'Michael');
  assert.equal(count(args, '--remote-control'), 1);
});

test('a resumed Boss keeps the flag once, with --resume after it', () => {
  const args = withBossRemoteControl(['--model', 'm', '--resume', 'sid-1'], boss);
  assert.equal(valueAfter(args, '--remote-control'), 'Michael');
  assert.equal(count(args, '--remote-control'), 1);
  assert.equal(valueAfter(args, '--resume'), 'sid-1');
});

test('a relaunch of an already-flagged Boss adds no second flag', () => {
  const once = withBossRemoteControl([], boss);
  assert.deepEqual(withBossRemoteControl(once, boss), once);
});

test('workers, Pichu and a non-Boss agent do not get the flag', () => {
  const base = ['--model', 'm'];
  assert.deepEqual(withBossRemoteControl(base, { id: 'desk-1', name: 'Jim' }), base);
  assert.deepEqual(withBossRemoteControl(base, { id: 'pichu', name: 'Pichu', isGod: false }), base);
});

test('the prefix flag is not mistaken for the Remote Control flag', () => {
  const args = withBossRemoteControl(['--remote-control-session-name-prefix', 'Michael'], boss);
  assert.equal(valueAfter(args, '--remote-control'), 'Michael');
  assert.equal(count(args, '--remote-control'), 1);
});

test('the name is one shell-safe token, never a flag', () => {
  const args = withBossRemoteControl([], { id: 'god', name: ' Mr. Mime (2) ', isGod: true });
  assert.equal(valueAfter(args, '--remote-control'), 'Mr.-Mime-2');
});

test('a name that slugs to nothing adds no bare flag that could swallow the next argument', () => {
  assert.deepEqual(withBossRemoteControl(['--max-turns', '5'], { name: '---', id: '', isGod: true }), ['--max-turns', '5']);
});

test('an explicit --remote-control is kept as given', () => {
  assert.deepEqual(withBossRemoteControl(['--remote-control', 'X'], boss), ['--remote-control', 'X']);
});
