'use strict';
/** Shared by the agent-session tests: a throwaway hive, real fake sessions, a real owner process, and cleanup by pid. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { until } = require('./wait.cjs');
const loadTs = require('./load-ts.cjs');

const { readProcBytes } = loadTs('src/main/procEnviron.ts');

const OWNER = path.join(__dirname, 'session-owner.cjs');
const FAKE = path.join(__dirname, 'fake-session.sh');

/** Running, zombies excluded: a killed child of this test stays a zombie until Node reaps it. */
function alive(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch { return false; }
}

/** Ends every fake session whose out file lies under dir, however it was started and whoever adopted it. */
async function endFakes(dir) {
  const mark = `FAKE_SESSION_OUT=${dir}${path.sep}`;
  await until(() => {
    let unread = false;
    const left = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map(Number).filter((pid) => {
      if (pid === process.pid || !alive(pid)) return false;
      const environ = readProcBytes(pid);
      if (environ === 'unsettled') unread = true;
      return Buffer.isBuffer(environ) && environ.toString('utf8').split('\0').some((v) => v.startsWith(mark));
    });
    for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    return !unread && left.length === 0;
  });
}

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-agent-session-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot);
  const ledgerFile = path.join(dir, 'sessions.json');
  const logFile = path.join(dir, 'rows.jsonl');
  const pids = new Set();
  t.after(async () => {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    if (process.platform === 'linux') await endFakes(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let n = 0;
  const readOut = async (out) => {
    await until(() => fs.existsSync(out));
    const [pid, child] = fs.readFileSync(out, 'utf8').trim().split(' ').map(Number);
    pids.add(pid); pids.add(child);
    return { pid, child };
  };
  /** A session left by an earlier Camp: not a child of the owner under test, and older than it. */
  const leftover = async (env) => {
    const out = path.join(dir, `leftover-${n++}`);
    const base = { PATH: process.env.PATH, FAKE_SESSION_OUT: out };
    spawn(FAKE, [], { detached: true, stdio: 'ignore', env: { ...base, ...env } }).unref();
    return readOut(out);
  };
  /** Starts an owner; resolves once it has reported every spawn. */
  const owner = async (spawns, over = {}) => {
    const wanted = spawns.map((s) => ({ out: path.join(dir, `session-${n++}`), ...s }));
    const child = spawn(process.execPath, [OWNER, JSON.stringify({ hiveRoot, ledgerFile, logFile, spawns: wanted, ...over })],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    pids.add(child.pid);
    let out = ''; let err = ''; let exited = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', () => { exited = true; });
    await until(() => exited || out.split('\n').length > wanted.length);
    const results = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    if (results.length < wanted.length) throw new Error('the owner exited early: ' + err.slice(-1500));
    for (const r of results) { if (r.pid) pids.add(r.pid); if (r.bystander) pids.add(r.bystander); }
    return { child, results, session: (i) => readOut(wanted[i].out), outOf: (i) => wanted[i].out };
  };
  const rows = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, hiveRoot, ledgerFile, logFile, leftover, owner, rows, identity: (agentId) => ({ AGENT_ID: agentId, HIVE_ROOT: hiveRoot }) };
}

module.exports = { rig, alive, endFakes };
