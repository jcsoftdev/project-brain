import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SearchResult, ToolDeps } from "../types.js";
import { applyThreshold, mmr } from "../retrieval/rank.js";
import { fillBudget } from "../retrieval/budget.js";
import { FUSED_CANDIDATES, alternateKinds, balancedPool } from "../retrieval/source-kinds.js";
import { expandQuery } from "../retrieval/query-expand.js";
import { SCORE_THRESHOLD, MMR_LAMBDA, SEARCH_TOKEN_BUDGET, SNIPPET_MAX_LINES, HARDNESS, toolAnnotations } from "../constants.js";
import { jsonResult, type ToolResult } from "./format.js";
import { QueryEmbedCache } from "../embeddings/query-cache.js";
import { rerankPool } from "../rerank/apply.js";
import { PROJECT_ARG } from "./graph-scope.js";
import { withOwnProject } from "./own-project.js";
import { unindexedProject } from "./search-scope.js";

const LEXICAL_DEGRADED_NOTE =
  "Embeddings unavailable — showing keyword (BM25) results. Conceptual matches may be missed; start Ollama for full semantic search.";

/**
 * Module-level singleton: the serve process is long-lived, so identical
 * repeat queries within its lifetime should not pay Ollama's ~900ms embed
 * round-trip twice. Per-call instances would never hit.
 */
const queryCache = new QueryEmbedCache();

interface SearchArgs {
  project: string;
  query: string;
  limit?: number;
  module?: string;
  /** Precomputed embedding of `query`, so a caller that already embedded it (the prompt hook) is not charged twice. */
  queryVector?: number[];
}

async function selectResults(candidates: SearchResult[], query: string, limit: number, reranker: ToolDeps["reranker"]) {
  const reranked = await rerankPool(balancedPool(candidates, Math.max(limit * 3, 20)), query, reranker);
  const kept = applyThreshold(reranked, SCORE_THRESHOLD);
  const chosen = alternateKinds(kept, limit, (group, k) => mmr(group, k, MMR_LAMBDA));
  return fillBudget(chosen, SEARCH_TOKEN_BUDGET, SNIPPET_MAX_LINES);
}

/** Handle search_context logic (exported for testing). */
export async function handleSearch(args: SearchArgs, deps: ToolDeps): Promise<ToolResult> {
  const { project, query } = args;
  const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);

  const resolve = deps.queryEmbeddingsFor ?? deps.embeddingsFor;
  const emb = resolve ? await resolve(project) : deps.embeddings;

  const modelKey = emb.model ?? "";
  const cached = args.queryVector ?? queryCache.get(modelKey, query);
  const vectors = cached ? [cached] : await emb.embed([query]);
  if (vectors && !cached) queryCache.set(modelKey, query, vectors[0]);
  if (!vectors) {
    const ftsResults = deps.store.ftsSearch
      ? await deps.store.ftsSearch(project, expandQuery(query), FUSED_CANDIDATES)
      : [];
    const unindexed = await unindexedProject(deps.store, project, ftsResults);
    if (unindexed) return unindexed;
    const results = await selectResults(ftsResults, query, limit, deps.reranker);
    return jsonResult({
      results,
      degraded: true,
      mode: "lexical",
      note: LEXICAL_DEGRADED_NOTE,
    });
  }

  if (HARDNESS) {
    await deps.store.assertDim(project, emb.dim);
  }

  const fused = await deps.store.hybridSearch(project, vectors[0], query, FUSED_CANDIDATES);
  const unindexed = await unindexedProject(deps.store, project, fused);
  if (unindexed) return unindexed;
  const results = await selectResults(fused, query, limit, deps.reranker);
  return jsonResult({ results });
}

/** Register search_context tool with MCP server. */
export function register(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "search_context",
    {
      description: "Semantic/conceptual search of THIS project (code + docs). Use for cross-file or fuzzy context when you may not know the exact symbol name (e.g. 'how does auth work', 'where is X handled'). Returns ranked snippets each with a chunk_id; follow up with expand_context for full bodies. For exact symbol/caller/AST lookups, prefer a structural tool.",
      inputSchema: {
        project: PROJECT_ARG,
        query: z.string().describe("Search query text"),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10)"),
        module: z.string().optional().describe("Filter by module name"),
      },
      outputSchema: {
        results: z.array(z.object({
          chunk_id: z.string(),
          source: z.string(),
          symbol: z.string().optional(),
          signature: z.string().optional(),
          snippet: z.string(),
          score: z.number(),
          start_line: z.number().optional(),
          end_line: z.number().optional(),
        }).passthrough()),
        degraded: z.boolean().optional(),
        mode: z.literal("lexical").optional(),
        note: z.string().optional(),
        error: z.string().optional(),
        code: z.string().optional(),
      },
      annotations: toolAnnotations("search_context"),
    },
    async (args) => handleSearch(withOwnProject(args, deps), deps)
  );
}
