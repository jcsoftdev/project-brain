import type { ToolDeps } from "../types.js";

export function withOwnProject<A extends { project?: string }>(
  args: A,
  deps: Pick<ToolDeps, "projectId">
): A & { project: string } {
  const project = args.project || deps.projectId;
  if (!project) throw new Error("this server has no project of its own: pass `project` (see list_projects)");
  return { ...args, project };
}
