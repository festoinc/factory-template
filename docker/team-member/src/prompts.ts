export interface MemberPromptOptions {
  workspace: string;
  lessonsDir: string;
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
    "When you finish the task, call the report_result tool with { outcome, summary, artifacts?, lesson_candidates? }.",
    'Use outcome "pass" when the task succeeded and "fail" when it could not be completed.',
    "For reusable discoveries, optionally include lesson_candidates in report_result. Use normal for tips, important for recurring mistakes and critical for always-applicable rules. Never include secrets.",
    "Only propose lessons for human review. Never edit the lesson database, lesson files or member instructions yourself.",
    `Consult approved lessons under ${options.lessonsDir}/important and ${options.lessonsDir}/normal when relevant. Ignore pending or rejected suggestions.`,
    "Do not finish without calling report_result.",
  ].join("\n");
}
