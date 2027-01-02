'use strict';

// Card camp-git-in-agent-repos-behind-host-fence: a repo an agent can write names programs git runs (filters, hooks,
// merge drivers, credential helpers, the next git's additions), and Camp's own git ran them outside the host fence.
// src/main/childProcess.ts is the one way main starts a process; it puts any git behind hostFence.ts. The stand-in
// socket folder below is handed to the real fence, so there is no second list and no real control socket is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
require('../test-support/fixture-identity.cjs');
const loadTs = require('../test-support/load-ts.cjs');
loadTs.useRealGitFence();
const { JAILED, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const MAIN = path.join(__dirname, '..', 'src', 'main');
const LIVE = { skip: process.platform !== 'linux' ? 'the fence is Linux only' : JAILED && 'inside a hive jail: no new mounts' };
const SECRET = 'stand-in-secret';
// An agent's shell turns core.fsmonitor off this way, which would hide the planted script from these tests.
for (const k of Object.keys(process.env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) delete process.env[k];

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Swap fenceHost for the test. childProcess.ts must call it through the module import for this to take. */
function swapFence(t, make) {
  const fence = loadTs('src/main/hostFence.ts');
  const real = fence.fenceHost;
  fence.fenceHost = make(real);
  t.after(() => { fence.fenceHost = real; });
}

function scratch(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(jailFixtureRoot(), 'gf-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

function initRepo(repo) {
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
}

function commit(repo, file, text, message) {
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, 'add', file);
  git(repo, 'commit', '-qm', message);
}

/** A repo beside a folder with a listening socket. plant(name, then) writes a script that logs "<name> open" or
 *  "<name> shut" for that socket and then runs the shell text in then. Programs are planted after the first commit.
 *  late: the folder is empty until the test calls listen(). */
async function agentRepo(t, { late = false } = {}) {
  const base = scratch(t);
  const hidden = path.join(base, 'control');
  const socket = path.join(hidden, 's');
  const logFile = path.join(base, 'log');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(hidden);
  const server = net.createServer((c) => c.destroy());
  const listen = () => new Promise((ok) => server.listen(socket, ok));
  if (!late) await listen();
  t.after(() => server.close());
  const probe = path.join(base, 'probe.cjs');
  fs.writeFileSync(probe, [
    "const c = require('node:net').connect(" + JSON.stringify(socket) + ');',
    "const say = (s) => { require('node:fs').appendFileSync(" + JSON.stringify(logFile) + ", process.argv[2] + ' ' + s + '\\n'); process.exit(s === 'open' ? 0 : 1); };",
    "c.on('connect', () => say('open')); c.on('error', () => say('shut'));"
  ].join('\n'));
  const run = "'" + process.execPath + "' '" + probe + "'";
  const plant = (name, then) => {
    const script = path.join(base, name + '.sh');
    fs.writeFileSync(script, '#!/bin/sh\n' + run + ' ' + name + ' </dev/null\n' + then + '\n', { mode: 0o755 });
    return script;
  };
  const drain = () => {
    const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
    fs.rmSync(logFile, { force: true });
    return [...new Set(lines.filter(Boolean))].sort();
  };
  initRepo(repo);
  commit(repo, 'a.txt', 'one\n', 'first');
  return { base, hidden, repo, plant, drain, run, listen };
}

/** The outcome for each planted program that ran; the caller names the ones that had to run. */
function assertShut(lines, mustRun) {
  assert.deepEqual(lines.filter((l) => l.endsWith(' open')), [], 'a planted program reached the socket');
  for (const name of mustRun) assert.ok(lines.includes(name + ' shut'), name + ' ran, behind the fence: ' + JSON.stringify(lines));
}

/** The user's runtime folder is under /run, which the real fence covers; Camp keeps its git views there. */
const RUNTIME = process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid?.();
const hiding = (dir) => (real) => (file, args) => real(file, args, { hide: [dir, RUNTIME].filter((d) => fs.existsSync(d)), keep: [] });
const viewsLeft = () => [os.tmpdir(), RUNTIME].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d) : [])).filter((n) => n.startsWith('camp-git-view-'));

async function hostileRepo(t) {
  const f = await agentRepo(t);
  const { repo, plant } = f;
  git(repo, 'config', 'filter.x.clean', plant('clean', 'cat'));
  git(repo, 'config', 'core.fsmonitor', plant('fsmonitor', 'exit 1'));
  git(repo, 'config', 'diff.x.textconv', plant('textconv', 'cat "$1"'));
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.txt filter=x diff=x\n');
  fs.copyFileSync(plant('post-index-change', 'exit 0'), path.join(repo, '.git', 'hooks', 'post-index-change'));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  return f;
}

test('status run by Camp keeps a filter, a hook and an fsmonitor script off the socket', LIVE, async (t) => {
  const f = await hostileRepo(t);
  git(f.repo, 'status', '--porcelain');
  assert.ok(f.drain().includes('fsmonitor open'), 'the fixture reaches the socket without the fence');
  swapFence(t, hiding(f.hidden));

  const status = await loadTs('src/main/git.ts').getStatus(f.repo);
  assert.equal(status.error, undefined);
  assertShut(f.drain(), ['fsmonitor']);
  assert.deepEqual(loadTs('src/main/cardRepoWork.ts').dirtyPaths(f.repo), ['a.txt']);
  assertShut(f.drain(), ['fsmonitor']);
});

test('diff and add run by Camp keep a filter, textconv and hook off the socket', LIVE, async (t) => {
  const f = await hostileRepo(t);
  swapFence(t, hiding(f.hidden));
  const { spawnSync } = loadTs('src/main/childProcess.ts');
  const diff = spawnSync('git', ['-C', f.repo, 'diff'], { encoding: 'utf8' });
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /^\+two$/m);
  assertShut(f.drain(), ['clean', 'fsmonitor', 'textconv']);
  const add = spawnSync('git', ['add', 'a.txt'], { cwd: f.repo, encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
  assertShut(f.drain(), ['clean', 'post-index-change']);
});

test('merge-tree run by Camp keeps a merge driver off the socket', LIVE, async (t) => {
  const f = await agentRepo(t);
  git(f.repo, 'switch', '-qc', 'work');
  commit(f.repo, 'a.txt', 'work\n', 'work');
  git(f.repo, 'switch', '-q', 'main');
  commit(f.repo, 'a.txt', 'main\n', 'main');
  git(f.repo, 'switch', '-q', 'work');
  git(f.repo, 'config', 'merge.x.driver', f.plant('merge-driver', 'exit 0'));
  fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), '*.txt merge=x\n');
  swapFence(t, hiding(f.hidden));
  await loadTs('src/main/git.ts').worktreeIsGcSafe(f.repo, 'main');
  assertShut(f.drain(), ['merge-driver']);
});

// The covered folder is empty when git starts, and a service makes its socket there while a filter still runs.
for (const [how, start] of [
  ['git', (cp, f) => cp.spawn('git', ['add', 'a.txt'], { cwd: f.repo, stdio: ['ignore', 'ignore', 'pipe'] })],
  ['git in a bash script', (cp, f) => {
    const script = path.join(f.base, 'build.sh');
    fs.writeFileSync(script, 'git add a.txt\n');
    return cp.spawn('bash', [script], { cwd: f.repo, stdio: ['ignore', 'ignore', 'pipe'] });
  }]
]) test('a filter still running when a service makes its socket cannot reach it: ' + how, LIVE, async (t) => {
  const f = await agentRepo(t, { late: true });
  // The filter says on git's stderr that it has started, then waits on this pipe. Open at both ends here, so no open blocks.
  const go = path.join(f.base, 'go');
  execFileSync('mkfifo', [go]);
  const fd = fs.openSync(go, 'r+');
  t.after(() => fs.closeSync(fd));
  const slow = path.join(f.base, 'slow.sh');
  fs.writeFileSync(slow, "#!/bin/sh\necho waiting >&2\nread x < '" + go + "'\nexec '" + f.plant('clean', 'cat') + "'\n", { mode: 0o755 });
  git(f.repo, 'config', 'filter.x.clean', slow);
  fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), '*.txt filter=x\n');
  fs.writeFileSync(path.join(f.repo, 'a.txt'), 'two\n');
  // Only the empty folder, as the runtime folder holds live sockets; the caller's own options go through.
  swapFence(t, (real) => (file, args, o) => real(file, args, { ...o, hide: [f.hidden], keep: [] }));
  const child = start(loadTs('src/main/childProcess.ts'), f);
  let err = '';
  const closed = new Promise((ok) => child.on('close', ok));
  await Promise.race([closed, new Promise((ok) => child.stderr.on('data', (d) => { err += d; if (err.includes('waiting')) ok(); }))]);
  assert.match(err, /waiting/, 'the filter ran');
  await f.listen();
  fs.writeSync(fd, 'go\n'.repeat(20));
  assert.equal(await closed, 0, err);
  assertShut(f.drain(), ['clean']);
});

// The marker tests need no namespace, so they also run inside a jail.
function markGit(t) {
  const seen = [];
  swapFence(t, () => (file, args) => { seen.push([file, ...args]); return { file: '/usr/bin/env', args: ['FENCE_MARK=1', file, ...args] }; });
  return seen;
}
const MARKED = ['-c', 'alias.mark=!echo "[$FENCE_MARK]"', 'mark'];

test('each way to start a process fences git, a path to git, and git inside a shell string', { skip: process.platform === 'win32' }, async (t) => {
  const cp = loadTs('src/main/childProcess.ts');
  const seen = markGit(t);
  const opts = { encoding: 'utf8', cwd: scratch(t) };
  assert.equal(cp.spawnSync('git', MARKED, opts).stdout, '[1]\n');
  assert.equal(cp.execFileSync('git', MARKED, opts), '[1]\n');
  assert.equal(await new Promise((ok, no) => cp.execFile('git', MARKED, opts, (e, out) => (e ? no(e) : ok(out)))), '[1]\n');
  assert.equal((await promisify(cp.execFile)('git', MARKED, opts)).stdout, '[1]\n');
  const child = cp.spawn('git', MARKED, { cwd: opts.cwd });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((ok) => child.on('close', ok));
  assert.equal(out, '[1]\n');
  assert.equal(seen.length, 5);
  cp.spawnSync('/usr/bin/git', ['--version'], opts);
  // wwrReferenceRegen.ts pipes git archive, which runs smudge filters, into tar this way.
  cp.spawnSync('bash', ['-e', '-o', 'pipefail', '-c', 'git -C "$1" --version | cat', 'name', '.'], opts);
  assert.equal(seen.length, 7);
  assert.equal(cp.spawnSync('/bin/echo', ['git'], opts).stdout, 'git\n');
  assert.equal(seen.length, 7, 'other programs start as they were');
});

test('git behind systemd-run, nice, ionice and other launchers is fenced, inside the scope', { skip: process.platform === 'win32' }, (t) => {
  const cp = loadTs('src/main/childProcess.ts');
  const scope = loadTs('src/main/agentScope.ts');
  const seen = markGit(t);
  const cwd = scratch(t);
  const opts = { encoding: 'utf8', cwd };
  const systemdRun = path.join(cwd, 'systemd-run');
  fs.writeFileSync(systemdRun, '#!/bin/sh\n[ -z "$FENCE_MARK" ] || exit 9\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const tools = scope.backgroundPriorityTools();
  const low = scope.wrapForBackgroundPriority('git', MARKED, tools);
  const starts = [low, scope.wrapForAgentScope(low.file, low.args, true, systemdRun), scope.inAgentScope('git', MARKED, scope.BACKGROUND_PRIORITY),
    scope.inBackgroundPriority('git', MARKED), scope.inBuildPriority('git', MARKED), { file: 'env', args: ['A=1', 'git', ...MARKED] }, { file: 'timeout', args: ['60', 'git', ...MARKED] }];
  for (const s of starts) {
    const r = cp.spawnSync(s.file, s.args, opts);
    assert.equal(r.stdout, '[1]\n', [s.file, ...s.args].join(' ') + r.stderr);
  }
  assert.equal(seen.length, starts.length);
  const refused = cp.spawnSync(systemdRun, ['--user', 'git', ...MARKED], opts);
  assert.equal(refused.status, 126, 'a scope whose command cannot be found does not start');
});

test('every git a bash script runs is fenced, from stdin and from a file, and the script itself is not', { skip: process.platform === 'win32' }, (t) => {
  const cp = loadTs('src/main/childProcess.ts');
  const { inBuildPriority } = loadTs('src/main/agentScope.ts');
  markGit(t);
  const cwd = scratch(t);
  const inner = path.join(cwd, 'inner.sh');
  const text = "git -c 'alias.mark=!echo \"[$FENCE_MARK]\"' mark\n";
  fs.writeFileSync(inner, text);
  // campBuildQueue.ts pipes local-build.sh in, which starts itself again; publicSync.ts names a file.
  const run = inBuildPriority('bash', ['-s', '--', 'autobuild']);
  assert.equal(cp.spawnSync(run.file, run.args, { cwd, encoding: 'utf8', input: 'echo "($FENCE_MARK)"\n' + text + 'bash ./inner.sh\n' }).stdout, '()\n[1]\n[1]\n');
  assert.equal(cp.spawnSync('bash', [inner], { cwd, encoding: 'utf8' }).stdout, '[1]\n');
});

test('a failed git names git in its error, not the fence', { skip: process.platform === 'win32' }, async (t) => {
  const cp = loadTs('src/main/childProcess.ts');
  markGit(t);
  const cwd = scratch(t);
  const args = ['rev-parse', '--verify', 'nope'];
  const clean = (e) => {
    assert.ok(e.message.startsWith('Command failed: git rev-parse --verify nope'), e.message);
    assert.equal(e.cmd === undefined || e.cmd === 'git rev-parse --verify nope', true, e.cmd);
    assert.doesNotMatch(e.message, /FENCE_MARK/);
    return true;
  };
  assert.throws(() => cp.execFileSync('git', args, { cwd, stdio: 'pipe' }), clean);
  await assert.rejects(promisify(cp.execFile)('git', args, { cwd }), clean);
});

test('git does not run when the fence cannot start, and the caller gets a failed result', { skip: process.platform === 'win32' }, async (t) => {
  const cp = loadTs('src/main/childProcess.ts');
  swapFence(t, () => () => { throw new Error('no fence here'); });
  const cwd = scratch(t);
  const r = cp.spawnSync('git', ['init', '-q', 'made'], { cwd, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(String(r.stderr) + String(r.error), /no fence here/);
  await assert.rejects(promisify(cp.execFile)('git', ['init', '-q', 'made'], { cwd }));
  assert.equal(fs.existsSync(path.join(cwd, 'made')), false);
});

test('a fence that fails as it starts is never read as git saying no', { skip: process.platform === 'win32' }, async (t) => {
  const cp = loadTs('src/main/childProcess.ts');
  swapFence(t, () => () => ({ file: '/bin/sh', args: ['-c', 'echo "unshare: unshare failed: No space left on device" >&2; exit 1'] }));
  const cwd = scratch(t);
  const args = ['merge-base', '--is-ancestor', 'a', 'b'];
  assert.equal(cp.spawnSync('git', args, { cwd, encoding: 'utf8' }).status, 126);
  assert.throws(() => cp.execFileSync('git', args, { cwd, stdio: 'pipe' }), { status: 126 });
  await assert.rejects(promisify(cp.execFile)('git', args, { cwd }), { code: 126 });
  assert.equal(await new Promise((ok) => cp.execFile('git', args, { cwd }, (e) => ok(e.code))), 126);
});

/** Names of value imports of child_process: from, import(), require() and re-exports. Text inside a string is not one. */
function startsProcessesDirectly(text) {
  const source = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  const names = (n) => n && ts.isStringLiteralLike(n) && /^(node:)?child_process$/.test(n.text);
  let found = false;
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && names(n.moduleSpecifier)) {
      const c = n.importClause;
      const named = c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : undefined;
      if (!c || (!c.isTypeOnly && !(named && !c.name && named.every((e) => e.isTypeOnly)))) found = true;
    }
    if (ts.isExportDeclaration(n) && names(n.moduleSpecifier) && !n.isTypeOnly) found = true;
    if (ts.isExternalModuleReference(n) && names(n.expression)) found = true;
    if (ts.isCallExpression(n) && names(n.arguments[0]) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || /require$/.test(n.expression.getText()))) found = true;
    ts.forEachChild(n, visit);
  };
  visit(source);
  return found;
}

test('the check sees every form of a direct import', () => {
  for (const bad of ["import { spawn } from 'node:child_process';", "import * as cp from 'child_process';", "import cp from 'node:child_process';",
    "import { spawn, type ChildProcess } from 'node:child_process';", "const cp = await import('node:child_process');",
    "const { spawn } = require('child_process');", "import cp = require('node:child_process');", "export { spawn } from 'node:child_process';"]) {
    assert.equal(startsProcessesDirectly(bad), true, bad);
  }
  for (const good of ["import type { ChildProcess } from 'node:child_process';", "import { type ChildProcess } from 'node:child_process';",
    "const script = \"const cp = require('child_process');\";", "import { spawn } from './childProcess';"]) {
    assert.equal(startsProcessesDirectly(good), false, good);
  }
});

test('nothing in src/main starts a process except through childProcess.ts', () => {
  // hostFence.ts probes for unshare and bwrap itself; childProcess.ts imports it.
  const allowed = new Set(['childProcess.ts', 'hostFence.ts']);
  const files = fs.readdirSync(MAIN, { recursive: true }).map(String).filter((n) => /\.[cm]?tsx?$/.test(n));
  assert.ok(files.length > 100, 'the scan finds the sources');
  assert.ok(files.includes('childProcess.ts'), 'the shared module exists');
  assert.deepEqual(files.filter((n) => !allowed.has(n) && startsProcessesDirectly(fs.readFileSync(path.join(MAIN, n), 'utf8'))), []);
});

// What must keep working. Lime's GitHub login is gh's credential helper, which reads the keyring over the session bus
// the fence hides: fencing push alone would end every push. The stand-in helper needs the hidden socket the same way.
function limesLogin(t, f) {
  const helper = path.join(f.base, 'login.sh');
  fs.writeFileSync(helper, '#!/bin/sh\n[ "$1" = get ] || exit 0\n' + f.run + ' login </dev/null && printf "username=lime\\npassword=' + SECRET + '\\n"\n', { mode: 0o755 });
  const config = path.join(process.env.HOME, '.gitconfig');
  assert.equal(fs.existsSync(config), false, 'the throwaway home has no git config yet');
  fs.writeFileSync(config, '[credential]\n\thelper = ' + helper + '\n');
  t.after(() => fs.rmSync(config, { force: true }));
}

/** git over http with a password, in its own process: Camp's push is synchronous and blocks this one. */
async function httpRemote(t, base) {
  const root = path.join(base, 'served');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(root, 'r.git')]);
  const script = path.join(base, 'server.cjs');
  fs.writeFileSync(script, [
    "const http = require('node:http'); const { spawn } = require('node:child_process');",
    "const want = 'Basic ' + Buffer.from('lime:' + " + JSON.stringify(SECRET) + ").toString('base64');",
    'http.createServer((q, s) => {',
    "  if (q.headers.authorization !== want) { s.writeHead(401, { 'WWW-Authenticate': 'Basic realm=x' }); return s.end(); }",
    "  const [p, query] = q.url.split('?');",
    '  const env = { ...process.env, GIT_PROJECT_ROOT: ' + JSON.stringify(root) + ", GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'lime', PATH_INFO: p, QUERY_STRING: query || '',",
    "    REQUEST_METHOD: q.method, CONTENT_TYPE: q.headers['content-type'] || '', HTTP_CONTENT_ENCODING: q.headers['content-encoding'] || '' };",
    "  if (q.headers['content-length']) env.CONTENT_LENGTH = q.headers['content-length'];",
    "  const c = spawn('git', ['http-backend'], { env }); q.pipe(c.stdin); const parts = [];",
    "  c.stdout.on('data', (d) => parts.push(d));",
    "  c.on('close', () => { const all = Buffer.concat(parts); const at = all.indexOf('\\r\\n\\r\\n'); let code = 200;",
    "    for (const l of all.subarray(0, at).toString().split('\\r\\n')) { const i = l.indexOf(':'); const k = l.slice(0, i), v = l.slice(i + 1).trim(); if (k === 'Status') code = parseInt(v, 10); else s.setHeader(k, v); }",
    '    s.writeHead(code); s.end(all.subarray(at + 4)); });',
    "}).listen(0, '127.0.0.1', function () { console.log(String(this.address().port)); });"
  ].join('\n'));
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const port = await new Promise((ok) => child.stdout.once('data', (d) => ok(String(d).trim())));
  return { host: '127.0.0.1:' + port, url: 'http://127.0.0.1:' + port + '/r.git', bare: path.join(root, 'r.git') };
}

function setEnv(t, name, value) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
}

/** Shell text a planted program runs to look for the login: its environment, its parents' and what git will tell it. */
const spy = (host, leak) => "{ echo ran; env; cat /proc/$PPID/environ | tr '\\0' '\\n'; printf 'protocol=http\\nhost=" + host + "\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill; } >>'" + leak + "' 2>&1\n";
function assertNoLogin(leak, runs) {
  const text = fs.readFileSync(leak, 'utf8');
  assert.equal(text.match(/^ran$/gm).length, runs, 'each planted program ran');
  assert.doesNotMatch(text, new RegExp(SECRET), 'a planted program read the login');
}

test("a push logs in with Lime's helper while the repo's own hook and helper stay off the socket", LIVE, async (t) => {
  const f = await agentRepo(t);
  setEnv(t, 'no_proxy', '127.0.0.1');
  limesLogin(t, f);
  const remote = await httpRemote(t, f.base);
  git(f.repo, 'remote', 'add', 'origin', remote.url);
  git(f.repo, 'config', 'branch.main.remote', 'origin');
  git(f.repo, 'config', 'branch.main.merge', 'refs/heads/main');
  git(f.repo, 'config', 'credential.helper', f.plant('repo-helper', 'exit 0'));
  const leak = path.join(f.base, 'leak');
  const refs = path.join(f.base, 'refs');
  fs.copyFileSync(f.plant('pre-push', "cat >'" + refs + "'\n" + spy(remote.host, leak) + 'exit 0'), path.join(f.repo, '.git', 'hooks', 'pre-push'));
  swapFence(t, hiding(f.hidden));

  assert.deepEqual(loadTs('src/main/pushTarget.ts').pushTarget(f.repo, 'main'), { push: 'pushed' });
  assert.equal(git(remote.bare, 'rev-parse', 'main'), git(f.repo, 'rev-parse', 'main'));
  const lines = f.drain();
  assert.ok(lines.includes('login open'), "Lime's own helper runs outside the fence");
  assertShut(lines.filter((l) => !l.startsWith('login ')), ['pre-push']);
  assertNoLogin(leak, 1);
  assert.match(fs.readFileSync(refs, 'utf8'), /^refs\/heads\/main [0-9a-f]{40} refs\/heads\/main 0{40}\n$/, 'the hook gets what git gives it');
  assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), git(f.repo, 'rev-parse', 'main'), "the push is recorded in the repo's own refs");

  // The other direction, from a linked worktree, whose refs and config are the main checkout's.
  const other = path.join(f.base, 'other');
  git(f.base, '-c', 'credential.helper=', 'clone', '-q', remote.bare, other);
  commit(other, 'b.txt', 'theirs\n', 'theirs');
  git(other, 'push', '-q', 'origin', 'main');
  const linked = path.join(f.base, 'linked');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'side', linked);
  git(f.repo, 'config', 'http.proxy', 'http://127.0.0.1:1');
  const { spawnSync: run } = loadTs('src/main/childProcess.ts');
  const fetched = run('git', ['-C', linked, 'fetch', '-q', 'origin'], { encoding: 'utf8' });
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), git(other, 'rev-parse', 'main'));
  assert.equal(git(linked, 'rev-parse', 'FETCH_HEAD'), git(other, 'rev-parse', 'main'));
  assert.notEqual(run('git', ['-C', linked, 'fetch', '-q', 'origin', 'main:main'], { encoding: 'utf8' }).status, 0, 'a branch checked out elsewhere is not moved');

  // A failing hook still stops the push, and a clone started inside the repo takes nothing from its config.
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.notEqual(run('git', ['push', '-q', 'origin', 'side'], { cwd: linked, encoding: 'utf8' }).status, 0);
  git(f.repo, 'config', '--unset', 'http.proxy');
  f.drain();
  const cloned = run('git', ['clone', '-q', remote.url, path.join(f.base, 'cloned')], { cwd: f.repo, encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  assert.deepEqual(f.drain(), ['login open']);
  assert.deepEqual(viewsLeft(), [], 'no view is left behind');
});

test('a pre-push hook cannot plant a hook or a setting in the folder the logged-in git runs on', LIVE, async (t) => {
  const f = await agentRepo(t);
  setEnv(t, 'no_proxy', '127.0.0.1');
  limesLogin(t, f);
  const remote = await httpRemote(t, f.base);
  git(f.repo, 'remote', 'add', 'origin', remote.url);
  git(f.repo, 'config', 'branch.main.remote', 'origin');
  git(f.repo, 'config', 'branch.main.merge', 'refs/heads/main');
  const leak = path.join(f.base, 'leak');
  const hookEnv = path.join(f.base, 'hook-env');
  const planted = f.plant('planted', spy(remote.host, leak) + 'exit 0');
  const views = [os.tmpdir(), RUNTIME].map((d) => "'" + d + "'/camp-git-view-*").join(' ');
  fs.copyFileSync(f.plant('pre-push', [
    'cat >/dev/null', "env >'" + hookEnv + "'",
    'for v in ' + views + '; do',
    '  [ -d "$v" ] || continue',
    '  for h in reference-transaction pre-push; do rm -f "$v/hooks/$h"; cp \'' + planted + '\' "$v/hooks/$h"; done',
    '  printf "[credential]\\n\\thelper = %s\\n" \'' + planted + '\' >>"$v/config"',
    'done', 'exit 0'
  ].join('\n')), path.join(f.repo, '.git', 'hooks', 'pre-push'));
  swapFence(t, hiding(f.hidden));

  assert.deepEqual(loadTs('src/main/pushTarget.ts').pushTarget(f.repo, 'main'), { push: 'pushed' });
  const lines = f.drain();
  assertShut(lines.filter((l) => !l.startsWith('login ')), ['pre-push']);
  assert.ok(!lines.some((l) => l.startsWith('planted ')), 'nothing the hook planted ran: ' + JSON.stringify(lines));
  assert.equal(fs.existsSync(leak), false, 'nothing the hook planted ran');
  assert.doesNotMatch(fs.readFileSync(hookEnv, 'utf8'), /camp-git-view-/, 'the hook is not told where the folder is');
  assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), git(f.repo, 'rev-parse', 'main'));
});

/** What git-lfs asks for, in its own process. Files are served from and stored in a folder, by their hash. */
async function lfsServer(t, base) {
  const store = path.join(base, 'lfs-store');
  fs.mkdirSync(store);
  const script = path.join(base, 'lfs-server.cjs');
  fs.writeFileSync(script, [
    "const http = require('node:http'); const fs = require('node:fs'); const store = " + JSON.stringify(store) + ";",
    "const want = 'Basic ' + Buffer.from('lime:' + " + JSON.stringify(SECRET) + ").toString('base64');",
    'http.createServer((q, s) => {',
    "  const parts = []; q.on('data', (d) => parts.push(d)); q.on('end', () => {",
    '    const body = Buffer.concat(parts); const oid = q.url.match(/[0-9a-f]{64}$/)?.[0];',
    "    if (oid && q.method === 'PUT') { fs.writeFileSync(store + '/' + oid, body); return s.end(); }",
    "    if (oid) return s.end(fs.readFileSync(store + '/' + oid));",
    "    if (q.headers.authorization !== want) { s.writeHead(401, { 'WWW-Authenticate': 'Basic realm=x' }); return s.end(); }",
    "    s.setHeader('Content-Type', 'application/vnd.git-lfs+json');",
    "    if (!q.url.endsWith('/objects/batch')) { s.writeHead(404); return s.end('{}'); }",
    '    const b = JSON.parse(body); const href = (o) => ({ [b.operation]: { href: \'http://\' + q.headers.host + \'/o/\' + o.oid } });',
    "    s.end(JSON.stringify({ transfer: 'basic', objects: b.objects.map((o) => ({ oid: o.oid, size: o.size, authenticated: true, actions: href(o) })) }));",
    '  });',
    "}).listen(0, '127.0.0.1', function () { console.log(String(this.address().port)); });"
  ].join('\n'));
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const port = await new Promise((ok) => child.stdout.once('data', (d) => ok(String(d).trim())));
  return { url: 'http://127.0.0.1:' + port + '/lfs', store };
}

const HAS_LFS = spawnSync('git', ['lfs', 'version']).status === 0;

test('Git LFS uploads on a push and downloads for a checkout, and no repo program is given the login', LIVE.skip ? LIVE : { skip: !HAS_LFS && 'git-lfs is not installed' }, async (t) => {
  const f = await agentRepo(t);
  setEnv(t, 'no_proxy', '127.0.0.1');
  limesLogin(t, f);
  const remote = await httpRemote(t, f.base);
  const lfs = await lfsServer(t, f.base);
  const leak = path.join(f.base, 'leak');
  fs.appendFileSync(path.join(process.env.HOME, '.gitconfig'), '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\trequired = true\n');
  git(f.repo, 'remote', 'add', 'origin', remote.url);
  git(f.repo, 'config', 'branch.main.remote', 'origin');
  git(f.repo, 'config', 'branch.main.merge', 'refs/heads/main');
  git(f.repo, 'config', 'lfs.url', lfs.url);
  git(f.repo, 'switch', '-qc', 'art');
  fs.writeFileSync(path.join(f.repo, '.gitattributes'), '*.bin filter=lfs\n');
  git(f.repo, 'add', '.gitattributes');
  commit(f.repo, 'x.bin', 'big file\n', 'art');
  git(f.repo, 'branch', '-f', 'main', 'art');
  // What git lfs install writes, after a look for the login.
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n' + spy(remote.host, leak) + 'git lfs pre-push "$@"\n', { mode: 0o755 });
  swapFence(t, hiding(f.hidden));

  assert.deepEqual(loadTs('src/main/pushTarget.ts').pushTarget(f.repo, 'main'), { push: 'pushed' });
  assert.equal(fs.readdirSync(lfs.store).length, 1, 'the file was uploaded');

  git(f.repo, 'switch', '-q', '--detach', 'main~1');
  git(f.repo, 'branch', '-f', 'main', 'main~1');
  fs.rmSync(path.join(f.repo, '.git', 'lfs', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\n' + spy(remote.host, leak) + 'exit 0\n', { mode: 0o755 });
  const r = await loadTs('src/main/git.ts').checkoutRef(f.repo, 'art', false);
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.readFileSync(path.join(f.repo, 'x.bin'), 'utf8'), 'big file\n');
  assertNoLogin(leak, 2);
});

test("a hook of Lime's own still runs and can write its files", LIVE, async (t) => {
  const f = await agentRepo(t);
  const wrote = path.join(f.base, 'hook-wrote');
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'post-checkout'), "#!/bin/sh\nid -u > '" + wrote + "'\n", { mode: 0o755 });
  git(f.repo, 'branch', 'other');
  swapFence(t, hiding(f.hidden));
  const r = await loadTs('src/main/git.ts').checkoutRef(f.repo, 'other', false);
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.readFileSync(wrote, 'utf8').trim(), String(process.getuid()));
});
