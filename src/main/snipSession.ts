/**
 * One snip from hotkey to card: read the window stack, let Lime drag a region,
 * collect the context under it, ask for a note, file. Electron-free; the
 * windows and X11 come in as `deps`. One snip at a time: a press while one is
 * open does nothing.
 */
import type { Rect } from '../shared/snip';
import { artifactLinkOf, type SnipContext, type StackWindow } from './snipContext';
import type { SnipSetPriority } from '../shared/snip';
import type { FileSnipResult, SnipInput } from './snipCard';

export type SnipMode = 'start' | 'backlog';
export interface NoteResult { note: string; mode: SnipMode; priority?: SnipSetPriority }

export interface SnipSessionDeps {
  /** Read BEFORE the overlay opens, or the overlay is the window under the snip. */
  stack: () => Promise<StackWindow[]>;
  /** The dragged region in global pixels and its PNG, or null on Esc. */
  pickRegion: () => Promise<{ rect: Rect; png: Buffer } | null>;
  context: (stack: StackWindow[], rect: Rect) => Promise<SnipContext>;
  /** The note and where it goes, or null when Lime discards the snip. A bare string means start now. */
  askNote: (png: Buffer, context: SnipContext) => Promise<NoteResult | string | null>;
  file: (input: SnipInput) => FileSnipResult | Promise<FileSnipResult>;
  log: (line: string) => void;
  now: () => Date;
}

export type SnipOutcome =
  | { status: 'cancelled'; at: 'region' | 'note' }
  | { status: 'filed'; cardId: string }
  | { status: 'busy' }
  | { status: 'failed'; error: string };

export function createSnipSession(deps: SnipSessionDeps) {
  let running = false;

  async function run(): Promise<SnipOutcome> {
    const now = deps.now();
    const stack = await deps.stack();
    const region = await deps.pickRegion();
    if (!region) return { status: 'cancelled', at: 'region' };
    const context = await deps.context(stack, region.rect);
    const asked = await deps.askNote(region.png, context);
    if (asked === null) return { status: 'cancelled', at: 'note' };
    const { note, mode, priority } = typeof asked === 'string' ? { note: asked, mode: 'start' as const, priority: undefined } : asked;
    // No in-process tab reader exists, so a link Lime pastes into the note is the way a browser tab's
    // artifact reaches the card (the card text itself is the only thing read; no tab or history is).
    const pasted = context.artifactUrl ? null : artifactLinkOf(note);
    const filed = pasted ? { ...context, artifactUrl: pasted } : context;
    const out = await deps.file({ note, mode, priority, png: region.png, context: filed, now });
    if (!out.ok) throw new Error(out.error);
    return { status: 'filed', cardId: out.cardId };
  }

  return {
    busy: (): boolean => running,
    async start(): Promise<SnipOutcome> {
      if (running) return { status: 'busy' };
      running = true;
      try {
        const out = await run();
        deps.log(out.status === 'filed' ? `snip filed as ${out.cardId}` : `snip ${out.status}`);
        return out;
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        deps.log(`snip failed: ${error}`);
        return { status: 'failed', error };
      } finally {
        running = false;
      }
    }
  };
}
