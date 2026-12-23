import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { FileSymbols } from "../graph/store.js";
import type { LlmClient } from "../llm/client.js";
import { buildFileMap } from "../locate/file-map.js";
import { locateFiles, LOCATE_MAX_FILES } from "../locate/locate.js";
import { isImplementationSource } from "../retrieval/source-kinds.js";
import type { ToolDeps } from "../types.js";
import { jsonResult, type ToolResult } from "./format.js";
import { PROJECT_ARG, SCOPE_OUTPUT, resolveGraphScope } from "./graph-scope.js";
import { handleSearch } from "./search.js";

export const LOCATE_TOOL_NAME = "locate_code";
const SYMBOLS_SHOWN = 12;

const presentFile = ({ path, symbols }: FileSymbols) => ({
  path,
  symbols: symbols.slice(0, SYMBOLS_SHOWN).map((s) => `${s.name}:${s.start_line}`),
});

async function searchedPaths(question: string, project: string, deps: ToolDeps, limit: number): Promise<string[]> {
  const result = await handleSearch({ project, query: question, limit }, { ...deps, reranker: undefined });
  if (result.isError) return [];
  const { results = [] } = result.structuredContent as { results?: { source: string }[] };
  return [...new Set(results.map((r) => r.source))].filter(isImplementationSource);
}

export async function handleLocate(
  args: { question: string; project?: string },
  deps: ToolDeps,
  llm: LlmClient
): Promise<ToolResult> {
  const scope = await resolveGraphScope(deps, args.project);
  if (!scope.ok) return scope.result;

  const { project } = scope;
  const indexed = scope.graph.symbolsByFile();
  let reason = "the model named no indexed file";
  try {
    const map = await buildFileMap(indexed, () => searchedPaths(args.question, project, deps, 50));
    const files = await locateFiles(args.question, map, llm);
    if (files.length > 0) {
      return jsonResult({ files: files.map(presentFile), mode: "model", ...(map.truncated ? { truncated: true } : {}), project });
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }

  const byPath = new Map(indexed.map((f) => [f.path, f]));
  const paths = await searchedPaths(args.question, project, deps, LOCATE_MAX_FILES).catch(() => []);
  return jsonResult({
    files: paths.map((path) => presentFile(byPath.get(path) ?? { path, symbols: [] })),
    mode: "search",
    note: `Answered by the local search instead of the model: ${reason}`,
    project,
  });
}

export function register(server: McpServer, deps: ToolDeps, llm: LlmClient): void {
  server.registerTool(
    LOCATE_TOOL_NAME,
    {
      description:
        "Find which files implement something you can describe but not name: 'where do we decide X', 'what stops Y', in any language. " +
        "Haiku reads the project's file and symbol names and returns up to 10 files with symbol:line, in about 3 seconds. " +
        "When you know the exact name, use find_symbol or grep instead.",
      inputSchema: {
        question: z.string().min(1).describe("What the code does, in plain words"),
        project: PROJECT_ARG,
      },
      outputSchema: {
        files: z.array(z.object({ path: z.string(), symbols: z.array(z.string()) })).optional(),
        mode: z.enum(["model", "search"]).optional(),
        truncated: z.boolean().optional(),
        note: z.string().optional(),
        ...SCOPE_OUTPUT,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => handleLocate(args, deps, llm)
  );
}
