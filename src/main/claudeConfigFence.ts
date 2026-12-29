import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { gitDirsOf } from './gitDirs';
import { projectEntry, type ProjectEntryResult } from './projects';

const real = (p: string): string => {
  try { return realpathSync(p); } catch { return resolve(p); }
};

/** The claude-config repo folder (`CLAUDE_CONFIG_DIR` when set, else `~/.claude`). */
export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string =>
  env.CLAUDE_CONFIG_DIR || join(home, '.claude');

/** The live claude-config repo's git dirs, resolved: no worker may write in them. */
export const liveClaudeGitDirs = (home = homedir()): string[] =>
  [...new Set([join(home, '.claude'), claudeConfigDir(process.env, home)].flatMap(gitDirsOf).map(real))];

/** Whether `dir` is one of those git dirs or sits in one. */
export const inLiveClaudeGit = (dir: string, home = homedir()): boolean =>
  liveClaudeGitDirs(home).some((g) => real(dir) === g || real(dir).startsWith(g + sep));

const claudeConfigPrefixes = (home: string, configDir: string): string[] => {
  const prefixes = new Set<string>(['~/.claude']);
  for (const dir of [configDir, join(home, '.claude')]) {
    const resolved = resolve(dir).replace(/\\/g, '/').replace(/\/+$/, '');
    const realDir = real(dir).replace(/\\/g, '/').replace(/\/+$/, '');
    prefixes.add(resolved);
    prefixes.add(realDir);
  }
  return [...prefixes];
};

/** Strips a `~/.claude/` or `<claudeConfigDir>/` prefix from one fence glob, or returns null when it targets elsewhere. */
export function claudeConfigRelativeGlob(glob: string, home = homedir(), configDir = claudeConfigDir(process.env, home)): string | null {
  const clean = glob.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!clean) return null;
  for (const prefix of claudeConfigPrefixes(home, configDir)) {
    if (clean === prefix) return '**';
    if (clean.startsWith(`${prefix}/`)) return clean.slice(prefix.length + 1) || '**';
  }
  return null;
}

/** True when a card's fence is non-empty and every glob targets `~/.claude` (the claude-config repo). */
export function isClaudeConfigFence(fence: unknown, home = homedir(), configDir = claudeConfigDir(process.env, home)): boolean {
  return Array.isArray(fence) && fence.length > 0 && fence.every((g) => typeof g === 'string' && claudeConfigRelativeGlob(g, home, configDir) !== null);
}

/** Resolves a card's `{ repo, base }` from projects.json. A `~/.claude`-fenced card has no repo to branch in: its worker
 *  edits a private copy of `claudeCopy` (claudeCopy.ts). */
export function cardRepoEntry(root: string, project: string, fence: unknown, env: NodeJS.ProcessEnv = process.env, home = homedir()): ProjectEntryResult & { claudeCopy?: string } {
  const r = projectEntry(root, project);
  if (!r.ok) return r;
  const configDir = claudeConfigDir(env, home);
  if (isClaudeConfigFence(fence, home, configDir)) {
    return { ok: true, entry: { name: r.entry.name, repo: null }, claudeCopy: configDir };
  }
  return r;
}

/** Normalizes `~/.claude/...` fence globs to repo-relative globs when merging into the claude-config repo. */
export function normalizeClaudeConfigFence(fence: readonly string[], repo: string, home = homedir(), configDir = claudeConfigDir(process.env, home)): string[] {
  if (real(repo) !== real(configDir)) return [...fence];
  return fence.map((g) => claudeConfigRelativeGlob(g, home, configDir) ?? g);
}

/** Lime's ruling on card 1871 (2026-12-06): claude-config work always runs hard. */
export const CLAUDE_CONFIG_HARD_RULING = 'Lime 2026-12-06: "claude-config work should always be tagged as hard difficulty"';

/** True when any of the given fences (a card's stored fence, or the one a patch sends) targets ~/.claude. */
export function claudeConfigHardCard(...fences: unknown[]): boolean {
  return fences.some((f) => isClaudeConfigFence(f));
}

/** The note a coerced difficulty leaves behind: what was sent (null when nothing was) and what it became. */
export interface DifficultyRaised { from: string | null; to: 'hard' }

/** The history entry for a claude-config raise to hard. */
export function claudeConfigRaiseEntry(old: unknown, who: string, when: string): { old: unknown; new: 'hard'; who: string; when: string; reason: string } {
  return { old: old ?? null, new: 'hard', who, when, reason: CLAUDE_CONFIG_HARD_RULING };
}

/** The ledger rule: a claude-config card is stored hard whatever it carries (history entry added, escalation cleared); every other card is returned as it was. */
export function withClaudeConfigDifficulty<T extends { fence?: unknown; difficulty?: unknown; difficultyHistory?: unknown; escalation?: unknown }>(card: T, who = 'harness', when = new Date().toISOString()): T {
  if (!claudeConfigHardCard(card.fence) || card.difficulty === 'hard') return card;
  const history = Array.isArray(card.difficultyHistory) ? card.difficultyHistory : [];
  return { ...card, difficulty: 'hard', difficultyHistory: [...history, claudeConfigRaiseEntry(card.difficulty, who, when)], ...(card.escalation ? { escalation: null } : {}) };
}
