'use strict';
// The one runner for MCP stdio sessions. A session is over when every request id has a reply: a gate run loads
// boot, work and teardown so heavily that a per-session wall clock failed sessions whose replies had arrived.
// Exit is asserted only where the caller asks for it (awaitExit).
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

// What the runner leaves before node kills the whole test file, so a hang is still reported.
const HANG_MARGIN_MS = 10_000;
const DEFAULT_FILE_TIMEOUT_MS = 120_000;

/** Time left before the file-level --test-timeout (less the margin); it only shrinks as the file runs. */
function msToFileDeadline() {
  const args = process.execArgv;
  const i = args.findIndex((a) => a === '--test-timeout' || a.startsWith('--test-timeout='));
  const given = i < 0 ? NaN : Number(args[i].includes('=') ? args[i].split('=')[1] : args[i + 1]);
  const fileMs = Number.isFinite(given) && given > 0 ? given : DEFAULT_FILE_TIMEOUT_MS;
  return Math.max(0, fileMs - HANG_MARGIN_MS - process.uptime() * 1000);
}

/**
 * Writes the requests, ends stdin and resolves once each request id has a reply, then kills the server.
 * With awaitExit it resolves when the server has left by itself, with its exit code.
 */
function runMcpSession(bin, args, env, requests, { cwd = path.dirname(args[0]), awaitExit = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const wanted = requests.map((r) => r.id).filter((id) => id !== undefined);
    const responses = [];
    let stdout = '';
    let stderr = '';
    let pending = '';
    let done = false;
    const missing = () => wanted.filter((id) => !responses.some((r) => r.id === id));
    const settle = (finish, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      finish(value);
    };
    const fail = (why, mark) => {
      child.kill('SIGKILL');
      const ids = missing();
      const what = ids.length ? `no reply to id ${ids.join(', ')}` : 'did not exit';
      settle(reject, Object.assign(new Error(`MCP server ${why}: ${what}\nstdout:\n${stdout}\nstderr:\n${stderr}`), mark));
    };
    // fileDeadline tells the merge gate (campMergeSuite.ts REPORTER) the file ran out of time, with the load as it did.
    const timer = setTimeout(
      () => fail('hung until the test file deadline', { fileDeadline: { load1: os.loadavg()[0], cpus: os.cpus().length } }),
      msToFileDeadline()
    );
    // A server that left early breaks the pipe; 'close' reports it with the unanswered ids.
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      try {
        for (const line of lines) if (line.trim()) responses.push(JSON.parse(line));
      } catch {
        fail('wrote a line that is not JSON');
        return;
      }
      if (awaitExit || done || missing().length) return;
      // Settle after the exit so the caller can remove the folders the server ran from.
      clearTimeout(timer);
      child.once('exit', (code, signal) => settle(resolve, { code, signal, stdout, stderr, responses }));
      child.kill('SIGKILL');
    });
    child.on('error', (error) => settle(reject, error));
    child.on('close', (code, signal) => {
      if (done) return;
      if (missing().length) fail(`closed (code=${code}, signal=${signal})`);
      else settle(resolve, { code, signal, stdout, stderr, responses });
    });
    for (const req of requests) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...req })}\n`);
    child.stdin.end();
  });
}

module.exports = { runMcpSession, msToFileDeadline };
