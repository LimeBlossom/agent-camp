/** The keeper stage of a closed card (main/vaultPass.ts): the harness writes it, agents never do. */
export interface VaultPass {
  /** pending: the card waits for the vault keeper's verdict. done: verdict holds it. */
  state: 'pending' | 'done';
  /** The card's newest merge when the pass was queued; a later merge queues the card again. */
  sha: string;
  /** When the pass was queued: the keeper gets cards oldest first. */
  at: string;
  /** When the harness last started the keeper on the card. */
  sentAt?: string;
  /** How many times it has: a card that keeps ending its session without a verdict stops after a few. */
  attempts?: number;
  verdict?: string;
  doneAt?: string;
}

export function vaultPassOf(card: unknown): VaultPass | null {
  const pass = card && typeof card === 'object' ? (card as { vaultPass?: unknown }).vaultPass : null;
  if (!pass || typeof pass !== 'object') return null;
  const p = pass as Partial<VaultPass>;
  return (p.state === 'pending' || p.state === 'done') && typeof p.sha === 'string' && typeof p.at === 'string' ? (p as VaultPass) : null;
}

export const hasPendingVaultPass = (card: unknown): boolean => vaultPassOf(card)?.state === 'pending';
