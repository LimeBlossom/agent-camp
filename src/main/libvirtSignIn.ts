/**
 * Card camp-win11-sign-in: a picture of the win11 screen, and signing Windows in with the password from Camp's
 * encrypted store. A worker asks for either op by name and can choose no text and no keys. Every error here is a
 * fixed sentence: virsh names the key codes it was given, so nothing it says about a key may be repeated.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { campTempDir } from './campTempDir';
import { removeTreeSync } from './removeTree';
import type { VirshOut } from './libvirtBroker';

export interface SignInDeps {
  /** The stored win11 password; undefined when there is none. */
  password: () => string | undefined;
  /** The file that marks an attempt as unfinished or failed. Outside the hive, where no worker writes. */
  signInState: () => string;
  wait: (ms: number) => Promise<void>;
}

type Virsh = (command: string, args: string[], timeoutMs: number) => Promise<VirshOut>;

export interface SignInVm {
  /** virsh on the win11 domain, with the command on stdin: the keys spell the password, and other processes can read argv. */
  virshStdin: Virsh;
  agent: (cmd: Record<string, unknown>, timeoutMs: number) => Promise<{ ok: true; ret: Record<string, unknown> } | { ok: false; error: string }>;
  /** Saves a picture in the job's result folder. */
  picture: () => Promise<{ ok: true; file: string } | { ok: false; error: string }>;
}

const KEY_TIMEOUT_MS = 10_000;
const AGENT_TIMEOUT_MS = 30_000;
const SCREENSHOT_TIMEOUT_MS = 60_000;
/** How long a key is held, and the longer gap that lets it come up before the next one goes down. */
const KEY_HOLD_MS = 50;
const KEY_GAP_MS = 150;
/** The lock screen slides away before its password field takes keys. */
const WAKE_SETTLE_MS = 3000;
const PROBE_POLL_MS = 500;
const PROBE_POLLS = 60;
const SESSION_POLL_MS = 2000;
const SESSION_POLLS = 60;

// ── keys, US layout ───────────────────────────────────────────────────────────

const SHIFT = 'KEY_LEFTSHIFT';
/** [key, plain character, shifted character] */
const SYMBOL_KEYS: ReadonlyArray<readonly [string, string, string]> = [
  ['KEY_1', '1', '!'], ['KEY_2', '2', '@'], ['KEY_3', '3', '#'], ['KEY_4', '4', '$'], ['KEY_5', '5', '%'],
  ['KEY_6', '6', '^'], ['KEY_7', '7', '&'], ['KEY_8', '8', '*'], ['KEY_9', '9', '('], ['KEY_0', '0', ')'],
  ['KEY_MINUS', '-', '_'], ['KEY_EQUAL', '=', '+'], ['KEY_LEFTBRACE', '[', '{'], ['KEY_RIGHTBRACE', ']', '}'],
  ['KEY_BACKSLASH', '\\', '|'], ['KEY_SEMICOLON', ';', ':'], ['KEY_APOSTROPHE', "'", '"'], ['KEY_GRAVE', '`', '~'],
  ['KEY_COMMA', ',', '<'], ['KEY_DOT', '.', '>'], ['KEY_SLASH', '/', '?']
];
const CHORDS: ReadonlyMap<string, string[]> = new Map<string, string[]>([
  [' ', ['KEY_SPACE']],
  ...SYMBOL_KEYS.flatMap(([key, plain, shifted]): Array<[string, string[]]> => [[plain, [key]], [shifted, [SHIFT, key]]]),
  ...[...'abcdefghijklmnopqrstuvwxyz'].flatMap((c): Array<[string, string[]]> => [
    [c, ['KEY_' + c.toUpperCase()]], [c.toUpperCase(), [SHIFT, 'KEY_' + c.toUpperCase()]]
  ])
]);

/** One chord per character, or null when a US keyboard has no key for one of them. */
function chordsFor(text: string): string[][] | null {
  const chords = [...text].map((c) => CHORDS.get(c));
  return chords.every((c): c is string[] => c !== undefined) ? chords : null;
}

// ── the picture ───────────────────────────────────────────────────────────────

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RGB_BYTES = 3;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** virsh writes PNG or binary PPM, depending on the QEMU version. Anything else is null. */
function toPng(picture: Buffer): Buffer | null {
  if (picture.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return picture;
  const head = /^P6\s+(\d{1,5})\s+(\d{1,5})\s+255\s/.exec(picture.toString('latin1', 0, 64));
  if (!head) return null;
  const width = Number(head[1]);
  const height = Number(head[2]);
  const stride = width * RGB_BYTES;
  const pixels = picture.subarray(head[0].length);
  if (!width || !height || pixels.length < stride * height) return null;
  const rows = Buffer.alloc((stride + 1) * height); // each row starts with filter type 0
  for (let y = 0; y < height; y++) pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  return Buffer.concat([PNG_MAGIC, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))]);
}

/** The win11 screen as a PNG. virsh writes to a private folder, never into one a worker can change. */
export async function screenPng(virsh: Virsh): Promise<{ ok: true; png: Buffer } | { ok: false; error: string }> {
  const dir = campTempDir('win11-screen');
  try {
    const file = join(dir, 'screen');
    const r = await virsh('screenshot', [file], SCREENSHOT_TIMEOUT_MS);
    if (r.code !== 0) return { ok: false, error: r.stderr.trim().slice(0, 500) || 'virsh took no screenshot' };
    const png = toPng(readFileSync(file));
    return png ? { ok: true, png } : { ok: false, error: 'virsh wrote neither PNG nor PPM' };
  } finally {
    removeTreeSync(dir);
  }
}

// ── the session ───────────────────────────────────────────────────────────────

type Session = 'unlocked' | 'locked' | 'signed-out';
const SESSIONS: readonly string[] = ['unlocked', 'locked', 'signed-out'] satisfies Session[];
/** LogonUI runs while Windows shows its lock or sign-in screen, and explorer runs once someone is signed in. With neither, Windows is still starting. */
const PROBE = {
  path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  arg: ['-NoProfile', '-NonInteractive', '-Command',
    "$n = (Get-Process).ProcessName; if ($n -contains 'explorer') { if ($n -contains 'LogonUI') { 'locked' } else { 'unlocked' } } elseif ($n -contains 'LogonUI') { 'signed-out' } else { 'starting' }"],
  'capture-output': true
};

async function session(vm: SignInVm, wait: SignInDeps['wait']): Promise<Session | null> {
  const start = await vm.agent({ execute: 'guest-exec', arguments: PROBE }, AGENT_TIMEOUT_MS);
  const pid = start.ok ? (start.ret.value as { pid?: unknown } | undefined)?.pid : undefined;
  if (typeof pid !== 'number') return null;
  for (let i = 0; i < PROBE_POLLS; i++) {
    const st = await vm.agent({ execute: 'guest-exec-status', arguments: { pid } }, AGENT_TIMEOUT_MS);
    if (!st.ok) return null;
    const v = st.ret.value as { exited?: boolean; 'out-data'?: string } | undefined;
    if (v?.exited) {
      const said = Buffer.from(v['out-data'] ?? '', 'base64').toString('utf8').trim();
      return SESSIONS.includes(said) ? said as Session : null;
    }
    await wait(PROBE_POLL_MS);
  }
  return null;
}

// ── signing in ────────────────────────────────────────────────────────────────

const BLOCKED = 'sign-in is blocked until the Boss writes {"op":"signin-clear"} to libvirt-requests/<id>.json in the Boss\'s own agent folder';
const NO_SESSION = 'the guest agent did not say whether win11 is signed in, so nothing was typed';
const NO_WAKE = 'virsh could not wake the lock screen, so nothing was typed';
const NO_BLOCK_FILE = 'Camp could not record the attempt, so nothing was typed';
const TYPING_FAILED = 'virsh failed while typing; ' + BLOCKED;
const NOT_SIGNED_IN = 'win11 did not sign in; ' + BLOCKED;

export const clearSignInBlock = (deps: SignInDeps): void => rmSync(deps.signInState(), { force: true });

/** One attempt. The block is written before the first key of the password and removed only by a sign-in that worked, so a crash leaves it. */
export async function signIn(vm: SignInVm, deps: SignInDeps): Promise<Record<string, unknown>> {
  const password = deps.password();
  if (!password) return { ok: false, op: 'signin', error: 'refused: no-password-stored' };
  const chords = chordsFor(password);
  if (!chords) return { ok: false, op: 'signin', error: 'refused: password-not-typable (a character has no US key)' };

  const press = async (...keys: string[]): Promise<boolean> => {
    try {
      const r = await vm.virshStdin('send-key', ['--codeset', 'linux', '--holdtime', String(KEY_HOLD_MS), ...keys], KEY_TIMEOUT_MS);
      await deps.wait(KEY_GAP_MS);
      return r.code === 0;
    } catch { return false; }
  };
  const clearField = async (): Promise<boolean> => await press('KEY_LEFTCTRL', 'KEY_A') && await press('KEY_BACKSPACE');
  const failedUnseen = (error: string): Record<string, unknown> => ({ ok: false, op: 'signin', status: 'failed', error });
  const withPicture = async (result: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const p = await vm.picture();
    return { ...result, ...(p.ok ? { screenshot: p.file } : { screenshotError: p.error }) };
  };
  const failed = (error: string): Promise<Record<string, unknown>> => withPicture(failedUnseen(error));
  const signedIn = (status: 'ok' | 'already-signed-in'): Promise<Record<string, unknown>> => withPicture({ ok: true, op: 'signin', status });

  const before = await session(vm, deps.wait);
  if (before === 'unlocked') return signedIn('already-signed-in');
  const block = deps.signInState();
  if (existsSync(block)) return { ok: false, op: 'signin', error: 'refused: ' + BLOCKED };
  if (!before) return failed(NO_SESSION);

  // Ctrl alone lifts the lock screen and types nothing.
  if (!await press('KEY_LEFTCTRL')) return failed(NO_WAKE);
  await deps.wait(WAKE_SETTLE_MS);
  const awake = await session(vm, deps.wait);
  if (awake === 'unlocked') return signedIn('already-signed-in');
  if (!awake) return failed(NO_SESSION);

  try {
    mkdirSync(dirname(block), { recursive: true });
    writeFileSync(block, JSON.stringify({ attemptedAt: new Date().toISOString() }) + '\n');
  } catch { return failed(NO_BLOCK_FILE); }

  let typed = await clearField();
  for (const chord of chords) typed = typed && await press(...chord);
  if (!typed) {
    await clearField();
    return failedUnseen(TYPING_FAILED);
  }
  // Enter may have arrived even when virsh says it failed, so clearing now could delete text on the desktop.
  if (!await press('KEY_ENTER')) return failedUnseen(TYPING_FAILED);

  for (let i = 0; i < SESSION_POLLS; i++) {
    if (await session(vm, deps.wait) === 'unlocked') {
      try { clearSignInBlock(deps); } catch { /* stays blocked; the Boss can clear it */ }
      return signedIn('ok');
    }
    await deps.wait(SESSION_POLL_MS);
  }
  return failed(NOT_SIGNED_IN);
}
