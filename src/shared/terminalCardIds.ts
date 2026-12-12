/**
 * Card ids in terminal output, for the link provider that opens a card's detail.
 *
 * Only ids the ledger holds match, so a hyphenated word is never a link. A token
 * touching `/`, `.`+word or `-` on either side is part of a path, filename, url
 * or flag, and those already belong to the path link provider.
 */

export interface CardIdLink {
  /** 0-based column of the first character. */
  start: number;
  /** 0-based column one past the last character. */
  end: number;
  id: string;
}

const CARD_ID_TOKEN = /(?<![\w./-])[A-Za-z0-9][\w-]*[A-Za-z0-9](?![\w/-]|\.\w)/g;

export function cardIdLinksIn(line: string, knownIds: ReadonlySet<string>): CardIdLink[] {
  if (!line || knownIds.size === 0 || !line.includes('-')) return [];
  const out: CardIdLink[] = [];
  const re = new RegExp(CARD_ID_TOKEN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (knownIds.has(m[0])) out.push({ start: m.index, end: m.index + m[0].length, id: m[0] });
  }
  return out;
}

export interface CardIdTerminalLink {
  range: { start: { x: number; y: number }; end: { x: number; y: number } };
  text: string;
  decorations: { underline: boolean; pointerCursor: boolean };
  activate: (event?: unknown) => void;
}

/** xterm link objects for one buffer line. A plain click opens the card even
 *  while the TUI tracks the mouse (Claude's fullscreen chat does): a card id has
 *  no meaning to the TUI, and an underline that ignores clicks reads as broken. */
export function cardIdTerminalLinks(
  line: string,
  bufferLineNumber: number,
  knownIds: ReadonlySet<string>,
  openCard: (id: string) => void
): CardIdTerminalLink[] {
  return cardIdLinksIn(line, knownIds).map((l) => ({
    range: { start: { x: l.start + 1, y: bufferLineNumber }, end: { x: l.end, y: bufferLineNumber } },
    text: l.id,
    decorations: { underline: true, pointerCursor: true },
    activate: () => openCard(l.id)
  }));
}
