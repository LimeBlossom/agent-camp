'use strict';
// Card task-20261208215039-2463: a Camp build never waits on telemetry, a stuck build fails loudly, a skipped build is visible.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { CampBuildQueue } = loadTs('src/main/campBuildQueue.ts');
const settleMs = 20;
// Long enough for any loaded host; only a broken build ever waits this out.
const outcomeDeadlineMs = 20_000;

async function waitForFile(file) {
  const deadline = Date.now() + outcomeDeadlineMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} never appeared`);
    await new Promise(r => setTimeout(r, 10));
  }
}

// A killed process can still read as running for a moment: the queue's close fires once its pipes are released,
// before the kernel makes it a zombie. Poll until it stops, failing only past the outcome deadline.
async function waitUntilDead(pid) {
  const deadline = Date.now() + outcomeDeadlineMs;
  while (stillRuns(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise(r => setTimeout(r, 10));
  }
  return true;
}

// Dead means no such process, or a zombie its new parent has not reaped yet: either way it no longer runs.
function stillRuns(pid) {
  let stat;
  try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

function repoWithTip(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-bound-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
  git('init', '-b', 'lime/local');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'base');
  const advance = () => {
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'next');
    return git('rev-parse', 'refs/heads/lime/local');
  };
  return { root, repo, installDir: path.join(root, 'install'), tip: () => git('rev-parse', 'refs/heads/lime/local'), advance };
}

// attempts counts builds as the queue starts them, before bash runs: a bound that fires before the script gets
// going still counts. extra keeps its getters, so a test can hand the retry a different bound.
function queue(f, buildScript, extra = {}) {
  const events = [];
  const mail = [];
  const attempts = { n: 0 };
  const options = {
    repo: f.repo, installDir: f.installDir, settleMs,
    buildScript: async () => { attempts.n++; return typeof buildScript === 'function' ? buildScript(attempts.n) : buildScript; },
    log: e => events.push(e), mailBoss: (subject, body) => mail.push({ subject, body })
  };
  Object.defineProperties(options, Object.getOwnPropertyDescriptors(extra));
  return { q: new CampBuildQueue(options), events, mail, attempts };
}

test('local-build.sh exports TUNNELMOLE_TELEMETRY=0 for every build path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'local-build.sh'), 'utf8');
  assert.match(src, /^export TUNNELMOLE_TELEMETRY=0$/m);
});

test('the build process env carries TUNNELMOLE_TELEMETRY=0', async t => {
  const f = repoWithTip(t);
  const out = path.join(f.root, 'env.txt');
  const { q } = queue(f, 'echo "$TUNNELMOLE_TELEMETRY" > "' + out + '"\n');
  await q.poll(0);
  await q.poll(settleMs + 1);
  assert.equal(fs.readFileSync(out, 'utf8').trim(), '0');
});

test('a build that never exits is killed at the bound, retried once, then logs build-error and mails once', async t => {
  const f = repoWithTip(t);
  const pidFile = path.join(f.root, 'pid');
  const { q, events, mail, attempts } = queue(f, 'sleep 600 &\necho $! >> "' + pidFile + '"\nwait\n', { buildTimeoutMs: 300, loadPerCore: () => 0 });
  await q.poll(0);
  await q.poll(settleMs + 1);
  assert.equal(mail.length, 0);
  assert.equal(events.at(-1).kind, 'build-retry-scheduled');
  await q.poll(settleMs + 2);
  assert.equal(attempts.n, 2);
  const err = events.filter(e => e.kind === 'build-error');
  assert.equal(err.length, 1);
  assert.match(err[0].tail, /build bound/);
  assert.equal(mail.length, 1);
  // The bound runs from spawn, so a loaded host can kill an attempt before bash records its pid (no file, or a
  // half-written line). The close that settled the build waited on the pipes the sleep held, so every pid that
  // was recorded is dying; waitUntilDead gives it until the outcome deadline to finish.
  const pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').split('\n').filter(l => /^\d+$/.test(l)).map(Number) : [];
  if (pids.length === 0) t.diagnostic('neither attempt recorded its pid before the bound; the group kill went unchecked');
  for (const pid of pids) assert.equal(await waitUntilDead(pid), true, `sleep ${pid} outlived the build bound`);
});

test('exit 75 logs build-skipped with the sha and reason', async t => {
  const f = repoWithTip(t);
  const { q, events } = queue(f, 'exit 75\n');
  await q.poll(0);
  await q.poll(settleMs + 1);
  assert.deepEqual(events, [{ kind: 'build-skipped', sha: f.tip(), reason: 'tip moved' }]);
});

test('exit 76 logs build-skipped already installed', async t => {
  const f = repoWithTip(t);
  const { q, events } = queue(f, 'exit 76\n');
  await q.poll(0);
  await q.poll(settleMs + 1);
  assert.deepEqual(events, [{ kind: 'build-skipped', sha: f.tip(), reason: 'already installed' }]);
});

test('a merge mid-build lets the build finish and install, then builds the new tip', async t => {
  const f = repoWithTip(t);
  const marks = path.join(f.root, 'marks');
  const script = 'echo "$3" >> "' + marks + '"\nsleep 3\nexit 0\n';
  const { q, events } = queue(f, script, { buildTimeoutMs: outcomeDeadlineMs });
  const built = f.tip();
  await q.poll(0);
  const first = q.poll(settleMs + 1);
  await waitForFile(marks);
  const next = f.advance();
  await q.poll(settleMs + 2);
  await first;
  assert.deepEqual(events.map(e => [e.kind, e.sha]), [['build-done', built]]);
  await q.poll(1000);
  await q.poll(1000 + settleMs + 1);
  assert.deepEqual(fs.readFileSync(marks, 'utf8').trim().split('\n'), [built, next]);
  assert.deepEqual(events.at(-1), { kind: 'build-done', sha: next, path: events.at(-1).path });
});

test('a rewind mid-build cancels the build lime/local no longer contains', async t => {
  const f = repoWithTip(t);
  const base = f.tip();
  const stale = f.advance();
  const started = path.join(f.root, 'started');
  const script = ': > "' + started + '"\nsleep 600 &\nwait\nexit 0\n';
  const { q, events } = queue(f, script, { buildTimeoutMs: outcomeDeadlineMs });
  await q.poll(0);
  const first = q.poll(settleMs + 1);
  await waitForFile(started);
  execFileSync('git', ['-C', f.repo, 'update-ref', 'refs/heads/lime/local', base]);
  await q.poll(settleMs + 2);
  await first;
  assert.deepEqual(events.map(e => [e.kind, e.sha]), [['build-skipped', stale]]);
});

test('a build killed at the bound waits for the load to drop, then retries and succeeds without mailing', async t => {
  const f = repoWithTip(t);
  // The first attempt hangs and meets the 300 ms bound; the retry exits at once with room to spare on a loaded host.
  let load = 4;
  const { q, events, mail, attempts } = queue(f, n => n === 1 ? 'sleep 600 & wait\n' : 'exit 0\n', {
    get buildTimeoutMs() { return attempts.n === 1 ? 300 : outcomeDeadlineMs; }, loadPerCore: () => load
  });
  await q.poll(0);
  await q.poll(settleMs + 1);
  assert.equal(q.status(settleMs + 2).state, 'queued');
  await q.poll(settleMs + 2);
  assert.equal(attempts.n, 1, 'no retry while loaded');
  load = 0.2;
  await q.poll(settleMs + 3);
  assert.equal(attempts.n, 2);
  assert.equal(mail.length, 0);
  assert.equal(events.at(-1).kind, 'build-done');
  assert.equal(q.status(settleMs + 4).state, 'idle');
  await q.poll(settleMs + 5);
  assert.equal(attempts.n, 2, 'success is not rebuilt');
});

test('a loaded box retries after the max wait anyway', async t => {
  const f = repoWithTip(t);
  const { q, attempts } = queue(f, 'sleep 600 & wait\n', { buildTimeoutMs: 300, loadPerCore: () => 9, retryMaxWaitMs: 1000 });
  await q.poll(0);
  await q.poll(settleMs + 1);
  await q.poll(500);
  assert.equal(attempts.n, 1);
  await q.poll(settleMs + 1 + 1000);
  assert.equal(attempts.n, 1, 'the wait runs from the kill, not the build start');
  await q.poll(settleMs + 1 + 300 + 1000);
  assert.equal(attempts.n, 2);
});
