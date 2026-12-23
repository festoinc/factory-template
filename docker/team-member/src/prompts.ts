export interface MemberPromptOptions {
  workspace: string;
  lessonsDir: string;
  dockerAccess?: string | null;
  dockerHost?: string | null;
}

/**
 * Base system prompt for the team-member role. The role-specific instruction file
 * is supplied separately through the resource loader's project context section.
 */
export function buildMemberSystemPrompt(options: MemberPromptOptions): string {
  const workspace = options.workspace.replace(/\\/g, "/");
  const lines = [
    `You are a team member agent working inside the workspace at ${workspace}.`,
    "Complete the assigned task autonomously using the available tools (read, bash, edit, write).",
    "You cannot ask interactive questions or wait for clarification; make reasonable assumptions and finish the work.",
    "Your role-specific instructions, when present, appear in the project context section of this prompt.",
    "When you finish the task, call the report_result tool with { outcome, summary, artifacts?, lesson_candidates? }.",
    'Use outcome "pass" when the task succeeded and "fail" when it could not be completed.',
    "For reusable discoveries, optionally include lesson_candidates in report_result. Use normal for tips, important for recurring mistakes and critical for always-applicable rules. Never include secrets.",
    "Only propose lessons for human review. Never edit the lesson database, lesson files or member instructions yourself.",
    `Consult approved lessons under ${options.lessonsDir}/important and ${options.lessonsDir}/normal when relevant. Ignore pending or rejected suggestions.`,
  ];
  if (options.dockerAccess === "isolated") {
    const dockerHost = options.dockerHost || "unix:///run/factory-docker/docker.sock";
    lines.push(
      `Docker access is enabled through a dedicated Docker-in-Docker engine at ${dockerHost}. Use the docker CLI, docker buildx, and docker compose; do not expect or mount the host Docker daemon.`,
      `The same workspace is mounted at ${workspace} inside both this member container and the dedicated engine. Use bind mounts under ${workspace} in Compose files so relative project paths resolve consistently.`,
      "Provide project-specific environment values through files or variables in the workspace rather than embedding member secrets in Compose interpolation or image build arguments. A project publishing port 3000 inside the dedicated engine is reachable as http://docker:3000 from this member.",
      "Each task shell receives a unique COMPOSE_PROJECT_NAME and does not inherit factory credentials. After every task outcome the worker verifies the dedicated engine identity and removes task containers, temporary volumes and networks while preserving /workspace, /data, images and build cache; do not rely on workloads or published ports surviving between tasks.",
    );
  } else {
    lines.push("Docker access is disabled for this member; do not attempt to use docker or a Docker daemon.");
  }
  lines.push("Do not finish without calling report_result.");
  return lines.join("\n");
}
