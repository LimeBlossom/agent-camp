'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { opportunityTick, changeOpportunityNow } = loadTs('src/main/opportunityStore.ts');
const { runAlerts, commandSender } = loadTs('src/main/opportunityAlertRunner.ts');
const { localDay } = loadTs('src/shared/opportunities.ts');

const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return localDay(d); };

/** A hive with one reminder due per title, and the mail Camp's tick sends about it. */
function hive(...titles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alert-failures-'));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const mail = [];
  const deps = { tasks: () => ({ tasks: [] }), log: () => {}, mailBoss: (m) => mail.push(m) };
  const add = (title) => changeOpportunityNow(root, { title, closes: inDays(5), steps: [{ title: 'Sign ' + title, owner: 'human', due: inDays(1) }] }, 'human', deps);
  titles.forEach(add);
  const settings = { hiveRoot: root, stateFile: path.join(root, 'sent.json'), command: ['unused', '{message}'] };
  /** One hourly run followed by Camp's tick; returns the mail that tick sent. */
  const hour = (send) => {
    const before = mail.length;
    try { runAlerts(settings, send); } catch { /* a failed send still fails the job */ }
    opportunityTick(root, deps);
    return mail.slice(before);
  };
  return { root, settings, add, hour, done: () => rmTree(root) };
}

const exits = (code) => commandSender([process.execPath, '-e', 'process.exit(' + code + ')', '{message}']);
const ok = exits(0);

test('a command that cannot start is reported with the reminder that did not go out', () => {
  const h = hive('Show');
  try {
    const mail = h.hour(commandSender([path.join(h.root, 'no-such-program'), '{message}']));
    assert.equal(mail.length, 1);
    assert.match(mail[0].body, /ENOENT/);
    assert.match(mail[0].body, /Show/);
  } finally { h.done(); }
});

test('a command that exits non-zero is reported', () => {
  const h = hive('Show');
  try {
    const mail = h.hour(exits(3));
    assert.equal(mail.length, 1);
    assert.match(mail[0].body, /exited 3/);
    assert.match(mail[0].body, /Show/);
  } finally { h.done(); }
});

test('one failing reminder does not stop the other, and only the failed one is named', () => {
  const h = hive('Show', 'Fair');
  try {
    const sent = [];
    const mail = h.hour((m) => { if (m.includes('Show')) exits(1)(m); else sent.push(m); });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Fair/);
    assert.equal(mail.length, 1);
    assert.match(mail[0].body, /Show/);
    assert.doesNotMatch(mail[0].body, /Fair/);
    assert.deepEqual(h.hour((m) => { if (m.includes('Show')) exits(1)(m); else sent.push(m); }), []);
    assert.equal(sent.length, 1, 'the delivered one is not repeated');
  } finally { h.done(); }
});

test('the same error an hour later stays quiet, a different one is reported', () => {
  const h = hive('Show');
  try {
    assert.equal(h.hour(exits(1)).length, 1);
    assert.deepEqual(h.hour(exits(1)), []);
    assert.equal(h.hour(exits(2)).length, 1);
    assert.deepEqual(h.hour(exits(1)), [], 'an error that comes back before any success is not new');
  } finally { h.done(); }
});

test('a success after a failure clears it', () => {
  const h = hive('Show');
  try {
    assert.equal(h.hour(exits(1)).length, 1);
    assert.deepEqual(h.hour(ok), []);
    h.add('Fair');
    assert.equal(h.hour(exits(1)).length, 1);
  } finally { h.done(); }
});

test('the job still fails when a send fails, so the service shows it', () => {
  const h = hive('Show');
  try {
    assert.throws(() => runAlerts(h.settings, exits(1)));
    assert.throws(() => runAlerts(h.settings, exits(1)), 'also when the error was already reported');
  } finally { h.done(); }
});
