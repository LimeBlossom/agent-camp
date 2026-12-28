/**
 * A finished snip becomes a todo card for the boss, with the PNG, the app
 * context and the logs saved under <hive>/card-attachments/<card id>/, then an
 * inform so the boss categorizes and routes it. The inform lands in the inbox
 * whether or not the boss is awake.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { removeTreeSync } from './removeTree';
import { basename, dirname, join } from 'node:path';
import type { HiveManager, HiveTask } from './hive';
import { DEFAULT_PRIORITY } from '../shared/taskPriority';
import { backlogPatch } from '../shared/backlog';
import { snipTitle, type SnipSetPriority } from '../shared/snip';
import { getValidProjects } from './campTools';
import type { SnipContext } from './snipContext';

export const SNIP_ATTACH_DIR = 'card-attachments';
export const SNIP_LEVEL_DIR = 'level-data';

/** Folder names that are not the project's name on the board. */
const PROJECT_ALIASES: Record<string, string> = {
  gravitytactics: 'WWR',
  wheneverwerise: 'WWR',
  cardcaptortactics: 'CCT',
  munderdifflin: 'PokeCamp'
};
const FALLBACK_PROJECT = 'Studio';

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const pad = (n: number): string => String(n).padStart(2, '0');

/** `snip-YYYYMMDD-HHMMSS`, UTC. */
export function snipCardId(now: Date): string {
  return `snip-${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

/** The repo holding `dir`: the nearest folder with a `.git`, and for a worktree the main checkout it belongs to. */
function repoRoot(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    const git = join(d, '.git');
    try {
      const st = statSync(git);
      if (st.isDirectory()) return d;
      if (st.isFile()) {
        const m = readFileSync(git, 'utf8').match(/^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/m);
        return m ? m[1] : d;
      }
    } catch { /* no .git here */ }
    if (dirname(d) === d) return null;
  }
}

/** The board project a free-text name means, through the aliases; Studio when it names none. */
export function boardProject(name: string, validProjects: readonly string[]): string {
  const valid = (n: string): string | undefined => validProjects.find((p) => norm(p) === norm(n));
  return valid(PROJECT_ALIASES[norm(name)] ?? name) ?? valid(FALLBACK_PROJECT) ?? validProjects[0] ?? FALLBACK_PROJECT;
}

/** The board project a snip most likely belongs to; always one of `validProjects` when Studio is. */
export function guessSnipProject(ctx: SnipContext, validProjects: readonly string[], artifactProjects?: Readonly<Record<string, string>>): string {
  const valid = (name: string): string | null => validProjects.find((p) => norm(p) === norm(name)) ?? null;
  const fallback = boardProject(FALLBACK_PROJECT, validProjects);
  const artifactId = ctx.artifactUrl?.match(/\/artifact\/([^/?#]+)/)?.[1];
  if (artifactId && artifactProjects) {
    const mapped = Object.prototype.hasOwnProperty.call(artifactProjects, artifactId) ? valid(artifactProjects[artifactId]) : null;
    if (mapped) return mapped;
  }
  if (ctx.kind === 'camp') return valid('PokeCamp') ?? fallback;
  if (ctx.kind === 'unity' && ctx.unityProject) {
    return boardProject(basename(repoRoot(ctx.unityProject) ?? ctx.unityProject), validProjects);
  }
  return fallback;
}

export interface SnipInput { note: string; png: Buffer; context: SnipContext; now: Date; /** 'backlog' files the card shelved and mails no one; default 'start'. */ mode?: 'start' | 'backlog'; /** Set by Lime in the dialog; undefined is Boss Decides: the card gets the default and the inform asks for a priority. */ priority?: SnipSetPriority }

export interface FileSnipOptions {
  validProjects?: readonly string[];
  guessProject?: (ctx: SnipContext, validProjects: readonly string[], artifactProjects?: Readonly<Record<string, string>>) => string;
  /** Artifact id -> board project, for routing a snip of a claude.ai artifact. */
  artifactProjects?: Readonly<Record<string, string>>;
  /** Who gets the routing inform: the `snip` message route, the boss by default. */
  to?: string;
}

export type FileSnipResult = { ok: true; cardId: string } | { ok: false; error: string };

export type SnipAttachment = { kind: 'snip' | 'context' | 'logs' | 'level-data'; path: string };

function appLabel(ctx: SnipContext): string {
  const w = ctx.window;
  return w.title?.trim() || w.processName || w.wmClass?.[1] || w.wmClass?.[0] || 'screen';
}

function appLine(ctx: SnipContext): string {
  const w = ctx.window;
  const facts = [w.wmClass?.length ? `WM_CLASS ${w.wmClass.join(', ')}` : '', w.processName ?? '', w.pid ? `pid ${w.pid}` : '']
    .filter(Boolean).join('; ');
  return `App: ${appLabel(ctx)}${facts ? ` (${facts})` : ''}`;
}

function levelLines(ctx: SnipContext, dir: string): string[] {
  const data = ctx.levelData;
  if (!data) return [];
  if (data.missing) return [`Level data: no level data published in ${data.dir}`];
  const stale = data.files.filter((f) => f.stale).map((f) => f.name);
  return [`Level data: ${join(dir, SNIP_LEVEL_DIR)}${stale.length ? ` (stale, not rewritten recently: ${stale.join(', ')})` : ''}`];
}

export function fileSnipCard(hive: HiveManager, input: SnipInput, opts: FileSnipOptions = {}): FileSnipResult {
  const root = hive.root();
  if (!root) return { ok: false, error: 'no hive to file into: set the harness home in Camp settings' };

  const validProjects = opts.validProjects ?? getValidProjects(root);
  const guessed = (opts.guessProject ?? guessSnipProject)(input.context, validProjects, opts.artifactProjects);
  const project = validProjects.includes(guessed) ? guessed : guessSnipProject({ ...input.context, kind: 'other' }, validProjects);

  const ledger = hive.tasks() as { tasks?: HiveTask[] };
  const taken = new Set((Array.isArray(ledger?.tasks) ? ledger.tasks : []).map((t) => t?.id));
  const base = snipCardId(input.now);
  let id = base;
  for (let n = 2; taken.has(id) || existsSync(join(root, SNIP_ATTACH_DIR, id)); n++) id = `${base}-${n}`;

  const dir = join(root, SNIP_ATTACH_DIR, id);
  const attachments: SnipAttachment[] = [
    { kind: 'snip', path: join(dir, 'snip.png') },
    { kind: 'context', path: join(dir, 'context.json') }
  ];
  let levelContext: unknown = input.context;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(attachments[0].path, input.png);
    if (input.context.levelData) {
      const folder = join(dir, SNIP_LEVEL_DIR);
      const saved: Array<Record<string, unknown>> = [];
      for (const f of input.context.levelData.files) {
        if (!f.name || f.name === '.' || f.name === '..' || f.name !== basename(f.name) || /[\\/\0]/.test(f.name)) continue;
        mkdirSync(folder, { recursive: true });
        const path = join(folder, f.name);
        writeFileSync(path, f.text);
        attachments.push({ kind: 'level-data', path });
        saved.push({ name: f.name, bytes: Buffer.byteLength(f.text), modifiedAt: f.modifiedAt, stale: f.stale, saved: `${SNIP_LEVEL_DIR}/${f.name}` });
      }
      levelContext = { ...input.context, levelData: { dir: input.context.levelData.dir, missing: input.context.levelData.missing, files: saved } };
    }
    writeFileSync(attachments[1].path, `${JSON.stringify(levelContext, null, 2)}\n`);
    if (input.context.logs.length) {
      const logs = join(dir, 'logs.txt');
      writeFileSync(logs, input.context.logs.map((l) => `== ${l.source} ==\n${l.text.replace(/\n*$/, '\n')}`).join('\n'));
      attachments.push({ kind: 'logs', path: logs });
    }
  } catch (e) {
    removeTreeSync(dir);
    return { ok: false, error: `could not save the snip: ${(e as Error).message}` };
  }

  const title = snipTitle(input.note, `Snip: ${appLabel(input.context)}`);
  const description = [
    input.note.trim(),
    `![snip](${attachments[0].path})`,
    appLine(input.context),
    ...(input.context.artifactUrl ? [`Artifact link: ${input.context.artifactUrl}`] : []),
    ...(input.context.unityProject ? [`Unity project: ${input.context.unityProject}`] : []),
    `Context: ${attachments[1].path}`,
    ...(attachments[2] ? [`Logs: ${attachments[2].path}`] : []),
    ...levelLines(input.context, dir),
    ...(input.context.errors.length ? [`Not captured: ${input.context.errors.join('; ')}`] : [])
  ].filter(Boolean).join('\n\n');

  const shelved = input.mode === 'backlog';
  const card = {
    id, title, description,
    assignee: hive.registry().godId ?? 'god',
    project,
    status: 'todo',
    ...(shelved ? backlogPatch(input.now.toISOString()) : {}),
    dependsOn: [],
    priority: input.priority ?? DEFAULT_PRIORITY,
    createdAt: input.now.toISOString(),
    attachments
  } as HiveTask;
  if (!hive.addTask(card)) {
    removeTreeSync(dir);
    return { ok: false, error: `could not add card ${id} to tasks.json` };
  }

  if (shelved) return { ok: true, cardId: id };

  hive.send({
    to: opts.to ?? 'god',
    act: 'inform',
    subject: `Snip filed as ${id}: ${title}`,
    body: `Lime filed ${id} with the snip hotkey from ${appLabel(input.context)}. It is yours for now, project guessed as ${project}. `
      + (input.priority
        ? `Its priority is already set to ${input.priority} by Lime, so leave it. Set its project and assignee, then route it. `
        : 'Set its project, assignee and priority, then route it. ')
      + `Snip, context and logs: ${dir}`
  }, 'snip');
  return { ok: true, cardId: id };
}
