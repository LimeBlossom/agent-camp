/**
 * BYOK backend model-providers whose API keys the non-Claude CLI engines
 * (OpenCode/Crush/pi/qwen) read from standard env vars. Keys are stored
 * WRITE-ONLY in the encrypted secret broker under `apikey:<backend>` and
 * materialized MAIN-ONLY at spawn (never over IPC).
 *
 * A spawn gets at most the ONE key its model's provider prefix names. A model
 * whose provider cannot be read from its slug (the CLI default, a qwen slug, a
 * local or custom model) gets none: handing it every stored key would put keys
 * the engine does not need into a tool-capable environment.
 */
export const BACKEND_KEY_ENV: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  groq: 'GROQ_API_KEY'
};

const PREFIX_BACKEND: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', openai: 'openai', google: 'google', gemini: 'google', groq: 'groq', openrouter: 'openrouter'
};

export const providerKeyRef = (backend: string): string => `apikey:${backend}`;

/** Camp's own use, never an agent's: the password the libvirt broker signs win11 in with. Kept out of BACKEND_KEY_ENV, so no spawn carries it. */
export const WIN11_PASSWORD_BACKEND = 'win11-password';

/** Every backend the store takes a value for. */
export const isStoredBackend = (backend: string): boolean => Object.hasOwn(BACKEND_KEY_ENV, backend) || backend === WIN11_PASSWORD_BACKEND;

/** Stores `key` as `backend`'s API key: the one write path behind Settings > Backend keys and a phone secret ask.
 *  An API key loses the spaces a paste brings; a password is kept exactly as typed. */
export function setBackendKey(
  setSecret: (ref: string, plaintext: string) => { ok: boolean; error?: string },
  backend: string, key: string
): { ok: boolean; error?: string } {
  if (!isStoredBackend(backend)) return { ok: false, error: 'unknown backend' };
  if (typeof key !== 'string' || !key.trim()) return { ok: false, error: 'key required' };
  return setSecret(providerKeyRef(backend), backend === WIN11_PASSWORD_BACKEND ? key : key.trim());
}

/** The backend an ask's secret slot names (`apikey:<known backend>`), or null. */
export function secretSlotBackend(slot: unknown): string | null {
  if (typeof slot !== 'string' || !slot.startsWith('apikey:')) return null;
  const backend = slot.slice('apikey:'.length);
  return isStoredBackend(backend) ? backend : null;
}

/** The env carrying the one stored key `modelSlug`'s provider prefix needs; empty otherwise. */
export function backendKeyEnvFor(modelSlug: string, getSecret: (ref: string) => string | undefined | null): Record<string, string> {
  const prefix = modelSlug.includes('/') ? modelSlug.split('/')[0].toLowerCase() : '';
  const backend = PREFIX_BACKEND[prefix];
  if (!backend) return {};
  const key = getSecret(providerKeyRef(backend));
  if (!key) return {};
  // OpenCode/AI-SDK's Google provider reads GOOGLE_GENERATIVE_AI_API_KEY, not GEMINI_API_KEY.
  return backend === 'google'
    ? { [BACKEND_KEY_ENV[backend]]: key, GOOGLE_GENERATIVE_AI_API_KEY: key }
    : { [BACKEND_KEY_ENV[backend]]: key };
}
