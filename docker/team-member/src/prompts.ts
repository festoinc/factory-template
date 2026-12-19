export interface MemberPromptOptions {
  workspace: string;
}

/**
 * Base system prompt for the team-member role. The role-specific instruction file
 * is supplied separately through the resource loader's project context section.
 */
export function buildMemberSystemPrompt(options: MemberPromptOptions): string {
  const workspace = options.workspace.replace(/\\/g, "/");
  return [
    `You are a team member agent working inside the workspace at ${workspace}.`,
    "Complete the assigned task autonomously using the available tools (read, bash, edit, write).",
    "You cannot ask interactive questions or wait for clarification; make reasonable assumptions and finish the work.",
    "Your role-specific instructions, when present, appear in the project context section of this prompt.",
    "When you finish the task, call the report_result tool with { outcome, summary, artifacts? }.",
    'Use outcome "pass" when the task succeeded and "fail" when it could not be completed.',
    "Do not finish without calling report_result.",
  ].join("\n");
}
