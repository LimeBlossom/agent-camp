'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { page, tick } = require('../test-support/phone-page-dom.cjs');

test('floor card shows the live action with how long it has run and last output age', async () => {
  const now = Date.now();
  const states = [{ live: true, asks: [], board: [], agents: [{ id: 'a1', name: 'Pika', status: 'working', action: 'editing foo.ts', actionSince: now - 125000, lastOutputAt: now - 7000, lastReply: '', lastReplyAt: null }] }];
  const p = page(states);
  await tick(); await tick();
  assert.match(p.text(), /editing foo\.ts/);
  const [age] = p.all('age');
  assert.match(age.textContent, /for 2m \d+s/);
  assert.match(age.textContent, /last output \d+s ago/);
});

test('opening an agent offers output that loads read-only from /api/transcript', async () => {
  const states = [{ live: true, asks: [], board: [], agents: [{ id: 'a1', name: 'Pika', status: 'idle', action: 'idle', lastReply: 'hi', lastReplyAt: 1 }] }];
  const p = page(states);
  await tick(); await tick();
  const card = p.main.children[0];
  card.onclick({ target: { tagName: 'DIV', className: '' } });
  const [btn] = p.all('tailbtn');
  assert.equal(btn.textContent, 'Show output');
  btn.onclick();
  await tick(); await tick();
  const [tail] = p.all('tail');
  assert.equal(tail.textContent, 'alpha\nbeta');
});

test('a headless agent shows its wake progress line under its live action on the floor', async () => {
  const now = Date.now();
  const states = [{ live: true, asks: [], board: [], agents: [{ id: 'sq1', name: 'Squirtle', status: 'working', action: 'Bash: npm test', progress: 'doing · card-1 · turn 2', headless: true, actionSince: now - 5000, lastOutputAt: null, lastReply: '', lastReplyAt: null }] }];
  const p = page(states);
  await tick(); await tick();
  assert.match(p.text(), /Bash: npm test/);
  assert.match(p.text(), /doing · card-1 · turn 2/);
});
