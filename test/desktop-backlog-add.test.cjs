'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const backlog = loadTs('src/shared/backlog.ts');
const { DEFAULT_PRIORITY } = loadTs('src/shared/taskPriority.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const REPO_ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

function phoneServer(tasks = [], addOk = true) {
  let handler;
  const originalCreate = http.createServer;
  const originalInterfaces = os.networkInterfaces;
  const added = [];
  const mail = [];
  const deps = {
    token: () => 'secret',
    state: () => ({ agents: [] }),
    tasks: () => ({ tasks }),
    patchTask: () => true,
    addTask: (card) => { added.push(card); return addOk; },
    projects: () => ['PokeCamp', 'WWR'],
    godId: () => 'boss-1',
    sendToGod: (subject, body) => mail.push({ subject, body }),
    enqueue: () => false,
    roots: () => [],
  };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return {
    added,
    mail,
    request(urlPath, body) {
      return new Promise((resolve, reject) => {
        const req = new EventEmitter();
        Object.assign(req, {
          url: urlPath,
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        });
        req.destroy = () => reject(new Error('request destroyed'));
        let status;
        handler(req, {
          writeHead(code) { status = code; },
          end(raw) { try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); } },
        });
        req.emit('data', Buffer.from(JSON.stringify(body ?? {})));
        req.emit('end');
      });
    },
  };
}

// (a) Shared backlog creation validation and card shape

test('shared backlog builder exports limits and validates title, details, and project', () => {
  assert.equal(typeof backlog.buildBacklogCard, 'function', 'buildBacklogCard must be exported from src/shared/backlog.ts');
  assert.equal(backlog.MAX_BACKLOG_TITLE, 200);
  assert.equal(backlog.MAX_BACKLOG_DETAILS, 8000);

  const opts = { validProjects: ['PokeCamp', 'WWR'], godId: 'god', now: '2026-12-01T19:00:00.000Z', rand: () => 'ab12' };

  // Empty / whitespace / non-string title
  for (const title of ['', '   ', null, undefined, 42]) {
    const r = backlog.buildBacklogCard({ title, project: 'PokeCamp' }, opts);
    assert.equal(r.ok, false, `expected failure for title=${JSON.stringify(title)}`);
    assert.equal(r.error, 'Write a title first.');
  }

  // Over-limit title (> 200) vs exact 200
  const overTitle = backlog.buildBacklogCard({ title: 'a'.repeat(201), project: 'PokeCamp' }, opts);
  assert.equal(overTitle.ok, false);
  assert.equal(overTitle.error, 'Title is over 200 characters.');
  assert.equal(backlog.buildBacklogCard({ title: 'a'.repeat(200), project: 'PokeCamp' }, opts).ok, true);

  // Over-limit details (> 8000) vs exact 8000
  const overDetails = backlog.buildBacklogCard({ title: 'Valid', details: 'd'.repeat(8001), project: 'PokeCamp' }, opts);
  assert.equal(overDetails.ok, false);
  assert.equal(overDetails.error, 'Details are over 8000 characters.');
  assert.equal(backlog.buildBacklogCard({ title: 'Valid', details: 'd'.repeat(8000), project: 'PokeCamp' }, opts).ok, true);

  // Missing / invalid project
  for (const project of ['', '   ', 'UnknownProject', null, undefined]) {
    const r = backlog.buildBacklogCard({ title: 'Valid', project }, opts);
    assert.equal(r.ok, false, `expected failure for project=${JSON.stringify(project)}`);
    assert.equal(r.error, 'Pick a project.');
  }
});

test('shared backlog builder creates a shelved card for god with no ASK ME question', () => {
  assert.equal(typeof backlog.buildBacklogCard, 'function');
  const now = '2026-12-01T19:15:30.000Z';
  const withDetails = backlog.buildBacklogCard(
    { title: '  Shelve idea  ', details: '  Keep for next sprint  ', project: ' WWR ' },
    { validProjects: ['PokeCamp', 'WWR'], now, rand: () => 'z9k1' }
  );
  assert.equal(withDetails.ok, true);
  assert.deepEqual(withDetails.card, {
    id: 'backlog-20261201191530-z9k1',
    title: 'Shelve idea',
    description: 'Keep for next sprint',
    assignee: 'god',
    project: 'WWR',
    dependsOn: [],
    priority: DEFAULT_PRIORITY,
    createdAt: now,
    status: 'todo',
    backloggedAt: now,
  });
  assert.equal(backlog.isBacklogged(withDetails.card), true);
  assert.equal('humanQA' in withDetails.card, false);

  const withoutDetails = backlog.buildBacklogCard(
    { title: 'Title only', details: '   ', project: 'PokeCamp' },
    { validProjects: ['PokeCamp'], godId: 'boss-42', now, rand: () => 'q1w2' }
  );
  assert.equal(withoutDetails.ok, true);
  assert.equal('description' in withoutDetails.card, false);
  assert.equal(withoutDetails.card.assignee, 'boss-42');
});

test('adding a built backlog card through HiveManager persists it shelved and wakes nobody', (t) => {
  assert.equal(typeof backlog.buildBacklogCard, 'function');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-desktop-backlog-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  hive.writeTasks([]);

  const built = backlog.buildBacklogCard(
    { title: 'Later refactor', details: 'No rush', project: 'PokeCamp' },
    { validProjects: ['PokeCamp', 'WWR'], godId: 'god', now: '2026-12-01T19:20:00.000Z', rand: () => 'abcd' }
  );
  assert.equal(built.ok, true);
  assert.equal(hive.addTask(built.card), true);

  const saved = hive.tasks().tasks.find((c) => c.id === built.card.id);
  assert.ok(saved, 'card must be persisted in tasks.json');
  assert.equal(saved.status, 'todo');
  assert.ok(saved.backloggedAt);
  assert.equal(saved.backloggedAt, '2026-12-01T19:20:00.000Z');
  assert.equal(saved.assignee, 'god');
  assert.equal(saved.humanQA, undefined);
  assert.equal(backlog.isBacklogged(saved), true);

  // Confirm no mail was queued to any agent inbox.
  const agentsDir = path.join(dir, 'hive', 'agents');
  if (fs.existsSync(agentsDir)) {
    for (const agent of fs.readdirSync(agentsDir)) {
      const inbox = path.join(agentsDir, agent, 'inbox');
      const files = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((f) => f.endsWith('.json')) : [];
      assert.deepEqual(files, [], `unexpected mail in ${agent}/inbox`);
    }
  }
});

test('pickDefaultBacklogProject prefers active project filter when valid', () => {
  assert.equal(typeof backlog.pickDefaultBacklogProject, 'function');
  const valid = ['PokeCamp', 'WWR', 'ChillSeekers'];
  assert.equal(backlog.pickDefaultBacklogProject('WWR', valid, 'PokeCamp'), 'WWR');
  assert.equal(backlog.pickDefaultBacklogProject('Unknown', valid, 'ChillSeekers'), 'ChillSeekers');
  assert.equal(backlog.pickDefaultBacklogProject(null, valid, 'WWR'), 'WWR');
  assert.equal(backlog.pickDefaultBacklogProject(null, valid, ''), 'PokeCamp');
  assert.equal(backlog.pickDefaultBacklogProject(null, [], ''), '');
});

// (b) Phone /api/backlog-add parity with the shared builder

test('phone /api/backlog-add delegates to shared buildBacklogCard with full validation parity', async () => {
  const phoneSrc = read('src/main/phone.ts');
  assert.match(phoneSrc, /buildBacklogCard/, 'src/main/phone.ts must reuse buildBacklogCard from src/shared/backlog.ts');
  assert.doesNotMatch(phoneSrc, /const MAX_NEW_TITLE\s*=/, 'src/main/phone.ts should not duplicate MAX_NEW_TITLE');

  const p = phoneServer();
  const empty = await p.request('/api/backlog-add', { title: '  ', project: 'PokeCamp' });
  assert.deepEqual(empty.body, { ok: false, error: 'Write a title first.' });

  const longTitle = await p.request('/api/backlog-add', { title: 'x'.repeat(201), project: 'PokeCamp' });
  assert.deepEqual(longTitle.body, { ok: false, error: 'Title is over 200 characters.' });

  const longDetails = await p.request('/api/backlog-add', { title: 'Ok', details: 'd'.repeat(8001), project: 'PokeCamp' });
  assert.deepEqual(longDetails.body, { ok: false, error: 'Details are over 8000 characters.' });

  const badProject = await p.request('/api/backlog-add', { title: 'Ok', project: 'NotAProject' });
  assert.deepEqual(badProject.body, { ok: false, error: 'Pick a project.' });
  assert.equal(p.added.length, 0);

  const ok = await p.request('/api/backlog-add', { title: 'Phone idea', details: 'Details', project: 'WWR' });
  assert.equal(ok.body.ok, true);
  assert.match(ok.body.id, /^backlog-\d{14}-[a-z0-9]+$/);
  assert.equal(p.added.length, 1);
  assert.equal(p.added[0].status, 'todo');
  assert.ok(p.added[0].backloggedAt);
  assert.equal(p.added[0].assignee, 'boss-1');
  assert.equal(p.added[0].priority, DEFAULT_PRIORITY);
  assert.deepEqual(p.added[0].dependsOn, []);
  assert.ok(Date.parse(p.added[0].backloggedAt) > 0);
  assert.equal(p.mail.length, 0, 'phone backlog-add must not wake any agent');
});

// (c) Desktop IPC and BacklogTab wiring

test('main process and preload expose desktop backlog-add and valid projects IPC', () => {
  const mainSrc = indexSource();
  const preloadSrc = read('src/preload/index.ts');

  assert.match(mainSrc, /ipcMain\.handle\(\s*['"]hive:projects['"]/, 'main must handle hive:projects');
  assert.match(mainSrc, /ipcMain\.handle\(\s*['"]hive:addBacklogItem['"]/, 'main must handle hive:addBacklogItem');
  assert.match(mainSrc, /buildBacklogCard/, 'main hive:addBacklogItem must use shared buildBacklogCard');

  assert.match(preloadSrc, /hiveProjects\s*:/, 'preload must expose hiveProjects');
  assert.match(preloadSrc, /ipcRenderer\.invoke\(\s*['"]hive:projects['"]\s*\)/);
  assert.match(preloadSrc, /hiveAddBacklogItem\s*:/, 'preload must expose hiveAddBacklogItem');
  assert.match(preloadSrc, /ipcRenderer\.invoke\(\s*['"]hive:addBacklogItem['"]\s*,/);
});
