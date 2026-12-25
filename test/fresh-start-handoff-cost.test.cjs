'use strict';

// Card camp-idle-ready-card-not-started, cause E1: a finished worker's fresh start was held while the harness read git
// in every checkout it ever made (grookey 84, tepig 69) to show three, and it wrote that note twice. Bulbasaur's
// second write took 358 s; the hold blocked the normal close all that time.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');

const CHECKOUTS = 24;
const OLD_S = Date.parse('2026-01-05T00:00:00Z') / 1000;
const git = (cwd, args, at = OLD_S) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: at + ' +0000', GIT_COMMITTER_DATE: at + ' +0000' } }).trim();

/** Sets every timestamp the checkout has on disk, so "when was it last worked in" reads the same from any of them. */
function touchCheckout(dir, atS) {
  const own = git(dir, ['rev-parse', '--absolute-git-dir']);
  for (const root of [own, dir]) {
    for (const f of fs.readdirSync(root, { recursive: true })) fs.utimesSync(path.join(root, String(f)), atS, atS);
    fs.utimesSync(root, atS, atS);
  }
}

test('the handoff reads git in a few recent checkouts, not in every one the worker has', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cost-')));
  const savedPath = process.env.PATH;
  try {
    const base = path.join(tmp, 'base');
    const scratchRoot = path.join(tmp, 'scratch');
    const home = path.join(scratchRoot, 'w-1');
    const hiveRoot = path.join(tmp, 'hive');
    for (const d of [base, home, path.join(hiveRoot, 'agents', 'w-1')]) fs.mkdirSync(d, { recursive: true });
    git(base, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(base, 'a.txt'), 'one\n');
    git(base, ['add', '.']);
    git(base, ['commit', '-q', '-m', 'base']);
    const dirs = Array.from({ length: CHECKOUTS }, (_, i) => path.join(home, 'co-' + String(i).padStart(2, '0')));
    dirs.forEach((d, i) => git(base, ['worktree', 'add', '-q', '-b', 'b' + i, d]));
    // Recent work sits in the middle of the folder order, so neither the first nor the last names win by position.
    const [dirty, newer, newest] = [dirs[9], dirs[13], dirs[11]];
    git(newer, ['commit', '-q', '--allow-empty', '-m', 'newer'], OLD_S + 5000);
    git(newest, ['commit', '-q', '--allow-empty', '-m', 'newest'], OLD_S + 6000);
    fs.writeFileSync(path.join(dirty, 'a.txt'), 'two\n');
    dirs.forEach((d, i) => touchCheckout(d, OLD_S + i));
    touchCheckout(newer, OLD_S + 5000);
    touchCheckout(newest, OLD_S + 6000);
    touchCheckout(dirty, OLD_S + 7000);
    // The session log named this one: it is read however old it is.
    const hinted = path.join(tmp, 'hinted');
    git(base, ['worktree', 'add', '-q', '-b', 'hinted', hinted]);
    fs.writeFileSync(path.join(hinted, 'a.txt'), 'three\n');
    touchCheckout(hinted, OLD_S);

    const bin = path.join(tmp, 'bin');
    const log = path.join(tmp, 'git.log');
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(bin);
    fs.writeFileSync(log, '');
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\npwd >> "' + log + '"\nexec "' + real + '" "$@"\n', { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + savedPath;
    const { gatherHandoff } = loadTs('src/main/handoffGather.ts');
    const run = (extraDirs) => gatherHandoff({ hiveRoot, agentId: 'w-1', scratchRoot, tasks: [], nowMs: Date.now(), extraDirs });

    const plain = await run([]);
    const read = new Set(fs.readFileSync(log, 'utf8').split('\n').filter((d) => dirs.includes(d)));
    assert.deepEqual(plain.repos.map((r) => r.path), [dirty, newest, newer], 'uncommitted work first, then the newest commits');
    assert.match(plain.repos[0].status, /a\.txt/);
    const withHint = await run([hinted]);
    assert.ok(withHint.repos.slice(0, 2).some((r) => r.path === hinted), 'a dirty checkout the session log names is shown');
    assert.ok(read.size <= CHECKOUTS / 2, 'git ran in ' + read.size + ' of ' + CHECKOUTS + ' checkouts to show ' + plain.repos.length);
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** The function a main module passes at a named place, run with stand-ins for the names it uses. */
function lift(file, name, scope) {
  const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let found;
  const visit = (n) => {
    if (ts.isCallExpression(n) && n.expression.getText(sf) === name) found = n.arguments[0];
    if (ts.isPropertyAssignment(n) && n.name.getText(sf) === name) found = n.initializer;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  assert.ok(found, name + ' is in ' + file);
  const code = ts.transpileModule('const fn = ' + found.getText(sf) + '; return fn;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(scope), code)(...Object.values(scope));
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

function restartScope(live) {
  const seen = { restarts: [], notes: 0, endNote: null };
  const checkpointRestarts = new Map();
  return { seen, scope: {
    checkpointRestarts,
    holdCheckpointRestart: (id) => { const t = Symbol(id); checkpointRestarts.set(id, t); return t; },
    clearCheckpointRestart: (id) => checkpointRestarts.delete(id),
    switchAgentView: (id) => ({ id, name: id, isGod: false, current: { provider: 'claude', model: 'm' }, walk: [], live }),
    entryLabel: (e) => e.provider + '/' + e.model,
    writeHandoff: () => { seen.notes++; return new Promise((r) => { seen.endNote = r; }); },
    holdForRestart: (_id, started) => started,
    modelSwitcher: { freshRestart: async (id) => { seen.restarts.push(id); return { ok: true }; } },
    hive: { appendLog() {} },
    agentId: 'w', cards: [{ id: 'card-1' }]
  } };
}

for (const [label, file, name, call] of [
  ['a sent-back or answered card', 'src/main/mainEngine.ts', 'hive.setFreshStartHook', (fn) => fn('w', 'card-1')],
  ['a resident jail remount', 'src/main/mainNudges.ts', 'remountRestart', (fn) => fn('/repo')]
]) {
  test('the fresh start for ' + label + ' is queued without waiting for a handoff note', async () => {
    const { seen, scope } = restartScope(true);
    void call(lift(file, name, scope));
    await settle();
    // The switcher writes the note itself when it applies the restart, from the session's last state.
    assert.deepEqual(seen.restarts, ['w']);
    assert.equal(seen.notes, 0, 'the note is written once, by the restart');
  });
}

test('a fresh start for a worker with no session still writes its note, since no restart will', async () => {
  const { seen, scope } = restartScope(false);
  lift('src/main/mainEngine.ts', 'hive.setFreshStartHook', scope)('w', 'card-1');
  await settle();
  assert.equal(seen.notes, 1);
  seen.endNote();
  await settle();
  assert.deepEqual(seen.restarts, ['w']);
});

// Card lo7u6n: a second ask while the first restart is held is dropped, so its escalation is handed to the queued one.
test('an escalation asked while a restart is held re-picks the queued restart; a plain ask does not', () => {
  const { seen, scope } = restartScope(true);
  const repicked = [];
  scope.checkpointRestarts.set('w', Symbol('held'));
  const hook = lift('src/main/mainEngine.ts', 'hive.setFreshStartHook', { ...scope, modelSwitcher: { repickQueued: (id) => repicked.push(id) } });
  hook('w', 'card-1', false);
  assert.deepEqual(repicked, []);
  hook('w', 'card-1', true);
  assert.deepEqual(repicked, ['w']);
  assert.deepEqual(seen.restarts, [], 'no second restart is queued');
});
