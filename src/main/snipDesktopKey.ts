/**
 * The snip shortcut as a Cinnamon custom keybinding, so it works while Camp is closed. The desktop runs
 * tools/camp-snip on a press; that script hands the press to a running Camp over a socket, or opens the
 * snip on its own (snipStandalone.ts) when no Camp answers. Anywhere else the shortcut stays Electron's
 * globalShortcut, which lives only as long as Camp does.
 */
import { execFileSync } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { appImageEnv } from './campAppImageLaunch';
import type { ShortcutApi } from './snipHotkey';

const PARENT = 'org.cinnamon.desktop.keybindings';
const entrySchema = (id: string): string => `${PARENT}.custom-keybinding:/org/cinnamon/desktop/keybindings/custom-keybindings/${id}/`;
/** Cinnamon re-reads its entries only when custom-list changes; its own settings page toggles this name in and out to force that. */
const DUMMY = '__dummy__';
const GSETTINGS_TIMEOUT_MS = 3000;

export type Gsettings = (args: string[]) => string;
const gsettings: Gsettings = (args) => execFileSync('gsettings', args, { timeout: GSETTINGS_TIMEOUT_MS, encoding: 'utf8', env: appImageEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

const GTK_MODIFIERS: Record<string, string> = { Ctrl: '<Primary>', Alt: '<Alt>', Super: '<Super>', Shift: '<Shift>' };
const GTK_KEYS: Record<string, string> = {
  PrintScreen: 'Print', Space: 'space',
  '`': 'grave', '-': 'minus', '=': 'equal', ',': 'comma', '.': 'period', '/': 'slash', '\\': 'backslash',
  ';': 'semicolon', "'": 'apostrophe', '[': 'bracketleft', ']': 'bracketright'
};
const SAME_IN_GTK = /^(F\d{1,2}|Left|Right|Up|Down|Home|End|Insert|Delete|Tab|Escape|Return)$/;

/** A canonical accelerator as GTK writes it, or null for a key this file cannot name in GTK. */
export function gtkBinding(acc: string): string | null {
  const parts = acc.split('+');
  const key = parts.pop() ?? '';
  const gtk = GTK_KEYS[key] ?? (/^[A-Z0-9]$/.test(key) ? key.toLowerCase() : SAME_IN_GTK.test(key) ? key : null);
  return gtk && parts.every((m) => m in GTK_MODIFIERS) ? parts.map((m) => GTK_MODIFIERS[m]).join('') + gtk : null;
}

/** GVariant text for a string; JSON's escapes are all valid in it. */
const str = (s: string): string => JSON.stringify(s);
const list = (items: string[]): string => `[${items.map(str).join(', ')}]`;
/** The strings in gsettings output such as ['custom0', 'custom1'] or @as []. */
const strings = (out: string): string[] =>
  [...out.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] ?? m[2]).replace(/\\(.)/g, '$1'));

const shellWord = (s: string): string => (/^[\w./:@%+=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** One Cinnamon custom keybinding that runs `script socket`. */
export function cinnamonSnipKey(script: string, socket: string, run: Gsettings = gsettings) {
  const command = [script, socket].map(shellWord).join(' ');
  const entries = (): string[] => strings(run(['get', PARENT, 'custom-list']));
  const get = (id: string, key: string): string[] => strings(run(['get', entrySchema(id), key]));
  const ours = (ids: string[]): string | undefined => ids.find((id) => id !== DUMMY && /(^|\/)camp-snip['\s]/.test(`${get(id, 'command')[0] ?? ''} `));
  const saveList = (ids: string[], before: string[]): void => {
    const real = ids.filter((id) => id !== DUMMY);
    run(['set', PARENT, 'custom-list', list(before.includes(DUMMY) ? real : [...real, DUMMY])]);
  };
  return {
    bind(acc: string): boolean {
      const binding = gtkBinding(acc);
      if (!binding) return false;
      const ids = entries();
      let id = ours(ids);
      if (id && get(id, 'command')[0] === command && get(id, 'binding').join() === binding) return true;
      // Cinnamon's keyboard settings page parses every id as custom<number> and crashes on any other name.
      if (!id) for (let n = 0; !id; n++) if (!ids.includes(`custom${n}`)) id = `custom${n}`;
      run(['set', entrySchema(id), 'name', str('Poke Camp snip')]);
      run(['set', entrySchema(id), 'command', str(command)]);
      run(['set', entrySchema(id), 'binding', list([binding])]);
      saveList(ids.includes(id) ? ids : [...ids, id], ids);
      return true;
    },
    unbind(): void {
      const ids = entries();
      const id = ours(ids);
      if (!id) return;
      for (const key of ['name', 'command', 'binding']) run(['reset', entrySchema(id), key]);
      saveList(ids.filter((x) => x !== id), ids);
    }
  };
}

/**
 * Presses arriving from tools/camp-snip. Camp speaks first and the script answers, so a Camp too busy to
 * greet in time never also acts on a press the script has already taken over.
 */
export function listenForSnips(socket: string, onPress: () => void, log: (line: string) => void): Server {
  try { unlinkSync(socket); } catch { /* none left behind */ }
  const server = createServer((c) => {
    c.on('error', () => { /* the script gave up */ });
    c.once('data', (d) => { if (d.toString().trim() === 'snip') onPress(); c.end(); });
    c.write('ready\n');
  });
  server.on('error', (e) => log(`snip hotkey: ${socket} is not listening: ${e.message}`));
  server.listen(socket);
  server.unref();
  return server;
}

/** The desktop's shortcut where it can hold one, else `fallback` (globalShortcut). */
export function desktopShortcuts(
  fallback: ShortcutApi,
  key: () => ReturnType<typeof cinnamonSnipKey> | null,
  listen: (onPress: () => void) => void,
  log: (line: string) => void
): ShortcutApi {
  let press: (() => void) | null = null;
  let listening = false;
  let desktop: ReturnType<typeof cinnamonSnipKey> | null = null;
  return {
    register(acc, cb) {
      try {
        const k = key();
        if (k?.bind(acc)) {
          desktop = k;
          press = cb;
          if (!listening) { listen(() => press?.()); listening = true; }
          log(`snip hotkey: Cinnamon holds ${acc}, so it also works while Camp is closed`);
          return true;
        }
        // An entry left on an earlier shortcut would keep firing beside the fallback.
        k?.unbind();
      } catch (e) {
        log(`snip hotkey: no Cinnamon keybinding (${(e as Error).message}); ${acc} works only while Camp is open`);
      }
      return fallback.register(acc, cb);
    },
    unregister(acc) {
      press = null;
      if (desktop) { desktop.unbind(); desktop = null; } else fallback.unregister(acc);
    }
  };
}
