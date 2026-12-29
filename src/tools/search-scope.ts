import type { VectorStore } from "../types.js";
import { projectNotFound, type ToolResult } from "./format.js";

export async function unindexedProject(
  store: Pick<VectorStore, "countChunks">,
  project: string,
  matches: unknown[]
): Promise<ToolResult | null> {
  if (matches.length > 0 || (await store.countChunks(project)) > 0) return null;
  return projectNotFound(project, "indexed content", { results: [] });
}
