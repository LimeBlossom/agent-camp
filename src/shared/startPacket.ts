/** Card 2492: the start packet, everything Camp already knows about a card, built into a worker's first prompt
 *  so the session spends no calls orienting. Each part is bounded; the whole text is in a file the prompt names. */

/** The most characters of one packet part the prompt carries. */
export const START_PACKET_PART_CAP = 3000;
/** The Brief's own cap; every other part takes START_PACKET_PART_CAP. */
export const START_PACKET_BRIEF_CAP = 6000;
/** The most unread informs, dirty files and commits listed. */
export const START_PACKET_MAX_INFORMS = 5;
export const START_PACKET_MAX_DIRTY = 20;
export const START_PACKET_COMMITS = 5;
/** The most lines of the branch diff stat the packet lists. */
export const START_PACKET_MAX_STAT_LINES = 40;

export interface StartPacketInform { id: string; from?: string; subject?: string; body?: string }

export interface StartPacketGit {
  branch: string;
  base: string;
  ahead: number;
  behind: number;
  dirty: readonly string[];
  commits: readonly string[];
  /** Full HEAD sha, and `git diff --stat base...HEAD` (the branch's change against its base), so a reviewer need not re-run them. */
  head?: string;
  diffStat?: string;
}

export interface StartPacket {
  /** The card's working fields: header, fields, steps, description (no brief, no notes). */
  cardText: string;
  cardPath: string;
  brief?: string;
  briefPath?: string;
  handoff?: string;
  handoffPath?: string;
  /** The card's notes, newest last. */
  history: string;
  historyPath?: string;
  /** Card 3595: why the card was sent back, one line per send-back, newest last. */
  sendBackHistory?: string;
  sendBackHistoryPath?: string;
  informs: readonly StartPacketInform[];
  inboxDir: string;
  git: StartPacketGit | null;
}

interface CardLike {
  id?: unknown; title?: unknown; status?: unknown; description?: unknown;
  steps?: unknown; dependsOn?: unknown; related?: unknown;
  [k: string]: unknown;
}

const FIELDS = ['assignee', 'project', 'priority', 'difficulty', 'kind', 'sendBacks', 'createdAt', 'updatedAt'] as const;

/** The card's working fields as text, the way hive-card prints them, without the brief or notes (their own parts). */
export function cardWorkingText(card: CardLike): string {
  const out: string[] = [`# ${String(card.id ?? '?')} [${String(card.status ?? '?')}] ${String(card.title ?? '')}`];
  out.push(FIELDS.filter((k) => card[k] !== undefined && card[k] !== null && card[k] !== '').map((k) => `${k} ${String(card[k])}`).join('; '));
  if (Array.isArray(card.steps) && card.steps.length) {
    out.push('steps: ' + card.steps.map((s, i) => {
      const o = (s ?? {}) as { kind?: unknown; title?: unknown; text?: unknown };
      return `${i + 1} ${o.kind ? `${String(o.kind)}: ` : ''}${String(o.title ?? o.text ?? '')}`;
    }).join(' | '));
  }
  for (const k of ['dependsOn', 'related'] as const) {
    const v = card[k];
    if (Array.isArray(v) && v.length) out.push(`${k}: ${v.map(String).join(', ')}`);
  }
  if (typeof card.description === 'string' && card.description.trim()) out.push(`\n## description\n${card.description.trim()}`);
  return out.filter((l) => l !== '').join('\n');
}

function cut(text: string, path: string | undefined, keep: 'head' | 'tail' = 'head', cap: number = START_PACKET_PART_CAP): string {
  const t = text.trim();
  if (t.length <= cap) return t;
  const rest = t.length - cap;
  const where = path ? `all of it is in ${path}` : 'the rest was cut';
  return keep === 'head'
    ? `${t.slice(0, cap)}\n[cut: ${rest} more chars; ${where}]`
    : `[cut: ${rest} older chars; ${where}]\n${t.slice(-cap)}`;
}

/** The card's sendBackHistory entries as one line each, newest last. */
export function sendBackHistoryText(v: unknown): string {
  if (!Array.isArray(v)) return '';
  return v.map((e) => {
    const o = (e ?? {}) as { answer?: unknown; when?: unknown };
    return `- ${o.when ? `${String(o.when)}: ` : ''}${String(o.answer ?? '')}`;
  }).join('\n');
}

/** The packet as prompt text; a part with nothing in it is left out. */
export function startPacketText(p: StartPacket): string {
  const out: string[] = ['START PACKET (built by Camp from the card, your agent folder and git; do not re-read these with cat, hive-card, jq, git status or the inbox):'];
  out.push(`Card:\n${cut(p.cardText, p.cardPath)}`);
  if (p.brief?.trim()) out.push(`Brief:\n${cut(p.brief, p.briefPath, 'head', START_PACKET_BRIEF_CAP)}`);
  if (p.handoff?.trim()) out.push(`Handoff from the last session:\n${cut(p.handoff, p.handoffPath)}`);
  if (p.history.trim()) out.push(`Card notes (newest last):\n${cut(p.history, p.historyPath, 'tail')}`);
  if (p.sendBackHistory?.trim()) out.push(`Send-back history (newest last):\n${cut(p.sendBackHistory, p.sendBackHistoryPath, 'tail')}`);
  if (p.informs.length) {
    const shown = p.informs.slice(0, START_PACKET_MAX_INFORMS);
    const more = p.informs.length - shown.length;
    out.push(`Unread informs about this card (in ${p.inboxDir}; file them with hive-ack):\n` + shown.map((m) =>
      `- \`${m.id}\`${m.from ? ` from ${m.from}` : ''}: ${m.subject ?? ''}\n${cut(m.body ?? '', undefined)}`).join('\n') + (more ? `\n- and ${more} more in the inbox directory` : ''));
  }
  if (p.git) {
    const g = p.git;
    const dirty = g.dirty.slice(0, START_PACKET_MAX_DIRTY);
    const stat = (g.diffStat ?? '').split('\n').filter(Boolean);
    out.push(`Branch state: branch ${g.branch}${g.head ? ` at ${g.head}` : ''}; base ${g.base}; ahead ${g.ahead}; behind ${g.behind}\n`
      + (dirty.length ? `dirty files (${g.dirty.length}): ${dirty.join(', ')}${g.dirty.length > dirty.length ? ', ...' : ''}\n` : 'working tree clean\n')
      + `last ${Math.min(START_PACKET_COMMITS, g.commits.length)} commits:\n${g.commits.slice(0, START_PACKET_COMMITS).map((c) => `  ${c}`).join('\n')}`
      + (stat.length ? `\nchange against ${g.base} (git diff --stat ${g.base}...HEAD):\n${stat.slice(0, START_PACKET_MAX_STAT_LINES).join('\n')}${stat.length > START_PACKET_MAX_STAT_LINES ? `\n... ${stat.length - START_PACKET_MAX_STAT_LINES} more lines` : ''}` : ''));
  }
  return out.join('\n\n');
}
