import * as fs from 'node:fs';
import * as path from 'node:path';
import { AGENT_GUARDS, type GuardId } from './agentGuard';
import { VISUAL_CHECK_TIERS, WORK_KINDS } from '../shared/workKind';

/** Days of log.jsonl a guard's denial rate is measured over. */
export const CORE_RATE_WINDOW_DAYS = 14;
/** Floor-wide denials per day at which a guard's promptLine joins every worker's core. Each denial
 *  resends a worker's whole context (about 0.65% of Codex's 5h window); below this rate the line
 *  costs more in every call's prefix than the denials it would prevent. */
export const CORE_DENIAL_THRESHOLD = 0.5;
/** Characters the core may hold: under the 12.5k-char role prompt measured 2026-11-29. */
export const CORE_CAP = 12_000;

export const CONTEXT_MANIFEST_FILE = 'context-manifest.json';

/** The protocol a worker needs every call, used when the caller has no fuller protocol text. */
export const CORE_PROTOCOL_ESSENTIALS = [
  'HIVE PROTOCOL: read your memory.md at the start; your card, messages and branch state arrive in the first prompt, so do not re-read them; never reread inbox/.done; file routine inbox mail with `hive-ack <id>...`, and action-required notices with `hive-ack <id> --action "..."`.',
  'Tell another agent something with the camp tool inform {to, subject, body}; change your card with patch_my_card. tasks.json is read-only.',
  'At the end of a task update memory.md, then call finish_card once: it commits, writes your brief, sends the Boss your done and files the card\'s inbox notices.'
].join('\n');

const DAY_MS = 86_400_000;

export interface GuardLogEntry { kind?: unknown; ts?: unknown; guard?: unknown; reason?: unknown }

function entryMs(ts: unknown): number {
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') return Date.parse(ts);
  return NaN;
}

function guardOf(e: GuardLogEntry): GuardId | undefined {
  if (typeof e.guard === 'string' && Object.hasOwn(AGENT_GUARDS, e.guard)) return e.guard as GuardId;
  if (e.guard != null || typeof e.reason !== 'string') return undefined;
  const reason = e.reason;
  return (Object.keys(AGENT_GUARDS) as GuardId[]).find((id) => AGENT_GUARDS[id].reason.test(reason));
}

/** Denials per day by guard over the last CORE_RATE_WINDOW_DAYS. */
export function guardDenialRates(log: Iterable<GuardLogEntry>, nowMs: number): Partial<Record<GuardId, number>> {
  const from = nowMs - CORE_RATE_WINDOW_DAYS * DAY_MS;
  const counts: Partial<Record<GuardId, number>> = {};
  for (const e of log) {
    if (e?.kind !== 'guard-deny') continue;
    const ms = entryMs(e.ts);
    if (!(ms >= from && ms <= nowMs)) continue;
    const id = guardOf(e);
    if (id) counts[id] = (counts[id] ?? 0) + 1;
  }
  const rates: Partial<Record<GuardId, number>> = {};
  for (const [id, n] of Object.entries(counts) as Array<[GuardId, number]>) rates[id] = n / CORE_RATE_WINDOW_DAYS;
  return rates;
}

/** guard-deny entries from a log.jsonl, skipping every other line unparsed. */
export function readGuardDenials(logPath: string): GuardLogEntry[] {
  let text: string;
  try { text = fs.readFileSync(logPath, 'utf8'); } catch { return []; }
  const out: GuardLogEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"guard-deny"')) continue;
    try { out.push(JSON.parse(line) as GuardLogEntry); } catch { /* a torn line */ }
  }
  return out;
}

/** The worker core: protocol, the promptLine of every guard firing at or above the threshold, VISUAL_CHECK_TIERS. */
export function buildCore(opts: { rates: Partial<Record<string, number>>; protocol?: string }): string {
  const lines = (Object.keys(AGENT_GUARDS) as GuardId[])
    .filter((id) => (opts.rates[id] ?? 0) >= CORE_DENIAL_THRESHOLD)
    .map((id) => `- ${AGENT_GUARDS[id].promptLine}`);
  return [
    opts.protocol ?? CORE_PROTOCOL_ESSENTIALS,
    lines.length ? `GUARDED (a denied command still costs a model call):\n${lines.join('\n')}` : '',
    VISUAL_CHECK_TIERS
  ].filter(Boolean).join('\n');
}

export interface KindLayer { memory: string[]; skills: string[] }
export interface ContextManifest { kinds: Record<string, KindLayer>; omit: KindLayer }

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? v as string[] : undefined;

function layerOf(v: unknown): KindLayer | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const memory = o.memory === undefined ? [] : strings(o.memory);
  const skills = o.skills === undefined ? [] : strings(o.skills);
  return memory && skills ? { memory, skills } : undefined;
}

/** `<hive>/context-manifest.json`, validated. Throws, naming the file, when it is missing or malformed. */
export function readContextManifest(hiveRoot: string): ContextManifest {
  const file = path.join(hiveRoot, CONTEXT_MANIFEST_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is missing or not JSON (${(e as Error).message}); every worker's kind layer comes from it.`);
  }
  const o = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  const kindsIn = o.kinds && typeof o.kinds === 'object' ? o.kinds as Record<string, unknown> : undefined;
  if (!kindsIn) throw new Error(`${file} needs a "kinds" object mapping work kinds to {memory, skills}.`);
  const kinds: Record<string, KindLayer> = {};
  for (const [k, v] of Object.entries(kindsIn)) {
    const layer = layerOf(v);
    if (!layer) throw new Error(`${file}: kind "${k}" must be {memory: string[], skills: string[]}.`);
    kinds[k] = layer;
  }
  const omit = o.omit === undefined ? { memory: [], skills: [] } : layerOf(o.omit);
  if (!omit) throw new Error(`${file}: "omit" must be {memory: string[], skills: string[]}.`);
  return { kinds, omit };
}

/** The layer for a work kind; a missing, unknown or untagged kind gets the code layer. */
export function kindLayer(manifest: ContextManifest, kind: string | null | undefined): KindLayer {
  const tagged = typeof kind === 'string' && Object.hasOwn(manifest.kinds, kind) ? manifest.kinds[kind] : undefined;
  return tagged ?? manifest.kinds.code ?? { memory: [], skills: [] };
}

/** Problems that make the manifest drift from what exists: an untagged skill or memory file, a
 *  name the manifest lists that does not exist, a kind that is not a WORK_KIND, no code layer. */
export function manifestLint(manifest: ContextManifest, have: { skills: string[]; memory: string[] }): string[] {
  const problems: string[] = [];
  if (!manifest.kinds.code) problems.push(`${CONTEXT_MANIFEST_FILE} has no "code" kind; code is every kind's fallback.`);
  for (const k of Object.keys(manifest.kinds)) {
    if (!(WORK_KINDS as readonly string[]).includes(k)) problems.push(`${CONTEXT_MANIFEST_FILE}: kind "${k}" is not a work kind (${WORK_KINDS.join(', ')}).`);
  }
  const layers = [...Object.values(manifest.kinds), manifest.omit];
  for (const what of ['skills', 'memory'] as const) {
    const named = new Set(layers.flatMap((l) => l[what]));
    const exists = new Set(have[what]);
    for (const n of have[what]) if (!named.has(n)) problems.push(`${what === 'skills' ? 'skill' : 'memory file'} "${n}" is in no kind and not omitted in ${CONTEXT_MANIFEST_FILE}.`);
    for (const n of named) if (!exists.has(n)) problems.push(`${CONTEXT_MANIFEST_FILE} names ${what === 'skills' ? 'skill' : 'memory file'} "${n}", which does not exist.`);
  }
  return problems;
}

/** The MEMORY.md index lines that link to these files, in index order. */
export function memoryLines(indexText: string, files: string[]): string[] {
  const want = files.map((f) => `](${f})`);
  return indexText.split('\n').filter((l) => /^\s*- \[/.test(l) && want.some((w) => l.includes(w)));
}

/** Core first, then the kind layer's memory lines, then volatile text, so the cached prefix holds.
 *  Skills are filtered in each engine's native catalog, never pasted here. */
export function buildPack(opts: { core: string; layer: KindLayer; memoryIndex: string; memoryDir?: string; volatile?: string }): string {
  const lines = memoryLines(opts.memoryIndex, opts.layer.memory);
  const memory = lines.length
    ? `MEMORY for this step (${opts.memoryDir ?? 'the global memory folder'}; read a file when its line applies):\n${lines.join('\n')}`
    : '';
  return [opts.core, memory, opts.volatile?.trim() ?? ''].filter(Boolean).join('\n\n');
}

/** Claude `skillOverrides` turning off every skill the layer does not tag. */
export function claudeSkillOverrides(layer: KindLayer, allSkills: string[]): Record<string, 'off'> {
  const keep = new Set(layer.skills);
  return Object.fromEntries(allSkills.filter((s) => !keep.has(s)).map((s) => [s, 'off' as const]));
}

/** Skill folder names (each holding a SKILL.md) under a skills dir. */
export function skillNames(skillsDir: string): string[] {
  try {
    return fs.readdirSync(skillsDir).filter((n) => fs.existsSync(path.join(skillsDir, n, 'SKILL.md'))).sort();
  } catch { return []; }
}

/** Memory file names in a memory dir, the MEMORY.md index excluded. */
export function memoryFileNames(memoryDir: string): string[] {
  try {
    return fs.readdirSync(memoryDir).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md').sort();
  } catch { return []; }
}
