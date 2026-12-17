/** Camp MCP tool definitions, merge area (merge, push_branch, merge_preflight). Moved from campTools.ts. */

import { type McpToolDefinition } from './campToolSchemas';

export const MERGE_TOOL: McpToolDefinition = {
  name: 'merge',
  description: 'Fetch and merge worktree branch into target (ff-only or cherry-pick, checks dirty paths), then push target to its upstream (never forced)',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Target repository path' },
      worktree: { type: 'string', description: 'Source worktree path; omit when the branch has none (fetched from repo)' },
      branch: { type: 'string', description: 'Source branch name' },
      target: { type: 'string', description: 'Target branch name (e.g. main, master)' },
      cardId: { type: 'string', description: 'Card whose fence (from tasks.json) limits the changed paths' },
      fence: { type: 'array', items: { type: 'string' }, description: 'Path globs the merge may touch; overrides the card fence' },
      allowOutsideFence: { type: 'boolean', description: 'Merge even when changed paths fall outside the fence' }
    },
    required: ['repo', 'branch', 'target']
  }
};

export const PUSH_BRANCH_TOOL: McpToolDefinition = {
  name: 'push_branch',
  description: 'Boss only: ask Camp to push a branch of a Boss push repo to its upstream (never forced). You have no network route to github.com; Camp checks the remote owner is approved and pushes for you.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Repository path' },
      branch: { type: 'string', description: 'Branch name to push to its configured upstream' }
    },
    required: ['repo', 'branch']
  }
};

export const MERGE_PREFLIGHT_TOOL: McpToolDefinition = {
  name: 'merge_preflight',
  description: 'Read-only pass/fail before merge: clean trees, target fast-forwards, tests pass in the worktree, no stray files added',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Target repository path' },
      worktree: { type: 'string', description: 'Source worktree path; omit when the branch has none (preflight makes a throwaway one at the tip, links node_modules, removes it itself)' },
      branch: { type: 'string', description: 'Source branch name' },
      target: { type: 'string', description: 'Target branch name' },
      testCommand: { type: 'string', description: 'Shell command run in the worktree, exit 0 passes (e.g. node --test test/foo.test.cjs)' },
      skipTests: { type: 'boolean', description: 'Report tests as skipped instead of failed when no testCommand is given' },
      testTimeoutSec: { type: 'number', description: 'Test timeout in seconds (default 900)' },
      nodeSuite: { type: 'boolean', description: 'Run test/*.test.cjs detached (stdin closed, timeout kills the group); returns totals, failed names and the full-TAP path. testCommand wins' },
      cardId: { type: 'string' },
      nodeSuiteFiles: { type: 'array', items: { type: 'string' }, description: 'Run only these test files with the node suite (paths relative to the worktree, e.g. test/foo.test.cjs); implies nodeSuite. A name that is not an existing test/*.test.cjs file fails the check and nothing runs' }
    },
    required: ['repo', 'branch', 'target']
  }
};
