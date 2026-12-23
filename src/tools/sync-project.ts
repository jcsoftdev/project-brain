import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolDeps } from "../types.js";
import { jsonResult, type ToolResult } from "./format.js";
import { toolAnnotations } from "../constants.js";
import type { SyncProgress } from "../commands/sync.js";
import { sanitizeProject } from "../store/table-name.js";
import { NO_OWN_PROJECT, withOwnProject } from "./own-project.js";

type RunSyncFn = typeof import("../commands/sync.js").runSync;

/** Error result when the server has no project root configured (no local repo to sync). */
function projectRootUnavailable(): ToolResult {
  return jsonResult({ error: "server has no project root configured", code: "PROJECT_ROOT_UNAVAILABLE" }, true);
}

/**
 * Handle sync_project logic (exported for testing).
 *
 * extra is the SDK RequestHandlerExtra — typed loosely so tests can stub it.
 * Verified against the installed SDK (@modelcontextprotocol/sdk 1.29.0,
 * dist/esm/shared/protocol.d.ts:189/207): tool callbacks receive
 * `extra._meta?.progressToken` and `extra.sendNotification`.
 */
export async function handleSyncProject(
  args: { project: string },
  deps: ToolDeps,
  extra?: { _meta?: { progressToken?: string | number }; sendNotification?: (n: unknown) => Promise<void> },
  runSyncImpl?: RunSyncFn
): Promise<ToolResult> {
  if (!deps.projectRoot) return projectRootUnavailable();
  const own = deps.declaredProjectId;
  if (!own && deps.projectId) return jsonResult({ error: NO_OWN_PROJECT, code: "PROJECT_NOT_INITIALIZED" }, true);
  if (own && sanitizeProject(args.project) !== sanitizeProject(own)) {
    return jsonResult(
      {
        error: `sync_project only supports the server's own project ("${own}"); got "${args.project}"`,
        code: "PROJECT_MISMATCH",
      },
      true
    );
  }

  const projectId = own ?? args.project;
  const runSync = runSyncImpl ?? (await import("../commands/sync.js")).runSync;
  const token = extra?._meta?.progressToken;
  const onProgress = token !== undefined && extra?.sendNotification
    ? (p: SyncProgress) => {
        void extra.sendNotification!({
          method: "notifications/progress",
          params: { progressToken: token, progress: p.current, total: p.total, message: p.phase },
        }).catch(() => {});
      }
    : undefined;

  const emb = deps.embeddingsFor ? await deps.embeddingsFor(projectId) : deps.embeddings;
  const root = deps.projectRoot;
  const { indexingInTurns, EmbedTurnTimeoutError } = await import("../commands/embed-lock.js");
  try {
    const result = await indexingInTurns(deps.embedTurnsDataDir, root, emb, (embeddings) =>
      runSync({
        root,
        projectId,
        store: deps.store,
        embeddings,
        graph: deps.graph,          // injected → ownsGraph=false → worker pool stays off in serve
        changedFiles: [],           // full walk, hash-gated (fast when warm)
        onProgress,
      })
    );
    return jsonResult({ ...result });
  } catch (err) {
    if (!(err instanceof EmbedTurnTimeoutError)) throw err;
    return jsonResult({ error: err.message, code: "EMBED_TURN_TIMEOUT" }, true);
  }
}

/** Register sync_project tool with MCP server. */
export function register(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "sync_project",
    {
      description: "Re-index changed files now (incremental, hash-gated). Streams progress when the client provides a progressToken. Can take minutes on a large cold repo.",
      inputSchema: { project: z.string().optional().describe("Must match the server's own project id, if given.") },
      outputSchema: {
        ingested: z.number().optional(),
        skipped: z.number().optional(),
        deleted: z.number().optional(),
        excluded: z.number().optional(),
        excludedSources: z.array(z.string()).optional(),
        scanned: z.number().optional(),
        embedFailed: z.number().optional(),
        embedFailedSources: z.array(z.string()).optional(),
        error: z.string().optional(),
        code: z.string().optional(),
      },
      annotations: toolAnnotations("sync_project"),
    },
    async (args, extra) => handleSyncProject(withOwnProject(args, deps), deps, extra as any)
  );
}
