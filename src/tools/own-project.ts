import type { ToolDeps } from "../types.js";

export const NO_OWN_PROJECT =
  "this server was not started in an initialized project: pass `project` (see list_projects), " +
  "or run `project-brain init` at the project root and reconnect";

export function withOwnProject<A extends { project?: string }>(
  args: A,
  deps: Pick<ToolDeps, "declaredProjectId">
): A & { project: string } {
  const project = args.project || deps.declaredProjectId;
  if (!project) throw new Error(NO_OWN_PROJECT);
  return { ...args, project };
}
