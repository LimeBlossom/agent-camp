/** Monthly skill review: the card text the Boss gets when the skill-review mission fires.
 *  Pure builder plus a git lookup with an injectable runner, so tests need no repos. */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Skill locations under a repo or ~/.claude, relative to its root. */
export const SKILL_PATHS = ['skills', 'commands', 'agents', '.claude/skills'] as const;

const GUIDE = '~/.claude/plugins/cache/anthropic-plugin-directory/skill-creator/*/skills/skill-creator/SKILL.md';

/** Git runner: args and cwd in, stdout out (throws on failure). */
export type GitRun = (cwd: string, args: string[]) => string;

const realGit: GitRun = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });

export interface ChangedSkill { repo: string; path: string }

/** Skill files committed in any repo since `sinceMs`; a repo that is not a git repo or fails is skipped. */
export function skillsChangedSince(
  roots: string[], sinceMs: number, run: GitRun = realGit, exists: (p: string) => boolean = existsSync
): ChangedSkill[] {
  const out: ChangedSkill[] = [];
  const since = new Date(sinceMs).toISOString();
  for (const root of roots) {
    if (!exists(root)) continue;
    let text: string;
    try { text = run(root, ['log', `--since=${since}`, '--name-only', '--pretty=format:', '--', ...SKILL_PATHS]); } catch { continue; }
    for (const p of new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))) out.push({ repo: root, path: p });
  }
  return out;
}

/** Skills a path names, deduped to the skill folder or file (skills/x/SKILL.md -> skills/x). */
function skillUnit(path: string): string {
  const m = /^((?:\.claude\/)?skills\/[^/]+)\//.exec(path);
  return m ? m[1] : path;
}

export function buildSkillReviewBody(changed: ChangedSkill[], lastFiredAt: number | undefined, home: string, roots: string[]): string {
  const units = [...new Set(changed.map((c) => `${c.repo === join(home, '.claude') ? '~/.claude' : c.repo}: ${skillUnit(c.path)}`))].sort();
  const since = lastFiredAt ? new Date(lastFiredAt).toISOString().slice(0, 10) : 'ever';
  return [
    'Monthly skill review. Do it without asking Lime; only a conflict with no recorded ruling goes to Lime.',
    '',
    'Scope: ~/.claude/skills/*, ~/.claude/commands/*, ~/.claude/agents/*, and .claude/skills/* in every project repo (GravityTactics at minimum).',
    'Repos: ' + roots.join(', '),
    `Standard: ${GUIDE}`,
    '',
    'Check each skill for: description (says when to use it), length vs value, references/ for progressive disclosure,',
    'incident history that belongs elsewhere, text that restates CLAUDE.md, pointers to files or skills that no longer',
    'exist (verify each by grep), and conflicts between skills.',
    '',
    'Fix in worktrees, one per repo area, and merge. A conflict between skills with no recorded ruling becomes a Rulings card for Lime.',
    '',
    `Changed since the last review (${since}): read these in full.`,
    units.length ? units.map((u) => `- ${u}`).join('\n') : '- none',
    '',
    'Every other skill: a cheap pointer check only (do the files and skills it names still exist). Do not read them in full.'
  ].join('\n');
}
