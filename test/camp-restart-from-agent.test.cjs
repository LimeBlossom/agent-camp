'use strict';
/**
 * Card camp-crash-leaves-old-sessions: an agent session now ends with its Camp, so tools/camp-restart run from an
 * agent's shell must leave that session before it asks Camp to quit, or Camp stops and nobody starts it again.
 * The real script runs end to end against a fixture Camp and launcher; nothing here reaches the live Camp.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { until } = require('../test-support/wait.cjs');
const { alive } = require('../test-support/session-rig.cjs');

const REPO = path.join(__dirname, '..');
const DRIVER = path.join(REPO, 'test-support', 'camp-restart-from-agent.py');
const linux = { skip: process.platform !== 'linux' && 'linux only: camp-restart drives the AppImage build' };
// What systemd-run does once it has made the scope: run the command in place.
const MOVES = 'while [ "${1#-}" != "$1" ]; do if [ "$1" = -- ]; then shift; break; fi; shift; done; exec "$@"';

/** Runs camp-restart as an agent would, from the given scope. systemdRun is the body of a fake one; absent, there is none on PATH. */
async function restartFromAgent(t, { scope, systemdRun, lifelineEnds = false }) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'camp-restart-agent-')));
  const at = (...p) => path.join(home, ...p);
  const exe = (file, body, shell = '/bin/sh') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!${shell}\n${body}\n`, { mode: 0o755 }); };
  const install = at('.local', 'share', 'pokecamp');
  const profile = at('.config', 'munder-difflin');
  const request = path.join(profile, 'camp-external-restart.json');
  const image = path.join(install, 'builds', `PokeCamp-${'a'.repeat(40)}.AppImage`);
  exe(image, `echo "$@" > "${at('launched')}"`);
  fs.symlinkSync(image, path.join(install, 'current.AppImage'));
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(at('hive'));
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ harnessHome: home }));
  exe(at('bin', 'git'), 'exit 0');
  if (systemdRun) exe(at('bin', 'systemd-run'), systemdRun);
  fs.mkdirSync(at('proc', 'self'), { recursive: true });
  fs.writeFileSync(at('proc', 'self', 'cgroup'), `0::/user.slice/user-1000.slice/user@1000.service/${scope}\n`);
  // The running Camp: quits once it is asked to. With lifelineEnds, the agent's session is killed at that moment.
  exe(at('old-camp'), `while [ ! -e "${request}" ]; do /bin/sleep 0.05; done
echo asked > "${at('asked')}"
${lifelineEnds ? `read first < "${at('first.pid')}"; kill -KILL "-$first"` : ':'}`);
  const old = spawn(at('old-camp'), [], { detached: true, stdio: 'ignore' });
  fs.writeFileSync(at('old.pid'), String(old.pid));
  t.after(() => {
    try { process.kill(-old.pid, 'SIGKILL'); } catch { /* it quit */ }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  });
  const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  const first = spawn(python, [DRIVER], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: home, XDG_CONFIG_HOME: at('.config'), PATH: at('bin'), FIXTURE: home, AGENT_ID: 'tepig', HIVE_ROOT: '/hive', AGENT_DIR: '/hive/agents/tepig' }
  });
  fs.writeFileSync(at('first.tmp'), String(first.pid) + '\n');
  fs.renameSync(at('first.tmp'), at('first.pid'));
  let err = '';
  first.stderr.on('data', (d) => { err += d; });
  const [code, signal] = await new Promise((resolve) => first.on('exit', (...r) => resolve(r)));
  const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null);
  return { code, signal, old, first, read, asked: () => read('asked') !== null, launched: () => read('launched'), stderr: () => err };
}

test("its environ has none of the three and its process group is not the agent's, so killAll and the new Camp's sweep leave it", linux, async (t) => {
  const r = await restartFromAgent(t, { scope: 'app.slice/terminal.scope' });
  const second = JSON.parse(r.read('second.json') ?? 'null');
  assert.ok(second, 'a second start ran: ' + r.stderr());
  for (const k of ['AGENT_ID', 'HIVE_ROOT', 'AGENT_DIR']) assert.ok(!(k in second.env), k);
  assert.notEqual(second.pgid, r.first.pid);
  assert.notEqual(second.sid, r.first.pid);
});

test('launched from a bound scope: the lifeline ends, the restarter still reaches launch', linux, async (t) => {
  const r = await restartFromAgent(t, { scope: 'agents.slice/camp-agent-tepig-1-1.scope', systemdRun: MOVES, lifelineEnds: true });
  assert.equal(r.signal, 'SIGKILL', 'the first process went down with the agent: ' + r.stderr());
  await until(() => r.launched());
  assert.match(r.launched(), /--camp-external-restart=/);
});

test('systemd-run missing from PATH, AGENT_ID set: Camp is asked to quit and the new one is launched, exit 0', linux, async (t) => {
  const r = await restartFromAgent(t, { scope: 'app.slice/terminal.scope' });
  assert.equal(r.code, 0, r.stderr());
  assert.ok(r.asked());
  assert.match(r.launched(), /--camp-external-restart=/);
});

test('injected failure in a run-*.scope: Camp still restarted', linux, async (t) => {
  const r = await restartFromAgent(t, { scope: 'agents.slice/run-u7.scope', systemdRun: 'exit 1' });
  assert.equal(r.code, 0, r.stderr());
  assert.ok(r.asked());
  assert.match(r.launched(), /--camp-external-restart=/);
});

test('injected failure in a camp-agent-*.scope: exit non-zero, no quit request, Camp alive', linux, async (t) => {
  const r = await restartFromAgent(t, { scope: 'agents.slice/camp-agent-tepig-1-1.scope', systemdRun: 'echo no bus >&2; exit 1' });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr(), /camp-restart: /, 'it says why');
  assert.equal(r.asked(), false);
  assert.equal(r.launched(), null);
  assert.ok(alive(r.old.pid));
});

test('no systemd-run: the fake launcher runs with the token; with it: argv unchanged', linux, () => {
  const names = ['test_launch_without_systemd_starts_camp_directly', 'test_launch_enters_the_camp_ui_slice_in_its_own_group'];
  const r = spawnSync('python3', ['test-support/camp-external-restart.py', ...names.map((n) => 'ExternalRestartTest.' + n)], { cwd: REPO, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Ran 2 tests/);
});
