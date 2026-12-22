/** The chip's click: ask main to open the sign-in terminal and report why it could not (null clears it). */
export async function runAgySignIn(
  signIn: (() => Promise<{ ok: true } | { error: string }>) | undefined,
  setError: (e: string | null) => void
): Promise<void> {
  setError(null);
  try {
    const r = await signIn?.();
    if (r && 'error' in r) setError(r.error);
  } catch (e) {
    setError(e instanceof Error ? e.message : String(e));
  }
}
