'use strict';

// Reproduce Claude Code's local-model rejection in a PTY without contacting
// Ollama or a hosted provider. The fake Messages endpoint returns 404.
const http = require('node:http');
const pty = require('node-pty');
const loadTs = require('../test-support/load-ts.cjs');
const localEngine = loadTs('src/main/localEngine.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'model_not_found' } }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  const agentEnv = {
    ...localEngine.localSpawnEnv(),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    API_TIMEOUT_MS: '12000',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
  };
  const env = buildPtyEnv(process.env, process.env.PATH || '', agentEnv, process.platform);
  for (const key of [
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
    'GOOGLE_APPLICATION_CREDENTIALS', 'ANTHROPIC_VERTEX_PROJECT_ID'
  ]) delete env[key];

  const output = { text: '' };
  const cli = pty.spawn('claude', [
    '--bare', '--print', '--model', localEngine.LOCAL_MODEL,
    '--max-turns', '1', '--output-format', 'text',
    'Reply exactly LOCAL_OK and nothing else.'
  ], {
    name: 'xterm-256color', cols: 100, rows: 30,
    cwd: process.cwd(), env
  });
  cli.onData((chunk) => { output.text = (output.text + chunk).slice(-16_384); });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && cli.pid) {
    if (requests.length > 0 && localEngine.isLocalModelFailure(output.text)) break;
    await wait(100);
  }
  try { cli.kill(); } catch { /* already exited */ }
  await new Promise((resolve) => server.close(resolve));

  const matched = localEngine.isLocalModelFailure(output.text);
  let now = 0;
  const health = localEngine.createLocalHealth(() => {}, () => now);
  health.record({ ok: true });
  if (matched) health.requestFailed('Replay of a local Claude model rejection');
  health.record({ ok: true });
  const cooldownActive = !health.usable();
  now += localEngine.LOCAL_FAILURE_COOLDOWN_MS;
  health.record({ ok: true });
  const eligibleAfterCooldown = health.usable();
  console.log(`mock_requests=${requests.length}`);
  console.log(`mock_routes=${requests.join(', ') || 'none'}`);
  console.log(`visible_model_error_matched=${matched}`);
  console.log(`cooldown_active=${cooldownActive}`);
  console.log(`eligible_after_cooldown=${eligibleAfterCooldown}`);
  if (requests.length === 0 || !matched || !cooldownActive || !eligibleAfterCooldown) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
