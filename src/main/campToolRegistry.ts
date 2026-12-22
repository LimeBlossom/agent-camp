/** Registry of the Camp MCP tools: assembles the per-area definitions in the order the server reports them (moved from campTools.ts). */

import { projectNames } from './projects';
import { FRICTION_HANDLED_TOOL } from './friction';
import { ASK_LIME_TOOL, ASK_HUMAN_TOOL, ANSWER_ASK_TOOL } from './campToolDefsAsks';
import { CREATE_CARD_TOOL, PATCH_CARD_TOOL, DISPATCH_TOOL } from './campToolDefsCards';
import { SEND_TOOL, FLOOR_TOOL, WHO_TOOL, RESTART_AGENT_TOOL, INTERRUPT_AGENT_TOOL, ARCHIVE_AGENT_TOOL, UNARCHIVE_AGENT_TOOL, CLEAR_PIN_TOOL, SET_FOCUS_TOOL } from './campToolDefsAgents';
import { MERGE_TOOL, PUSH_BRANCH_TOOL, MERGE_PREFLIGHT_TOOL } from './campToolDefsMerge';
import { RESTART_CAMP_TOOL, UNITY_HOLD_TOOL, RUN_CREDITS_CARD_TOOL, CAPTURE_PAGE_TOOL } from './campToolDefsCamp';
import { SAVE_OPPORTUNITY_TOOL } from './opportunityTool';
import { VALID_PROJECTS, type McpToolDefinition } from './campToolSchemas';

export const CAMP_MCP_TOOLS: McpToolDefinition[] = [
  ASK_LIME_TOOL,
  ASK_HUMAN_TOOL,
  CREATE_CARD_TOOL,
  PATCH_CARD_TOOL,
  DISPATCH_TOOL,
  SEND_TOOL,
  FLOOR_TOOL,
  MERGE_TOOL,
  PUSH_BRANCH_TOOL,
  RESTART_AGENT_TOOL,
  INTERRUPT_AGENT_TOOL,
  RESTART_CAMP_TOOL,
  ARCHIVE_AGENT_TOOL,
  UNARCHIVE_AGENT_TOOL,
  CLEAR_PIN_TOOL,
  FRICTION_HANDLED_TOOL,
  UNITY_HOLD_TOOL,
  SET_FOCUS_TOOL,
  ANSWER_ASK_TOOL,
  WHO_TOOL,
  MERGE_PREFLIGHT_TOOL,
  RUN_CREDITS_CARD_TOOL,
  CAPTURE_PAGE_TOOL,
  SAVE_OPPORTUNITY_TOOL
];

/** Project names from `<hive>/projects.json` (bare names or {name, repo} entries), or the bundled list when the file is missing or invalid. */
export function getValidProjects(hiveRoot?: string): readonly string[] {
  const root = hiveRoot || process.env.HIVE_ROOT || '';
  return (root && projectNames(root)) || VALID_PROJECTS;
}

/** The tool list with each `project` enum read from `<hive>/projects.json`. */
export function getCampMcpTools(hiveRoot?: string): McpToolDefinition[] {
  const projects = [...getValidProjects(hiveRoot)];
  return CAMP_MCP_TOOLS.map((tool) => {
    const props = tool.inputSchema.properties;
    if (!props.project) return tool;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...props, project: { ...(props.project as object), enum: projects } } } };
  });
}
