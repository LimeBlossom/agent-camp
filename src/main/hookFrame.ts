/**
 * What a hook shim may put in the one frame it sends Camp's hook server (card 2402).
 * Claude sends every PostToolUse its whole tool_response (base64 images included); frames over
 * MAX_HOOK_FRAME_BYTES are dropped by the server, which used to lose the guard, the loop breaker
 * and steer injection for that call. HOOK_FRAME_JS is pasted into every shim hive.ts writes, so
 * a shim forwards only HookPayload's fields, keeps tool_response only where Camp reads it, and
 * cuts the largest strings (naming them in `truncated`) when the frame is still too big.
 */
import { SHELL_TOOL_NAMES } from './agentGuard';
import { CUT_PARTS, EXCERPT_HEAD_CHARS, EXCERPT_TAIL_CHARS, OUTPUT_PART_CAP_CHARS, SHIM_SAVE_PREFIX } from './contextSavers';

/** Codex's patch tool, whose body the guard reads like a shell command. */
const PATCH_TOOL_NAME = 'apply_patch';

/** Maximum JSON payload bytes in one newline-delimited hook frame (newline excluded). */
export const MAX_HOOK_FRAME_BYTES = 256 * 1024;

/** HookPayload's declared fields, in frame order. hook_event_name and agent_id come first so
 *  the server can name the sender of a frame it rejects from its first bytes.
 *  test/hook-frame.test.cjs fails when this and HookPayload (hooks.ts) differ. */
export const HOOK_PAYLOAD_FIELDS = [
  'hook_event_name', 'agent_id', 'owner_agent_id', 'provider', 'helper_mode', 'reset_at_ms', 'session_id',
  'pool_launch_id', 'transcript_path', 'last_assistant_message', 'context_window', 'rate_limits',
  'cwd', 'tool_name', 'tool_input', 'tool_response', 'error', 'tool_use_id', 'scratchpad_dir',
  'stop_hook_active', 'prompt', 'source', 'notification_type', 'message', 'model', 'input',
  'output', 'cache_read', 'cache_creation', 'truncated', 'saved_output'
] as const;

/** Tools whose tool_response Camp reads (excerptToolOutput); every other response is dropped. */
export const RESPONSE_TOOLS = Object.keys(CUT_PARTS);

/** Bytes kept free under the limit while cutting, for the `truncated` list itself. */
const CUT_SLACK_BYTES = 2048;
/** A shim with no guarded call exits empty after this much silence from Camp. */
const SHIM_FAIL_OPEN_MS = 5000;
/** A string this short is never cut. */
const MIN_CUT_CHARS = 1024;

/** True when the shim cut part of a shell command or patch: the guard reads all of tool_input
 *  for those tools (agentGuard shellCommandOf / patchTextOf), so it can no longer check the call. */
export function cutHidesCommand(toolName: string | undefined, truncated: unknown): boolean {
  if (!toolName || (!SHELL_TOOL_NAMES.includes(toolName) && toolName !== PATCH_TOOL_NAME) || !Array.isArray(truncated)) return false;
  return truncated.some((p) => typeof p === 'string' && (p === 'tool_input' || p.startsWith('tool_input.')));
}

/**
 * Plain JavaScript shared by every shim (they run as standalone .cjs/.mjs files, so it is
 * pasted in as source). Defines:
 *   campFrame(raw) -> { text, bytes, over }   the frame to send, without its newline
 *   campDeny(reason) -> string                a Claude-shaped PreToolUse deny
 *   campRequest(net, sock, payload, finish)   send one frame, call finish(responseText); a
 *     PreToolUse whose connection closes with no answer (an oversized frame the server
 *     dropped) finishes with campDeny instead of a silent allow. No connection at all (Camp
 *     not running) still exits 0 as before.
 *     It also owns the shim's time limit. HIVE_HOOK_GUARD_WAIT_MS (or guardWaitMs, for a shim
 *     no Claude session uses) marks a PreToolUse as guarded: no answer in that time refuses the
 *     call. Anything else, and every Claude session, exits empty after 5 s of silence.
 *     HIVE_HOOK_SHIM_WAIT_MS replaces either wait; 0 removes the timer, so the shim ends only
 *     on the server's verdict (reply, close or socket error).
 */
export const HOOK_FRAME_JS = `
const CAMP_FIELDS = ${JSON.stringify(HOOK_PAYLOAD_FIELDS)};
const CAMP_LIMIT = ${MAX_HOOK_FRAME_BYTES};
const CAMP_RESPONSE_TOOLS = ${JSON.stringify(RESPONSE_TOOLS)};
const CAMP_CUT_PARTS = ${JSON.stringify(CUT_PARTS)};
// An output part too big for the frame: save it whole to a temp file, keep head + tail (card 2458).
function campSaveParts(out) {
  const r = out.tool_response;
  const parts = CAMP_CUT_PARTS[out.tool_name];
  if (!parts || !r || typeof r !== 'object') return;
  let fs;
  try { fs = typeof require === 'function' ? require('fs') : process.getBuiltinModule('fs'); } catch (_) { return; }
  let tmp;
  try { tmp = (typeof require === 'function' ? require('os') : process.getBuiltinModule('os')).tmpdir(); } catch (_) { return; }
  const id = String(out.tool_use_id || (Date.now() + '-' + process.pid)).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  for (const k of parts) {
    // A dotted part name (Read's file.content) reaches into a nested object.
    const path = k.split('.');
    let o = r;
    for (let i = 0; i < path.length - 1 && o && typeof o === 'object'; i++) o = o[path[i]];
    if (!o || typeof o !== 'object') continue;
    const leaf = path[path.length - 1];
    const v = o[leaf];
    if (typeof v !== 'string' || v.length <= ${OUTPUT_PART_CAP_CHARS}) continue;
    const file = tmp + '/${SHIM_SAVE_PREFIX}' + id + '-' + k.replace(/\\./g, '-') + '.txt';
    try { fs.writeFileSync(file, v, 'utf8'); } catch (_) { continue; }
    out.saved_output = out.saved_output || {};
    out.saved_output[k] = { file: file, chars: v.length, lines: v.split('\\n').length };
    o[leaf] = v.slice(0, ${EXCERPT_HEAD_CHARS}) + v.slice(v.length - ${EXCERPT_TAIL_CHARS});
  }
}
function campFrame(raw) {
  let out = {};
  for (const k of CAMP_FIELDS) if (raw && raw[k] !== undefined) out[k] = raw[k];
  const r = out.tool_response;
  if (r !== undefined && (CAMP_RESPONSE_TOOLS.indexOf(out.tool_name) === -1 || (r && r.isImage === true))) delete out.tool_response;
  let text = JSON.stringify(out);
  let bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= CAMP_LIMIT) return { text: text, bytes: bytes, over: false };
  out = JSON.parse(text);
  const cut = [];
  if (out.tool_response !== undefined) campSaveParts(out);
  text = JSON.stringify(out);
  bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= CAMP_LIMIT) return { text: text, bytes: bytes, over: false };
  if (out.tool_response !== undefined) { delete out.tool_response; cut.push('tool_response'); }
  const room = CAMP_LIMIT - ${CUT_SLACK_BYTES};
  for (let i = 0; i < 64; i++) {
    text = JSON.stringify(out);
    bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= room) break;
    let best = null;
    const walk = (obj, path, depth) => {
      if (depth > 8) return;
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        const p = path ? path + '.' + k : k;
        if (typeof v === 'string') { if (!best || v.length > best.v.length) best = { obj: obj, k: k, v: v, p: p }; }
        else if (v && typeof v === 'object') walk(v, p, depth + 1);
      }
    };
    walk(out, '', 0);
    if (!best || best.v.length <= ${MIN_CUT_CHARS}) break;
    const keep = Math.max(${MIN_CUT_CHARS}, best.v.length - (bytes - room) - 128);
    best.obj[best.k] = best.v.slice(0, keep) + '\\n[camp: cut ' + (best.v.length - keep) + ' of ' + best.v.length + ' chars to fit the hook frame]';
    if (cut.indexOf(best.p) === -1) cut.push(best.p);
  }
  if (cut.length) out.truncated = cut;
  text = JSON.stringify(out);
  bytes = Buffer.byteLength(text, 'utf8');
  return { text: text, bytes: bytes, over: bytes > CAMP_LIMIT };
}
function campDeny(reason) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}
function campRequest(net, sock, payload, finish, guardWaitMs) {
  const f = campFrame(payload);
  const pre = payload.hook_event_name === 'PreToolUse';
  const guardWait = pre ? Number(process.env.HIVE_HOOK_GUARD_WAIT_MS) || guardWaitMs || 0 : 0;
  let resp = '';
  let connected = false;
  let finished = false;
  const end = (failed) => {
    if (finished) return;
    finished = true;
    if (pre && (failed || !resp)) {
      resp = campDeny(f.over
        ? 'Denied by Camp: this call\\'s hook payload is ' + f.bytes + ' bytes, over Camp\\'s ' + CAMP_LIMIT + '-byte limit even after cutting, so the guard could not check it. Split the content into smaller pieces.'
        : 'Denied by Camp: the hook server closed the connection without a decision, so the guard could not check this call. Retry it.');
    }
    finish(resp);
  };
  const refuse = (why) => {
    if (finished) return;
    finished = true;
    finish(campDeny('Denied by Camp: ' + why + ', so this call was not checked and did not run. This is not a refusal of the call itself: try the same call again.'));
  };
  const wait = process.env.HIVE_HOOK_SHIM_WAIT_MS;
  if (wait !== '0') setTimeout(() => {
    if (guardWait) refuse('the safety check timed out'); else process.exit(0);
  }, Number(wait) || guardWait || ${SHIM_FAIL_OPEN_MS}).unref();
  // Camp not running (no socket, or nobody listening on it) must not stop a worker.
  const unreachable = (e) => {
    const code = e && e.code;
    if (guardWait && code !== 'ENOENT' && code !== 'ECONNREFUSED') refuse('the safety check could not be reached (' + (code || e) + ')');
    else process.exit(0);
  };
  try {
    const c = net.createConnection(sock, () => { connected = true; c.write(f.text + '\\n'); });
    c.setEncoding('utf8');
    c.on('data', (d) => { resp += d; });
    c.on('end', () => end(false));
    c.on('close', () => end(false));
    c.on('error', (e) => { if (connected && pre) end(true); else unreachable(e); });
  } catch (e) { unreachable(e); }
}
`;
