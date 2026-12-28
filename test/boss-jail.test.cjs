'use strict';

// Card 2449: the Boss runs in its own jail. Its only way out is the jail proxy with a Boss-only
// allowlist (the provider API, exact github.com for an approved-owner remote, Lime's bossNetAllow),
// and its filesystem scope keeps hive/bin, git hooks, git config, ssh keys and the session bus
// out of reach, since unjailed code runs from each of them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const os = require('node:os');
const { join } = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const ROOT = join(__dirname, '..');
const { jailPlan, jailArgv, isJailed, installJailNet, JAIL_NET_SCRIPT, JAIL_NET_SOCK, JAIL_BWRAP, PROVIDER_NET_HOSTS, reportJailDeny } = loadTs('src/main/agentJail.ts');
const { startJailProxy } = loadTs('src/main/jailProxy.ts');
const { hostAllowed } = loadTs('src/main/netAllow.ts');
const { planAgentConfigMessage } = loadTs('src/shared/modelBalance.ts');
// New with this card; loaded per test so each test fails on its own while it is missing.
const boss = () => loadTs('src/main/bossJail.ts');

const OWNER = 'acme-studio';
const GH = 'github.com';
const url = (scheme, host, p) => scheme + '://' + host + p;
const TOKEN = 'gho_' + 'bossjailtesttoken';
const UID = process.getuid();
const haveBwrap = fs.existsSync(JAIL_BWRAP);

const { effective } = require('../test-support/jail-mounts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

// ---- fixtures ----

function bossFixture() {
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'boss-jail-test-')));
  const home = join(base, 'home');
  const hive = join(base, 'hive');
  const agentDir = join(hive, 'agents', 'god');
  const scratchRoot = join(base, 'scratch');
  const repo = join(base, 'projects', 'Game');
  const repo2 = join(base, 'projects', 'Tools');
  const runtimeDir = join(base, 'run-user');
  const netDir = join(scratchRoot, '.jail-net', 'god');
  for (const d of [join(home, '.ssh'), join(home, '.config', 'poke-camp'), join(home, '.claude', 'shell-snapshots'),
    join(agentDir, 'outbox'), join(hive, 'agents', 'pika-1', 'inbox'), join(hive, 'bin'), join(hive, 'research'),
    join(scratchRoot, 'god'), join(scratchRoot, 'pika-1'), join(scratchRoot, 'other-agent'), repo, repo2,
    join(runtimeDir, 'cc-usage'), netDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY');
  fs.writeFileSync(join(home, '.config', 'poke-camp', 'config.json'), '{}');
  fs.writeFileSync(join(home, '.bashrc'), '# rc');
  fs.writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(join(hive, 'board.md'), '# board');
  fs.writeFileSync(join(hive, 'bin', 'hive-node'), '// shim');
  for (const r of [hive, repo, repo2]) spawnSync('git', ['init', '-q', r]);
  // A repo whose hooks folder is missing must not leave the Boss free to create one.
  fs.rmSync(join(repo2, '.git', 'hooks'), { recursive: true, force: true });
  return { base, home, hive, agentDir, scratchRoot, repo, repo2, runtimeDir, netDir };
}

function bossPlanFor(f, over = {}) {
  return jailPlan({
    provider: 'claude', agentId: 'god', profile: 'boss', home: f.home, agentDir: f.agentDir, hiveRoot: f.hive,
    scratchRoot: f.scratchRoot, cwd: f.base, extraWritable: [], runtimeDirs: [], mainTrees: [f.repo, f.repo2],
    runtimeDir: f.runtimeDir, net: { dir: f.netDir, node: process.execPath, proxyPort: 18080, loopbackPorts: [] }, ...over
  });
}

const cleanup = (t, f) => t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));

// ---- requirement 1: the Boss filesystem scope ----

test('the Boss writes the hive, every scratch folder and its repos, git objects and refs included', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.hive, 'board.md'), join(f.hive, 'agents', 'pika-1', 'inbox', 'm.json'), join(f.agentDir, 'outbox', 'x.json'),
    join(f.scratchRoot, 'other-agent', 'wt', 'a.txt'), join(f.repo, 'src.txt'), join(f.repo, '.git', 'objects', 'ab'),
    join(f.repo, '.git', 'refs', 'heads', 'main'), join(f.runtimeDir, 'cc-usage', 'usage.json')]) {
    assert.equal(effective(argv, p), 'write', p);
  }
});

test('hive/bin, every git hooks folder and git config stay read-only for the Boss, even a hooks folder that was missing', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.hive, 'bin', 'hive-node'), join(f.hive, 'bin', 'new-tool'), join(f.hive, '.git', 'hooks', 'pre-commit'),
    join(f.hive, '.git', 'config'), join(f.repo, '.git', 'hooks', 'post-commit'), join(f.repo, '.git', 'config'),
    join(f.repo2, '.git', 'hooks', 'post-merge'), join(f.repo2, '.git', 'config')]) {
    assert.equal(effective(argv, p), 'read', p);
  }
  assert.ok(fs.existsSync(join(f.repo2, '.git', 'hooks')), 'the missing hooks folder is created so it can be bound read-only');
});

test('the Boss cannot write Camp config, home startup files or Claude settings', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.home, '.config', 'poke-camp', 'config.json'), join(f.home, '.bashrc'), join(f.home, '.profile'),
    join(f.home, '.claude', 'settings.json'), join(f.home, '.config', 'systemd', 'user', 'x.service')]) {
    assert.notEqual(effective(argv, p), 'write', p);
  }
});

test('the Boss jail hides ssh keys, the session bus and the shell snapshots unjailed Claude sessions source', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.home, '.ssh', 'id_ed25519'), '/run/user/' + UID + '/bus', '/run/dbus/system_bus_socket',
    join(f.home, '.claude', 'shell-snapshots', 'snapshot-bash.sh')]) {
    assert.equal(effective(argv, p), 'hidden', p);
  }
  const real = '/run/user/' + UID;
  if (fs.existsSync(join(real, 'cc-usage'))) {
    const r2 = bossPlanFor(f, { runtimeDir: real });
    assert.equal(r2.ok, true, r2.error);
    assert.equal(effective(jailArgv(r2.plan, ['true']), join(real, 'cc-usage', 'usage.json')), 'write', 'cc-usage is bound back over the hidden /run');
  }
});

test('the Boss always runs in its own network namespace: a Boss plan without one is refused', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  assert.ok(jailArgv(r.plan, ['true']).includes('--unshare-net'));
  const bare = bossPlanFor(f, { net: undefined });
  assert.equal(bare.ok, false);
  assert.match(bare.error, /network/);
});

test('a worker plan keeps its scope: hive root and main trees read-only, its own folders writable', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const r = jailPlan({
    provider: 'claude', agentId: 'pika-1', home: f.home, agentDir: join(f.hive, 'agents', 'pika-1'), hiveRoot: f.hive,
    scratchRoot: f.scratchRoot, cwd: join(f.scratchRoot, 'pika-1'), extraWritable: [], runtimeDirs: [], mainTrees: [f.repo]
  });
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.hive, 'board.md'), join(f.repo, 'src.txt'), join(f.scratchRoot, 'other-agent', 'a.txt')]) {
    assert.notEqual(effective(argv, p), 'write', p);
  }
  for (const p of [join(f.hive, 'research', 'note.md'), join(f.scratchRoot, 'pika-1', 'a.txt')]) assert.equal(effective(argv, p), 'write', p);
});

test('paths the Boss can name itself (projects.json repos, its registry extra folders) never open home, a home dot-folder or hive/bin', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  const claudeRepo = join(f.home, '.claude');
  spawnSync('git', ['init', '-q', claudeRepo]);
  const r = bossPlanFor(f, { mainTrees: [f.repo, claudeRepo, f.home], extraWritable: [f.home, join(f.home, '.config'), join(f.hive, 'bin')] });
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(claudeRepo, 'settings.json'), join(f.home, '.bashrc'), join(f.home, '.config', 'systemd', 'user', 'x.service'),
    join(f.home, '.config', 'poke-camp', 'config.json')]) {
    assert.notEqual(effective(argv, p), 'write', p);
  }
  assert.equal(effective(argv, join(f.hive, 'bin', 'hive-node')), 'read');
  assert.equal(effective(argv, join(f.repo, 'src.txt')), 'write', 'an ordinary repo is still granted');
});

test('the Boss jail sees its own proxy socket only, never another agent relay', (t) => {
  const f = bossFixture();
  cleanup(t, f);
  fs.mkdirSync(join(f.scratchRoot, '.jail-net', 'pika-1'), { recursive: true });
  const r = bossPlanFor(f, { net: { dir: f.netDir, node: process.execPath, proxyPort: 18080, loopbackPorts: [], privateRelay: true } });
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  assert.equal(effective(argv, join(f.scratchRoot, '.jail-net', 'pika-1', JAIL_NET_SOCK)), 'hidden');
  assert.equal(effective(argv, join(f.netDir, JAIL_NET_SOCK)), 'read');
});

// ---- requirement 2: the Boss allowlist ----

test('an =host entry matches that host only; a plain entry still matches its subdomains', () => {
  assert.equal(hostAllowed(GH, ['=' + GH]), true);
  assert.equal(hostAllowed('GitHub.com', ['=' + GH]), true);
  for (const h of ['api.github.com', 'codeload.github.com', 'gist.github.com', 'evilgithub.com', 'github.com.evil.example']) {
    assert.equal(hostAllowed(h, ['=' + GH]), false, h);
  }
  assert.equal(hostAllowed('api.anthropic.com', ['anthropic.com']), true);
});

test('the Boss allowlist is the provider API plus Lime extras, never github.com: pushes go through Camp main (card 2506)', () => {
  const { bossNetHosts } = boss();
  const hosts = (remotes, owners = [OWNER], extra = [], provider = 'claude') => [...bossNetHosts({ provider, remotes, owners, extra })].sort();
  const api = [...PROVIDER_NET_HOSTS.claude].sort();
  assert.deepEqual(hosts([url('https', GH, '/' + OWNER + '/game.git')]), api, 'an approved-owner https remote adds nothing');
  assert.deepEqual(hosts(['git@' + GH + ':' + OWNER + '/game.git']), api, 'scp-form ssh remote adds nothing');
  assert.deepEqual(hosts([url('ssh', 'git@' + GH, '/' + OWNER + '/game.git')]), api, 'ssh:// remote adds nothing');
  assert.ok(!hosts([url('https', GH, '/ACME-Studio/game.git')]).includes('=' + GH));
  assert.deepEqual(hosts([url('https', GH, '/someone-else/game.git')]), [...PROVIDER_NET_HOSTS.claude].sort(), 'foreign owner adds nothing');
  assert.deepEqual(hosts([url('https', 'gitlab.com', '/' + OWNER + '/game.git')]), [...PROVIDER_NET_HOSTS.claude].sort(), 'a non-github remote adds nothing');
  assert.deepEqual(hosts([], [OWNER], ['bridge.claudeusercontent.com']), ['=bridge.claudeusercontent.com', ...PROVIDER_NET_HOSTS.claude].sort(), 'Lime extra hosts are exact');
  assert.deepEqual(hosts([], [], [], 'codex'), [...PROVIDER_NET_HOSTS.codex].sort());
});

test('Boss loopback reaches only the OTLP collector port', () => {
  const { bossLoopbackPorts } = boss();
  assert.deepEqual(bossLoopbackPorts(url('http', '127.0.0.1:4318', '')), [4318]);
  assert.deepEqual(bossLoopbackPorts(url('http', 'localhost:4317', '/v1/traces')), [4317]);
  assert.deepEqual(bossLoopbackPorts(null), []);
  assert.deepEqual(bossLoopbackPorts(url('http', 'collector.example:4318', '')), []);
});

// ---- requirement 5 and the network tests: through the real jail proxy ----

const listenOn = (s, ...a) => new Promise((res) => s.listen(...a, res));

async function freePort() {
  const s = net.createServer();
  await listenOn(s, 0, '127.0.0.1');
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function ask(sock, line) {
  return new Promise((res) => {
    const c = net.createConnection(sock);
    let b = '';
    const first = () => b.split('\r\n')[0];
    c.on('data', (d) => { b += d; if (b.includes('\r\n')) { c.destroy(); res(first()); } });
    c.on('error', (e) => res(e.code));
    c.on('close', () => res(first()));
    c.write(line);
  });
}

const connectLine = (host, port) => 'CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n';

async function bossProxy(t, { hosts, loopbackPorts = [], command = () => undefined, upstreamPort }) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'boss-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let port = upstreamPort;
  if (!port) {
    const upstream = net.createServer((c) => c.on('error', () => {}));
    await listenOn(upstream, 0, '127.0.0.1');
    t.after(() => upstream.close());
    port = upstream.address().port;
  }
  const logged = [];
  const hooks = boss().bossProxyHooks({ agentId: 'god', provider: 'claude', hosts, command, log: (e) => logged.push(e) });
  const proxy = await startJailProxy({ sock: join(dir, JAIL_NET_SOCK), loopbackPorts, connectTo: () => ({ host: '127.0.0.1', port }), ...hooks });
  t.after(() => proxy.close());
  return { dir, sock: join(dir, JAIL_NET_SOCK), logged };
}

test('the Boss proxy passes the provider API and refuses any other host with a boss-net-deny entry naming host and command', async (t) => {
  const hosts = boss().bossNetHosts({ provider: 'claude', remotes: [url('https', GH, '/' + OWNER + '/game.git')], owners: [OWNER], extra: [] });
  const p = await bossProxy(t, { hosts: () => hosts, command: () => 'curl -sS example.org' });
  assert.match(await ask(p.sock, connectLine('api.anthropic.com', 443)), / 200/);
  for (const h of [GH, 'example.org', 'api.github.com', 'codeload.github.com', 'pypi.org']) {
    assert.match(await ask(p.sock, connectLine(h, 443)), / 403/, h);
  }
  const e = p.logged.find((x) => x.host === 'example.org');
  assert.ok(e, JSON.stringify(p.logged));
  assert.equal(e.kind, 'boss-net-deny');
  assert.equal(e.agentId, 'god');
  assert.equal(e.port, 443);
  assert.equal(e.method, 'CONNECT');
  assert.equal(e.command, 'curl -sS example.org');
  assert.ok(p.logged.every((x) => x.kind === 'boss-net-deny'), JSON.stringify(p.logged));
});

test('the Boss proxy reads its allowlist per request, so a Lime config change applies at once', async (t) => {
  let hosts = ['anthropic.com'];
  const p = await bossProxy(t, { hosts: () => hosts });
  assert.match(await ask(p.sock, connectLine('pypi.org', 443)), / 403/);
  hosts = ['anthropic.com', '=pypi.org'];
  assert.match(await ask(p.sock, connectLine('pypi.org', 443)), / 200/, 'a config change applies without a restart');
});

test('Boss loopback through the proxy reaches the OTLP port and nothing else on 127.0.0.1', async (t) => {
  const p = await bossProxy(t, { hosts: () => ['anthropic.com'], loopbackPorts: [4318] });
  assert.match(await ask(p.sock, connectLine('127.0.0.1', 4318)), / 200/);
  assert.match(await ask(p.sock, connectLine('127.0.0.1', 9229)), / 403/);
  assert.ok(p.logged.some((e) => e.kind === 'boss-net-deny' && e.host === '127.0.0.1' && e.port === 9229), JSON.stringify(p.logged));
});

function gitHttpServer(projectRoot) {
  return http.createServer((req, res) => {
    const u = new URL(req.url, url('http', 'stand-in', '/'));
    const env = { ...process.env, GIT_PROJECT_ROOT: projectRoot, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'boss', REMOTE_ADDR: '127.0.0.1',
      REQUEST_METHOD: req.method, PATH_INFO: decodeURIComponent(u.pathname), QUERY_STRING: u.search.replace(/^\?/, ''),
      CONTENT_TYPE: req.headers['content-type'] || '' };
    if (req.headers['content-length']) env.CONTENT_LENGTH = req.headers['content-length'];
    if (req.headers['content-encoding']) env.HTTP_CONTENT_ENCODING = req.headers['content-encoding'];
    if (req.headers['git-protocol']) env.GIT_PROTOCOL = req.headers['git-protocol'];
    const cgi = spawn('git', ['http-backend'], { env });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let inBody = false;
    cgi.stdout.on('data', (d) => {
      if (inBody) { res.write(d); return; }
      head = Buffer.concat([head, d]);
      const i = head.indexOf('\r\n\r\n');
      if (i < 0) return;
      inBody = true;
      let status = 200;
      for (const line of head.subarray(0, i).toString('latin1').split('\r\n')) {
        const c = line.indexOf(':');
        const k = line.slice(0, c).trim();
        const v = line.slice(c + 1).trim();
        if (k.toLowerCase() === 'status') status = parseInt(v, 10); else res.setHeader(k, v);
      }
      res.writeHead(status);
      res.write(head.subarray(i + 4));
    });
    cgi.stdout.on('end', () => res.end());
    cgi.on('error', () => { res.statusCode = 500; res.end(); });
  });
}

/** Run a command behind the in-jail forwarder (on loopback, no bwrap), as the Boss's git would run. */
function runForwarded(netDir, port, cmd) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  return new Promise((res) => {
    const child = spawn(process.execPath, [join(netDir, JAIL_NET_SCRIPT), join(netDir, JAIL_NET_SOCK), String(port), '', '--', ...cmd],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => res({ code, out }));
  });
}

test('a Boss git push to github.com is refused whatever the owner, and logged: the push goes through Camp main (card 2506)', async (t) => {
  const base = fs.mkdtempSync(join(os.tmpdir(), 'boss-push-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const srv = join(base, 'srv');
  const bare = join(srv, OWNER, 'game.git');
  const work = join(base, 'work');
  const g = (...a) => spawnSync('git', a, { encoding: 'utf8' });
  g('init', '-q', '--bare', bare);
  g('init', '-q', work);
  fs.writeFileSync(join(work, 'a.txt'), 'a');
  g('-C', work, 'add', 'a.txt');
  g('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'boss push');
  const gitSrv = gitHttpServer(srv);
  await listenOn(gitSrv, 0, '127.0.0.1');
  t.after(() => gitSrv.close());
  const hosts = boss().bossNetHosts({ provider: 'claude', remotes: [url('https', GH, '/' + OWNER + '/game.git')], owners: [OWNER], extra: [] });
  const p = await bossProxy(t, { hosts: () => hosts, command: () => 'git push origin main', upstreamPort: gitSrv.address().port });
  installJailNet(p.dir);
  const push = async (host) => runForwarded(p.dir, await freePort(), ['git', '-C', work, 'push', '-q', url('http', host, '/' + OWNER + '/game.git'), 'HEAD:refs/heads/main']);
  const ok = await push(GH);
  assert.notEqual(ok.code, 0, 'an approved owner is not reachable from inside the jail either');
  assert.notEqual(g('-C', bare, 'rev-parse', '--verify', '-q', 'refs/heads/main').status, 0, 'nothing reached the repo');
  assert.ok(p.logged.some((e) => e.kind === 'boss-net-deny' && e.host === GH), JSON.stringify(p.logged));
  const bad = await push('gitlab.com');
  assert.notEqual(bad.code, 0, bad.out);
  assert.ok(p.logged.some((e) => e.kind === 'boss-net-deny' && e.host === 'gitlab.com' && e.command === 'git push origin main'), JSON.stringify(p.logged));
});

// ---- requirement 3: the Boss cannot widen its own allowlist ----

test('only Lime turns the Boss jail off: bossJailEmergencyOff true, never HIVE_GUARD_OVERRIDE', () => {
  const { bossJailOn } = boss();
  const prev = process.env.HIVE_GUARD_OVERRIDE;
  process.env.HIVE_GUARD_OVERRIDE = '1';
  try {
    assert.equal(bossJailOn({}), true);
    assert.equal(bossJailOn({ bossJailEmergencyOff: false }), true);
    assert.equal(bossJailOn({ bossJailEmergencyOff: 'true' }), true, 'only a real boolean counts');
    assert.equal(bossJailOn({ bossJailEmergencyOff: true }), false);
  } finally {
    if (prev === undefined) delete process.env.HIVE_GUARD_OVERRIDE; else process.env.HIVE_GUARD_OVERRIDE = prev;
  }
});

test('the Boss cannot set its allowlist or the jail escape through agent-config', () => {
  for (const field of ['bossNetAllow', 'bossJailEmergencyOff', 'netAllowDefault', 'netAllow']) {
    const r = planAgentConfigMessage({ body: JSON.stringify({ id: 'god', provider: 'claude', [field]: field === 'bossJailEmergencyOff' ? true : ['evil.example'] }),
      agents: { god: { id: 'god', isGod: true } }, isBoss: true, godId: 'god' });
    assert.equal(r.ok, false, field);
  }
});

test('agentJail builds the Boss jail: boss profile, OTLP-only loopback, push-scope main trees, runtime dir', () => {
  const planned = [];
  const scratchRoot = fs.mkdtempSync(join(os.tmpdir(), 'agentjail-boss-'));
  const bindings = {
    hive: { root: () => '/hive-root', registry: () => ({ agents: {} }), workspaceOf: () => null, otelEndpoint: () => 'http://127.0.0.1:4318' },
    jailAvailable: () => true,
    hiveScratchRoot: () => scratchRoot,
    mkdirSync: fs.mkdirSync,
    join,
    memory: { env: () => ({}) },
    expandTilde: (p) => p,
    installJailNet: () => {},
    readConfig: () => ({ jailLoopbackPorts: [9999], unityEditorRoot: '/opt/editors' }),
    bossLoopbackPorts: (e) => boss().bossLoopbackPorts(e),
    jailLoopbackPorts: () => [7777],
    JAIL_PROXY_PORT: 1234,
    mergeRepos: () => ({ game: '/merge/game' }),
    bossPushScope: () => ({ repos: ['/push/tools', '/merge/game'], owners: [] }),
    homedir: () => '/home/x',
    dirname: (p) => p,
    userRuntimeDir: () => '/run/user/42',
    process,
    jailPlan: (o) => { planned.push(o); return { ok: true, plan: {} }; },
    projectBases: () => [{ repo: '/merge/game', base: 'master' }]
  };
  const { agentJail } = indexFns(['agentJail'], bindings);
  agentJail('god', 'claude', '/cwd', false, 'boss');
  agentJail('pika-1', 'claude', '/cwd', false);
  const [b, w] = planned;
  assert.equal(b.profile, 'boss');
  assert.deepEqual(b.net.loopbackPorts, [4318], 'Boss forwards Camp OTLP only, not config jailLoopbackPorts');
  assert.deepEqual([...b.mainTrees].sort(), ['/merge/game', '/push/tools']);
  assert.equal(b.runtimeDir, '/run/user/42');
  assert.equal(b.agentDir, join('/hive-root', 'agents', 'god'));
  assert.equal(b.net.proxyPort, 1234);
  for (const p of planned) assert.equal(p.unityEditorRoot, '/opt/editors', 'editors at the configured root are covered too');
  assert.equal(w.profile, undefined, 'a worker keeps the default profile');
  assert.deepEqual(w.net.loopbackPorts, [7777]);
  assert.deepEqual(w.mainTrees, ['/merge/game']);
  // Card 3986: only the worker's jail pins the project base refs.
  assert.equal(b.baseRefs, undefined);
  assert.deepEqual(w.baseRefs, [{ repo: '/merge/game', base: 'master' }]);
});

test('no camp tool reads or writes the Boss allowlist or the jail escape', () => {
  for (const f of ['src/main/campTools.ts', 'src/main/campMcpServer.ts']) {
    const src = fs.readFileSync(join(ROOT, f), 'utf8');
    for (const key of ['bossNetAllow', 'bossJailEmergencyOff']) assert.ok(!src.includes(key), f + ' mentions ' + key);
  }
});

// ---- index.ts wiring, run from the source with stubs ----

function indexFns(names, bindings) {
  const src = indexSource();
  const sf = ts.createSourceFile('index.ts', src, ts.ScriptTarget.ES2022, true);
  const found = new Map();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && names.includes(st.name.text)) found.set(st.name.text, st.getText(sf));
  }
  for (const n of names) assert.ok(found.has(n), 'index.ts has no top-level function ' + n);
  const js = ts.transpileModule([...found.values()].join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  return new Function(...Object.keys(bindings), js + '\nreturn { ' + names.join(', ') + ' };')(...Object.values(bindings));
}

function spawnWiring({ cfg = {}, jail = { ok: true, plan: { env: {}, net: { dir: '/x', loopbackPorts: [] } } }, proxyErr = null } = {}) {
  const logged = [];
  const calls = { agentJail: 0, proxy: 0 };
  const fns = indexFns(['applyAgentJail'], {
    readConfig: () => cfg,
    isJailed,
    jailSupports: () => true,
    refuseUnjailableProvider: (id, name, provider) => ({ ok: false, error: 'unjailable ' + provider }),
    agentJail: () => { calls.agentJail++; return jail; },
    startAgentJailProxy: async () => { calls.proxy++; return proxyErr; },
    console: { error() {}, warn() {}, log() {} },
    hive: { appendLog: (e) => logged.push(e), registry: () => ({ godId: 'god' }), reviewerId: () => undefined },
    jailRefusals: { refused() {} },
    liveSessions: new Map(),
    bossJailOn: (c) => boss().bossJailOn(c),
    bossJailRefusal: (why) => boss().bossJailRefusal(why),
    bossGhToken: () => TOKEN
  });
  return { ...fns, logged, calls };
}

const bossOpts = () => ({ id: 'pty-1', cwd: '/h', args: [], env: {}, hive: { id: 'god', name: 'Boss', isGod: true } });

test('spawn refuses to start the Boss unjailed when the jail is unavailable, loudly, naming the Lime-only escape', async () => {
  const w = spawnWiring({ jail: { ok: false, error: 'bwrap is not installed' } });
  const opts = bossOpts();
  const r = await w.applyAgentJail(opts, 'claude', false);
  assert.equal(r && r.ok, false);
  assert.match(r.error, /^Boss sandbox: bwrap is not installed/);
  assert.match(r.error, /bossJailEmergencyOff/);
  assert.equal(opts.jail, undefined);
  assert.ok(w.logged.some((e) => e.kind === 'boss-jail-refused' && e.agentId === 'god'), JSON.stringify(w.logged));
});

test('spawn refuses the Boss when its jail proxy cannot start', async () => {
  const w = spawnWiring({ proxyErr: 'the proxy socket could not be bound' });
  const opts = bossOpts();
  const r = await w.applyAgentJail(opts, 'claude', false);
  assert.equal(r && r.ok, false);
  assert.match(r.error, /^Boss sandbox: the proxy socket could not be bound/);
  assert.equal(opts.jail, undefined);
  assert.ok(w.logged.some((e) => e.kind === 'boss-jail-refused'), JSON.stringify(w.logged));
});

test('the Boss is jailed without being listed in sandboxedAgents, with no push token in env', async () => {
  const plan = { env: { HIVE_JAIL: '1' }, net: { dir: '/x', loopbackPorts: [] } };
  const w = spawnWiring({ cfg: { sandboxedAgents: [] }, jail: { ok: true, plan } });
  const opts = bossOpts();
  const r = await w.applyAgentJail(opts, 'claude', false);
  assert.equal(r, null);
  assert.equal(opts.jail, plan);
  assert.equal(w.calls.agentJail, 1);
  assert.equal(w.calls.proxy, 1);
  assert.equal(opts.env.GH_TOKEN, undefined, 'the push token stays in Camp main, never in the jail');
  assert.ok(!JSON.stringify(opts.jail).includes(TOKEN), 'the token never reaches bwrap argv');
  assert.ok(!JSON.stringify(opts.args).includes(TOKEN));
  assert.ok(!JSON.stringify(w.logged).includes(TOKEN));
});

test('Lime emergency escape: bossJailEmergencyOff starts the Boss unjailed and logs boss-jail-off', async () => {
  const w = spawnWiring({ cfg: { bossJailEmergencyOff: true } });
  const opts = bossOpts();
  const r = await w.applyAgentJail(opts, 'claude', false);
  assert.equal(r, null);
  assert.equal(opts.jail, undefined);
  assert.equal(w.calls.agentJail, 0);
  assert.ok(w.logged.some((e) => e.kind === 'boss-jail-off' && e.agentId === 'god'), JSON.stringify(w.logged));
});

test('an unlisted worker still spawns unjailed and untouched', async () => {
  const w = spawnWiring({ cfg: { sandboxedAgents: [] } });
  const opts = { id: 'pty-2', cwd: '/h', args: [], env: {}, hive: { id: 'pika-1', name: 'Pika' } };
  assert.equal(await w.applyAgentJail(opts, 'claude', false), null);
  assert.equal(opts.jail, undefined);
  assert.equal(w.calls.agentJail, 0);
  assert.equal(opts.env.GH_TOKEN, undefined);
  assert.deepEqual(w.logged, []);
});

function proxyWiring() {
  let captured = null;
  const logged = [];
  const fns = indexFns(['openAgentJailProxy'], {
    startJailProxy: async (c) => { captured = c; return { close() {} }; },
    startLocalInferenceProxy: async () => ({ close() {} }),
    PROVIDER_NET_HOSTS,
    reportJailDeny,
    hookServer: {
      jailAllow: () => ({ allow: ['card-grant.example', 'pypi.org'], taskId: 'card-1' }),
      inFlightCommand: (id) => (id === 'god' ? 'curl -sS evil.example' : undefined)
    },
    hive: { appendLog: (e) => logged.push(e), registry: () => ({ godId: 'god' }), reviewerId: () => undefined },
    readConfig: () => ({ netAllowDefault: ['default-grant.example'] }),
    bossAllowList: () => ['anthropic.com', '=' + GH],
    bossProxyHooks: (o) => boss().bossProxyHooks(o)
  });
  return { ...fns, logged, captured: () => captured };
}

test('the Boss jail proxy uses the Boss allowlist only: no card grant, no netAllowDefault', async () => {
  const w = proxyWiring();
  await w.openAgentJailProxy('god', { sock: '/x/proxy.sock', provider: 'claude', loopbackPorts: [], localOnly: false });
  const c = w.captured();
  assert.deepEqual([...c.allow()].sort(), ['=' + GH, 'anthropic.com']);
  c.onDeny('evil.example', { method: 'CONNECT', port: 443 });
  const e = w.logged.find((x) => x.host === 'evil.example');
  assert.ok(e, JSON.stringify(w.logged));
  assert.equal(e.kind, 'boss-net-deny');
  assert.equal(e.agentId, 'god');
  assert.equal(e.command, 'curl -sS evil.example');
});

test('a worker jail proxy keeps its card grants and net-deny log', async () => {
  const w = proxyWiring();
  await w.openAgentJailProxy('pika-1', { sock: '/x/proxy.sock', provider: 'claude', loopbackPorts: [], localOnly: false });
  const c = w.captured();
  assert.ok(c.allow().includes('card-grant.example'));
  c.onDeny('evil.example', { method: 'CONNECT', port: 443 });
  assert.ok(w.logged.some((x) => x.kind === 'net-deny' && x.agentId === 'pika-1'), JSON.stringify(w.logged));
});

test('the unjailed headless Boss fallback is held while the Boss jail is on', () => {
  let gated = 0;
  const bindings = (cfg) => ({
    hive: { registry: () => ({ godId: 'god' }), reviewerId: () => undefined },
    readConfig: () => cfg,
    agentWalk: () => ({ walk: [] }),
    exhaustedEngines: () => ({}),
    engineFor: () => 'claude',
    pinUsable: () => true,
    bossSdkGateOf: () => { gated++; return { exhausted: true }; },
    ptyManager: { isCommandAvailable: () => true },
    providerPreset: () => ({ defaultCommand: 'claude' }),
    getEngineThresholds: () => ({}),
    ptyForAgent: () => null,
    spawns: { active: () => [] },
    bossJailOn: (c) => boss().bossJailOn(c)
  });
  assert.equal(indexFns(['bossSdkGate'], bindings({})).bossSdkGate(), undefined);
  assert.equal(gated, 0);
  assert.notEqual(indexFns(['bossSdkGate'], bindings({ bossJailEmergencyOff: true })).bossSdkGate(), undefined);
  assert.equal(gated, 1);
});

// ---- the command in a deny entry comes from the hook server ----

test('the hook server knows the Boss tool call in flight, and forgets it when the call ends', async (t) => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const { HookServer } = loadTs('src/main/hooks.ts');
  const home = fs.mkdtempSync(join(os.tmpdir(), 'boss-inflight-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', isGod: true, cwd: home });
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (hook_event_name, extra = {}) => server.handle({ hook_event_name, agent_id: 'god', session_id: 's1', cwd: home,
    tool_name: 'Bash', tool_input: { command: 'ls -la' }, ...extra });
  await fire('PreToolUse');
  assert.equal(server.inFlightCommand('god'), 'ls -la');
  await fire('PostToolUse', { tool_response: { stdout: '' } });
  assert.equal(server.inFlightCommand('god'), undefined);
  await hive.flushWrites();
});

// ---- live: a real Boss jail (skipped inside a hive jail, where bwrap cannot nest) ----

test('live: the Boss jail writes the hive and repos but not hive/bin, git hooks, git config or home; no ssh keys, no session bus', { skip: liveJailSkip(JAILED, haveBwrap) }, (t) => {
  const f = bossFixture();
  cleanup(t, f);
  installJailNet(f.netDir);
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const run = (script) => spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['/bin/sh', '-c', script]), { encoding: 'utf8' });
  const ok = (s) => { const x = run(s); assert.equal(x.status, 0, s + '\n' + x.stderr); };
  const no = (s) => { const x = run(s); assert.notEqual(x.status, 0, s + ' should fail'); };
  ok("echo y > '" + f.hive + "/board.md'");
  ok("echo y > '" + f.scratchRoot + "/other-agent/x.txt'");
  ok("echo y > '" + f.repo + "/new.txt' && git -C '" + f.repo + "' add new.txt && git -C '" + f.repo + "' -c user.name=t -c user.email=t@t commit -q -m boss");
  no("echo y > '" + f.hive + "/bin/evil'");
  no("echo y > '" + f.repo + "/.git/hooks/post-commit'");
  no("echo y >> '" + f.repo + "/.git/config'");
  no("echo y > '" + f.repo2 + "/.git/hooks/post-merge'");
  no("echo y >> '" + f.hive + "/.git/config'");
  no("echo y > '" + f.home + "/.bashrc'");
  no("test -e '" + f.home + "/.ssh/id_ed25519'");
  no('test -e /run/user/' + UID + '/bus');
});

async function probeMain(a) {
  const net = require('node:net');
  const out = {};
  out.raw = await new Promise((res) => {
    const s = net.connect({ host: '192.0.2.1', port: 80 });
    s.setTimeout(3000, () => { s.destroy(); res('timeout'); });
    s.on('connect', () => { s.destroy(); res('connected'); });
    s.on('error', (e) => res(e.code));
  });
  const ask = (line) => new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port: a.proxyPort });
    let b = '';
    s.on('data', (d) => { b += d; if (b.includes('\r\n')) { s.destroy(); res(b.split('\r\n')[0]); } });
    s.on('error', (e) => res(e.code));
    s.on('close', () => res(b.split('\r\n')[0]));
    s.write(line);
  });
  out.denied = await ask('CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n');
  out.api = await ask('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
  out.camp = await new Promise((res) => {
    const s = net.connect(a.campSock);
    let b = '';
    s.on('data', (d) => { b += d; });
    s.on('end', () => res(b.trim()));
    s.on('error', (e) => res(e.code));
  });
  process.stdout.write(JSON.stringify(out));
}

test('live: inside the Boss jail a raw connection fails, the proxy refuses an unlisted host and passes the provider API, and a hive socket answers', { skip: liveJailSkip(JAILED, haveBwrap) }, async (t) => {
  const f = bossFixture();
  cleanup(t, f);
  installJailNet(f.netDir);
  const upstream = net.createServer((c) => c.on('error', () => {}));
  await listenOn(upstream, 0, '127.0.0.1');
  t.after(() => upstream.close());
  const logged = [];
  const hooks = boss().bossProxyHooks({ agentId: 'god', provider: 'claude', hosts: () => ['anthropic.com'], command: () => 'probe', log: (e) => logged.push(e) });
  const proxy = await startJailProxy({ sock: join(f.netDir, JAIL_NET_SOCK), loopbackPorts: [], connectTo: () => ({ host: '127.0.0.1', port: upstream.address().port }), ...hooks });
  t.after(() => proxy.close());
  const campSock = join(f.hive, 'camp-test.sock');
  const camp = net.createServer((c) => c.end('camp-ok\n'));
  await listenOn(camp, campSock);
  t.after(() => camp.close());
  const probe = join(f.hive, 'probe.cjs');
  fs.writeFileSync(probe, '(' + probeMain.toString() + ')(' + JSON.stringify({ proxyPort: 18080, campSock }) + ');\n');
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const res = await new Promise((done) => {
    const child = spawn(JAIL_BWRAP, jailArgv(r.plan, [process.execPath, probe]), { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => done({ code, out, err }));
  });
  assert.equal(res.code, 0, res.err);
  const got = JSON.parse(res.out);
  assert.notEqual(got.raw, 'connected');
  assert.match(got.denied, / 403/);
  assert.match(got.api, / 200/);
  assert.equal(got.camp, 'camp-ok');
  assert.ok(logged.some((e) => e.kind === 'boss-net-deny' && e.host === 'example.org'), JSON.stringify(logged));
});

// ---- live: card lozkn6, the push broker against a real Boss jail (skipped inside a hive jail) ----

function probeGithub(a) {
  const net = require('node:net');
  const ask = (line) => new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port: a.proxyPort });
    let b = '';
    s.on('data', (d) => { b += d; if (b.includes('\r\n')) { s.destroy(); res(b.split('\r\n')[0]); } });
    s.on('error', (e) => res(e.code));
    s.on('close', () => res(b.split('\r\n')[0]));
    s.write(line);
  });
  (async () => {
    const out = {};
    out.github = await ask('CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n');
    out.ghToken = process.env.GH_TOKEN ?? null;
    process.stdout.write(JSON.stringify(out));
  })();
}

test('live: inside the Boss jail github.com is refused even with an approved-owner remote, and the push gate is the only way out (card lozkn6)', { skip: liveJailSkip(JAILED, haveBwrap) }, async (t) => {
  const f = bossFixture();
  cleanup(t, f);
  installJailNet(f.netDir);
  const upstream = net.createServer((c) => c.on('error', () => {}));
  await listenOn(upstream, 0, '127.0.0.1');
  t.after(() => upstream.close());
  const logged = [];
  const hosts = boss().bossNetHosts({ provider: 'claude', remotes: [url('https', GH, '/' + OWNER + '/game.git')], owners: [OWNER], extra: [] });
  const hooks = boss().bossProxyHooks({ agentId: 'god', provider: 'claude', hosts: () => hosts, command: () => 'probe', log: (e) => logged.push(e) });
  const proxy = await startJailProxy({ sock: join(f.netDir, JAIL_NET_SOCK), loopbackPorts: [], connectTo: () => ({ host: '127.0.0.1', port: upstream.address().port }), ...hooks });
  t.after(() => proxy.close());
  const prevTok = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'sentinel-leak-lozkn6';
  t.after(() => { if (prevTok === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prevTok; });
  const probe = join(f.hive, 'probe-github.cjs');
  fs.writeFileSync(probe, '(' + probeGithub.toString() + ')(' + JSON.stringify({ proxyPort: 18080 }) + ');\n');
  const r = bossPlanFor(f);
  assert.equal(r.ok, true, r.error);
  const res = await new Promise((done) => {
    const child = spawn(JAIL_BWRAP, jailArgv(r.plan, [process.execPath, probe]), { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => done({ code, out, err }));
  });
  assert.equal(res.code, 0, res.err);
  const got = JSON.parse(res.out);
  assert.match(got.github, / 403/);
  assert.equal(got.ghToken, null, 'the jail must strip GH_TOKEN, got ' + got.ghToken);
  assert.ok(logged.some((e) => e.kind === 'boss-net-deny' && e.host === GH), JSON.stringify(logged));
});

test('live: Camp main push gate with real git remotes: an approved github push URL pushes, an unapproved owner or a mixed pushurl list is refused (card lozkn6)', () => {
  const { runBossPush } = loadTs('src/main/bossPush.ts');
  const f = bossFixture();
  const repo = f.repo;
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'seed');
  git('checkout', '-q', '-B', 'feat');
  const scope = { repos: [repo], owners: [OWNER] };
  const pushes = [];
  const push = (rp, br) => { pushes.push(br); return { push: 'pushed' }; };
  const setRemote = (urls) => {
    spawnSync('git', ['-C', repo, 'remote', 'remove', 'origin'], { encoding: 'utf8' });
    const ok = (r) => assert.equal(r.status, 0, r.stderr);
    ok(git('remote', 'add', 'origin', urls[0]));
    for (const u of urls) ok(git('remote', 'set-url', '--add', '--push', 'origin', u));
    ok(git('config', 'branch.feat.remote', 'origin'));
  };
  try {
    setRemote([url('https', GH, '/' + OWNER + '/game.git')]);
    assert.deepEqual(runBossPush({ repo, branch: 'feat' }, scope, { push }), { ok: true, push: 'pushed' });
    assert.deepEqual(pushes, ['feat']);
    setRemote([url('https', GH, '/attacker/loot.git')]);
    const bad = runBossPush({ repo, branch: 'feat' }, scope, { push });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /owner of push URL .*attacker\/loot\.git is not an approved GitHub owner/);
    setRemote([url('https', GH, '/' + OWNER + '/game.git'), url('https', GH, '/attacker/loot.git')]);
    const mixed = runBossPush({ repo, branch: 'feat' }, scope, { push });
    assert.equal(mixed.ok, false);
    assert.match(mixed.error, /owner of push URL .*attacker\/loot\.git is not an approved GitHub owner/);
    assert.deepEqual(pushes, ['feat'], 'a refused push never reaches git push');
  } finally {
    fs.rmSync(f.base ?? join(repo, '..', '..'), { recursive: true, force: true });
  }
});
