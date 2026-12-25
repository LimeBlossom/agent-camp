// Loads a theme pack that config names but the first load did not register, so
// the floor switches to it without a restart (card 692). The known way to miss
// it: in host mode a call made before the hive host is ready is rejected.

import { hiveUp, whenHiveAnswers, type HiveHostView } from '@shared/whenHiveAnswers';
import { loadInstalledThemePacks, packMissing, type ThemePackApi } from './themePacks';
import type { ThemeId } from './themeRegistry';

/** Loads tried, with the host answering, before a pack counts as broken. */
export const PACK_LOAD_ATTEMPTS = 3;

export interface PackRecoveryDeps {
  api: ThemePackApi;
  host: HiveHostView;
  recovered(id: ThemeId): void;
  gaveUp(id: ThemeId): void;
}

export async function recoverThemePack(id: ThemeId, { api, host, recovered, gaveUp }: PackRecoveryDeps): Promise<void> {
  console.warn(`[themePacks] theme pack '${id}' is not loaded, loading it again`);
  const list = () => api.themePacks().catch((e: Error) => {
    console.warn(`[themePacks] could not list theme packs: ${e.message}`);
    throw e;
  });
  for (let attempt = 1; attempt <= PACK_LOAD_ATTEMPTS; attempt++) {
    await hiveUp(host);
    const packs = (await whenHiveAnswers(list, host, () => false))!;
    await loadInstalledThemePacks({ themePacks: async () => packs, themePackAsset: (pack, rel) => api.themePackAsset(pack, rel) });
    if (!packMissing(id)) {
      console.info(`[themePacks] theme pack '${id}' loaded on attempt ${attempt}`);
      recovered(id);
      return;
    }
    if (attempt < PACK_LOAD_ATTEMPTS) await host.pause();
  }
  console.warn(`[themePacks] theme pack '${id}' did not load after ${PACK_LOAD_ATTEMPTS} attempts, staying on the office floor`);
  gaveUp(id);
}

/** Calls `recover` once for each missing pack the app comes to name. Returns the unsubscribe. */
export function watchForMissingPack(d: {
  wanted(): ThemeId;
  subscribe(cb: () => void): () => void;
  recover(id: ThemeId): void;
}): () => void {
  const tried = new Set<ThemeId>();
  const check = (): void => {
    const id = d.wanted();
    if (tried.has(id) || !packMissing(id)) return;
    tried.add(id);
    d.recover(id);
  };
  const unsubscribe = d.subscribe(check);
  check();
  return unsubscribe;
}

/** The store fields the watcher reads and writes: the wanted theme, the revision bump, the problem flag. */
export interface PackRecoveryStore {
  getState(): {
    officeTheme: ThemeId;
    themePacksChanged(): void;
    setThemePackProblem(id: ThemeId | null): void;
  };
  subscribe(cb: () => void): () => void;
}

/** Start-up wiring (card 692): a named pack that is missing gets loaded again. A pack that loads
 *  bumps the store's theme revision (the floor rebuilds); one that never loads becomes the problem. */
export function watchOfficeThemePacks(api: ThemePackApi, host: HiveHostView, store: PackRecoveryStore): () => void {
  return watchForMissingPack({
    wanted: () => store.getState().officeTheme,
    subscribe: (cb) => store.subscribe(cb),
    recover: (id) => void recoverThemePack(id, {
      api,
      host,
      recovered: () => store.getState().themePacksChanged(),
      gaveUp: (pack) => store.getState().setThemePackProblem(pack),
    }),
  });
}
