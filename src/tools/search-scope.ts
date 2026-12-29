import type { VectorStore } from "../types.js";
import { projectNotFound, projectNotFoundMessage, type ToolResult } from "./format.js";

const MISSING = "indexed content";

type ChunkCounter = Pick<VectorStore, "countChunks">;

export async function unindexedMessage(store: ChunkCounter, project: string): Promise<string | null> {
  return (await store.countChunks(project)) > 0 ? null : projectNotFoundMessage(project, MISSING);
}

export async function unindexedProject(store: ChunkCounter, project: string, matches: unknown[]): Promise<ToolResult | null> {
  if (matches.length > 0 || (await store.countChunks(project)) > 0) return null;
  return projectNotFound(project, MISSING, { results: [] });
}
