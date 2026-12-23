import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolDeps } from "../types.js";
import { toolAnnotations } from "../constants.js";
import { jsonResult, type ToolResult } from "./format.js";
import { PROJECT_ARG } from "./graph-scope.js";
import { withOwnProject } from "./own-project.js";

interface ExpandArgs { project: string; chunk_id: string; }

export async function handleExpand(args: ExpandArgs, deps: ToolDeps): Promise<ToolResult> {
  const chunk = await deps.store.getChunkById(args.project, args.chunk_id);
  if (!chunk) {
    return jsonResult({ error: "chunk_id not found", code: "CHUNK_NOT_FOUND" }, true);
  }
  return jsonResult({
    chunk_id: chunk.id, source: chunk.source, symbol: chunk.symbol_name,
    start_line: chunk.start_line, end_line: chunk.end_line, content: chunk.content,
  });
}

export function register(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "expand_context",
    {
      description: "Get the full body of a chunk_id returned by search_context. Use after search_context to read the exact code you selected instead of re-reading entire files.",
      inputSchema: {
        project: PROJECT_ARG,
        chunk_id: z.string().describe("chunk_id from search_context results"),
      },
      outputSchema: {
        chunk_id: z.string(),
        source: z.string(),
        symbol: z.string().optional(),
        start_line: z.number().optional(),
        end_line: z.number().optional(),
        content: z.string(),
      },
      annotations: toolAnnotations("expand_context"),
    },
    async (args) => handleExpand(withOwnProject(args, deps), deps)
  );
}
